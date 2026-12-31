import type { Routes } from './routes.ts'

export const PANEL = 'pstack-panel'
export const CANVAS = 'swarm-canvas'
export const OPEN_CANVAS = 'pstack.openCanvas'

export function isSwarmSurface(surface: string, contributionId: string): boolean {
  return (surface === 'panel' && contributionId === PANEL) ||
    (surface === 'editor' && contributionId === CANVAS)
}
export const CIRCUIT_LIMIT = 3
export const CIRCUIT_UNLOCK_LIMIT = 2
export const MIN_UNLOCK_REASON = 8
export const MAX_UNLOCK_REASON = 512
export const STAGES = ['Gate 1 / 规划', '实现 / 修复', 'Commit & Verify', '跨家族终审', 'PR & Watch-PR', 'Gate 2 / 放行'] as const
export const CI_UNCONFIRMED_LABEL = 'CI 结果待确认'
export const RETRY_PAUSED_LABEL = '自动重试已暂停'
export const ACCEPTANCE_INCOMPLETE_LABEL = '本版验收未完成'
export const MERGE_READY_LABEL = '等你确认合并'
export const CI_WAITING_LABEL = '等待 CI'

export type Tier = 'L1' | 'L2' | 'L3'
export type Assessment = 'pass' | 'fail' | 'pending' | 'unknown' | 'stale' | 'invalid'
export type Health = 'pass' | 'fail' | 'unknown' | 'stale'
export type AgentState = 'working' | 'waiting' | 'blocked' | 'done' | 'unknown'
export type Role = 'main' | 'implementer' | 'reviewer' | 'watch-pr' | 'member'
export type EventKind = 'commit' | 'verify-pass' | 'verify-fail' | 'review-start' | 'review-pass' | 'review-fail' | 'pr' | 'ci-ready'
export type AlertKind = 'gate1' | 'circuit' | 'gate2'
export type RunScope = 'current' | 'shared' | 'other' | 'project'
export type ReviewAttribution = {
  newFindingsCount: number | null
  priorBlockingResolved: boolean | number | null
  premiseSuspect: string | null
}
export type ReviewRound = {
  round: number | null; head: string | null; status: string; verdict: string | null
  reasonCode: string | null; at: number | null
  attribution?: ReviewAttribution | null
  processViolation?: string
  rejectionReason?: string
}
export type CircuitReset = { reason: string | null; action: string | null; unlockNumber: number | null; forceHuman: boolean | null }
export type VerifySummary = { name: string | null; exitCode: number | null; durationMs: number | null; head: string | null }
export type VerifyCheck = VerifySummary & { status: 'PASS' | 'FAIL' | 'RUNNING'; startedAt?: number | null }
export type IndependentExecution = 'EXECUTED' | 'ENV_BLOCKED' | 'STATIC_ONLY' | 'UNREPORTED'
export type IndependentResult = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'NOT_RUN'
export type IndependentVerification = {
  kind: 'executed' | 'env-blocked' | 'unknown'
  summary: string
  execution?: IndependentExecution
  result?: IndependentResult
}
export type ReportRef = { reviewId: string; head: string; anchorHead?: string }
export type EvidenceSummary = {
  explore: boolean
  reviewRestartRequired: boolean
  mergeRestriction: string | null
  circuitOpen: boolean
  verifySummary: VerifySummary | null
  verifyChecks: VerifyCheck[]
  verifyReusedFrom: string | null
  reviewReusedFrom: string | null
  baselineStatus: 'remote_unverified' | 'base_behind' | 'baseline_stale' | null
  reviewTargetStatus?: 'stale' | 'pending'
  deliveryGaps: string[]
  implicitDecisions: string[]
  notCovered: string[]
  independentVerification: IndependentVerification | null
  diffScope: { added: number; files: number } | null
  blockingFindings: string[]
  reportRef: ReportRef | null
  reviewMessageId: string | null
}

