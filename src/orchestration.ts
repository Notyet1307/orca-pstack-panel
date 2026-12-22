import { gitHash, runId } from './local.ts'
import type { DispatchIdentity, ReadCli } from './local.ts'
import { asRecord, recordList, taskOutcome, timestamp } from './protocol.ts'
import type { AgentState, Role, Slice } from './protocol.ts'
import { safeLabel } from './evidence.ts'

export type MemberObservation = {
  workspace: string
  dispatch: string
  task: string | null
  run: string
  session: string | null
  terminal: string | null
  handles: string[]
  since: number | null
  role: Role
  engine: string | null
  model: string | null
  state: AgentState
}

export type RunObservation = {
  id: string
  goal: unknown
  at: number | null
  coordinator: string | null
  foreignHandles: Set<string>
  tasks: Record<string, unknown>[]
  members: MemberObservation[]
  taskWorkspaces: Set<string>
  waitingGate1: { workspace: string; task: string; explicitL3: boolean }[]
  exclusive: boolean
  membershipComplete?: boolean
  tasksLoaded?: boolean
  gatesLoaded?: boolean
}

export type Orchestration = {
  state: 'available' | 'partial' | 'unknown'
  members: MemberObservation[]
  runs: RunObservation[]
  runCount: number
  history?: { page: number; pages: number; inboxIds: string[]; gatesChecked: number; discovering: boolean }
}

export function agentState(value: unknown): AgentState {
  return value === 'working' || value === 'waiting' || value === 'blocked' || value === 'done' ? value : 'unknown'
}

export const idOrNull = (value: unknown) => typeof value === 'string' && value.length <= 512 ? value : null

export function sessionUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.match(/^(?:(?:orca_session_id|structured):)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i)?.[1].toLowerCase() ?? null
}

export function taskRole(value: unknown): Role {
  if (typeof value !== 'string') return 'member'
  const title = value.trim()
  if (/^Fresh Cross-Family Read-Only Review(?:\s|$)/i.test(title)) return 'reviewer'
  if (/^watch-pr\b/i.test(title)) return 'watch-pr'
  return /^(?:实现|修复|implement(?:ation)?\b|fix\b)/i.test(title) ? 'implementer' : 'member'
}

export function matchesAgent(member: MemberObservation, agent: { sessionId?: string | null; terminalId?: string | null }) {
  const session = sessionUuid(agent.sessionId)
  return (session !== null && member.session === session) ||
    (!!agent.terminalId && member.terminal === agent.terminalId && (!session || !member.session || member.session === session))
}

export function projectWorkspace(projectId: string, ...values: unknown[]): string | null {
  const ids = values.filter((value): value is string => typeof value === 'string' && value.includes('::'))
  const id = ids[0]
  return id && id.length > projectId.length + 2 && id.startsWith(`${projectId}::`) &&
    ids.every((value) => value === id) ? id : null
}

const MAX_SCOPE_CHECKS = 32
const MAX_PRIORITY_DETAILS = 16
const INBOX_RUNS_PER_BATCH = 8

export async function readInBatches<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = []
  for (let i = 0; i < items.length; i += 4) result.push(...await Promise.all(items.slice(i, i + 4).map(read)))
  return result
}

export const activeMember = (state: AgentState) => state === 'working' || state === 'waiting' || state === 'blocked'
export const activeRun = (run: RunObservation) => run.members.some(({ state }) => activeMember(state))
const newestFirst = (a: number | null, b: number | null) => (b ?? -1) - (a ?? -1)
type WorkerPages = { rows: Record<string, unknown>[]; state: Orchestration['state']; bound?: true }

async function workerPages(cli: ReadCli, signal: AbortSignal, id?: string): Promise<WorkerPages> {
  const rows: Record<string, unknown>[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let index = 0; index < 5; index++) {
    if (signal.aborted) break
    const page = await cli({ kind: 'workers', ...(id ? { id } : {}), ...(cursor ? { cursor } : {}) }, signal).catch(() => null)
    const scope = asRecord(page?.scope)
    if (!id && index === 0 && scope.source === 'bound') return { rows, state: 'unknown', bound: true }
    if (!Array.isArray(page?.workers) || (id ? scope.source !== 'flag' || scope.run !== id : scope.source !== 'all')) break
    const workers = recordList(page.workers)
    if (id && workers.some((row) => row.runId !== id)) break
    rows.push(...workers)
    const paging = asRecord(page.page)
    if (!paging.nextCursor) {
      return { rows, state: paging.hasMore === true || Number(paging.total) > rows.length ? 'partial' : 'available' } as const
    }
    if (typeof paging.nextCursor !== 'string' || seen.has(paging.nextCursor)) break
    cursor = paging.nextCursor
    seen.add(cursor)
  }
  return { rows, state: rows.length ? 'partial' : 'unknown' } as const
}

