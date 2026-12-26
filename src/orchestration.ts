import { dispatchId, gitHash, limitCli, listIsIncomplete, readCursor, runId } from './local.ts'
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
  activityUnverified?: true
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

export type WorkerDetail = {
  settings: ModelEvidence; startedAt?: number; completedAt?: number; creatorDispatch?: string; followUpOf?: string | null; reportOwner?: true
}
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
  rawTaskCount?: number
  members: MemberObservation[]
  taskWorkspaces: Set<string>
  waitingGate1: { workspace: string; task: string; gate?: string; explicitL3: boolean; question?: string }[]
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
  recentRuns?: number
  gateScope?: {
    checked: ReadonlySet<string>; complete: boolean
    pending: ReadonlyMap<string, RunObservation['waitingGate1']>
  }
  history?: HistoryScan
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

const RECENT_RUNS = 16
const OLD_RUNS_PER_READ = 4
const HISTORY_FRESHNESS = 120_000
const MAX_SCAN_ROWS = 8_000
const MAX_TASK_ROWS = 384
const newestFirst = (a: number | null, b: number | null) => (b ?? -1) - (a ?? -1)
type Row = Record<string, unknown>
type Page = { rows: Row[]; cursor: unknown; more: boolean; total: unknown; unverified: boolean }
type PageScan = {
  rows: Map<string, Row>; cursor: string; seen: Set<string>; unverified: boolean; total: unknown
}
type Pages = { rows: Row[]; state: Orchestration['state']; resume?: PageScan; resumed?: true }
type HistoryCheck = {
  at: number; fingerprint: string; known: boolean; pending: boolean
  gates: RunObservation['waitingGate1']; owner?: 'project' | 'outside'
}
type HistoryScan = {
  projectId: string; workers?: PageScan; runs?: PageScan; scoped: Map<string, PageScan>; checks: Map<string, HistoryCheck>
  scopedChecks: Map<string, { at: number; page: Pages }>
}

function listPage(raw: Row, rows: Row[], nested: boolean, unverified: boolean): Page {
  const page = nested ? asRecord(raw.page) : raw
  return {
    rows, cursor: page.nextCursor, total: page.total,
    more: page.hasMore === true || raw.hasMore === true || page.truncated === true || raw.truncated === true, unverified
  }
}

function workerScope(row: Row) {
  const projection = asRecord(row.projection)
  return [row.runId, row.dispatchId, row.taskId, asRecord(row.resource).worktreeId,
    asRecord(projection.workspace).id, asRecord(projection.host).id]
}

function workerIdentity(row: Row) {
  const resource = asRecord(row.resource)
  return JSON.stringify([...workerScope(row), resource.endpointIncarnation, resource.terminalHandle, row.agentTerminalHandle])
}

async function readPages(read: (cursor?: string) => Promise<Page | null>, rowKey: (row: Row) => string,
  budget: number, prior?: PageScan): Promise<Pages> {
  const rows = new Map(prior?.rows)
  const seen = new Set(prior?.seen)
  let unverified = prior?.unverified ?? false
  let total = prior?.total
  let cursor = prior?.cursor
  for (let count = 0; count < budget; count++) {
    const page = await read(cursor)
    if (!page) {
      if (prior && count === 0) return readPages(read, rowKey, budget - 1)
      return { rows: [...rows.values()], state: rows.size ? 'partial' : 'unknown' }
    }
    if (cursor) seen.add(cursor)
    const size = rows.size
    for (const row of page.rows) rows.set(rowKey(row), row)
    unverified ||= page.unverified || (total != null && page.total != null && page.total !== total) ||
      (size === rows.size && (page.rows.length > 0 || Boolean(page.cursor)))
    total ??= page.total
    if (!page.cursor) {
      const complete = !unverified && !page.more && (total == null || total === rows.size)
      return { rows: [...rows.values()], state: complete ? 'available' : 'partial', ...(prior && { resumed: true as const }) }
    }
    if (!readCursor(page.cursor) || seen.has(page.cursor) || rows.size >= MAX_SCAN_ROWS || seen.size >= 80) {
      cursor = undefined
      break
    }
    cursor = page.cursor
  }
  return { rows: [...rows.values()], state: 'partial',
    ...(cursor && !seen.has(cursor) && { resume: { rows, cursor, seen, unverified, total } }) }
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
  if (!id || asRecord(projection.host).id !== 'local' || !runId(row.runId) || typeof row.dispatchId !== 'string' ||
      ['runId', 'dispatchId', 'taskId'].some((key) => projection[key] != null && projection[key] !== row[key])) return null
  const handles = workerHandles(row)
  const stages = [row.dispatchStatus, stage.worker, stage.dispatch]
  const settled = stages.some((value) => typeof value === 'string' &&
    ['complete', 'completed', 'succeeded', 'failed', 'cancelled', 'stopped', 'released', 'abandoned'].includes(value))
  const activity = agentState(stage.activity)
  const state = settled ? 'done' : activity === 'unknown' ? startingState(...stages) : activity
  const liveness = asRecord(projection.liveness)
  const offline = [liveness.verdict, liveness.state, liveness.status].some((value) =>
    value === 'offline' || value === 'exited' || value === 'absent')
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
    state, ...(state === 'working' && activity !== 'working' && { activityUnverified: true as const }),
    since: null,
    observedAt: timestamp(liveness.observedAt),
    ...(dispatchedAt !== null && { dispatchedAt }),
    ...(offline && !settled && { offline: true as const }),
    ...(settled && (failed || succeeded) && { outcome: failed ? 'failed' as const : 'succeeded' as const })
  }
}

