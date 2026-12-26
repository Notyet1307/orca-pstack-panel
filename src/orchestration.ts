import { dispatchId, gitHash, runId } from './local.ts'
import type { DispatchIdentity, ReadCli } from './local.ts'
import { launchEvidence, modelSettings } from './model-evidence.ts'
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
  observedAt?: number | null
  dispatchedAt?: number
  offline?: true
  outcome?: 'succeeded' | 'failed'
  role: Role
  modelEvidence: ModelEvidence
  endpoint: string | null
  owner: string | null
  settled: boolean
  transferred?: true
  history?: { terminal: string; endpoint: string; owner: string; prior: string[]; next?: MemberObservation }
  state: AgentState
}

export type WorkerDetail = { settings: ModelEvidence; startedAt?: number; completedAt?: number }
export type WorkerEvidence = ReadonlyMap<MemberObservation, WorkerDetail | null>

// A contradiction on any later hop breaks the chain. An unread hop is not a contradiction.
export function detailFor(member: MemberObservation, evidence?: WorkerEvidence) {
  if (!evidence) return
  for (let next = member.history?.next; next; next = next.history?.next) {
    if (evidence.get(next) === null) return null
  }
  return evidence.get(member)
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
  waitingGate1: { workspace: string; task: string; explicitL3: boolean; question?: string }[]
  detailKnown?: boolean
  tasksKnown?: boolean
  gatesKnown?: boolean
  exclusive: boolean
}

export type Orchestration = {
  state: 'available' | 'partial' | 'unknown'
  members: MemberObservation[]
  runs: RunObservation[]
  runCount: number
  membersKnown?: boolean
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
  const liveness = asRecord(projection.liveness)
  const offline = liveness.state === 'offline' || liveness.status === 'offline'
  const failed = stages.some((value) => value === 'failed')
  const succeeded = stages.some((value) => value === 'succeeded' || value === 'completed')
  const observed = modelSettings({ agent: provider.id, model: provider.model })
  const dispatchedAt = timestamp(row.dispatchedAt)
  return {
    workspace: id, dispatch: row.dispatchId, task: idOrNull(row.taskId), run: row.runId,
    session: sessionUuid(resource.endpointIncarnation) ?? sessionUuid(row.agentTerminalHandle),
    terminal: idOrNull(resource.terminalHandle) ?? idOrNull(row.agentTerminalHandle),
    role: projection.role === 'coordinator' ? 'main' : 'member', handles,
    endpoint: idOrNull(resource.endpointIncarnation), owner: idOrNull(resource.ownerDispatchId),
    modelEvidence: observed ? { observed } : {},
    settled, ...(asRecord(projection.resource).state === 'transferred' && { transferred: true as const }),
    state: settled ? 'done' : activity === 'unknown' ? startingState(...stages) : activity,
    since: null,
    observedAt: timestamp(liveness.observedAt),
    ...(dispatchedAt !== null && { dispatchedAt }),
    ...(offline && !settled && { offline: true as const }),
    ...(settled && (failed || succeeded) && { outcome: failed ? 'failed' as const : 'succeeded' as const })
  }
}