function workerHandles(row: Record<string, unknown>) {
  const resource = asRecord(row.resource)
  return [row.agentTerminalHandle, resource.terminalHandle, resource.endpointIncarnation, `dispatch:${row.dispatchId}`].flatMap((value) => {
    const handle = idOrNull(value)
    const session = sessionUuid(handle)
    return handle ? [handle, ...(session ? [session, `orca_session_id:${session}`] : [])] : []
  })
}

function startingState(...stages: unknown[]): AgentState {
  if (stages.includes('blocked')) return 'blocked'
  if (stages.some((stage) => stage === 'queued' || stage === 'pending' || stage === 'waiting')) return 'waiting'
  if (stages.some((stage) => typeof stage === 'string' &&
      ['dispatched', 'starting', 'launching', 'running', 'ready', 'active'].includes(stage))) return 'working'
  return 'unknown'
}

function localWorker(row: Record<string, unknown>, projectId: string): MemberObservation | null {
  const projection = asRecord(row.projection)
  const resource = asRecord(row.resource)
  const stage = asRecord(projection.stage)
  const provider = asRecord(projection.provider)
  const id = projectWorkspace(projectId, resource.worktreeId, asRecord(projection.workspace).id)
  if (!id || asRecord(projection.host).id !== 'local' || !runId(row.runId) || typeof row.dispatchId !== 'string') return null
  const handles = workerHandles(row)
  const stages = [row.dispatchStatus, stage.worker, stage.dispatch]
  const done = stages.some((value) => typeof value === 'string' &&
    ['complete', 'completed', 'succeeded', 'failed', 'cancelled', 'stopped', 'released', 'abandoned'].includes(value))
  const activity = agentState(stage.activity)
  return {
    workspace: id, dispatch: row.dispatchId, task: idOrNull(row.taskId), run: row.runId,
    session: sessionUuid(resource.endpointIncarnation) ?? sessionUuid(row.agentTerminalHandle),
    terminal: idOrNull(resource.terminalHandle) ?? idOrNull(row.agentTerminalHandle),
    role: projection.role === 'coordinator' ? 'main' : 'member', handles,
    engine: safeLabel(provider.id, '') || null, model: safeModel(provider.model),
    state: done ? 'done' : activity === 'unknown' ? startingState(...stages) : activity,
    since: timestamp(asRecord(projection.liveness).observedAt)
  }
}

export function taskTitle(task: Record<string, unknown>) {
  return task.task_title ?? task.title ?? task.display_name
}