function isActive(member: MemberObservation) {
  return !member.offline && (member.state === 'working' || member.state === 'waiting' || member.state === 'blocked')
}

export function taskWorkspaceIds(task: Record<string, unknown>): unknown[] {
  return [task.worktreeId, task.workspaceId, asRecord(task.workspace).id, asRecord(task.resource).worktreeId]
    .filter((value) => value != null)
}

export function taskTitle(task: Record<string, unknown>) {
  return task.task_title ?? task.title ?? task.display_name
}

export async function readOrchestration(
  source: ReadCli, projectId: string, signal: AbortSignal,
  dispatches?: ReadonlyMap<string, readonly DispatchIdentity[]>,
  options?: { history?: HistoryScan; selected?: string | null }
): Promise<Orchestration> {
  const cli = limitCli(source)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(7_000)])
  const read = (query: Parameters<ReadCli>[0]) => cli(query, deadline).catch(() => null)
  const prior = options?.history?.projectId === projectId ? options.history : undefined
  let bound = false
  const workersFor = (id?: string) => readPages(async (cursor) => {
    const raw = await read({ kind: 'workers', ...(id && { id }), ...(cursor && { cursor }) })
    const scope = asRecord(raw?.scope)
    if (!id && !cursor && scope.source === 'bound') bound = true
    if (!raw || !Array.isArray(raw.workers) ||
        (id ? scope.source !== 'flag' || scope.run !== id : scope.source !== 'all' || scope.run != null)) return null
    const rows = recordList(raw.workers).filter((row) => runId(row.runId) && typeof row.dispatchId === 'string')
    if (id && rows.some((row) => row.runId !== id)) return null
    return listPage(raw, rows, true, rows.length !== raw.workers.length)
  }, workerIdentity, id ? 3 : 8, id ? prior?.scoped.get(id) : prior?.workers)
  const [globalPage, runPage] = await Promise.all([
    workersFor(),
    readPages(async (cursor) => {
      const raw = await read({ kind: 'runs', ...(cursor && { cursor }) })
      if (!raw || !Array.isArray(raw.runs)) return null
      const rows = recordList(raw.runs).filter((row) => runId(row.id))
      return listPage(raw, rows, false, rows.length !== raw.runs.length)
    }, (row) => String(row.id), 4, prior?.runs)
  ])
  const listed = new Map(runPage.rows.map((row) => [String(row.id), row]))
  const runListKnown = runPage.state === 'available'
  const ordered = (ids: string[]) => ids.sort((a, b) => newestFirst(
    timestamp(listed.get(a)?.created_at), timestamp(listed.get(b)?.created_at)
  ))
  const admitted = new Set<string>()
  for (const contexts of dispatches?.values() ?? []) {
    for (const context of contexts) if (runId(context.run)) admitted.add(context.run)
  }
  const discovered = new Set<string>()
  const activeSources = new Set<string>()
  for (const row of globalPage.rows) {
    const member = localWorker(row, projectId)
    if (!member) continue
    discovered.add(member.run)
    if (isActive(member)) activeSources.add(member.run)
  }
  const singlePassGlobalInventory = globalPage.state === 'available' && !globalPage.resumed
  const earlierPending = [...prior?.checks ?? []].flatMap(([id, check]) => check.pending ? [id] : [])
  const preferences = [...new Set([...earlierPending, ...(options?.selected ? [options.selected] : [])])]
    .filter((id) => !runListKnown || listed.has(id) || discovered.has(id) || admitted.has(id))
  const scopeIds = ordered([...new Set([...(bound ? listed.keys() : discovered), ...admitted, ...preferences])])
  const priority = (id: string) => Number(id === options?.selected) * 8 +
    Number(prior?.checks.get(id)?.pending === true) * 4 + Number(activeSources.has(id)) * 2 + Number(admitted.has(id))
  const now = Date.now()
  const scopedChecks = new Map(bound ? [...prior?.scopedChecks ?? []].filter(([id, { at }]) =>
    scopeIds.includes(id) && now - at < HISTORY_FRESHNESS) : [])
  const toProbe = scopeIds.sort((a, b) => priority(b) - priority(a) ||
    (scopedChecks.get(a)?.at ?? -1) - (scopedChecks.get(b)?.at ?? -1))
  const probe = toProbe.slice(0, RECENT_RUNS)
  if (!bound && !singlePassGlobalInventory) {
    const recentIds = new Set(ordered([...discovered]).slice(0, RECENT_RUNS))
    const oldest = toProbe.filter((id) => !recentIds.has(id) && !probe.includes(id))
      .sort((a, b) => (prior?.checks.get(a)?.at ?? -1) - (prior?.checks.get(b)?.at ?? -1))
    probe.push(...oldest.slice(0, OLD_RUNS_PER_READ))
  }
  const scoped = !singlePassGlobalInventory
    ? await Promise.all(probe.map(async (id) => ({ id, ...await workersFor(id) })))
    : []
  if (bound) {
    for (const { id, ...page } of scoped) scopedChecks.set(id, { at: now, page })
  }
  const scopedPages = bound ? [...scopedChecks].map(([id, { page }]) => ({ id, ...page })) : scoped
  const completeRuns = new Set(scoped.filter(({ state, resumed }) => state === 'available' && !resumed).map(({ id }) => id))
  const membershipComplete = bound ? scopedPages.length === scopeIds.length &&
    scopedPages.every(({ state, resumed }) => state === 'available' && !resumed) : singlePassGlobalInventory
  const state = bound ? (membershipComplete ? 'available' : 'partial')
    : globalPage.state === 'unknown' && completeRuns.size ? 'partial' : globalPage.state
  const history: HistoryScan = {
    projectId, workers: globalPage.resume, runs: runPage.resume,
    scoped: new Map(scopedPages.flatMap(({ id, resume }) => resume ? [[id, resume] as const] : [])),
    checks: new Map(), scopedChecks
  }
  const workers = new Map<string, ListedWorker | null>()
  const grouped = new Map<string, MemberObservation[]>()
  const foreign = new Map<string, Record<string, unknown>[]>()
  const seen = new Set<string>()
  const workerRows = [...globalPage.rows.filter((row) => !completeRuns.has(String(row.runId))),
    ...scopedPages.flatMap(({ rows }) => rows)]
  const claims = new Map<string, Set<string>>()
  const addresses = new Map<string, Set<string>>()
  const claimsKey = (row: Row) => JSON.stringify([row.runId, row.dispatchId])
  for (const row of workerRows) {
    const key = claimsKey(row)
    const identities = claims.get(key) ?? new Set<string>()
    identities.add(JSON.stringify(workerScope(row)))
    claims.set(key, identities)
    const locations = addresses.get(key) ?? new Set<string>()
    locations.add(JSON.stringify(workerScope(row).slice(3)))
    addresses.set(key, locations)
  }
  const disputes = new Set<string>()
  for (const row of workerRows) {
    if (!runId(row.runId)) continue
    const disputed = claims.get(claimsKey(row))!.size > 1
    if (disputed) disputes.add(row.runId)
    const member = addresses.get(claimsKey(row))!.size > 1 ? null : localWorker(row, projectId)
    if (member && disputed) {
      member.task = null
      const rows = foreign.get(row.runId) ?? []
      rows.push(row)
      foreign.set(row.runId, rows)
    }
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
    if (!disputed) member.task ??= match?.task ?? null
    if (match?.run === member.run && match.task && match.task === member.task) {
      const requested = modelSettings(match)
      if (requested) member.modelEvidence.requested = requested
    }
    const members = grouped.get(member.run) ?? []
    members.push(member)
    grouped.set(member.run, members)
  }
  const memberKnown = (id: string) => !disputes.has(id) && (singlePassGlobalInventory || completeRuns.has(id))
  const fingerprintOf = (id: string) => JSON.stringify([listed.get(id)?.updated_at, memberKnown(id),
    (grouped.get(id) ?? []).map(({ workspace, dispatch, task, state }) => [workspace, dispatch, task, state]).sort(),
    (foreign.get(id) ?? []).map(workerIdentity).sort()])
  const previouslyIdentified = (id: string) => {
    const previous = prior?.checks.get(id)
    return previous?.owner === 'project' && now - previous.at < HISTORY_FRESHNESS &&
      previous.fingerprint === fingerprintOf(id)
  }
  const ids = ordered([...new Set([...listed.keys(), ...grouped.keys(), ...admitted])].filter((id) =>
    grouped.has(id) || admitted.has(id) || (listed.has(id) && previouslyIdentified(id))))
  const inventoriesKnown = membershipComplete && runListKnown && !disputes.size
  const result: Orchestration = {
    state, members: [...grouped.values()].flat(), runs: [], runCount: ids.length,
    history, recentRuns: Math.min(ids.length, RECENT_RUNS)
  }
  const recent = new Set(ids.slice(0, RECENT_RUNS))
  const orderUnknown = ids.length > RECENT_RUNS && ids.some((id) => timestamp(listed.get(id)?.created_at) === null)
  let incomplete = !runListKnown || orderUnknown || disputes.size > 0
  const checked = new Set<string>()
  const fingerprints = new Map<string, string>()
  const identified = new Set(ids)
  const candidates = [...new Set([...ids, ...[...listed.keys()].filter((id) => !foreign.has(id)), ...preferences])]
  const active = (id: string) => grouped.get(id)?.some(isActive)
  const pending = (id: string) => prior?.checks.get(id)?.pending === true
  const pendingGates = new Map<string, RunObservation['waitingGate1']>()
  for (const id of candidates) {
    const fingerprint = fingerprintOf(id)
    fingerprints.set(id, fingerprint)
    const previous = prior?.checks.get(id)
    if (previous?.fingerprint === fingerprint) history.checks.set(id, previous)
    else if (previous?.pending) history.checks.set(id, {
      at: previous.at, fingerprint, pending: true, known: false, gates: []
    })
  }
  const ageOrder = (a: string, b: string) =>
    (history.checks.get(a)?.at ?? -1) - (history.checks.get(b)?.at ?? -1) ||
    newestFirst(timestamp(listed.get(b)?.created_at), timestamp(listed.get(a)?.created_at))
  const old = candidates.filter((id) => !recent.has(id)).sort(ageOrder)
  const rank = (id: string) => Number(id === options?.selected) * 4 + Number(pending(id)) * 2 + Number(active(id))
  const prioritized = old.filter((id) => rank(id) > 0).sort((a, b) => rank(b) - rank(a))
  const oldRead = new Set(prioritized.slice(0, OLD_RUNS_PER_READ - 1))
  for (const id of old) {
    if (oldRead.size === OLD_RUNS_PER_READ) break
    oldRead.add(id)
  }
  const observations = await Promise.all([...recent, ...oldRead].map(async (id): Promise<RunObservation | null> => {
    const members = grouped.get(id) ?? []
    const others = foreign.get(id) ?? []
    const complete = memberKnown(id)
    const gatePage = read({ kind: 'gates', id })
    const expanded = recent.has(id) || id === options?.selected || active(id)
    const details = () => Promise.all([read({ kind: 'run', id }), read({ kind: 'tasks', id })])
    const [gates, parallelDetail] = await Promise.all([gatePage, expanded ? details() : null])
    const belongsToRun = (row: Row) => [row.run_id, row.runId].every((value) => value == null || value === id)
    const gateRows = gates?.runId === id ? recordList(gates.gates) : []
    const gatePageKnown = gates?.runId === id && Array.isArray(gates.gates) &&
      gateRows.every((gate) => belongsToRun(gate) && typeof gate.status === 'string' &&
        (!['pending', 'open'].includes(gate.status) || typeof gate.question === 'string')) &&
      !listIsIncomplete(gates, gateRows.length)
    const gateKey = (gate: Row) => typeof gate.id === 'string' ? gate.id : JSON.stringify([gate.task_id, gate.question])
    const gateClaims = new Map<string, string>()
    const gateConflicts = new Set<string>()
    for (const gate of gateRows) {
      const key = gateKey(gate)
      const claim = JSON.stringify([gate.run_id ?? id, gate.task_id, gate.question, gate.status])
      const previous = gateClaims.get(key)
      if (previous && previous !== claim) gateConflicts.add(key)
      gateClaims.set(key, claim)
    }
    const pendingRows = gateRows.filter((gate) => belongsToRun(gate) &&
      ['pending', 'open'].includes(String(gate.status)) && typeof gate.question === 'string' &&
      /^(?:\[L3\]\s*)?Gate\s*1\b/i.test(gate.question.trim()))
    const needsOwnership = !members.length && !admitted.has(id)
    const remember = (known: boolean, gates: RunObservation['waitingGate1'] = [], possible = false,
      owner?: HistoryCheck['owner']) => {
      if (known) checked.add(id)
      if (gates.length) pendingGates.set(id, gates)
      history.checks.set(id, {
        at: now, fingerprint: fingerprints.get(id)!, known, gates: known ? gates : [], owner,
        pending: gates.length > 0 || !known && (possible || pending(id))
      })
    }
    if (!expanded && !pendingRows.length && !needsOwnership) {
      remember(complete && gatePageKnown && !gateConflicts.size)
      return null
    }
    const [detail, taskPage] = parallelDetail ?? (pendingRows.length ? await details() : [null, await read({ kind: 'tasks', id })])
    const found = asRecord(detail?.run)
    const detailKnown = found.id === id
    const metadata = detailKnown ? found : listed.get(id)
    const foreignHandles = new Set(others.flatMap((row) => workerHandles(row)))
    const foreignTasks = new Set(others.map((row) => row.taskId))
    const taskIds = new Set(members.map((member) => member.task))
    const taskRows = taskPage?.runId === id ? recordList(taskPage.tasks) : []
    const taskWorkspaces = new Set<string>()
    const tasks = taskRows.filter((task) => {
      if (typeof task.id !== 'string' || foreignTasks.has(task.id) || !belongsToRun(task)) return false
      const workspaces = taskWorkspaceIds(task)
      return workspaces.length ? projectWorkspace(projectId, ...workspaces) !== null : taskIds.has(task.id) ||
        [...(dispatches?.values() ?? [])].some((contexts) => contexts.some((context) => context.run === id && context.task === task.id))
    })
    const tasksKnown = taskPage?.runId === id && Array.isArray(taskPage.tasks) && taskPage.tasks.length === taskRows.length &&
      taskRows.every((task) => belongsToRun(task) && typeof task.id === 'string') && !listIsIncomplete(taskPage, taskRows.length)
    const exclusive = complete && others.length === 0 &&
      (members.length > 0 || tasksKnown && taskRows.length === tasks.length) && !taskRows.some((task) => {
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
    if (expanded && (!detailKnown || !tasksKnown || !gatePageKnown)) incomplete = true
    const waitingGate1: RunObservation['waitingGate1'] = []
    let unresolvedOwner = gateConflicts.size > 0
    const seenGates = new Set<string>()
    for (const gate of pendingRows) {
      const key = gateKey(gate)
      if (gateConflicts.has(key) || seenGates.has(key)) continue
      seenGates.add(key)
      const question = String(gate.question).trim()
      const task = typeof gate.task_id === 'string' ? gate.task_id : null
      const matching = task ? byId.get(task) : undefined
      const taskClaims = task ? taskRows.filter((row) => row.id === task) : []
      const foreignClaim = taskClaims.some((row) => {
        const workspaces = taskWorkspaceIds(row)
        return !belongsToRun(row) || workspaces.length > 0 && !projectWorkspace(projectId, ...workspaces)
      })
      if (!task || !matching?.length || foreignClaim || (disputes.has(id) && foreignTasks.has(task))) {
        const localClaim = !!task && (taskIds.has(task) || !!matching?.length)
        if (localClaim || !task || !foreignTasks.has(task) && !foreignClaim) unresolvedOwner = true
        continue
      }
      const workspaces = new Set<string>()
      for (const row of matching) {
        const workspace = projectWorkspace(projectId, ...taskWorkspaceIds(row))
        if (workspace) workspaces.add(workspace)
      }
      for (const [workspace, contexts] of dispatches ?? []) {
        if (contexts.some((context) => context.run === id && context.task === task)) workspaces.add(workspace)
      }
      if (!complete && !workspaces.size) {
        unresolvedOwner = true
        continue
      }
      for (const member of members) if (member.task === task) workspaces.add(member.workspace)
      if (workspaces.size !== 1) {
        unresolvedOwner = true
        continue
      }
      waitingGate1.push({ workspace: [...workspaces][0], task, explicitL3: /\bL3\b/i.test(question), question,
        ...(typeof gate.id === 'string' && { gate: gate.id }) })
    }
    const gatesKnown = complete && gatePageKnown && tasksKnown && !unresolvedOwner
    const owner = !needsOwnership ? undefined : taskWorkspaces.size ? 'project'
      : complete && tasksKnown && taskRows.length > 0 && taskRows.every((row) => {
        const workspaces = taskWorkspaceIds(row)
        return workspaces.length > 0 && workspaces.every((value) =>
          typeof value === 'string' && value.includes('::') && !value.startsWith(`${projectId}::`))
      }) ? 'outside' : undefined
    remember(gatesKnown, waitingGate1, unresolvedOwner, owner)
    if (needsOwnership && owner !== 'project') return null
    if (!expanded && !waitingGate1.length) return null
    const gateTaskIds = new Set(waitingGate1.map(({ task }) => task))
    const visibleTasks = tasks.length > MAX_TASK_ROWS
      ? [...tasks.filter((task) => gateTaskIds.has(String(task.id))), ...tasks.filter((task) => !gateTaskIds.has(String(task.id)))]
        .slice(0, MAX_TASK_ROWS) : tasks
    return {
      id, members, exclusive, tasks: visibleTasks, rawTaskCount: tasks.length, taskWorkspaces, waitingGate1, detailKnown,
      tasksKnown: complete && tasksKnown && visibleTasks.length === tasks.length, gatesKnown,
      at: timestamp(metadata?.created_at),
      goal: exclusive ? metadata?.objective : null,
      coordinator, foreignHandles
    }
  }))
  result.runs = observations.flatMap((run) => run ?? [])
  for (const { id } of result.runs) identified.add(id)
  for (const id of candidates) {
    if (history.checks.get(id)?.owner === 'project') identified.add(id)
  }
  result.runCount = identified.size
  for (const id of old) {
    const previous = history.checks.get(id)
    if (!oldRead.has(id) && previous?.known && now - previous.at < HISTORY_FRESHNESS && memberKnown(id)) {
      checked.add(id)
      if (previous.gates.length) pendingGates.set(id, previous.gates)
    }
  }
  result.gateScope = {
    checked: new Set([...checked].filter((id) => identified.has(id))),
    complete: inventoriesKnown && candidates.every((id) => checked.has(id)), pending: pendingGates
  }
  result.membersKnown = inventoriesKnown && candidates.every((id) => {
    const check = history.checks.get(id)
    return identified.has(id) || check?.owner === 'outside' && now - check.at < HISTORY_FRESHNESS
  })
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

export function workerDetailTargets(runs: readonly RunObservation[], priorityRuns: ReadonlySet<RunObservation> = new Set(runs)): MemberObservation[] {
  const queues = runs.map((run) => run.members.filter((member) => dispatchId(member.dispatch) && member.task &&
    (!member.owner || member.owner === member.dispatch || (member.settled && member.transferred)) &&
    !run.foreignHandles.has(`dispatch:${member.dispatch}`))
    .sort((a, b) => newestFirst(a.dispatchedAt ?? a.observedAt ?? a.since, b.dispatchedAt ?? b.observedAt ?? b.since)))
  const targets: MemberObservation[] = []
  const retained = new Set<MemberObservation>()
  const reused = queues.flatMap((members, index) => {
    if (!priorityRuns.has(runs[index]!)) return []
    const counts = new Map<string, number>()
    const terminal = (member: MemberObservation) => member.terminal && JSON.stringify([member.workspace, member.terminal])
    for (const member of members) {
      const id = terminal(member)
      if (id && !member.transferred && !member.history) counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return members.filter((member) => member.settled && (counts.get(terminal(member) ?? '') ?? 0) > 1)
  })
  // Take one current member per run before taking a second, and read settled members with the remaining budget.
  for (const settled of [false, true]) {
    if (settled) {
      for (const member of reused.slice(0, MAX_WORKER_DETAILS - targets.length)) {
        targets.push(member)
        retained.add(member)
      }
    }
    const priority = queues.map((members) => members.filter((member) => member.settled === settled))
    for (let i = 0; targets.length < MAX_WORKER_DETAILS && priority.some((members) => i < members.length); i++) {
      for (const members of priority) {
        if (members[i] && !retained.has(members[i]!)) targets.push(members[i]!)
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
  const creator = dispatchId(dispatch.creatorDispatchId) ? { creatorDispatch: dispatch.creatorDispatchId } : {}
  if (!member.transferred) return { settings,
    ...creator,
    ...(dispatch.followUpOf != null && { followUpOf: dispatchId(dispatch.followUpOf) ? dispatch.followUpOf : null }),
    ...(member.owner === member.dispatch && resource.ownerDispatchId === member.dispatch &&
      resource.worktreeId === member.workspace && terminal && resource.terminalHandle === terminal &&
      dispatch.assigneeHandle === terminal && endpoint && dispatch.processIncarnation === endpoint &&
      worker.stage === 'settled' && (dispatch.status === 'completed' || dispatch.status === 'failed') &&
      { reportOwner: true as const }),
    ...(startedAt !== null && { startedAt }),
    ...(completedAt !== null && (startedAt === null || completedAt >= startedAt) && { completedAt })
  }
  if (!history?.next || result.handedOnTo !== history.next.dispatch || worker.stage !== 'settled' ||
      (dispatch.status !== 'completed' && dispatch.status !== 'failed') ||
      startedAt === null || completedAt === null || completedAt < startedAt) return null
  return { settings, ...creator, startedAt, completedAt }
}

export function parsePrRef(value: unknown) {
  if (typeof value !== 'string') return null
  const ref = /^(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?|([\w.-]+\/[\w.-]+)#([1-9]\d*))$/i.exec(value.trim())
  if (!ref) return null
  const number = Number(ref[2] ?? ref[4])
  return Number.isSafeInteger(number) ? { repo: (ref[1] ?? ref[3]).toLowerCase(), number } : null
}

export function githubRepository(projectId: string, config: string, originOnly = false): string | null {
  const project = /^github:([\w.-]+\/[\w.-]+)$/i.exec(projectId)
  if (project && !originOnly) return project[1].toLowerCase()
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
  const repositories = remotes.get('origin') ?? new Set(originOnly ? [] : [...remotes.values()].flatMap((repos) => [...repos]))
  const found = repositories.size === 1 ? repositories.values().next().value ?? null : null
  return project && found !== project[1].toLowerCase() ? null : found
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

export function handoffHeads(handoff: Pick<WatchPrHandoff, 'subject' | 'body'>) {
  return [handoff.subject, handoff.body].flatMap((value) => typeof value === 'string' ? [
    ...value.matchAll(/(?:\bHEAD|提交)\s*[:：=]?\s*`?\b([0-9a-f]{7,40})\b/gi),
    ...value.matchAll(/\b([0-9a-f]{40})\b/gi)
  ].map((match) => match[1].toLowerCase()) : [])
}

function matchesHandoffHead(handoff: WatchPrHandoff, head: string) {
  const shas = handoffHeads(handoff)
  return head.length === 40 && shas.length > 0 && shas.every((sha) => head.startsWith(sha))
}

export function watchPrReadiness(
  receipt: Record<string, unknown> | null, comment: unknown, linked: number, repo: string | null, head: string,
  inboxes?: readonly (WatchPrInbox | undefined)[]
): NonNullable<Slice['ci']> & { mergeRestriction: string | null; needsHandoff?: true; blockedSequence?: number } {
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
    const previous = handoffs[1]
    if (latest?.tag === 'ci-blocked' && armedAt !== null && inboxes.length === 1 &&
        (matchesHandoffHead(latest, head) || (!handoffHeads(latest).length && previous?.tag === 'ready' && matchesHandoffHead(previous, head)))) {
      return { ...waiting, status: 'unconfirmed', blockedSequence: latest.sequence }
    }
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