export type Slice = EvidenceSummary & {
  key: string
  label: string
  main: boolean
  botManaged?: boolean
  head: string | null
  pr?: number | null
  tier: Tier | null
  stage: number | null
  ci?: { status: 'waiting' | 'unconfirmed' | 'restricted' | 'ready' | 'closed'; at: number | null; armedAt: number | null; merged?: true }
  implementation: number | null
  review: number | null
  failures: number | null
  failuresLowerBound: number | null
  lastRound: ReviewRound | null
  lastUnlockAt?: number
  targetBranch?: string
  receiptHead: string | null
  verifyHead: string | null
  verifiedAt?: number | null
  unlocksUsed: number | null
  unlockLimit: number
  runScope: RunScope
  verify: Assessment
  crossReview: Assessment
  decisions: number
  report: { verdict: 'pass' | 'fail' | 'invalid'; independent: boolean; decisions: boolean; gaps: boolean; processViolation?: string } | null
  unlockable: boolean
}
export function localAcceptanceGaps(slice: Slice): string[] {
  return [
    ...(slice.verify === 'pass' && slice.head ? [] : ['待本地检查']),
    ...(slice.crossReview === 'pass' && !slice.reviewRestartRequired ? [] : ['待独立审查']),
    ...(slice.baselineStatus === 'remote_unverified' ? ['待确认远端基线']
      : slice.baselineStatus === 'base_behind' ? ['待同步目标分支']
      : slice.baselineStatus === 'baseline_stale' ? ['目标分支有更新，待重新检查和审查'] : []),
    ...slice.deliveryGaps
  ]
}

export type ModelSettings = { engine: string | null; model: string | null; effort: string | null }
export function sameEmbeddedModel(first: ModelSettings, second: ModelSettings): boolean {
  const embeds = (alias: ModelSettings, base: ModelSettings) =>
    base.model !== null && base.effort !== null &&
    alias.model === `${base.model}-${base.effort}` &&
    (alias.effort === null || alias.effort === base.effort)
  return [first.engine, second.engine].every((engine) => engine === null || engine === 'antigravity') &&
    (embeds(first, second) || embeds(second, first))
}

export type ModelEvidence = {
  runtime?: ModelSettings & { reported: boolean }
  configured?: ModelSettings
  requested?: ModelSettings
  observed?: ModelSettings
}
export type Member = {
  key: string
  slice: string
  role: Role
  engine: string | null
  model: string | null
  modelEvidence?: ModelEvidence
  state: AgentState
  since: number | null
  observedAt?: number | null
  activityUnverified?: true
  offline?: true
  jump: 'terminal' | 'workspace' | null
  workspaceJumpKey?: string
}
export type TimelineEvent = { slice: string; at: number | null; kind: EventKind; head: string | null; round: number | null }
export type TaskDeliveryEvent = {
  kind: EventKind | 'dispatch' | 'report' | 'verify-start' | 'merged'
  at: number
  head?: string | null
  round?: number | null
  outcome?: 'succeeded' | 'failed'
}
export type TaskAttempt = {
  dispatchId: string
  worktreeKey: string
  dispatchedAt?: number
  events: TaskDeliveryEvent[]
  previous: { taskId: string; dispatchId: string; outcome: 'succeeded' | 'failed' | 'unknown'; completedAt: number | null }[]
  worktreeRecycled?: true
}
export type DeliveryAttempt = {
  taskId: string
  title: string
  dispatchId: string
  member: string
  startedAt: number | null
  completedAt: number | null
  ended: boolean
  followUpOf?: string
  circuitStop?: { failures: number; premise: string | null; reviewId: string; resumedBy?: string }
  version?: { reported: string | null; commits: string[] }
  outcome: 'succeeded' | 'failed' | 'unknown'
  report: { state: 'pending' | 'unconfirmed' } |
    { state: 'delivered'; postId: string; at: number; summary: string; outcome: 'succeeded' | 'failed' }
}
export type DeliveryReview = {
  id: string
  taskId: string
  dispatchId: string
  member: string
  attemptId: string | null
  head: string
  round: number | null
  at: number | null
  status: 'pending' | 'pass' | 'fail' | 'unconfirmed'
  applicability: 'current' | 'historical' | 'unknown'
  postId: string | null
  reason: string | null
  reportSummary?: string
}
export type DeliveryAcceptance = {
  method: 'merge' | 'squash' | 'rebase' | 'fast-forward'
  pr: number | null
  target: string
  sourceHead: string
  acceptedHead: string
  targetHead: string
  at: number
  sourceBase?: string
  targetBase?: string
  rewritten?: { from: string; to: string }[]
}
export type DeliveryRecord = {
  id: string
  taskId: string
  runId: string
  kind: 'implementation' | 'explore' | 'unresolved'
  attempts: DeliveryAttempt[]
  currentAttemptId: string | null
  reviews: DeliveryReview[]
  unresolvedReview?: { id: string; head: string; round: number | null }
  currentHead: string | null
  reportedHead?: string | null
  pr: number | null
  prScoped?: true
  acceptance: DeliveryAcceptance | null
  gaps: string[]
}
export type DeliveryCatalog = {
  extraTasks: SwarmTask[]
  records: DeliveryRecord[]
  scope: { raw: number; known: boolean; limited: boolean }
}
export type Decision = { slice: string; at: number; phase: string; decision: string; why: string; result: string }
export type Alert = { slice: string; kind: AlertKind }
export type ExternalAlert = Alert & { label: string; reason: 'other-run' | 'shared-worktree' | 'unassigned-worktree' | 'unavailable-worktree' }
export type ProjectDecision = {
  id: string; kind: 'gate1' | 'gate2'; runId: string | null; taskId: string | null
  sliceKey: string | null; label: string; question?: string
}
export type RunCoverage = {
  identified: number; identifiedComplete: boolean; recent: number
  gatesChecked: number; gatesComplete: boolean
}
export type SwarmRunSummary = { id: string; label: string; at: number | null; retired: boolean; coordinatorKnown?: true }
export type SwarmTask = {
  id: string; title: string; summary: string; state: string; members: string[]; dependsOn: string[]
  priorTaskIds?: string[]
  parentId?: string | null
  at: number | null; completedAt: number | null
  detail?: {
    sliceKey: string | null
    attemptMember: string | null
    runId?: string
    attempt?: TaskAttempt
    goal: string
    report: string | null
    gateQuestion: string | null
    canPreviewReview: boolean
    recentPosts: string[]
    history?: 'superseded' | 'archived' | 'unlinked'
  }
}
export type TaskOutcome = 'failed' | 'passed' | 'active'