export async function readOrchestration(
  cli: ReadCli, projectId: string, signal: AbortSignal,
  dispatches?: ReadonlyMap<string, readonly DispatchIdentity[]>, selected?: string | null, historyPage = 0,
  previous?: Orchestration, mainWorkspace?: string
): Promise<Orchestration> {
  const [globalPage, runPage] = await Promise.all([
    workerPages(cli, signal),
    cli({ kind: 'runs' }, signal).catch(() => null)
  ])
  const listed = new Map(recordList(runPage?.runs).flatMap((row) => runId(row.id) ? [[row.id, row] as const] : []))
  const observed = globalPage.rows.flatMap((row) => localWorker(row, projectId) ?? [])
  const ordered = (ids: string[]) => ids.sort((a, b) => newestFirst(
    timestamp(listed.get(a)?.created_at), timestamp(listed.get(b)?.created_at)
  ))
  const currentRuns = [...dispatches?.values() ?? []].flatMap(([identity]) => identity?.run ? [identity.run] : [])
  const discovering = globalPage.bound === true || globalPage.state === 'partial'
  const localIds = ordered([...new Set(observed.map((member) => member.run))])
  const priorKeep = (previous?.runs ?? []).filter((r) => activeRun(r) ||
    (mainWorkspace !== undefined && r.members.some((m) => m.workspace !== mainWorkspace))).map((r) => r.id)
  const activeIds = new Set(observed.filter((m) => activeMember(m.state)).map((m) => m.run))
  const candidates = [...new Set([...localIds.filter((id) => activeIds.has(id)), ...localIds, ...(discovering ? ordered([...listed.keys()]) : [])])]
  const pages = Math.max(1, Math.ceil(candidates.length / INBOX_RUNS_PER_BATCH))
  const page = Math.min(historyPage, pages - 1)
  const inboxBatch = candidates.slice(page * INBOX_RUNS_PER_BATCH, (page + 1) * INBOX_RUNS_PER_BATCH)
  const scopeStart = Math.max(0, Math.min(page * INBOX_RUNS_PER_BATCH, candidates.length - MAX_SCOPE_CHECKS))
  const gateBatch = candidates.slice(scopeStart, scopeStart + MAX_SCOPE_CHECKS)
  const batchTargets = [...new Set([...(selected ? [selected] : []), ...[...new Set([...activeIds, ...priorKeep])].slice(0, INBOX_RUNS_PER_BATCH),
    ...currentRuns.slice(0, INBOX_RUNS_PER_BATCH), ...gateBatch, ...inboxBatch])]
  const scoped = discovering ? await readInBatches(batchTargets.filter((id) => candidates.includes(id)),
    async (id) => ({ id, ...await workerPages(cli, signal, id) })) : []
  const queriedRuns = new Set(scoped.map(({ id }) => id))
  const completeRuns = new Set(scoped.filter(({ state }) => state === 'available').map(({ id }) => id))
  let state = globalPage.state
  if (globalPage.bound && candidates.length) {
    state = candidates.length === completeRuns.size ? 'available' : 'partial'
  }
  const grouped = new Map<string, MemberObservation[]>()
  const foreign = new Map<string, Record<string, unknown>[]>()
  const seen = new Set<string>()
  const unverifiedRows = globalPage.rows.filter((row) => !runId(row.runId) || !completeRuns.has(row.runId))
  for (const row of [...unverifiedRows, ...scoped.flatMap(({ rows }) => rows)]) {
    if (!runId(row.runId)) continue
    const member = localWorker(row, projectId)
    if (!member) {
      const rows = foreign.get(row.runId) ?? []
      rows.push(row)
      foreign.set(row.runId, rows)
      continue
    }
    const key = `${member.run}\u0000${member.dispatch}`
    if (seen.has(key)) continue
    seen.add(key)
    const match = dispatches?.get(member.workspace)?.find(({ dispatch, run, task }) =>
      dispatch === member.dispatch && (!run || run === member.run) && (!task || !member.task || task === member.task))
    member.task ??= match?.task ?? null
    member.engine ??= safeLabel(match?.agent, '') || null
    member.model ??= safeModel(match?.model)
    const members = grouped.get(member.run) ?? []
    members.push(member)
    grouped.set(member.run, members)
  }
  const known = discovering && previous ? previous.runs.map(({ id }) => id).filter((id) => listed.has(id) && !queriedRuns.has(id)) : []
  const ids = ordered([...new Set([...listed.keys(), ...grouped.keys(), ...known])].filter((id) => grouped.has(id) || known.includes(id)))
  const result: Orchestration = { state, members: [...grouped.values()].flat(), runs: [], runCount: ids.length }
  let incomplete = !Array.isArray(runPage?.runs) || listIncomplete(runPage, runPage.runs.length)
  let gatesChecked = 0
  const belongsToRun = (id: string, row: Record<string, unknown>) => row.run_id == null || row.run_id === id
  const workspacesOf = (task: Record<string, unknown>) =>
    [task.worktreeId, task.workspaceId, asRecord(task.workspace).id, asRecord(task.resource).worktreeId]
      .filter((value) => value != null)
  const gateQuestion = /^(?:\[L3\]\s*)?Gate\s*1\b/i
  const inspectable = (id: string) => grouped.has(id) && (globalPage.state === 'available' || completeRuns.has(id))
  const priority = (list: string[]) => [...new Set(list)].filter(inspectable)
  const active = ids.filter((id) => grouped.get(id)?.some(({ state }) => activeMember(state)))
  const stillDiscovering = discovering && completeRuns.size !== candidates.length
  const historyPages = stillDiscovering ? pages : Math.max(1, Math.ceil(ids.length / INBOX_RUNS_PER_BATCH))
  const clampedPage = stillDiscovering ? page : Math.min(historyPage, historyPages - 1)
  const pageRuns = stillDiscovering ? inboxBatch
    : [...new Set([...active, ...ids])].slice(clampedPage * INBOX_RUNS_PER_BATCH, (clampedPage + 1) * INBOX_RUNS_PER_BATCH)
  const firstInspectable = ids.filter(inspectable).slice(0, 1)
  const inboxIds = priority([...pageRuns, ...active, ...gateBatch]).slice(0, INBOX_RUNS_PER_BATCH)
  const targets = priority([...batchTargets, ...pageRuns, ...active.slice(0, INBOX_RUNS_PER_BATCH), ...firstInspectable])
  const gateChecks = new Map(await readInBatches(targets, async (id) => {
    const page = await cli({ kind: 'gates', id }, signal).catch(() => null)
    const rows = recordList(page?.gates)
    if (page?.runId !== id || !Array.isArray(page.gates) || !rows.every((row) => belongsToRun(id, row)) || listIncomplete(page, rows.length)) {
      incomplete = true
      return [id, null] as const
    }
    return [id, rows.filter((gate) => ['pending', 'open'].includes(String(gate.status)) &&
      typeof gate.question === 'string' && gateQuestion.test(gate.question.trim()))] as const
  }))
  const withGate = ids.filter((id) => gateChecks.get(id)?.length)
  const detailed = new Set([...withGate, ...inboxIds,
    ...priority([...(selected ? [selected] : []), ...active, ...currentRuns, ...firstInspectable]).slice(0, MAX_PRIORITY_DETAILS)])
  if (mainWorkspace) {
    const childSpaces = new Set([...detailed].flatMap((id) => grouped.get(id) ?? [])
      .map((m) => m.workspace).filter((ws) => ws !== mainWorkspace))
    for (const id of priority(ids.filter((id) => !detailed.has(id) &&
        (grouped.get(id) ?? []).some((m) => childSpaces.has(m.workspace)))).slice(0, MAX_PRIORITY_DETAILS)) detailed.add(id)
  }

  result.runs = await readInBatches(ids, async (id): Promise<RunObservation> => {
    const members = grouped.get(id) ?? []
    const others = foreign.get(id) ?? []
    const membershipComplete = globalPage.state === 'available' || completeRuns.has(id)
    const gates = gateChecks.get(id)
    const [detail, taskPage] = detailed.has(id) ? await Promise.all([
      cli({ kind: 'run', id }, signal).catch(() => null),
      cli({ kind: 'tasks', id }, signal).catch(() => null)
    ]) : [null, null]
    const found = asRecord(detail?.run)
    const metadata = found.id === id ? found : listed.get(id)
    const foreignHandles = new Set(others.flatMap((row) => workerHandles(row)))
    const taskIds = new Set(members.map((member) => member.task))
    const taskRows = taskPage?.runId === id ? recordList(taskPage.tasks) : []
    const tasksLoaded = taskPage?.runId === id && Array.isArray(taskPage.tasks) &&
      taskRows.every((row) => belongsToRun(id, row)) && !listIncomplete(taskPage, taskRows.length)
    if (detailed.has(id) && (found.id !== id || !tasksLoaded)) incomplete = true
    const foreignTasks = new Set(others.map((row) => row.taskId))
    for (const task of taskRows) if (workspacesOf(task).length && !projectWorkspace(projectId, ...workspacesOf(task))) foreignTasks.add(task.id)
    const tasks = taskRows.filter((task) => {
      if (typeof task.id !== 'string' || foreignTasks.has(task.id) || !belongsToRun(id, task)) return false
      const workspaces = workspacesOf(task)
      return workspaces.length ? projectWorkspace(projectId, ...workspaces) !== null : membershipComplete && taskIds.has(task.id)
    })
    const exclusive = membershipComplete && tasksLoaded && others.length === 0 && foreignTasks.size === 0
    const taskById = new Map(tasks.map((task) => [task.id, task]))
    const taskWorkspaces = new Set(tasks.flatMap((task) => projectWorkspace(projectId, ...workspacesOf(task)) ?? []))
    for (const member of members) {
      if (member.role === 'member') member.role = taskRole(taskTitle(taskById.get(member.task) ?? {}))
    }
    const waitingGate1: RunObservation['waitingGate1'] = []
    const gatesLoaded = membershipComplete && Boolean(gates && (gates.length === 0 || tasksLoaded))
    if (gatesLoaded && gates) {
      gatesChecked++
      for (const gate of gates) {
        const task = taskById.get(gate.task_id)
        if (!task || typeof gate.task_id !== 'string' || task.completed_at != null ||
            (taskOutcome({ state: String(task.status ?? ''), completedAt: null }) !== 'active' &&
              String(task.status).trim().toLowerCase() !== 'blocked')) continue
        const workspaces = new Set(members.filter((row) => row.task === gate.task_id).map((row) => row.workspace))
        const taskWorkspace = projectWorkspace(projectId, ...workspacesOf(task))
        if (taskWorkspace) workspaces.add(taskWorkspace)
        if (workspaces.size === 1) for (const workspace of workspaces) {
          waitingGate1.push({ workspace, task: gate.task_id, explicitL3: /\bL3\b/i.test(String(gate.question)) })
        }
      }
    }
    return {
      id, members, exclusive, membershipComplete, tasksLoaded, gatesLoaded, tasks, taskWorkspaces, waitingGate1,
      at: timestamp(metadata?.created_at),
      goal: exclusive ? metadata?.objective : null,
      coordinator: exclusive ? idOrNull(metadata?.coordinator_handle) : null, foreignHandles
    }
  })
  result.history = { page: clampedPage, pages: historyPages, inboxIds, gatesChecked, discovering: stillDiscovering }
  result.runs.sort((a, b) => newestFirst(a.at, b.at))
  if (incomplete && result.state === 'available') result.state = 'partial'
  return result
}