export function taskWorkspaceIds(task: Record<string, unknown>): unknown[] {
  return [task.worktreeId, task.workspaceId, asRecord(task.workspace).id, asRecord(task.resource).worktreeId]
    .filter((value) => value != null)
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
  const workers = new Map<string, ListedWorker | null>()
  const grouped = new Map<string, MemberObservation[]>()
  const foreign = new Map<string, Record<string, unknown>[]>()
  const seen = new Set<string>()
  for (const row of [...globalPage.rows, ...scoped.flatMap(({ rows }) => rows)]) {
    if (!runId(row.runId)) continue
    const member = localWorker(row, projectId)
    if (!member) {
      if (dispatchId(row.dispatchId)) workers.set(row.dispatchId, null)
      const rows = foreign.get(row.runId) ?? []
      rows.push(row)
      foreign.set(row.runId, rows)
      continue
    }
    const key = `${member.run}\u0000${member.dispatch}`
    if (seen.has(key)) {
      const earlier = workers.get(member.dispatch)?.member
      if (earlier && (earlier.workspace !== member.workspace || earlier.task !== member.task ||
          earlier.endpoint !== member.endpoint || earlier.terminal !== member.terminal)) workers.set(member.dispatch, null)
      continue
    }
    seen.add(key)
    const identified = !workers.has(member.dispatch) && member.task && matchesProjection(member, asRecord(row.projection))
    workers.set(member.dispatch, identified ? { member, row } : null)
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
  const runListKnown = Array.isArray(runPage?.runs) && !runPage.nextCursor
  const result: Orchestration = {
    state, members: [...grouped.values()].flat(), runs: [], runCount: ids.length, membersKnown: state === 'available' && runListKnown
  }
  const orderUnknown = ids.length > MAX_RUNS && ids.some((id) => timestamp(listed.get(id)?.created_at) === null)
  let incomplete = !runListKnown || orderUnknown
  result.runs = await Promise.all(ids.slice(0, MAX_RUNS).map(async (id): Promise<RunObservation> => {
    const members = grouped.get(id) ?? []
    const others = foreign.get(id) ?? []
    const [detail, gates, taskPage] = await Promise.all([
      cli({ kind: 'run', id }, signal).catch(() => null),
      cli({ kind: 'gates', id }, signal).catch(() => null),
      cli({ kind: 'tasks', id }, signal).catch(() => null)
    ])
    const found = asRecord(detail?.run)
    const detailKnown = found.id === id
    const metadata = detailKnown ? found : listed.get(id)
    const foreignHandles = new Set(others.flatMap((row) => workerHandles(row)))
    const foreignTasks = new Set(others.map((row) => row.taskId))
    const taskIds = new Set(members.map((member) => member.task))
    const taskRows = taskPage?.runId === id ? recordList(taskPage.tasks) : []
    const gateRows = gates?.runId === id ? recordList(gates.gates) : []
    const belongsToRun = (row: Record<string, unknown>) => row.run_id == null || row.run_id === id
    const taskWorkspaces = new Set<string>()
    const tasks = taskRows.filter((task) => {
      if (typeof task.id !== 'string' || foreignTasks.has(task.id) || !belongsToRun(task)) return false
      const workspaces = taskWorkspaceIds(task)
      return workspaces.length ? projectWorkspace(projectId, ...workspaces) !== null : taskIds.has(task.id)
    })
    const complete = globalPage.state === 'available' || completeRuns.has(id)
    const exclusive = complete && others.length === 0 && !taskRows.some((task) => {
      const workspaces = taskWorkspaceIds(task)
      return workspaces.length && !projectWorkspace(projectId, ...workspaces)
    })
    const byId = new Map<string, Record<string, unknown>[]>()
    for (const task of tasks) {
      const rows = byId.get(String(task.id)) ?? []
      rows.push(task)
      byId.set(String(task.id), rows)
    }
    for (const task of tasks) {
      const workspace = projectWorkspace(projectId, ...taskWorkspaceIds(task))
      if (workspace) taskWorkspaces.add(workspace)
    }
    const coordinator = exclusive ? idOrNull(metadata?.coordinator_handle) : null
    for (const member of members) {
      const rows = member.task ? byId.get(member.task) ?? [] : []
      const exact = rows.filter((row) => row.dispatch_id === member.dispatch)
      const task = exact.length === 1 ? exact[0] : rows.length === 1 && rows[0]?.dispatch_id == null ? rows[0] : undefined
      const listed = workers.get(member.dispatch)
      if (listed && task) {
        if (taskWorkspaceIds(task).some((id) => id !== member.workspace)) workers.set(member.dispatch, null)
        else listed.completedAt = timestamp(task.completed_at)
      }
      if (member.role === 'member') {
        member.role = coordinator && member.handles.includes(coordinator)
          ? 'main' : taskRole(task && taskTitle(task))
      }
    }
    const taskPaging = asRecord(taskPage?.page)
    const tasksKnown = taskPage?.runId === id && Array.isArray(taskPage.tasks) && taskRows.every(belongsToRun) &&
      !taskPage.nextCursor && !taskPaging.nextCursor && taskPage.hasMore !== true && taskPaging.hasMore !== true &&
      !(Number(taskPage.total ?? taskPaging.total) > taskRows.length)
    const gateInputsKnown = tasksKnown && gates?.runId === id && Array.isArray(gates.gates) && gateRows.every(belongsToRun)
    if (!detailKnown || !gateInputsKnown) incomplete = true
    const waitingGate1: RunObservation['waitingGate1'] = []
    for (const gate of gateRows) {
      const question = typeof gate.question === 'string' ? gate.question.trim() : ''
      const task = tasks.find(({ id }) => id === gate.task_id)
      if (!['pending', 'open'].includes(String(gate.status)) || typeof gate.task_id !== 'string' || !task ||
          !belongsToRun(gate) ||
          !/^(?:\[L3\]\s*)?Gate\s*1\b/i.test(question)) continue
      const workspaces = new Set(members.filter((row) => row.task === gate.task_id).map((row) => row.workspace))
      const taskWorkspace = projectWorkspace(projectId, ...taskWorkspaceIds(task))
      if (taskWorkspace) workspaces.add(taskWorkspace)
      if (workspaces.size === 1) for (const workspace of workspaces) {
        waitingGate1.push({ workspace, task: gate.task_id, explicitL3: /\bL3\b/i.test(question), question })
      }
    }
    return {
      id, members, exclusive, tasks, taskWorkspaces, waitingGate1, detailKnown, tasksKnown: complete && tasksKnown, gatesKnown: complete && gateInputsKnown,
      at: timestamp(metadata?.created_at),
      goal: exclusive ? metadata?.objective : null,
      coordinator, foreignHandles
    }
  }))
  bindTerminalHistory(workers, new Set([...foreign.values()].flat().flatMap((row) => {
    const prior = asRecord(row.resource).priorOwnerDispatchIds
    return workerHandles(row).concat(Array.isArray(prior) ? prior : [])
  })))
  result.runs.sort((a, b) => newestFirst(a.at, b.at))
  if (incomplete && result.state === 'available') result.state = 'partial'
  return result
}

const MAX_WORKER_DETAILS = 8

function matchesProjection(member: MemberObservation, projection: Record<string, unknown>) {
  return projection.dispatchId === member.dispatch && projection.runId === member.run && projection.taskId === member.task &&
    asRecord(projection.host).id === 'local' && asRecord(projection.workspace).id === member.workspace
}

type ListedWorker = { member: MemberObservation; row: Record<string, unknown>; completedAt?: number | null }

function bindTerminalHistory(workers: Map<string, ListedWorker | null>, disputed: Set<string>) {
  const claims = new Set<string>()
  for (const listed of workers.values()) {
    if (!listed) continue
    const prior = asRecord(listed.row.resource).priorOwnerDispatchIds
    for (const id of [listed.member.terminal, listed.member.endpoint, ...(Array.isArray(prior) ? prior : [])]) {
      if (!id) continue
      if (claims.has(id)) disputed.add(id)
      claims.add(id)
    }
  }
  for (const listed of workers.values()) {
    if (!listed) continue
    const { member, row } = listed
    const { owner, workspace, terminal, endpoint } = member
    const resource = asRecord(row.resource)
    const prior = resource.priorOwnerDispatchIds
    if (!Array.isArray(prior) || !prior.length || prior.some((id) => !dispatchId(id) || disputed.has(id)) || prior.includes(owner) ||
        (resource.originDispatchId != null && resource.originDispatchId !== prior[0]) ||
        !dispatchId(owner) || owner !== member.dispatch || member.transferred || resource.worktreeId !== workspace ||
        !terminal || terminal !== row.agentTerminalHandle || terminal !== resource.terminalHandle ||
        !endpoint || member.handles.some((handle) => disputed.has(handle))) continue
    const times = [...prior, owner].flatMap((id) => workers.get(id)?.completedAt ?? [])
    if (times.some((time, i) => i > 0 && time < times[i - 1])) continue
    const history = { terminal, endpoint, owner, prior }
    let next = member
    member.history = history
    for (let i = prior.length - 1; i >= 0; i--) {
      const previous = workers.get(prior[i])
      if (!previous) break
      const { member: old, row } = previous
      const stage = asRecord(asRecord(row.projection).stage)
      if (!old.transferred || !old.settled || old.workspace !== workspace || old.terminal || old.endpoint || old.owner ||
          (row.dispatchStatus !== 'completed' && row.dispatchStatus !== 'failed') ||
          (stage.dispatch != null && stage.dispatch !== row.dispatchStatus) ||
          (stage.worker != null && stage.worker !== 'succeeded' && stage.worker !== 'failed')) break
      old.history = { ...history, next }
      next = old
    }
  }
}

export function workerDetailTargets(runs: readonly RunObservation[]): MemberObservation[] {
  const queues = runs.map((run) => run.members.filter((member) => dispatchId(member.dispatch) && member.task &&
    (!member.owner || member.owner === member.dispatch || (member.settled && member.transferred)) &&
    !run.foreignHandles.has(`dispatch:${member.dispatch}`))
    .sort((a, b) => newestFirst(a.dispatchedAt ?? a.observedAt ?? a.since, b.dispatchedAt ?? b.observedAt ?? b.since)))
  const targets: MemberObservation[] = []
  // Take one current member per run before taking a second, and read settled members with the remaining budget.
  for (const settled of [false, true]) {
    const priority = queues.map((members) => members.filter((member) => member.settled === settled))
    for (let i = 0; targets.length < MAX_WORKER_DETAILS && priority.some((members) => i < members.length); i++) {
      for (const members of priority) {
        if (members[i]) targets.push(members[i])
        if (targets.length === MAX_WORKER_DETAILS) return targets
      }
    }
  }
  return targets
}

export async function readWorkerEvidence(cli: ReadCli, members: readonly MemberObservation[], signal: AbortSignal): Promise<WorkerEvidence> {
  const details = new Map<MemberObservation, WorkerDetail | null>()
  await Promise.all(members.slice(0, MAX_WORKER_DETAILS).map(async (member) => {
    const result = await cli({ kind: 'worker', dispatch: member.dispatch }, signal).catch(() => null)
    if (result) details.set(member, workerDetail(member, result))
  }))
  return details
}

function workerDetail(member: MemberObservation, result: Record<string, unknown>): WorkerDetail | null {
  const dispatch = asRecord(result.dispatch)
  const projection = asRecord(result.projection)
  const worker = asRecord(result.worker)
  const resource = asRecord(result.terminalResource)
  const { history } = member
  const { terminal, endpoint } = history ?? member
  if (!matchesProjection(member, projection) || dispatch.id !== member.dispatch || dispatch.runId !== member.run ||
      dispatch.taskId !== member.task || (dispatch.task_id != null && dispatch.task_id !== member.task) ||
      worker.dispatchId !== member.dispatch || worker.worktreeId !== member.workspace ||
      (endpoint && resource.endpointIncarnation !== endpoint) || (terminal && worker.agentTerminalHandle !== terminal) ||
      (asRecord(projection.resource).state === 'transferred') !== Boolean(member.transferred)) return null
  if (history) {
    const prior = resource.priorOwnerDispatchIds
    if (resource.ownerDispatchId !== history.owner || resource.terminalHandle !== terminal || resource.worktreeId !== member.workspace ||
        !Array.isArray(prior) || prior.length !== history.prior.length || prior.some((id, i) => id !== history.prior[i]) ||
        dispatch.assigneeHandle !== terminal || dispatch.processIncarnation !== endpoint) return null
  } else if ((resource.worktreeId != null && resource.worktreeId !== member.workspace) ||
      (resource.ownerDispatchId != null && resource.ownerDispatchId !== member.dispatch)) return null
  const settings = launchEvidence(worker.startOptions)
  const startedAt = timestamp(dispatch.dispatchedAt)
  const completedAt = timestamp(dispatch.completedAt)
  if (!member.transferred) return { settings,
    ...(startedAt !== null && { startedAt }),
    ...(completedAt !== null && (startedAt === null || completedAt >= startedAt) && { completedAt })
  }
  if (!history?.next || result.handedOnTo !== history.next.dispatch || worker.stage !== 'settled' ||
      (dispatch.status !== 'completed' && dispatch.status !== 'failed') ||
      startedAt === null || completedAt === null || completedAt < startedAt) return null
  return { settings, startedAt, completedAt }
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

type WatchPrInbox = { handoffs: readonly WatchPrHandoff[]; capped: boolean }

function matchesHandoffHead(handoff: WatchPrHandoff, head: string) {
  const shas = [handoff.subject, handoff.body].flatMap((value) => typeof value === 'string' ? [
    ...value.matchAll(/(?:\bHEAD|提交)\s*[:：=]?\s*`?\b([0-9a-f]{7,40})\b/gi),
    ...value.matchAll(/\b([0-9a-f]{40})\b/gi)
  ].map((match) => match[1].toLowerCase()) : [])
  return head.length === 40 && shas.length > 0 && shas.every((sha) => head.startsWith(sha))
}

export function watchPrReadiness(
  receipt: Record<string, unknown> | null, comment: unknown, linked: number, repo: string | null, head: string,
  inboxes?: readonly (WatchPrInbox | undefined)[]
): NonNullable<Slice['ci']> & { mergeRestriction: string | null; needsHandoff?: true } {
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
  if (closed) {
    const reason = typeof row.reason === 'string' ? row.reason.toLowerCase() : null
    const prState = typeof row.pr_state === 'string' ? row.pr_state.toLowerCase() : null
    const merged = valid && repo !== null && (status === 'already_settled' || status === 'closed') &&
      reason !== 'pr_closed' && prState !== 'closed' && (prState === 'merged' || reason === 'pr_merged')
    const checked = row.checked_at
    const preciseTime = typeof checked === 'number' ? Number.isSafeInteger(checked) && checked > 0
      : typeof checked === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(checked)
    const observedAt = merged && current && gitHash(head) && preciseTime ? timestamp(checked) : null
    return { ...waiting, status: 'closed', ...(merged && {
      merged: true, at: observedAt !== null && observedAt <= Date.now() ? observedAt : null
    }) }
  }
  const commentReady = readyPr(comment, linked, repo)
  if (valid && repo !== null && commentReady && (status === 'armed' || (status === 'cancelled' && armedAt !== null))) {
    if (head_sha != null) return { ...waiting, status: current ? 'ready' : 'unconfirmed' }
    const pending = { ...waiting, status: 'unconfirmed', needsHandoff: true } as const
    if (!inboxes) return pending
    const earliest = armedAt === null ? 0 : Math.floor(armedAt / 1000) * 1000
    const handoffs: WatchPrHandoff[] = []
    for (const inbox of inboxes) {
      if (!inbox) return pending
      const matches = inbox.handoffs.filter((mail) => mail.repo === repo && mail.number === linked &&
        mail.at >= earliest && ['ready', 'ci-blocked', 'watch-timeout'].includes(mail.tag))
      if (inbox.capped && !matches.length) return pending
      handoffs.push(...matches)
    }
    const latest = handoffs.sort((a, b) => b.at - a.at || b.sequence - a.sequence)[0]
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
