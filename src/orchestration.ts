import { dispatchId, gitHash, runId } from './local.ts'
import type { DispatchIdentity, ReadCli } from './local.ts'
import { launchEvidence, modelSettings, safeModel } from './model-evidence.ts'
import { asRecord, recordList, timestamp } from './protocol.ts'
import type { AgentState, ModelEvidence, Role, Slice } from './protocol.ts'
import { publicLabel as safeLabel } from './redaction.ts'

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
  modelEvidence: ModelEvidence
  endpoint: string | null
  owner: string | null
  settled: boolean
  transferred?: true
  state: AgentState
}

export type WorkerDetail = {
  settings: ModelEvidence
  transfer?: { terminal: string; session: string | null; owner: string; startedAt: number; completedAt: number }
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
}

export type Orchestration = {
  state: 'available' | 'partial' | 'unknown'
  members: MemberObservation[]
  runs: RunObservation[]
  runCount: number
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

const MAX_RUNS = 16
const newestFirst = (a: number | null, b: number | null) => (b ?? -1) - (a ?? -1)
type WorkerPages = { rows: Record<string, unknown>[]; state: Orchestration['state']; bound?: true }

async function workerPages(cli: ReadCli, signal: AbortSignal, id?: string): Promise<WorkerPages> {
  const rows: Record<string, unknown>[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let index = 0; index < 5; index++) {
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
    return handle ? [handle, ...(session ? [session, `orca_session_id:${session}`, `structured:${session}`] : [])] : []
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
  const settled = stages.some((value) => typeof value === 'string' &&
    ['complete', 'completed', 'succeeded', 'failed', 'cancelled', 'stopped', 'released', 'abandoned'].includes(value))
  const activity = agentState(stage.activity)
  const observed = modelSettings({ agent: provider.id, model: provider.model })
  return {
    workspace: id, dispatch: row.dispatchId, task: idOrNull(row.taskId), run: row.runId,
    session: sessionUuid(resource.endpointIncarnation) ?? sessionUuid(row.agentTerminalHandle),
    terminal: idOrNull(resource.terminalHandle) ?? idOrNull(row.agentTerminalHandle),
    role: projection.role === 'coordinator' ? 'main' : 'member', handles,
    endpoint: idOrNull(resource.endpointIncarnation), owner: idOrNull(resource.ownerDispatchId),
    modelEvidence: observed ? { observed } : {},
    settled, ...(asRecord(projection.resource).state === 'transferred' && { transferred: true as const }),
    state: settled ? 'done' : activity === 'unknown' ? startingState(...stages) : activity,
    since: timestamp(asRecord(projection.liveness).observedAt)
  }
}

export function taskTitle(task: Record<string, unknown>) {
  return task.task_title ?? task.title ?? task.display_name
}

export async function readOrchestration(
  cli: ReadCli, projectId: string, signal: AbortSignal,
  dispatches?: ReadonlyMap<string, readonly DispatchIdentity[]>
): Promise<Orchestration> {
  const [globalPage, runPage] = await Promise.all([
    workerPages(cli, signal),
    cli({ kind: 'runs' }, signal).catch(() => null)
  ])
  const listed = new Map(recordList(runPage?.runs).flatMap((row) => runId(row.id) ? [[row.id, row] as const] : []))
  const discovered = new Set<string>()
  if (globalPage.state === 'partial') {
    for (const row of globalPage.rows) {
      const member = localWorker(row, projectId)
      if (member) discovered.add(member.run)
    }
  }
  const ordered = (ids: string[]) => ids.sort((a, b) => newestFirst(
    timestamp(listed.get(a)?.created_at), timestamp(listed.get(b)?.created_at)
  ))
  const scopeIds = ordered(globalPage.bound ? [...listed.keys()] :
    [...new Set([...listed.keys(), ...discovered])].filter((id) => discovered.has(id)))
  const scoped = await Promise.all(scopeIds.slice(0, MAX_RUNS).map(async (id) => ({ id, ...await workerPages(cli, signal, id) })))
  const completeRuns = new Set(scoped.filter(({ state }) => state === 'available').map(({ id }) => id))
  let state = globalPage.state
  if (globalPage.bound && scopeIds.length) {
    state = scopeIds.length === completeRuns.size ? 'available' : 'partial'
  }
  const grouped = new Map<string, MemberObservation[]>()
  const foreign = new Map<string, Record<string, unknown>[]>()
  const seen = new Set<string>()
  for (const row of [...globalPage.rows, ...scoped.flatMap(({ rows }) => rows)]) {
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
    if (match?.run === member.run && match.task && match.task === member.task) {
      const requested = modelSettings(match)
      if (requested) member.modelEvidence.requested = requested
    }
    const members = grouped.get(member.run) ?? []
    members.push(member)
    grouped.set(member.run, members)
  }
  const ids = ordered([...new Set([...listed.keys(), ...grouped.keys()])].filter((id) => grouped.has(id)))
  const result: Orchestration = { state, members: [...grouped.values()].flat(), runs: [], runCount: ids.length }
  const orderUnknown = ids.length > MAX_RUNS && ids.some((id) => timestamp(listed.get(id)?.created_at) === null)
  let incomplete = !Array.isArray(runPage?.runs) || Boolean(runPage.nextCursor) || orderUnknown
  result.runs = await Promise.all(ids.slice(0, MAX_RUNS).map(async (id): Promise<RunObservation> => {
    const members = grouped.get(id) ?? []
    const others = foreign.get(id) ?? []
    const [detail, gates, taskPage] = await Promise.all([
      cli({ kind: 'run', id }, signal).catch(() => null),
      cli({ kind: 'gates', id }, signal).catch(() => null),
      cli({ kind: 'tasks', id }, signal).catch(() => null)
    ])
    const found = asRecord(detail?.run)
    const metadata = found.id === id ? found : listed.get(id)
    const foreignHandles = new Set(others.flatMap((row) => workerHandles(row)))
    const foreignTasks = new Set(others.map((row) => row.taskId))
    const taskIds = new Set(members.map((member) => member.task))
    const taskRows = taskPage?.runId === id ? recordList(taskPage.tasks) : []
    const gateRows = gates?.runId === id ? recordList(gates.gates) : []
    const belongsToRun = (row: Record<string, unknown>) => row.run_id == null || row.run_id === id
    const workspacesOf = (task: Record<string, unknown>) =>
      [task.worktreeId, task.workspaceId, asRecord(task.workspace).id, asRecord(task.resource).worktreeId]
        .filter((value) => value != null)
    const taskWorkspaces = new Set<string>()
    const tasks = taskRows.filter((task) => {
      if (typeof task.id !== 'string' || foreignTasks.has(task.id) || !belongsToRun(task)) return false
      const workspaces = workspacesOf(task)
      return workspaces.length ? projectWorkspace(projectId, ...workspaces) !== null : taskIds.has(task.id)
    })
    const complete = globalPage.state === 'available' || completeRuns.has(id)
    const exclusive = complete && others.length === 0 && !taskRows.some((task) => {
      const workspaces = workspacesOf(task)
      return workspaces.length && !projectWorkspace(projectId, ...workspaces)
    })
    const titles = new Map(tasks.map((task) => [task.id, taskTitle(task)]))
    for (const task of tasks) {
      const workspace = projectWorkspace(projectId, ...workspacesOf(task))
      if (workspace) taskWorkspaces.add(workspace)
    }
    const coordinator = exclusive ? idOrNull(metadata?.coordinator_handle) : null
    for (const member of members) {
      if (member.role === 'member') {
        member.role = coordinator && member.handles.includes(coordinator)
          ? 'main' : taskRole(titles.get(member.task))
      }
    }
    if (found.id !== id || gates?.runId !== id || !Array.isArray(gates.gates) || !gateRows.every(belongsToRun) ||
        taskPage?.runId !== id || !Array.isArray(taskPage.tasks) || !taskRows.every(belongsToRun)) incomplete = true
    const waitingGate1: RunObservation['waitingGate1'] = []
    for (const gate of gateRows) {
      const question = typeof gate.question === 'string' ? gate.question.trim() : ''
      const task = tasks.find(({ id }) => id === gate.task_id)
      if (!['pending', 'open'].includes(String(gate.status)) || typeof gate.task_id !== 'string' || !task ||
          !belongsToRun(gate) ||
          !/^(?:\[L3\]\s*)?Gate\s*1\b/i.test(question)) continue
      const workspaces = new Set(members.filter((row) => row.task === gate.task_id).map((row) => row.workspace))
      const taskWorkspace = projectWorkspace(projectId, ...workspacesOf(task))
      if (taskWorkspace) workspaces.add(taskWorkspace)
      if (workspaces.size === 1) for (const workspace of workspaces) {
        waitingGate1.push({ workspace, task: gate.task_id, explicitL3: /\bL3\b/i.test(question) })
      }
    }
    return {
      id, members, exclusive, tasks, taskWorkspaces, waitingGate1, at: timestamp(metadata?.created_at),
      goal: exclusive ? metadata?.objective : null,
      coordinator, foreignHandles
    }
  }))
  result.runs.sort((a, b) => newestFirst(a.at, b.at))
  if (incomplete && result.state === 'available') result.state = 'partial'
  return result
}

const MAX_WORKER_DETAILS = 8

function transferredTerminal(member: MemberObservation, members: readonly MemberObservation[], detail: Record<string, unknown>):
  WorkerDetail['transfer'] {
  const dispatch = asRecord(detail.dispatch)
  const worker = asRecord(detail.worker)
  const projection = asRecord(detail.projection)
  const resource = asRecord(detail.terminalResource)
  const { ownerDispatchId: owner, priorOwnerDispatchIds: priorOwners } = resource
  const terminal = idOrNull(resource.terminalHandle)
  const endpoint = idOrNull(resource.endpointIncarnation)
  const startedAt = timestamp(dispatch.dispatchedAt)
  const completedAt = timestamp(dispatch.completedAt)
  const owners = members.filter((candidate) => candidate.dispatch === owner)
  const successor = owners[0]
  if (!member.settled || !member.transferred || asRecord(projection.resource).state !== 'transferred' ||
      (dispatch.status !== 'completed' && dispatch.status !== 'failed') || worker.stage !== 'settled' ||
      !dispatchId(owner) || owner === member.dispatch || detail.handedOnTo !== owner ||
      owners.length !== 1 || successor.transferred || successor.owner !== owner || successor.workspace !== member.workspace ||
      successor.terminal !== terminal || successor.endpoint !== endpoint ||
      !Array.isArray(priorOwners) || !priorOwners.includes(member.dispatch) ||
      resource.worktreeId !== member.workspace || !terminal || terminal !== dispatch.assigneeHandle ||
      terminal !== worker.agentTerminalHandle || !endpoint || endpoint !== dispatch.processIncarnation ||
      startedAt === null || completedAt === null || completedAt < startedAt) return undefined
  return { terminal, session: sessionUuid(endpoint), owner, startedAt, completedAt }
}

export async function readWorkerEvidence(
  cli: ReadCli, run: RunObservation, signal: AbortSignal, members: readonly MemberObservation[] = run.members
) {
  const selected = run.members.filter((member) => dispatchId(member.dispatch) && member.task &&
    (!member.owner || member.owner === member.dispatch || (member.settled && member.transferred)) &&
    !run.foreignHandles.has(`dispatch:${member.dispatch}`))
    .sort((a, b) => Number(a.settled) - Number(b.settled) || newestFirst(a.since, b.since))
    .slice(0, MAX_WORKER_DETAILS)
  const rows = await Promise.all(selected.map(async (member) => {
    const result = await cli({ kind: 'worker', dispatch: member.dispatch }, signal).catch(() => null)
    const dispatch = asRecord(result?.dispatch)
    const projection = asRecord(result?.projection)
    const worker = asRecord(result?.worker)
    const resource = asRecord(result?.terminalResource)
    if (dispatch.id !== member.dispatch || dispatch.runId !== member.run || dispatch.taskId !== member.task ||
        (dispatch.task_id != null && dispatch.task_id !== member.task) ||
        projection.dispatchId !== member.dispatch || projection.runId !== member.run || projection.taskId !== member.task ||
        asRecord(projection.host).id !== 'local' || asRecord(projection.workspace).id !== member.workspace ||
        worker.dispatchId !== member.dispatch || worker.worktreeId !== member.workspace ||
        (resource.worktreeId != null && resource.worktreeId !== member.workspace) ||
        (member.endpoint && resource.endpointIncarnation !== member.endpoint) ||
        (member.terminal && worker.agentTerminalHandle !== member.terminal)) return null
    const needsTransfer = member.transferred || asRecord(projection.resource).state === 'transferred' ||
      (resource.ownerDispatchId != null && resource.ownerDispatchId !== member.dispatch)
    const transfer = needsTransfer && result && !run.foreignHandles.has(`dispatch:${resource.ownerDispatchId}`)
      ? transferredTerminal(member, members, result) : undefined
    if (needsTransfer && !transfer) return null
    const evidence: WorkerDetail = { settings: launchEvidence(worker.startOptions), ...(transfer && { transfer }) }
    return [member, evidence] as const
  }))
  return new Map(rows.filter((row) => row !== null))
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