function listIncomplete(page: Record<string, unknown>, length: number) {
  const p = asRecord(page.page)
  return Boolean(page.nextCursor || page.truncated || page.hasMore || p.nextCursor || p.hasMore || Number(page.count) > length || Number(p.total) > length)
}

export function safeModel(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const provider = value.split('/')
  return provider.length <= 2 && provider.every((part) => part && safeLabel(part, '') === part) ? value : null
}

export function configuredReviewer(text: string) {
  const line = text.split('\n').find((row) => /^\s*- codex .*L3/i.test(row))
  return safeModel(line?.match(/--model\s+([\w./-]+)\s+on L3/)?.[1])
}

export function parsePrRef(value: unknown) {
  if (typeof value !== 'string') return null
  const ref = /^(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?|([\w.-]+\/[\w.-]+)#([1-9]\d*))$/i.exec(value.trim())
  if (!ref) return null
  const number = Number(ref[2] ?? ref[4])
  return Number.isSafeInteger(number) ? { repo: (ref[1] ?? ref[3]).toLowerCase(), number } : null
}

export function githubRepository(projectId: string, config: string): string | null {
  const project = /^github:([\w.-]+\/[\w.-]+)$/i.exec(projectId)
  if (project) return project[1].toLowerCase()
  const remotes = new Map<string, Set<string>>()
  let name = ''
  for (const line of config.split('\n')) {
    if (/^\s*\[/.test(line)) name = /^\s*\[remote\s+"([^"]+)"\s*\]/i.exec(line)?.[1] ?? ''
    const url = name && /^\s*url\s*=\s*"?((?:https?:\/\/|ssh:\/\/)(?:git@)?github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)\/?(?:["\s]|$)/i.exec(line)
    if (url) {
      const repos = remotes.get(name) ?? new Set<string>()
      repos.add(url[2].replace(/\.git$/i, '').toLowerCase())
      remotes.set(name, repos)
    }
  }
  const repositories = remotes.get('origin') ?? new Set([...remotes.values()].flatMap((repos) => [...repos]))
  return repositories.size === 1 ? repositories.values().next().value ?? null : null
}