export function taskOutcome(task: Pick<SwarmTask, 'state' | 'completedAt'>): TaskOutcome {
  const state = task.state.trim()
  if (/^(fail|failed|rejected|blocked|error|abandoned|cancelled|canceled|timed_out|timeout)$/i.test(state)) return 'failed'
  if (/^(done|complete|completed|succeeded|verified|pass|passed)$/i.test(state)) return 'passed'
  if (/^(running|working|started|pending|queued|in_progress|open|waiting|circuit_unlock|circuit_ack)$/i.test(state)) {
    return 'active'
  }
  return task.completedAt !== null ? 'passed' : 'active'
}

export type SwarmThread = { id: string; subject: string; posts: string[] }
export type BoardPost = {
  id: string; sequence: number | null; at: number; type: string; subject: string; body: string
  atLatest?: number
  from: string; to: string; member: string | null; recipient: string | null
  taskId: string | null; dispatchId: string | null; outcome: string | null
  kind: 'inbox' | 'review' | 'unlock'; truncated: boolean; reasonCode: string | null
  round: number | null; sliceKey: string | null; head: string | null
  tamperKind: string | null; unlock: CircuitReset | null
  attribution?: ReviewAttribution | null
  processViolation?: string
  rejectionReason?: string
  questionState?: 'open' | 'answered' | 'historical'
  ciState?: 'blocked' | 'ready' | 'historical' | 'unconfirmed'
  taskOmitted?: true
  deliveryId?: string
  reviewId?: string
}
export type RosterMember = Member & { retired: boolean; label: string }
export type SwarmGraph = {
  nodes: { id: string; label: string; kind: 'member' | 'task' }[]
  edges: { from: string; to: string; kind: 'assignment' | 'dependency' | 'message' }[]
  posts: { id: string; offsetMs: number }[]
  spanMs: number
}
export type SwarmView = {
  runs: SwarmRunSummary[]
  runCount: number
  runCoverage?: RunCoverage
  selectedRun: string | null
  taskScope: { limit: number; total: number | null; readFailures: number } | null
  inboxScope: {
    loadedRuns: number; totalRuns: number; truncated: boolean; totalKnown?: false
    failedRuns?: number; limitedRuns?: number; postsLimited?: true
  }
  workerDetailFailures?: number
  goal: string | null
  tasks: SwarmTask[]
  deliveryCatalog?: DeliveryCatalog
  threads: SwarmThread[]
  board: BoardPost[]
  roster: RosterMember[]
  graph: SwarmGraph
}
export type Snapshot = SwarmView & {
  stream: string
  revision: number
  project: string | null
  pinned: string | null
  projects: { key: string; label: string }[]
  availability: 'loading' | 'ready' | 'no-project' | 'non-pstack' | 'unavailable'
  at: number | null
  health: Health
  metrics: 'available' | 'partial' | 'unknown'
  metricsReason: 'size-limit' | 'malformed' | null
  orchestration: 'available' | 'partial' | 'unknown'
  inventoryTruncated: boolean
  slices: Slice[]
  members: Member[]
  timeline: TimelineEvent[]
  decisions: Decision[]
  alerts: Alert[]
  externalAlerts: ExternalAlert[]
  projectDecisions?: ProjectDecision[]
}

export type FocusInput = { revision: number; key: string }
export type FocusResult = { result: 'terminal' | 'workspace' | 'unavailable' }
export type PostDetail =
  | { available: true; body: string; truncated: boolean }
  | { available: false; body: null; truncated: false }
export type CanvasIntent = { sliceKey?: string | null; taskId?: string | null; tab?: 'progress' | 'board' | 'members' | null; detail?: boolean }
export type CanvasNavigation = { intent: CanvasIntent; stream: string; project: string; revision: number; expiresAt: number }
export const CANVAS_INTENT_TTL = 15_000
export type UnlockAction = 'premise-reset' | 'continue'
export const isUnlockAction = (value: unknown): value is UnlockAction => value === 'premise-reset' || value === 'continue'
export type UnlockResult = 'armed' | 'cancelled' | 'stale' | 'busy' | 'invalid' | 'refused' | 'uncertain' | 'done'
export type UnlockChallenge = { token: string; key: string; project: string; worktree: string; head: string; expiresAt: number }

export function unlockReason(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_UNLOCK_REASON) return null
  const reason = value.trim()
  return [...reason].length >= MIN_UNLOCK_REASON && !reason.startsWith('-') && !/[\x00-\x1f\x7f]/.test(reason) ? reason : null
}

declare module 'orca' {
  interface PluginRequests {
    'swarm.get': { output: Snapshot }
    'swarm.refresh': { input: { force?: boolean } | undefined; output: Snapshot }
    'swarm.select': { input: { key: string | null }; output: Snapshot }
    'swarm.selectRun': { input: { runId: string | null }; output: Snapshot }
    'swarm.openCanvas': { input: CanvasIntent; output: { opened: boolean } }
    'swarm.consumeIntent': { output: CanvasNavigation | null }
    'swarm.openReport': { input: FocusInput; output: { opened: boolean } }
    'swarm.post.detail': { input: { revision: number; postId: string }; output: PostDetail }
    'swarm.routes': { input: { revision: number; taskId?: string }; output: Routes | null }
    'swarm.focus': { input: FocusInput; output: FocusResult }
    'swarm.unlock.prepare': { input: FocusInput; output: UnlockResult }
    'swarm.unlock.confirm': { input: { token: string; reason: string; action?: UnlockAction; confirmed: true }; output: UnlockResult }
    'swarm.unlock.cancel': { input: { token: string }; output: UnlockResult }
  }
  interface PluginPanelEvents {
    'swarm.snapshot': Snapshot
    'swarm.intent': CanvasNavigation
    'swarm.unlock.challenge': UnlockChallenge
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function recordList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : []
}

export function timestamp(value: unknown): number | null {
  const sqliteUtc = typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
  const input = sqliteUtc ? `${value.replace(' ', 'T')}Z` : value
  const time = typeof input === 'number' ? input : typeof input === 'string' ? Date.parse(input) : NaN
  return Number.isFinite(time) && time >= 0 && time <= Date.now() + 60_000 ? time : null
}

export function emptySwarm(): SwarmView {
  return {
    runs: [], runCount: 0, selectedRun: null, taskScope: null, inboxScope: { loadedRuns: 0, totalRuns: 0, truncated: false },
    goal: null, tasks: [], threads: [], board: [], roster: [],
    graph: { nodes: [], edges: [], posts: [], spanMs: 0 }
  }
}

export function emptyEvidence(): EvidenceSummary {
  return {
    explore: false, reviewRestartRequired: false, mergeRestriction: null,
    circuitOpen: false, verifySummary: null, verifyChecks: [], verifyReusedFrom: null, reviewReusedFrom: null,
    baselineStatus: null, deliveryGaps: [], implicitDecisions: [], notCovered: [], independentVerification: null,
    diffScope: null, blockingFindings: [], reportRef: null, reviewMessageId: null
  }
}

export function unlockQuotaAvailable(slice: Pick<Slice, 'unlocksUsed' | 'unlockLimit'>): boolean {
  return slice.unlocksUsed !== null && slice.unlocksUsed < slice.unlockLimit
}

export function emptySnapshot(): Snapshot {
  return {
    ...emptySwarm(),
    stream: '', revision: 0, project: null, pinned: null, projects: [], availability: 'loading', at: null,
    health: 'unknown', metrics: 'unknown', metricsReason: null, orchestration: 'unknown', inventoryTruncated: false,
    slices: [], members: [], timeline: [], decisions: [], alerts: [], externalAlerts: []
  }
}