function matchesPr(value: unknown, linked: number, repo: string | null) {
  const ref = parsePrRef(value)
  return !!ref && ref.number === linked && (!repo || ref.repo === repo)
}

export function readyPr(comment: unknown, linked: number, repo: string | null): boolean {
  const marker = typeof comment === 'string' && /^\[ready\] (\S+) CI green; awaiting Gate 2$/.exec(comment)
  return !!marker && matchesPr(marker[1], linked, repo)
}

export type WatchPrHandoff = {
  tag: string; repo: string; number: number; at: number; sequence: number; subject: unknown; body: unknown
}

function matchesHandoffHead(handoff: WatchPrHandoff, head: string) {
  const shas = [handoff.subject, handoff.body].flatMap((value) => typeof value === 'string' ? [
    ...value.matchAll(/(?:\bHEAD|提交)\s*[:：=]?\s*`?\b([0-9a-f]{7,40})\b/gi),
    ...value.matchAll(/\b([0-9a-f]{40})\b/gi)
  ].map((match) => match[1].toLowerCase()) : [])
  return head.length === 40 && shas.length > 0 && shas.every((sha) => head.startsWith(sha))
}

export function watchPrReadiness(
  receipt: Record<string, unknown> | null, comment: unknown, linked: number, repo: string | null, head: string,
  handoffs: readonly WatchPrHandoff[] = []
): NonNullable<Slice['ci']> & { mergeRestriction: string | null } {
  const row = receipt ?? {}
  const { generation, pr_ref, head_sha, status } = row
  const samePr = matchesPr(pr_ref, linked, repo)
  const closed = samePr && [row.reason, status, row.pr_state, row.state].some((value) =>
    typeof value === 'string' && /^(?:pr_)?(?:closed|merged)$/i.test(value))
  const valid = samePr && typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 1
  const current = valid && repo !== null && head_sha === head
  const passed = status === 'already_settled' && row.ci_settled === true && row.required_checks_passed === true
  const checkedAt = current && !closed ? timestamp(row.checked_at) : null
  const armedAt = valid && repo !== null && !closed && (status === 'armed' || status === 'cancelled')
    ? timestamp(row.armed_at) : null
  const waiting = { status: 'waiting', at: checkedAt ?? (current ? armedAt : null), armedAt, mergeRestriction: null } as const
  if (closed) return { ...waiting, status: 'closed' }
  const commentReady = readyPr(comment, linked, repo)
  if (valid && repo !== null && commentReady && (status === 'armed' || (status === 'cancelled' && armedAt !== null))) {
    if (head_sha != null) return { ...waiting, status: current ? 'ready' : 'unconfirmed' }
    const earliest = armedAt === null ? 0 : Math.floor(armedAt / 1000) * 1000
    const latest = handoffs.filter((mail) => mail.repo === repo && mail.number === linked &&
      mail.at >= earliest && ['ready', 'ci-blocked', 'watch-timeout'].includes(mail.tag))
      .sort((a, b) => b.at - a.at || b.sequence - a.sequence)[0]
    return latest?.tag === 'ready' && matchesHandoffHead(latest, head)
      ? { ...waiting, status: 'ready', at: latest.at }
      : { ...waiting, status: 'unconfirmed' }
  }
  if (samePr && head_sha === head && row.required_checks_passed === false) return waiting
  if (!current) {
    const oldPass = valid && repo !== null && gitHash(head_sha) && head_sha !== head && passed
    return { ...waiting, status: commentReady || oldPass ? 'unconfirmed' : 'waiting' }
  }
  if (!passed) return waiting

  const mergeState = row.merge_state_status
  const mergeStateClear = mergeState == null || mergeState === '' || mergeState === 'CLEAN'
  const reviewPending = row.review_requirements_satisfied === false
  if (row.merge_ready === false || reviewPending || !mergeStateClear) {
    const reasons = [mergeStateClear ? '' : safeLabel(mergeState, ''), reviewPending ? '需评审' : ''].filter(Boolean)
    return { ...waiting, status: 'restricted', mergeRestriction: reasons.join(' · ') || '待复核合并条件' }
  }
  return row.merge_ready === true ? { ...waiting, status: 'ready' } : waiting
}
