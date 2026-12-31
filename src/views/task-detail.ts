import { element } from '../frame.ts'
import { circuitHandoff, currentAttempt, currentDeliveryReview, currentReception, deliveryIndex, deliveryPr, hasTaskActivity, isDeliveryReviewExecuting, isRescueImplementation, latestCircuitHandoff, matchesHistoricalStop, reportedVersionApplies } from './delivery-state.ts'
export { deliveryIndex } from './delivery-state.ts'
import { focusWorkspace, handoffFocus, replaceViewChildren } from './focus.ts'
import { normalizedRoster } from '../graph-state.ts'
import { ACCEPTANCE_INCOMPLETE_LABEL, CIRCUIT_LIMIT, MERGE_READY_LABEL, RETRY_PAUSED_LABEL, sameEmbeddedModel, taskOutcome } from '../protocol.ts'
import type { BoardPost, DeliveryRecord, DeliveryReview, ModelEvidence, ModelSettings, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'
import type { ProgressFilter, SwarmViewContext } from './context.ts'
import {
  acceptanceDetail,
  canConfirmMerge,
  circuitBadgeText,
  clipPathLine,
  compactEvidenceText,
  currentTaskDispatch,
  currentTaskMemberKeys,
  describeReviewState,
  formatClock,
  formatEngineModel,
  formatModelEvidence,
  formatSlicePr,
  formatSliceStageSummary,
  formatTaskDeliveryEvent,
  hasBlockingDeliveryGap,
  hasSliceLiveRunEvidence,
  historicalPrMerge,
  iconSvg,
  linearSvg,
  svgCircle,
  swarmIcon,
  isCiBoundToHead,
  isCurrentDeliveryMerged,
  isDirtyWorktreeInProgress,
  isLiveOpenStartedReview,
  isRunningVerification,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  isSuccessfulWorkReport,
  mergeDecisionApplies,
  nextStepSuggestion,
  openInterventions,
  paletteToSemanticTone,
  postConflictsWithTaskAttempt,
  reconcileKeyedChildren,
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveRoleChipVariant,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  sliceBlockingKind,
  sliceReviewHistory,
  StatusBadgeKind,
  statusIconForPalette,
  verificationBaselineNote,
  verificationCheckViews,
  verifyBadgeLabel
} from './format.ts'
import type { BadgePalette, DispatchGroup, OpenIntervention, SemanticTone, SliceReviewEntry, TaskStateKind, SwarmIcon, VerificationCheckView } from './format.ts'
import { wireGlassToolbarNavigation } from './glass.ts'
import type { ToolbarNavigationHandle } from './glass.ts'
import {
  deriveMotionBudget,
  decisionBelongsToEntry,
  deriveOwnershipCapsules,
  deriveRootCauseModel,
  deriveStageRulerModel,
  personalDecisions,
  deriveTaskExecution,
  resolveInspectedStage
} from './lg-fusion-model.ts'
import type { InspectorHeadComparison, StageKey, StageRulerModel } from './lg-fusion-model.ts'
import type { LgPopoverAction, LgPopoverPayload } from './popover.ts'
import type { ProgressItem, ProgressLedger, ProgressTier, UnmappedProgressItem } from './progress.ts'

export const NO_WORKTREE_EVIDENCE = '暂无可归属到本次派工的工作树与检查记录。'

const TREE_SVG_PATHS = {
  check: 'M5 12 L9.5 16.5 L19 6.5',
  bang: 'M12 5.5 V13.5 M12 17.5 V18',
  question: 'M9.5 9a2.8 2.8 0 1 1 4.2 2.4c-.9.5-1.7 1.1-1.7 2.4M12 17.5v.4',
  history: 'M4 12a8 8 0 1 1 2.2 5.5M4 6.5v5.5h5.5M12 8.5v4l2.8 1.5',
  commit: 'M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10ZM2 12h5M17 12h5',
  branch: 'M6 5a2 2 0 1 0 0 4a2 2 0 1 0 0-4ZM6 15a2 2 0 1 0 0 4a2 2 0 1 0 0-4ZM18 7a2 2 0 1 0 0 4a2 2 0 1 0 0-4ZM6 9v6M18 11c0 5-9 1-12 5',
  chevron: 'M9 5 L16 12 L9 19',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18ZM12 7.5v4.5l3 1.8'
} as const

export function treeIcon(name: keyof typeof TREE_SVG_PATHS, size = 13, className?: string): SVGSVGElement {
  const svg = iconSvg(TREE_SVG_PATHS[name], size, '0 0 24 24')
  if (className) svg.setAttribute('class', className)
  return svg
}

export type TaskSelection = { scope: string; choice: 'auto'; target?: string } |
  { scope: string; choice: 'manual' | 'closed'; target: string }

export type DeliveryAttention = 'human' | 'exception' | 'normal'
type DeliveryResult = 'reported' | 'reviewed' | 'verified' | 'merged' | 'unfinished' | 'unconfirmed'

export const DELIVERY_RESULT_LABELS: Record<DeliveryResult, string> = {
  reported: '执行者已回报',
  reviewed: '独审通过',
  verified: '验审通过',
  merged: '已合并',
  unfinished: '已归档·未完成',
  unconfirmed: '无交付证据'
}

export type DeliveryEntry = {
  id: string
  lane: ProgressTier
  attention: DeliveryAttention
  tone: SemanticTone
  title: string
  worktreeLabel: string | null
  slice: Slice | null
  progress: ProgressItem | null
  unmapped: UnmappedProgressItem | null
  task: SwarmTask | null
  delivery?: DeliveryRecord
  intervention: OpenIntervention | null
  linkedInterventions?: OpenIntervention[]
  latestAt: number | null
  waitingSince: number | null
  ended: boolean
  result: DeliveryResult | null
  priority: number
  guidance: DeliveryGuidance
  participants: ReturnType<typeof resolveParticipants>
  jumpMember: RosterMember | null
}

export type DeliveryGuidance = {
  owner: string
  action: string
  isWaitingOnHuman: boolean
  decisionHeadline: string | null
  decisionKind: 'question' | 'ci-blocked' | 'circuit' | 'gate' | 'blocker' | null
}

export type ProvenanceRow = {
  sourceLabel: string
  sourceKind: 'actual' | 'configured' | 'diff' | 'requested' | 'unconfirmed'
  cli: string | null
  model: string | null
  effort: string | null
}

export type TreeMarkKind = 'pass' | 'run' | 'fail' | 'wait' | 'ask' | 'commit' | 'past' | 'dim'

export type ExecutionTwig = {
  id: string
  mark: TreeMarkKind
  label: string
  status: string
  tone: 'pass' | 'fail' | 'running' | 'warn' | 'muted'
  isCheck?: boolean
}

export type ExecutionStageNode = {
  id: string
  phase: 'history' | 'planning' | 'implementation' | 'verification' | 'review' | 'ci' | 'release'
  mark: TreeMarkKind
  label: string
  result: string
  defaultOpen: boolean
  twigs: ExecutionTwig[]
  note: string | null
  verifiedChip: string | null
  reportAction: boolean
  postAction: BoardPost | null
}

export type DeliveryParallelGroup = {
  id: string
  parentTaskId: string
  parentTitle: string
  entryIds: string[]
}

export type DeliveryRelationTag =
  | { kind: 'parallel'; parentTitle: string; groupId: string }
  | { kind: 'sequential'; parentTitle: string; parentDone: boolean }
  | { kind: 'succession'; attemptNumber: number; priorReason: string }
  | { kind: 'review'; round: number | null }
  | null

export type DeliveryRelationships = {
  parallelGroups: DeliveryParallelGroup[]
  byEntryId: Map<string, DeliveryRelationTag>
}

export function progressScope(snapshot: Snapshot) {
  return JSON.stringify([snapshot.stream, snapshot.project, snapshot.selectedRun])
}

function lanePriority(lane: ProgressTier): number {
  if (lane === 'pending') return 0
  if (lane === 'active') return 1
  if (lane === 'passed') return 2
  return 3
}

function isArchivedTaskState(state: TaskStateKind): boolean {
  return state === 'archived-failed' || state === 'superseded' || state === 'cancelled'
}

function bestTaskForProgressItem(
  snapshot: Snapshot,
  item: ProgressItem,
  roster: readonly RosterMember[]
): SwarmTask | null {
  const tasks = item.tasks.map((task) => ({
    task, state: resolveEffectiveTaskState(task, deliveryIndex(snapshot).taskList, roster, snapshot.slices).kind
  })).filter(({ state }) => item.tier === 'archived' || !isArchivedTaskState(state))
  const rank = ({ task, state }: typeof tasks[number]) => {
    if (task.detail?.gateQuestion || state === 'blocked') return 0
    if (state === 'active' || state === 'waiting' || state === 'pending') return 1
    if (state === 'reported') return 2
    return 3
  }
  return tasks.sort((a, b) =>
    Number(Boolean(b.task.detail)) - Number(Boolean(a.task.detail)) || rank(a) - rank(b) ||
    (b.task.at ?? b.task.completedAt ?? -1) - (a.task.at ?? a.task.completedAt ?? -1) ||
    (b.task.completedAt ?? -1) - (a.task.completedAt ?? -1)
  )[0]?.task ?? null
}

function taskHeading(text: string | undefined): string {
  const line = text?.trim() || ''
  return /^(?:kickoff bar(?:\s*\([^)]*\))?|orca delivery contract|\[?task\]?|任务目标|工作约定)$/i.test(line) ? '' : line
}

type DeliveryTarget = Omit<DeliveryEntry, 'attention' | 'guidance' | 'participants' | 'jumpMember'>
type DeliveryEntries = { primary: DeliveryEntry[]; archived: DeliveryEntry[]; all: DeliveryEntry[]; retired: boolean }

export function queryDeliveryEntries(entries: DeliveryEntries, options: {
  query: string; filter: ProgressFilter; page: number; pageSize?: number; selectedId?: string; locateId?: string
}) {
  const { filter, query, selectedId, locateId } = options
  const needle = query.trim().toLocaleLowerCase()
  const searchable = (entry: DeliveryEntry) => {
    if (!needle) return true
    const pr = deliveryPr(entry.delivery, entry.slice)
    return [
      entry.title, entry.task?.title, entry.slice?.head, entry.delivery?.currentHead, entry.delivery?.reportedHead,
      entry.delivery?.unresolvedReview?.id, entry.delivery?.unresolvedReview?.head,
      ...(entry.delivery?.attempts.flatMap(({ version, title }) => [title, version?.reported, ...(version?.commits ?? [])]) ?? []),
      entry.delivery?.acceptance?.acceptedHead, entry.delivery?.acceptance?.sourceHead, entry.delivery?.acceptance?.targetHead,
      ...(entry.delivery?.acceptance?.rewritten?.flatMap(({ from, to }) => [from, to]) ?? []),
      pr === null ? null : `#${pr}`,
      ...(entry.delivery?.reviews.flatMap(({ id, head }) => [id, head]) ?? []),
      ...(!entry.delivery ? entry.task?.detail?.attempt?.events.map(({ head }) => head) ?? [] : [])
    ].some((value) => value?.toLocaleLowerCase().includes(needle))
  }
  const matches = entries.all.filter((entry) => searchable(entry) && matchesDeliveryFilter(entry, filter, entries.retired))
  const size = Math.min(48, Math.max(1, options.pageSize ?? 10))
  const locateIndex = locateId ? matches.findIndex(({ id }) => id === locateId) : -1
  const target = locateId ? entries.all.find(({ id }) => id === locateId) : undefined
  const pages = Math.max(1, Math.ceil(matches.length / size))
  const page = locateIndex >= 0 ? Math.floor(locateIndex / size) : Math.min(pages - 1, Math.max(0, options.page))
  const rows = matches.slice(page * size, (page + 1) * size)
  return { rows, matches, page, pages, total: matches.length,
    selected: selectedId ? entries.all.find(({ id }) => id === selectedId) : undefined,
    locate: !locateId ? null : locateIndex >= 0 ? 'found' : target ? 'filtered' : 'missing' }
}

export function isRetiredDeliveryRun(snapshot: Snapshot): boolean {
  return snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)
}

export function matchesDeliveryFilter(entry: DeliveryEntry, filter: ProgressFilter, retired: boolean): boolean {
  if (filter === 'all') return true
  if (['reported', 'reviewed', 'verified', 'merged', 'unfinished', 'unconfirmed'].includes(filter)) return entry.result === filter
  if (!retired || filter === 'pending') return entry.lane === filter
  return entry.result === filter
}

export function filterDeliveryEntries(entries: DeliveryEntries, filter: ProgressFilter): DeliveryEntries {
  if (filter === 'all') return entries
  const primary = entries.all.filter((entry) => matchesDeliveryFilter(entry, filter, entries.retired))
  return { ...entries, primary, archived: [], all: primary }
}

function resolveDeliveryResult(snapshot: Snapshot, entry: Omit<DeliveryTarget, 'result'>): DeliveryResult | null {
  const { slice, progress, task, ended, delivery } = entry
  if (delivery && delivery.kind !== 'implementation') return ended ? 'unconfirmed' : null
  if (slice ? isCurrentDeliveryMerged(slice, snapshot) : currentReception(delivery)) return 'merged'
  if (slice && isSliceVerifiedPass(slice)) return 'verified'
  if (delivery) {
    if (!reportedVersionApplies(delivery)) return null
    const attempt = currentAttempt(delivery)
    const report = attempt?.report
    const failed = attempt?.outcome === 'failed' || (report?.state === 'delivered' && report.outcome === 'failed') ||
      (task && taskOutcome(task) === 'failed')
    if (failed) return ended ? 'unfinished' : null
    if (!slice && currentDeliveryReview(delivery)?.status === 'pass') return 'reviewed'
    if (report?.state === 'delivered' && report.outcome === 'succeeded') return 'reported'
    return ended ? 'unconfirmed' : null
  }
  const failed = task && taskOutcome(task) === 'failed'
  const reported = task
    ? taskOutcome({ state: task.state, completedAt: null }) === 'passed' ||
      (!failed && snapshot.board.some((post) => post.taskId === task.id &&
        isSuccessfulWorkReport(post) && !postConflictsWithTaskAttempt(snapshot, post, task)))
    : progress?.hasReportedEvidence
  if (reported) return 'reported'
  if (!ended) return null
  return failed ? 'unfinished' : 'unconfirmed'
}

const deliveryEntriesCache = new WeakMap<Snapshot, DeliveryEntries>()

export function buildDeliveryEntries(snapshot: Snapshot, ledger: ProgressLedger, filter: ProgressFilter): DeliveryEntries {
  const cached = snapshot.deliveryCatalog && deliveryEntriesCache.get(snapshot)
  if (cached) return filterDeliveryEntries(cached, filter)
  const roster = normalizedRoster(snapshot)
  const interventions = openInterventions(snapshot)
  const isRetiredRun = isRetiredDeliveryRun(snapshot)
  const usedTaskIds = new Set<string>()
  const catalog = snapshot.deliveryCatalog ? deliveryIndex(snapshot) : null
  const currentTask = (task: SwarmTask) => {
    const record = catalog?.byTask.get(task.id)
    return !record || record.taskId === task.id
  }
  const interventionRecord = (post: BoardPost, task: SwarmTask | null) =>
    (post.deliveryId ? catalog?.byId.get(post.deliveryId) : undefined) ?? (task ? catalog?.byTask.get(task.id) : undefined)
  const byDelivery = new Map<string, OpenIntervention[]>()
  for (const item of interventions) {
    const record = interventionRecord(item.post, item.task)
    if (!record) continue
    const items = byDelivery.get(record.id) ?? []
    items.push(item)
    byDelivery.set(record.id, items)
  }

  const makeFromProgress = (item: ProgressItem): Omit<DeliveryTarget, 'result'> => {
    const bound = catalog?.bySlice.get(item.slice.key)
    const task = bound ? catalog!.tasks.get(bound.taskId)! : bestTaskForProgressItem(snapshot, item, roster)
    const delivery = task ? catalog?.byTask.get(task.id) : undefined
    if (task) usedTaskIds.add(task.id)
    const linked = delivery && byDelivery.get(delivery.id)
    const fallback = item.intervention && (!delivery || !interventionRecord(item.intervention.post, item.intervention.task))
      ? item.intervention : null
    const intervention = linked?.[0] ?? fallback ??
      (task ? interventions.find((entry) => entry.task?.id === task.id) ?? null : null)
    const promotedPending = Boolean(task?.detail?.gateQuestion || linked?.length) &&
      item.tier !== 'archived' && item.tier !== 'pending'
    const lane: ProgressTier = promotedPending ? 'pending' : item.tier
    const tone: SemanticTone = promotedPending && item.tone !== 'danger' ? intervention?.tone ?? 'warn' : item.tone
    const ended = isRetiredRun || lane === 'archived'
    const title = taskHeading(delivery ? catalog?.tasks.get(delivery.id)?.title : task?.title) || taskHeading(task?.title) || item.slice.label
    return {
      id: delivery?.id ?? (task?.detail ? task.id : `slice:${item.slice.key}`),
      lane,
      tone,
      title,
      worktreeLabel: item.slice.label,
      slice: item.slice,
      progress: item,
      unmapped: null,
      task,
      ...(delivery && { delivery }),
      intervention,
      ...(linked && { linkedInterventions: linked }),
      latestAt: task?.detail?.attempt ? task.detail.attempt.events[0]?.at ?? null
        : item.latestAt ?? task?.completedAt ?? task?.at ?? null,
      waitingSince: ended ? null : intervention?.post.at ?? item.waitingSince,
      ended,
      priority: lanePriority(lane)
    }
  }

  const makeFromUnmapped = (item: UnmappedProgressItem): Omit<DeliveryTarget, 'result'> => {
    if (item.task) usedTaskIds.add(item.task.id)
    return {
      id: `post:${item.post.id}`,
      lane: 'pending',
      tone: item.tone,
      title: item.title,
      worktreeLabel: null,
      slice: null,
      progress: null,
      unmapped: item,
      task: item.task,
      intervention: {
        post: item.post,
        task: item.task,
        slice: null,
        label: item.label,
        detail: item.detail,
        tone: item.tone
      },
      latestAt: item.latestAt,
      waitingSince: item.waitingSince,
      ended: false,
      priority: 0
    }
  }

  const targets: Omit<DeliveryTarget, 'result'>[] = []
  const addProgress = (row: ProgressItem) => {
    const stop = catalog?.historicalTrees.get(row.slice.key)
    if (!stop) {
      targets.push(makeFromProgress(row))
      return
    }
    const { slice, intervention } = row
    const historical = matchesHistoricalStop(slice, stop)
    const gate1 = slice.tier === 'L3' && slice.stage === 0
    if (gate1 || (slice.circuitOpen && !historical) || snapshot.alerts.some((alert) => alert.slice === slice.key && alert.kind !== 'circuit')) {
      const independent = historical ? { ...slice, circuitOpen: false, unlockable: false } : slice
      targets.push({ ...makeFromProgress(row), id: `slice:${slice.key}`, title: slice.label, slice: independent,
        task: null, delivery: undefined, linkedInterventions: undefined, intervention })
    } else if (intervention && !interventionRecord(intervention.post, intervention.task)) {
      targets.push(makeFromUnmapped({ ...intervention, slice: null, title: slice.label,
        latestAt: row.latestAt, waitingSince: row.waitingSince }))
    }
  }
  for (const row of ledger.pending) {
    if (row.slice) addProgress(row)
    else if (!interventionRecord(row.post, row.task)) targets.push(makeFromUnmapped(row))
  }
  for (const row of ledger.active) addProgress(row)
  for (const row of ledger.passed) addProgress(row)
  for (const row of ledger.archived) addProgress(row)

  for (const task of catalog?.tasks.values() ?? snapshot.tasks) {
    if (!task.detail || usedTaskIds.has(task.id) || !currentTask(task)) continue
    const delivery = catalog?.byTask.get(task.id)
    const linked = delivery && byDelivery.get(delivery.id)
    const intervention = linked?.[0] ?? interventions.find((entry) => entry.task?.id === task.id) ?? null
    const state = resolveEffectiveTaskState(task, deliveryIndex(snapshot).taskList, roster, snapshot.slices).kind
    const ongoing = state === 'active' || state === 'waiting' || state === 'pending'
    const lane: ProgressTier = isRetiredRun || isArchivedTaskState(state)
      ? 'archived'
      : intervention || task.detail.gateQuestion || state === 'blocked'
        ? 'pending'
        : state === 'reported'
          ? 'passed'
          : ongoing
            ? 'active'
            : 'archived'
    const tone: SemanticTone = lane === 'pending'
      ? (intervention?.tone === 'danger' || state === 'blocked' ? 'danger' : 'warn')
      : lane === 'active'
        ? (state === 'active' ? 'active' : 'neutral')
        : 'neutral'
    targets.push({
      id: delivery?.id ?? task.id,
      lane,
      tone,
      title: taskHeading(delivery ? catalog?.tasks.get(delivery.id)?.title : task.title) || taskHeading(task.title) || '任务',
      worktreeLabel: null,
      slice: null,
      progress: null,
      unmapped: null,
      task,
      ...(delivery && { delivery }),
      intervention,
      ...(linked && { linkedInterventions: linked }),
      latestAt: task.detail.attempt ? task.detail.attempt.events[0]?.at ?? null : task.completedAt ?? task.at ?? null,
      waitingSince: lane === 'pending' && intervention ? intervention.post.at : null,
      ended: lane === 'archived' || Boolean(delivery && task.detail.attempt?.worktreeRecycled && !intervention),
      priority: lanePriority(lane)
    })
  }

  const severityRank = (tone: SemanticTone) =>
    tone === 'danger' ? 0 : tone === 'warn' ? 1 : tone === 'active' ? 2 : tone === 'pass' ? 3 : 4
  const decisions = catalog ? personalDecisions(snapshot) : null
  const raw = targets.map((target): DeliveryEntry => {
    const result = resolveDeliveryResult(snapshot, target)
    const merged = result === 'merged'
    const followUp = !merged && target.intervention?.post.ciState === 'blocked'
    const lane = merged ? isRetiredRun || target.lane === 'archived' ? 'archived' : 'passed' : followUp ? 'pending' : target.lane
    const ended = merged || (!followUp && target.ended)
    const entry: DeliveryTarget = {
      ...target, result, lane, ended, priority: lanePriority(lane),
      intervention: merged ? null : target.intervention,
      latestAt: followUp ? target.intervention!.post.at : target.latestAt,
      waitingSince: ended ? null : target.intervention?.post.at ?? target.waitingSince,
      tone: followUp ? 'danger' : target.tone
    }
    const participants = resolveParticipants(snapshot, entry)
    const guidance = resolveDeliveryNextStep(snapshot, entry)
    const attention: DeliveryAttention = entry.ended
      ? 'normal'
      : (decisions ? decisions.some((decision) => decisionBelongsToEntry(decision, entry)) : guidance.isWaitingOnHuman)
        ? 'human'
        : entry.lane === 'pending' || guidance.decisionHeadline !== null
          ? 'exception'
          : 'normal'
    const primary = guidance.owner === '终审成员' ? participants.reviewer
      : guidance.owner === 'PR 监听' ? participants.watchPr : participants.implementer
    const assignedJump = primary?.jump && !primary.retired ? primary : null
    const jumpMember = entry.ended ? null : entry.task?.detail ? assignedJump : entry.progress?.activeJumpMember ?? null
    const provisional: DeliveryEntry = { ...entry, attention, participants, guidance, jumpMember }
    let tone = entry.tone
    if (entry.ended) {
      tone = merged || result === 'verified' || result === 'reviewed' ? 'pass' : 'neutral'
    } else if (attention === 'normal' && tone === 'warn') {
      tone = paletteToSemanticTone(deliveryStage(snapshot, provisional).palette)
    }
    return tone === provisional.tone ? provisional : { ...provisional, tone }
  })
  raw.sort((a, b) =>
    a.priority - b.priority ||
    (a.lane === 'pending' ? severityRank(a.tone) - severityRank(b.tone) : 0) ||
    Number(Boolean(b.progress)) - Number(Boolean(a.progress)) ||
    (b.latestAt ?? -1) - (a.latestAt ?? -1) ||
    (catalog ? a.id.localeCompare(b.id) : 0)
  )

  const liveEntries = raw.filter((entry) => entry.lane !== 'archived')
  const archivedEntries = raw.filter((entry) => entry.lane === 'archived')

  const entries = {
    primary: liveEntries.length ? liveEntries : archivedEntries,
    archived: liveEntries.length ? archivedEntries : [],
    all: raw,
    retired: isRetiredRun
  }
  if (catalog) deliveryEntriesCache.set(snapshot, entries)
  return filterDeliveryEntries(entries, filter)
}

export function resolveDeliverySelection(
  previous: TaskSelection,
  scope: string,
  entries: readonly DeliveryEntry[]
): { selection: TaskSelection; selected: DeliveryEntry | undefined; collapsedTarget: DeliveryEntry | undefined } {
  const match = previous.scope === scope && previous.target
    ? entries.find((item) => item.id === previous.target) : undefined
  if (match) {
    return previous.choice === 'closed'
      ? { selection: previous, selected: undefined, collapsedTarget: match }
      : { selection: previous, selected: match, collapsedTarget: undefined }
  }
  const selected = entries[0]
  return { selection: { scope, choice: 'auto', ...(selected && { target: selected.id }) }, selected, collapsedTarget: undefined }
}

function isFailedReview(judgment: ReturnType<typeof resolveSliceReviewJudgment>) {
  return judgment.kind === 'settled-fail' || judgment.kind === 'unsettled-fail'
}

export function isExplicitReworkStatement(body: string): boolean {
  const trimmed = body.trim()
  if (!trimmed) return false
  const firstBreak = trimmed.search(/[\r\n。！]/)
  const firstClause = firstBreak >= 0 ? trimmed.slice(0, firstBreak + 1) : trimmed
  if (/[？?]/.test(firstClause)) return false
  if (/(?:吗|么|呢)(?:[。！，：,.!;\s]|$)/.test(firstClause)) return false
  if (/(?:是否|有没有|还未|尚未|还没|未接手|没接手|暂未)/.test(firstClause)) return false
  const match = /^(?:我)?(?:已接手(?:本轮)?返工|已开始(?:本轮)?修复)(.*)$/.exec(firstClause)
  if (!match) return false
  const rest = match[1] ?? ''
  return rest === '' || /^[。！，：,.!;\s]/.test(rest)
}

export function findReworkAckForRound(
  snapshot: Snapshot,
  entry: DeliveryTarget,
  roundHead: string | null,
  rejectedAt: number | null,
  maxAt: number | null = null
): BoardPost | null {
  const { task, slice } = entry
  if (!task?.detail?.attemptMember || !slice || !roundHead || rejectedAt === null) return null
  const { attemptMember, recentPosts } = task.detail
  const currentDispatch = currentTaskDispatch(snapshot, task)
  return snapshot.board.find((post) => post.kind === 'inbox' && post.taskId === task.id &&
    (recentPosts.includes(post.id) || (currentDispatch !== null && post.dispatchId === currentDispatch)) &&
    post.member === attemptMember && post.at > rejectedAt &&
    (maxAt === null || post.at <= maxAt) &&
    (!post.sliceKey || post.sliceKey === slice.key) && (!post.head || post.head === roundHead) &&
    /^(?:message|status|handoff|reply)$/i.test(post.type) &&
    isExplicitReworkStatement(post.body)) ?? null
}

export function findRejectedRoundPost(
  snapshot: Snapshot,
  entry: DeliveryTarget,
  slice: Slice,
  priorHead: string,
  priorFailed: Pick<SliceReviewEntry, 'id' | 'round' | 'at'> | undefined
) {
  const nextCommitAt = slice.head
    ? snapshot.timeline
        .filter((ev) => ev.slice === slice.key && ev.kind === 'commit' && ev.head === slice.head && ev.at !== null)
        .reduce<number | null>((earliest, ev) => earliest === null || ev.at! < earliest ? ev.at! : earliest, null)
    : null
  const priorReviewPost = priorFailed
    ? snapshot.board.find((post) => post.kind === 'review' && post.id === priorFailed.id && post.sliceKey === slice.key) ?? null
    : null
  const priorRoundStartPost = priorFailed
    ? snapshot.board.find((post) =>
        post.kind === 'review' &&
        post.sliceKey === slice.key &&
        post.type.toUpperCase() === 'STARTED' &&
        (post.head === priorHead || post.head === null) &&
        (priorFailed.round !== null ? post.round === priorFailed.round : post.at <= (priorFailed.at ?? Infinity))
      ) ?? null
    : null
  const roundStartAt = priorRoundStartPost?.at ?? null
  const rosterByKey = new Map(normalizedRoster(snapshot).map((m) => [m.key, m]))
  const taskById = deliveryIndex(snapshot).tasks
  const priorReasonCandidates = priorFailed && priorFailed.at !== null
    ? snapshot.board.filter((post) => {
        if (entry.delivery && post.deliveryId !== entry.id) return false
        if (post.kind !== 'inbox' || !post.body.trim()) return false
        if (/^(?:dispatch|worker_start(?:ed)?|assignment)$/i.test(post.type)) return false
        if (post.from === '@main' || post.from === '@coordinator') return false
        if (post.head !== null && post.head !== priorHead) return false
        if (post.sliceKey !== null && post.sliceKey !== slice.key) return false
        if (nextCommitAt !== null && post.at > nextCommitAt) return false
        const matchesSlice = post.sliceKey === slice.key
        const matchesReviewDispatch = Boolean(priorReviewPost?.dispatchId && post.dispatchId === priorReviewPost.dispatchId)
        const matchesReviewerMember = Boolean(
          priorReviewPost?.member &&
          post.member === priorReviewPost.member &&
          rosterByKey.get(post.member)?.slice === slice.key &&
          rosterByKey.get(post.member)?.role === 'reviewer'
        )
        // Reviewers report on their own task before the rejection is recorded.
        if (matchesReviewDispatch) {
          if (priorReviewPost?.member && post.member && post.member !== priorReviewPost.member) return false
          if (roundStartAt !== null && post.at < roundStartAt) return false
          if (roundStartAt === null && entry.task?.at != null && post.at < entry.task.at) return false
          if (post.taskId !== null) {
            const postTaskSlice = taskById.get(post.taskId)?.detail?.sliceKey ?? null
            if (postTaskSlice !== null && postTaskSlice !== slice.key) return false
          }
          return true
        }
        if (!matchesSlice && !matchesReviewerMember) return false
        if (post.at < priorFailed.at!) return false
        if (entry.task) {
          if (post.taskId !== null) {
            const postTaskSlice = taskById.get(post.taskId)?.detail?.sliceKey ?? null
            const isOwnReviewerTask = matchesReviewerMember && (postTaskSlice === null || postTaskSlice === slice.key)
            if (!isOwnReviewerTask && (post.taskId !== entry.task.id || postConflictsWithTaskAttempt(snapshot, post, entry.task))) {
              return false
            }
          } else if (entry.task.at !== null && post.at < entry.task.at) {
            return false
          }
        }
        return matchesReviewerMember ||
          (matchesSlice && post.from === '@reviewer' && (post.head === priorHead || post.at === priorFailed.at))
      })
    : []
  priorReasonCandidates.sort((a, b) => {
    const score = (post: BoardPost) =>
      (priorReviewPost?.dispatchId && post.dispatchId === priorReviewPost.dispatchId ? 4 : 0) +
      (post.type.toLowerCase() === 'worker_done' ? 2 : 0) +
      (post.from === '@reviewer' ? 1 : 0)
    return score(b) - score(a) || b.at - a.at
  })
  return { post: priorReasonCandidates[0] ?? null, nextCommitAt }
}

function repairAcknowledgment(snapshot: Snapshot, entry: DeliveryTarget, judgment: ReturnType<typeof resolveSliceReviewJudgment>) {
  const { task, slice } = entry
  if (judgment.processViolation || entry.ended || !task?.detail?.attemptMember || taskOutcome(task) !== 'active' ||
      !slice?.head || slice.lastRound?.head !== slice.head || judgment.kind !== 'settled-fail' || judgment.at === null) return null
  return findReworkAckForRound(snapshot, entry, slice.head, judgment.at)
}

function resolveDeliveryNextStep(snapshot: Snapshot, entry: DeliveryTarget): DeliveryGuidance {
  const { slice, task, intervention } = entry
  const detail = task?.detail
  const gateQuestion = detail?.gateQuestion?.trim() || null
  const isCiBlocked = intervention?.label === 'CI 受阻'

  if (entry.ended) {
    const merged = entry.result === 'merged'
    return {
      owner: merged ? '已完成' : '历史记录',
      action: merged && slice ? nextStepSuggestion(slice, snapshot) : buildDeliveryConclusion(entry) ?? '历史运行已结束。',
      isWaitingOnHuman: false,
      decisionHeadline: null,
      decisionKind: null
    }
  }

  if (gateQuestion) {
    return {
      owner: '负责人',
      action: '在原会话中答复确认后继续推进。',
      isWaitingOnHuman: true,
      decisionHeadline: gateQuestion,
      decisionKind: 'question'
    }
  }

  if (isCiBlocked && intervention) {
    return {
      owner: '主控 / 工作树执行者',
      action: '按阻塞原因修复并推送后重新触发 CI 检查，或在交接原文中复核。',
      isWaitingOnHuman: false,
      decisionHeadline: intervention.detail,
      decisionKind: 'ci-blocked'
    }
  }

  if (intervention) {
    const isAsk = intervention.tone === 'warn'
    return {
      owner: isAsk ? '负责人' : '主控 / 执行者',
      action: isAsk ? '在原会话中答复成员提问。' : '查看受阻上报并排查原因。',
      isWaitingOnHuman: isAsk,
      decisionHeadline: intervention.detail,
      decisionKind: isAsk ? 'question' : 'blocker'
    }
  }

  if (slice) {
    if (slice.explore) {
      return {
        owner: '探索模式',
        action: nextStepSuggestion(slice, snapshot),
        isWaitingOnHuman: false,
        decisionHeadline: null,
        decisionKind: null
      }
    }
    const judgment = resolveSliceReviewJudgment(slice, snapshot)
    if (isSliceCircuitOpen(slice)) {
      return {
        owner: '负责人',
        action: slice.unlockable
          ? '先核对完整证据与阻塞原因，确认必要后再在检查栏申请解除熔断。'
          : '请在主工作区核对原因与解锁额度后再决定是否重置。',
        isWaitingOnHuman: true,
        decisionHeadline: slice.blockingFindings[0] ?? '连续终审未通过，已触发熔断保护。',
        decisionKind: 'circuit'
      }
    }
    if (judgment.processViolation) {
      return {
        owner: '主控 / 终审成员',
        action: judgment.detail,
        isWaitingOnHuman: false,
        decisionHeadline: judgment.label,
        decisionKind: 'blocker'
      }
    }
    if (slice.mergeRestriction || slice.ci?.status === 'unconfirmed' || hasBlockingDeliveryGap(slice)) {
      return {
        owner: slice.mergeRestriction ? '负责人' : '主控 / 工作树执行者',
        action: nextStepSuggestion(slice, snapshot),
        isWaitingOnHuman: false,
        decisionHeadline: slice.mergeRestriction
          ? `合并条件受限：${slice.mergeRestriction}`
          : slice.ci?.status === 'unconfirmed'
            ? 'CI 曾就绪但当前 HEAD 尚未确认，需重新核对监听回执。'
            : slice.deliveryGaps[0] ?? null,
        decisionKind: 'blocker'
      }
    }
    const gate1Alert = snapshot.alerts.some((alert) => alert.slice === slice.key && alert.kind === 'gate1')
    const gate1 = slice.stage === 0 && slice.tier === 'L3' || gate1Alert
    const gate2 = canConfirmMerge(slice, snapshot)
    if (gate1 || gate2) {
      return {
        owner: '负责人',
        action: gate1Alert && slice.stage !== 0 ? '在原会话中确认规划与范围边界。' : nextStepSuggestion(slice, snapshot),
        isWaitingOnHuman: true,
        decisionHeadline: gate1 ? '等待 Gate 1 规划与范围边界确认。'
          : slice.pr ? `是否合并 PR #${slice.pr}？` : MERGE_READY_LABEL,
        decisionKind: 'gate'
      }
    }
    if (isRescueImplementation(snapshot, entry.delivery, slice) && !isRunningVerification(slice)) {
      return { owner: '工作树执行者', action: '完成修改后运行本次提交的本地检查。',
        isWaitingOnHuman: false, decisionHeadline: null, decisionKind: null }
    }
    if (isFailedReview(judgment)) {
      const acknowledgment = repairAcknowledgment(snapshot, entry, judgment)
      return {
        owner: acknowledgment ? '工作树执行者' : '主控 / 工作树执行者',
        action: acknowledgment
          ? '提交修复后重新验证并发起复审。'
          : `接手未确认。${nextStepSuggestion(slice, snapshot)}`,
        isWaitingOnHuman: false,
        decisionHeadline: slice.blockingFindings[0] ?? judgment.label,
        decisionKind: 'blocker'
      }
    }
    if (isDirtyWorktreeInProgress(slice, snapshot)) {
      return {
        owner: '工作树执行者',
        action: nextStepSuggestion(slice, snapshot),
        isWaitingOnHuman: false,
        decisionHeadline: null,
        decisionKind: null
      }
    }
    if (judgment.kind === 'awaiting-review-evidence') {
      return {
        owner: '主控',
        action: judgment.detail,
        isWaitingOnHuman: false,
        decisionHeadline: null,
        decisionKind: null
      }
    }
    const owner = judgment.kind === 'in-progress'
      ? '终审成员'
      : slice.stage === 1 || slice.stage === 2 || slice.verify === 'fail' || slice.verify === 'pending' || slice.verify === 'stale' || slice.verify === 'invalid'
        ? '工作树执行者'
        : slice.ci?.status === 'waiting'
          ? 'PR 监听'
          : '主控'
    return {
      owner,
      action: slice.stage === 2 && slice.head && slice.verify === 'unknown' && judgment.kind === 'not-started'
        ? '当前提交缺少验证结果，请运行本地检查。' : nextStepSuggestion(slice, snapshot),
      isWaitingOnHuman: false,
      decisionHeadline: null,
      decisionKind: null
    }
  }

  const roster = normalizedRoster(snapshot)
  const state = task ? resolveEffectiveTaskState(task, deliveryIndex(snapshot).taskList, roster, snapshot.slices) : null
  if (state?.kind === 'reported') {
    return {
      owner: '主控',
      action: '核对本次任务回报及交付证据。',
      isWaitingOnHuman: false,
      decisionHeadline: null,
      decisionKind: null
    }
  }
  if (state?.kind === 'blocked') {
    return {
      owner: '主控',
      action: '排查受阻原因后决定是否重试或调整方案。',
      isWaitingOnHuman: false,
      decisionHeadline: task?.summary || '任务当前处于受阻状态。',
      decisionKind: 'blocker'
    }
  }
  return {
    owner: '主控',
    action: '等待派工分配工作树或成员推进。',
    isWaitingOnHuman: false,
    decisionHeadline: null,
    decisionKind: null
  }
}

export function describeMemberProvenance(member: RosterMember): ProvenanceRow[] {
  const evidence: ModelEvidence | undefined = member.modelEvidence
  if (!evidence) {
    const rawEngine = member.engine?.trim() ?? ''
    const cli = rawEngine && rawEngine.toLowerCase() !== 'local' ? rawEngine : null
    const model = member.model?.trim() || null
    if (!cli && !model) {
      return [{ sourceLabel: '未确认', sourceKind: 'unconfirmed', cli: null, model: '模型未确认', effort: null }]
    }
    return [{ sourceLabel: '已记录', sourceKind: 'configured', cli, model, effort: null }]
  }

  const { runtime, configured, requested, observed } = evidence
  const compare = (known: ModelSettings, other: ModelSettings) => {
    const alias = sameEmbeddedModel(known, other)
    const fields = ['model', 'effort'] as const
    const settingsCovered = alias || fields.every((field) => other[field] === null || known[field] === other[field])
    return {
      settingsCovered,
      covered: settingsCovered && (other.engine === null || known.engine === other.engine),
      different: (known.engine !== null && other.engine !== null && known.engine !== other.engine) ||
        (!alias && fields.some((field) => known[field] !== null && other[field] !== null && known[field] !== other[field]))
    }
  }
  const toRow = (
    sourceLabel: string,
    sourceKind: ProvenanceRow['sourceKind'],
    setting: ModelSettings
  ): ProvenanceRow => ({
    sourceLabel,
    sourceKind,
    cli: setting.engine,
    model: setting.model,
    effort: setting.effort
  })

  const rows: ProvenanceRow[] = []
  if (runtime) rows.push(toRow(runtime.reported ? '运行回报' : '运行记录', 'actual', runtime))
  const cfgCmp = runtime && configured ? compare(runtime, configured) : null
  if (configured && !cfgCmp?.covered) {
    rows.push(toRow(cfgCmp?.different ? '启动配置有差异' : '已配置', cfgCmp?.different ? 'diff' : 'configured', configured))
  }
  const confirmed = [runtime, configured].filter((r): r is NonNullable<typeof r> => r !== undefined)
  if (requested && !confirmed.some((r) => compare(r, requested).covered)) {
    const requestOnlyEngine = Boolean(
      requested.engine && confirmed.every((r) => !r.engine) &&
      confirmed.some((r) => compare(r, requested).settingsCovered)
    )
    rows.push(
      requestOnlyEngine
        ? { sourceLabel: '请求 CLI', sourceKind: 'requested', cli: requested.engine, model: null, effort: null }
        : toRow('仅请求', 'requested', requested)
    )
  }
  if (!confirmed.length && requested && observed && !compare(requested, observed).covered) {
    rows.push(toRow('未确认', 'unconfirmed', observed))
  }
  if (!rows.length) {
    rows.push(observed
      ? toRow('未确认', 'unconfirmed', observed)
      : { sourceLabel: '未确认', sourceKind: 'unconfirmed', cli: null, model: '模型未确认', effort: null })
  }
  return rows
}

function verifiedDeliveryConclusion(slice: Slice): string {
  if (slice?.ci?.merged) return '本地验证与跨家族终审均通过，当前提交的合并范围待确认'
  return slice?.ci?.status === 'ready'
    ? '本地验证、跨家族终审与 CI 均通过，尚无合并记录'
    : '本地验证与跨家族终审均通过，尚无合并记录'
}

function buildDeliveryConclusion(entry: DeliveryTarget): string | null {
  const { slice, delivery, ended, result } = entry
  if (!ended && entry.lane !== 'passed') return null
  if (delivery?.kind === 'explore') return '只读演练 · 不参与正式交付'
  if (delivery?.kind === 'unresolved') return '归属待核实'
  if (slice?.explore) return null
  if (result === 'merged') {
    const accepted = currentReception(delivery)
    if (accepted?.pr === null) return '本地交付已验收'
    const pr = accepted ? 'PR #' + accepted.pr : (slice && formatSlicePr(slice)) || 'PR'
    const branch = accepted?.target.replace(/^refs\/(?:remotes\/origin|heads)\//, '') ?? slice?.targetBranch ?? '目标分支'
    return pr + ' 已合并入' + branch
  }
  if (result === 'reviewed') {
    if (!delivery) return '独审通过 · 本地检查、远端检查与合入待核实'
    const conflicts = delivery.gaps.some((gap) => gap.includes('PR 归属存在冲突'))
    const unchecked = ['本地检查', conflicts ? '有冲突的 PR 归属' : delivery.pr === null ? 'PR 归属' : '远端检查', '合入']
    return `独审已通过，${unchecked.slice(0, -1).join('、')}与${unchecked.at(-1)}仍待核实。`
  }
  if (result === 'verified' && slice) return verifiedDeliveryConclusion(slice)
  if (result === 'reported') {
    if (slice?.ci?.merged) return '任务回报 · 执行者已回报，当前提交的合并范围待确认'
    return ended
      ? '执行者已回报，尚无适用的验审或合并记录'
      : '任务回报 · 执行者已回报，尚无双验或合并记录'
  }
  if (delivery && result === 'unfinished') return '执行未完成 · 已归档'
  if (ended) return '已结束 · 已归档，未见交付完成记录'
  return null
}

function resolveParticipants(snapshot: Snapshot, entry: DeliveryTarget) {
  const { task, slice, delivery } = entry
  const roster = normalizedRoster(snapshot)
  const keys = task ? currentTaskMemberKeys(task) : []
  const assigned = roster.filter((person) => keys.includes(person.key))
  const team = (entry.progress?.members ?? []).filter((person) => !task?.members.includes(person.key))
  const pick = (role: RosterMember['role'], people: RosterMember[]) => {
    const matches = people.filter((person) => person.role === role)
    const live = matches.filter((person) => !person.retired)
    if (live.length === 1) return live[0]
    return matches.length === 1 ? matches[0] : undefined
  }
  const member = pick('member', assigned)
  const rescue = member && member.key === circuitHandoff(delivery)?.next.member ? member : undefined
  const implementer = rescue ?? pick('implementer', assigned) ??
    (task?.detail?.attemptMember === undefined ? pick('implementer', team) : undefined)
  const reviewTeam = team.filter((person) => person.role === 'reviewer')
  const currentRound = currentDeliveryReview(delivery)
  const reviewer = task?.detail?.canPreviewReview ? undefined : delivery
    ? roster.find(({ key }) => key === currentRound?.member)
    : pick('reviewer', assigned) ?? (slice ? reviewParticipant(snapshot, slice, reviewTeam, task) : undefined)
      ?? (task?.detail ? undefined : pick('reviewer', reviewTeam))
  const watchTeam = !task?.detail || entry.ended ? team : slice?.ci ? team.filter((person) => !person.retired) : []
  const watchPr = pick('watch-pr', assigned) ?? pick('watch-pr', watchTeam)
  return { implementer, reviewer, watchPr, coordinator: pick('main', assigned), member: rescue ? undefined : member }
}

function reviewParticipant(snapshot: Snapshot, slice: Slice, reviewers: readonly RosterMember[], task: SwarmTask | null) {
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  if (judgment.kind === 'stale' || judgment.kind === 'not-started' || !slice.head) return undefined
  const sourceHead = judgment.kind === 'pass' ? slice.reviewReusedFrom : null
  const matchesHead = (post: BoardPost) => post.head === slice.head || (sourceHead !== null && post.head === sourceHead)
  const message = snapshot.board.find((post) => post.id === slice.reviewMessageId && post.kind === 'inbox' &&
    (!post.sliceKey || post.sliceKey === slice.key) && (!post.head || matchesHead(post)))
  const author = reviewers.find((person) => person.key === message?.member)
  if (author) return author

  const reviewPosts = snapshot.board.filter((post) => post.kind === 'review' && post.sliceKey === slice.key && post.member !== null)
  const roundMembers = new Set(reviewPosts.filter((post) => matchesHead(post) &&
    (judgment.kind !== 'in-progress' || isLiveOpenStartedReview(snapshot, slice, post)) &&
    (judgment.round !== null ? post.round === judgment.round : judgment.at !== null && post.at === judgment.at))
    .map((post) => post.member))
  if (roundMembers.size > 0) {
    return roundMembers.size === 1 ? reviewers.find((person) => roundMembers.has(person.key)) : undefined
  }

  const earlierReviewers = new Set(reviewPosts.map((post) => post.member))
  const startedAt = judgment.kind === 'in-progress' && slice.lastRound?.head === slice.head ? judgment.at : null
  const candidates = reviewers.filter((person) => !earlierReviewers.has(person.key) &&
    (task?.at == null || person.since === null || person.since >= task.at) &&
    (judgment.kind !== 'in-progress' || (!person.retired && (person.state === 'working' || person.state === 'waiting') &&
      startedAt !== null && person.since !== null && person.since >= startedAt)))
  return candidates.length === 1 ? candidates[0] : undefined
}

function reportMatchesPost(report: string | null | undefined, post: BoardPost | null): boolean {
  return Boolean(report?.trim() && post?.type.toLowerCase() === 'worker_done' && report.trim() === post.body.trim())
}

function findHeroReportPost(snapshot: Snapshot, entry: DeliveryEntry): BoardPost | null {
  if (entry.delivery) {
    const report = currentAttempt(entry.delivery)?.report
    return report?.state === 'delivered' ? snapshot.board.find((post) => post.id === report.postId) ?? null : null
  }
  const report = entry.task?.detail?.report?.trim()
  if (!report) return null
  const posts = new Map(snapshot.board.map((post) => [post.id, post]))
  const recentIds = entry.task?.detail?.recentPosts ?? []
  for (const id of recentIds) {
    const post = posts.get(id)
    if (post && reportMatchesPost(report, post)) return post
  }
  return snapshot.board.find((post) =>
    post.kind === 'inbox' && post.taskId === entry.task?.id && reportMatchesPost(report, post)
  ) ?? null
}

type RecentProgressEvent = {
  id: string
  kind?: string
  head?: string | null
  round?: number | null
  reviewStarted?: boolean
  at: number | null
  label: string
  detail: string | null
  tone: SemanticTone
  post: BoardPost | null
}

function buildRecentProgressEvents(
  snapshot: Snapshot,
  entry: DeliveryEntry,
  heroReport: BoardPost | null,
  acknowledgment: BoardPost | null
) {
  const { task, progress, intervention } = entry
  const attempt = task?.detail?.attempt
  const posts = new Map(snapshot.board.map((post) => [post.id, post]))
  if (attempt) {
    const recent = (task?.detail?.recentPosts ?? []).map((id) => posts.get(id)).filter((post) =>
      post && task && post.taskId === task.id && post.dispatchId === attempt.dispatchId)
    const items: RecentProgressEvent[] = []
    for (const event of attempt.events) {
      const post = recent.find((post) => post?.at === event.at &&
        (event.kind === 'report' ? post.type === 'worker_done'
          : event.kind === 'dispatch' && /^(?:dispatch|assignment|worker_start(?:ed)?)$/i.test(post.type))) ?? null
      if (post && (post.id === acknowledgment?.id || post.id === heroReport?.id)) continue
      items.push({
        id: `${attempt.dispatchId}:${event.kind}:${event.at}:${event.round ?? ''}`, kind: event.kind,
        head: event.head, round: event.round, at: event.at, label: formatTaskDeliveryEvent(event),
        detail: post?.body ? clipPathLine(post.body, 110) : null,
        tone: event.kind === 'review-fail' || event.kind === 'verify-fail' || event.outcome === 'failed' ? 'danger' : 'neutral',
        post
      })
      if (items.length === 3) break
    }
    return { items }
  }
  const sourcePosts = (task?.detail?.recentPosts ?? []).flatMap((id) => {
    const post = posts.get(id)
    return post && task && post.taskId === task.id && !postConflictsWithTaskAttempt(snapshot, post, task) ? [post] : []
  })
  if (intervention && (!task || !intervention.post.taskOmitted) &&
      !sourcePosts.some((post) => post.id === intervention.post.id)) sourcePosts.push(intervention.post)

  const decisionHeadline = entry.guidance.decisionHeadline
  const events: RecentProgressEvent[] = progress?.chain.flatMap((node) => {
    if (task && node.kind === 'task' && node.id !== `task:${task.id}`) return []
    if (task && task.at !== null && node.at !== null && node.at < task.at) return []
    if (task && node.post?.kind === 'inbox' &&
        (node.post.taskOmitted || (node.post.taskId !== null && node.post.taskId !== task.id))) return []
    if (node.kind === 'verify' && node.title === '历史验证记录' && !node.detail) return []
    let label = node.title
    let detail = node.kind === 'task' && task?.detail ? null : node.blockingExcerpt ?? node.detail ?? node.meta
    if (node.reviewStarted) {
      label = node.round == null ? '发起独立终审' : `发起 R${node.round} ${node.round > 1 ? '复审' : '终审'}`
      detail = null
    } else if (node.kind === 'review' && decisionHeadline && detail === decisionHeadline) {
      detail = node.detail && node.detail !== decisionHeadline ? node.detail : null
    }
    return [{
      id: node.id, kind: node.kind, head: node.head, round: node.round ?? null, at: node.at,
      label, detail, reviewStarted: node.reviewStarted, tone: node.tone, post: node.post
    }]
  }) ?? []
  for (const post of sourcePosts) {
    if (events.some((event) => event.post?.id === post.id)) continue
    events.push({
      id: `post:${post.id}`, kind: 'handoff', head: post.head, round: post.round, at: post.at,
      label: post.subject,
      detail: post.body && post.body !== post.subject ? clipPathLine(post.body, 110) : null,
      tone: 'neutral', post
    })
  }
  events.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))

  const settledReviewKeys = new Set<string>()
  for (const ev of events) {
    if (ev.kind === 'review' && ev.round != null && !ev.reviewStarted) {
      settledReviewKeys.add(`${ev.round}:${ev.head ?? ''}`)
    }
  }

  const seen = new Set<string>()
  const report = task?.detail?.report
  const items = events.filter((event) => {
    const { post, label, detail, kind, head, round } = event
    if (acknowledgment && post?.id === acknowledgment.id) return false
    if (event.reviewStarted && round != null && settledReviewKeys.has(`${round}:${head ?? ''}`)) return false
    if (decisionHeadline && kind !== 'review' && (detail === decisionHeadline || post?.body.trim() === decisionHeadline)) return false
    if (heroReport && (reportMatchesPost(report, post) || (kind === 'task' && !detail))) return false
    const key = reportMatchesPost(report, post) ? `report:${report}` : event.id
    if (seen.has(key)) return false
    seen.add(key)
    return Boolean(label || detail)
  }).slice(0, 3)
  return { items }
}

export function analyzeDeliveryRelationships(
  snapshot: Snapshot,
  entries: readonly DeliveryEntry[],
  dispatchGroups: readonly DispatchGroup[]
): DeliveryRelationships {
  const byEntryId = new Map<string, DeliveryRelationTag>()
  const parallelGroups: DeliveryParallelGroup[] = []
  const taskById = deliveryIndex(snapshot).tasks

  const dependsOnTask = (startId: string, targetId: string): boolean => {
    const visited = new Set<string>()
    const stack = [...(taskById.get(startId)?.dependsOn ?? [])]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (current === targetId) return true
      if (visited.has(current)) continue
      visited.add(current)
      const upstream = taskById.get(current)
      if (upstream) stack.push(...upstream.dependsOn)
    }
    return false
  }

  const groupBySlice = new Map<string, DispatchGroup>()
  const groupByTask = new Map<string, DispatchGroup>()
  for (const group of dispatchGroups) {
    if (group.sliceKey && !groupBySlice.has(group.sliceKey)) groupBySlice.set(group.sliceKey, group)
    for (const id of group.taskIds) groupByTask.set(id, group)
  }

  const roster = normalizedRoster(snapshot)
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))

  const hasBoundAttribution = (entry: DeliveryEntry): boolean => {
    if (!entry.task) return false
    if (entry.task.detail) return entry.task.detail.sliceKey !== null && entry.task.detail.attemptMember !== null
    return entry.slice !== null
  }

  const isLiveExecutingNow = (entry: DeliveryEntry): boolean => {
    if (entry.ended || !entry.task || taskOutcome(entry.task) !== 'active' || !hasBoundAttribution(entry)) return false
    if (snapshot.deliveryCatalog) return hasTaskActivity(snapshot, entry.task) || Boolean(entry.slice && isRunningVerification(entry.slice))
    const impl = entry.participants.implementer
    if (impl && !impl.retired && impl.state === 'working') return true
    const rev = entry.participants.reviewer
    if (rev && !rev.retired && rev.state === 'working') return true
    if (entry.slice && (isRunningVerification(entry.slice) || resolveSliceReviewJudgment(entry.slice, snapshot).kind === 'in-progress')) return true
    const attemptKey = entry.task.detail?.attemptMember
    const attemptMember = attemptKey ? rosterByKey.get(attemptKey) : undefined
    return Boolean(attemptMember && !attemptMember.retired && attemptMember.state === 'working')
  }

  // Creation time alone doesn't establish that two tasks ran concurrently.
  const executionIntervalFor = (entry: DeliveryEntry): { start: number; end: number } | null => {
    const task = entry.task
    if (!task || !hasBoundAttribution(entry)) return null
    const live = isLiveExecutingNow(entry)
    const currentDispatch = currentTaskDispatch(snapshot, task)
    const attemptMember = task.detail?.attemptMember ?? entry.participants.implementer?.key ?? null
    const minValid = task.at ?? 0
    const maxValid = task.completedAt ?? Number.POSITIVE_INFINITY

    const startCandidates: number[] = []
    for (const post of snapshot.board) {
      if (post.kind !== 'inbox' || post.taskId !== task.id) continue
      if (postConflictsWithTaskAttempt(snapshot, post, task)) continue
      const matchesAttempt = (currentDispatch !== null && post.dispatchId === currentDispatch) ||
        (attemptMember !== null && (post.member === attemptMember || post.recipient === attemptMember)) ||
        (task.detail?.recentPosts.includes(post.id) ?? false)
      if (!matchesAttempt) continue
      if (post.at >= minValid && post.at <= maxValid &&
          /^(?:dispatch|worker_start(?:ed)?|status|message|handoff|reply|worker_done)$/i.test(post.type)) {
        startCandidates.push(post.at)
      }
    }
    if (entry.slice) {
      for (const ev of snapshot.timeline) {
        if (ev.slice !== entry.slice.key || ev.at === null) continue
        if (ev.at >= minValid && ev.at <= maxValid &&
            (ev.kind === 'commit' || ev.kind === 'verify-pass' || ev.kind === 'verify-fail' || ev.kind === 'review-start')) {
          startCandidates.push(ev.at)
        }
      }
    }
    if (!startCandidates.length) return null
    const start = Math.min(...startCandidates)
    if (task.completedAt !== null && Number.isFinite(task.completedAt)) {
      return task.completedAt > start ? { start, end: task.completedAt } : null
    }
    return live ? { start, end: Number.POSITIVE_INFINITY } : null
  }

  const provablyConcurrent = (a: DeliveryEntry, b: DeliveryEntry): boolean => {
    if (isLiveExecutingNow(a) && isLiveExecutingNow(b)) return true
    const ia = executionIntervalFor(a)
    const ib = executionIntervalFor(b)
    if (!ia || !ib) return false
    return Math.max(ia.start, ib.start) < Math.min(ia.end, ib.end)
  }

  const byParent = new Map<string, DeliveryEntry[]>()
  for (const entry of entries) {
    if (entry.lane === 'archived' || !entry.task || entry.task.dependsOn.length === 0) continue
    if (!hasBoundAttribution(entry)) continue
    if (!isLiveExecutingNow(entry) && !executionIntervalFor(entry)) continue
    for (const parentId of entry.task.dependsOn) {
      if (!taskById.has(parentId) || parentId === entry.task.id) continue
      const bucket = byParent.get(parentId)
      if (bucket) bucket.push(entry)
      else byParent.set(parentId, [entry])
    }
  }

  const assignedParallel = new Set<string>()
  for (const [parentId, candidates] of byParent) {
    const parentTask = taskById.get(parentId)
    if (!parentTask || candidates.length < 2) continue
    const directCandidates = candidates.filter((candidate) =>
      candidate.task && !candidates.some((other) => other !== candidate && other.task && dependsOnTask(candidate.task!.id, other.task.id))
    )
    if (directCandidates.length < 2) continue
    const picked: DeliveryEntry[] = []
    for (const candidate of directCandidates) {
      if (assignedParallel.has(candidate.id) || !candidate.task) continue
      const conflicts = picked.some((other) => {
        if (!other.task) return true
        if (candidate.slice && other.slice && candidate.slice.key === other.slice.key) return true
        if (dependsOnTask(candidate.task!.id, other.task.id) || dependsOnTask(other.task.id, candidate.task!.id)) return true
        return !provablyConcurrent(candidate, other)
      })
      if (!conflicts) picked.push(candidate)
    }
    if (picked.length < 2) continue
    const groupId = `fork:${parentId}`
    const parentTitle = taskHeading(parentTask.title) || parentTask.title
    parallelGroups.push({
      id: groupId,
      parentTaskId: parentId,
      parentTitle,
      entryIds: picked.map((entry) => entry.id)
    })
    for (const entry of picked) {
      assignedParallel.add(entry.id)
      byEntryId.set(entry.id, { kind: 'parallel', parentTitle, groupId })
    }
  }

  for (const entry of entries) {
    if (byEntryId.has(entry.id)) continue
    const group = entry.task ? groupByTask.get(entry.task.id) : entry.slice ? groupBySlice.get(entry.slice.key) : undefined
    if (entry.delivery && entry.delivery.attempts.length > 1) {
      const prior = entry.delivery.attempts.at(-2)!
      byEntryId.set(entry.id, { kind: 'succession', attemptNumber: entry.delivery.attempts.length,
        priorReason: prior.outcome === 'failed' ? '前序失败' : '前序派工' })
      continue
    }
    if (!entry.delivery && group && group.totalAttempts > 1 && group.priorAttempts.length > 0) {
      const prev = group.priorAttempts.at(-1)!
      byEntryId.set(entry.id, {
        kind: 'succession',
        attemptNumber: group.totalAttempts,
        priorReason: prev.reasonLabel
      })
      continue
    }
    const judgment = entry.slice && resolveSliceReviewJudgment(entry.slice, snapshot)
    if (judgment?.kind === 'in-progress') {
      byEntryId.set(entry.id, { kind: 'review', round: judgment.round })
      continue
    }
    if (entry.task && entry.task.dependsOn.length > 0) {
      const parentTask = entry.task.dependsOn.map((id) => taskById.get(id)).find((t): t is SwarmTask => Boolean(t))
      if (parentTask) {
        byEntryId.set(entry.id, {
          kind: 'sequential',
          parentTitle: taskHeading(parentTask.title) || parentTask.title,
          parentDone: taskOutcome(parentTask) === 'passed'
        })
        continue
      }
    }
    byEntryId.set(entry.id, null)
  }

  return { parallelGroups, byEntryId }
}

function checkToneToMark(tone: 'pass' | 'fail' | 'running' | 'warn' | 'muted'): TreeMarkKind {
  if (tone === 'pass') return 'pass'
  if (tone === 'fail') return 'fail'
  if (tone === 'running') return 'run'
  if (tone === 'warn') return 'wait'
  return 'dim'
}

export function buildExecutionTree(
  snapshot: Snapshot,
  entry: DeliveryEntry,
  detail: ReturnType<typeof buildDeliveryDetail>
): ExecutionStageNode[] | null {
  const { slice, progress, guidance } = entry
  if (!slice) return null
  if (slice.explore) {
    return [{
      id: JSON.stringify([snapshot.stream, snapshot.project, snapshot.selectedRun, entry.id, 'explore', slice.head]),
      phase: 'implementation',
      mark: 'dim',
      label: '探索模式',
      result: slice.head ? `当前 ${slice.head}` : '不合入主分支',
      defaultOpen: false,
      twigs: [],
      note: '仅记录探索结果与验证发现，不推分支、不开 PR。',
      verifiedChip: null,
      reportAction: false,
      postAction: null
    }]
  }
  if (entry.ended && !slice.ci?.merged && !isSliceVerifiedPass(slice) && slice.verify === 'unknown' && slice.crossReview === 'unknown') {
    return null
  }
  if (slice.stage === null && slice.verify === 'unknown' && slice.crossReview === 'unknown' && !slice.ci?.merged && !isSliceCircuitOpen(slice)) {
    return null
  }

  const stageScope = [snapshot.stream, snapshot.project, snapshot.selectedRun, entry.id]
  const stageId = (phase: string, head: string | null, round: number | null = null) =>
    JSON.stringify([...stageScope, phase, head, round])
  const nodes: ExecutionStageNode[] = []
  const review = detail.review!
  const verifiedPass = isSliceVerifiedPass(slice)

  const { previousHead: priorHead, previousChecks: groupedChecks } = detail
  let hasPriorRejection = false
  if (priorHead) {
    const priorRounds = detail.rounds.filter((r) => !r.beforeRescue && r.head === priorHead)
    const priorFailed = priorRounds.find((r) => r.desc.countsForBreaker || r.desc.code === 'REJECTED')
    const priorPassed = !priorFailed ? priorRounds.find((r) => r.desc.code === 'VERIFIED/PASS') : undefined
    hasPriorRejection = Boolean(priorFailed && !priorFailed.desc.processViolation)
    const priorVerify = snapshot.timeline.some((ev) => ev.slice === slice.key && ev.head === priorHead && ev.kind === 'verify-pass')
    const { post: priorReasonPost, nextCommitAt } = findRejectedRoundPost(snapshot, entry, slice, priorHead, priorFailed)
    const priorReworkPost = priorFailed && hasPriorRejection && priorFailed.at !== null
      ? findReworkAckForRound(snapshot, entry, priorHead, priorFailed.at, nextCommitAt)
      : null
    const twigs: ExecutionTwig[] = [
      { id: `prev-head:${priorHead}`, mark: 'past', label: priorHead, status: '历史提交', tone: 'muted' }
    ]
    if (groupedChecks) {
      for (const row of groupedChecks.rows) {
        twigs.push({
          id: `prev-check:${row.name}`, mark: 'past', label: row.name,
          status: '当时已通过', tone: 'muted', isCheck: true
        })
      }
    } else if (priorVerify) {
      twigs.push({ id: `prev-verify:${priorHead}`, mark: 'past', label: '本地验证', status: '当时已通过', tone: 'muted' })
    }
    const seenPriorRounds = new Set<string>()
    for (const r of priorRounds) {
      const rKey = `${r.round ?? 'x'}:${r.desc.label}`
      if (seenPriorRounds.has(rKey)) continue
      seenPriorRounds.add(rKey)
      if (/终审派发/.test(r.desc.label) && priorRounds.some((other) => other.round === r.round && other !== r && !/终审派发/.test(other.desc.label))) {
        continue
      }
      twigs.push({
        id: `prev-round:${r.id}`,
        mark: 'past',
        label: r.round !== null ? `终审 R${r.round}` : '独立终审',
        status: r.desc.label,
        tone: 'muted'
      })
    }
    if (priorReworkPost) {
      twigs.push({ id: `prev-rework:${priorHead}`, mark: 'past', label: '返工', status: '已接手返工', tone: 'muted' })
    }
    const historyResult = priorFailed
      ? `历史 · ${priorFailed.round !== null ? `第 ${priorFailed.round} 轮` : '审查'}退回`
      : priorPassed
        ? `历史 · ${priorPassed.round !== null ? `第 ${priorPassed.round} 轮` : '审查'}通过`
        : groupedChecks ? '检查回看' : `旧提交 ${priorHead}`
    nodes.push({
      id: stageId('history', priorHead),
      phase: 'history',
      mark: 'past',
      label: '上次提交',
      result: historyResult,
      defaultOpen: false,
      twigs,
      note: priorReasonPost?.body || priorFailed?.desc.detail || null,
      verifiedChip: null,
      reportAction: false,
      postAction: priorReasonPost
    })
  }

  if (slice.tier === 'L3' && slice.stage === 0) {
    nodes.push({
      id: stageId('planning', slice.head),
      phase: 'planning',
      mark: 'ask',
      label: 'Gate 1 规划',
      result: '待确认边界',
      defaultOpen: true,
      twigs: [],
      note: '与负责人对齐 L3 三行边界并完成 Gate 1 确认后再开始实现。',
      verifiedChip: null,
      reportAction: false,
      postAction: null
    })
    return nodes
  }

  const dirtyDev = isDirtyWorktreeInProgress(slice, snapshot)

  const hasVerifyOrLater = !dirtyDev && ((slice.stage !== null && slice.stage >= 2) ||
    slice.verify !== 'unknown' || review.kind !== 'not-started' || isSliceCircuitOpen(slice) || Boolean(slice.ci))
  if (dirtyDev || (slice.stage !== null && slice.stage >= 1)) {
    const implLive = dirtyDev || (!hasVerifyOrLater && !entry.ended)
    const implMark: TreeMarkKind = !implLive
      ? 'commit'
      : guidance.decisionKind === 'question'
        ? 'ask'
        : entry.attention === 'exception'
          ? 'fail'
          : hasSliceLiveRunEvidence(snapshot, slice)
            ? 'run'
            : 'dim'
    const implResult = dirtyDev
      ? '有未提交改动'
      : !implLive
        ? (slice.head ? `已提交 ${slice.head}` : '已提交改动')
        : deliveryStage(snapshot, entry).label
    const latestDecision = snapshot.decisions
      .filter((d) => d.slice === slice.key)
      .sort((a, b) => b.at - a.at)[0] ?? null
    const implNoteParts = [
      dirtyDev && slice.head ? `基于 ${slice.head} 继续开发，工作树有未提交的产品改动。` : null,
      slice.diffScope ? `改动 ${slice.diffScope.files} 个文件 · 新增 ${slice.diffScope.added} 行` : null,
      latestDecision ? `决策：${latestDecision.decision}` : null
    ].filter(Boolean)
    nodes.push({
      id: stageId('implementation', slice.head),
      phase: 'implementation',
      mark: implMark,
      label: dirtyDev ? '开发中' : hasPriorRejection ? '返工提交' : '实现',
      result: implResult,
      defaultOpen: implLive && implNoteParts.length > 0,
      twigs: [],
      note: implNoteParts.join(' · ') || null,
      verifiedChip: null,
      reportAction: false,
      postAction: null
    })
  }

  const verifyGaps = slice.deliveryGaps.filter((gap) => !/^(?:缺失检查|过期检查)\s*·/.test(gap.trim()))
  const showVerify = (slice.stage !== null && slice.stage >= 2) ||
    slice.verify !== 'unknown' || detail.verification.length > 0 || slice.deliveryGaps.length > 0
  if (showVerify) {
    const vRows = detail.verification
    const twigs: ExecutionTwig[] = groupedChecks ? [] : vRows.map((row) => ({
      id: `chk:${row.name}:${row.applicability}:${row.status ?? 'none'}`,
      mark: checkToneToMark(row.tone),
      label: row.name,
      status: checkTwigLabel(row),
      tone: row.tone,
      isCheck: true
    }))
    if (!twigs.length && !groupedChecks) {
      const fallbackTone: ExecutionTwig['tone'] = dirtyDev
        ? 'muted'
        : slice.verify === 'pass'
          ? 'pass'
          : slice.verify === 'fail' || slice.verify === 'invalid'
            ? 'fail'
            : slice.verify === 'pending'
              ? 'running'
              : slice.verify === 'stale'
                ? 'warn'
                : 'muted'
      twigs.push({
        id: `chk:summary:${slice.verify}`,
        mark: checkToneToMark(fallbackTone),
        label: slice.verifySummary?.name?.trim() || '本地验证',
        status: verifyBadgeLabel(slice, snapshot),
        tone: fallbackTone,
        isCheck: true
      })
    }
    if (!dirtyDev) {
      for (const gap of slice.deliveryGaps) {
        if (/^(?:缺失检查|过期检查)\s*·/.test(gap.trim())) {
          const alreadyNamed = twigs.some((t) => gap.includes(t.label))
          if (alreadyNamed) continue
        }
        if (slice.verify === 'fail' || hasBlockingDeliveryGap(slice) || slice.verify === 'pending') {
          if (!twigs.some((t) => t.status === gap || t.label === gap)) {
            twigs.push({
              id: `gap:${gap}`,
              mark: 'wait',
              label: '交付缺口',
              status: clipPathLine(gap, 80),
              tone: 'warn'
            })
          }
        }
      }
    }
    const baselineBad = slice.baselineStatus === 'base_behind' || slice.baselineStatus === 'baseline_stale'
    const verifyMark: TreeMarkKind = dirtyDev
      ? 'dim'
      : slice.verify === 'fail' || slice.verify === 'invalid'
        ? 'fail'
        : baselineBad
          ? 'wait'
          : isRunningVerification(slice)
            ? 'run'
            : slice.verify === 'pass'
              ? 'pass'
              : slice.verify === 'stale' || slice.verify === 'pending'
                ? (entry.attention === 'normal' ? 'dim' : 'wait')
                : 'dim'
    const passCount = vRows.filter((r) => r.tone === 'pass').length
    const runCount = vRows.filter((r) => r.tone === 'running').length
    const missCount = vRows.filter((r) => r.applicability === 'missing' || r.applicability === 'stale').length
    let verifyResult: string
    if (dirtyDev || (slice.verify === 'stale' && entry.result === 'merged')) {
      verifyResult = verifyBadgeLabel(slice, snapshot)
    } else if (slice.verify === 'pass' && !baselineBad) {
      if (slice.verifyReusedFrom) verifyResult = `复用 · ${slice.verifyReusedFrom}`
      else if (vRows.length > 1) verifyResult = `${passCount} 项通过`
      else if (vRows.length === 1) verifyResult = `${vRows[0]!.name} ${vRows[0]!.label}`
      else verifyResult = '已通过'
    } else if (isRunningVerification(slice)) {
      const tally = [
        passCount ? `${passCount} 通过` : null,
        runCount ? `${runCount} 运行` : null,
        missCount ? `${missCount} 缺结果` : null
      ].filter(Boolean).join(' · ')
      verifyResult = tally || '验证中'
    } else {
      verifyResult = verifyBadgeLabel(slice, snapshot)
    }
    const baselineNote = verificationBaselineNote(slice, snapshot)
    const previousReceipt = !groupedChecks && slice.verify === 'stale' && slice.verifyHead && slice.verifyHead !== slice.head
    const verifyNoteParts = dirtyDev
      ? [`${slice.verifyHead} 的验单不适用于未提交改动。`]
      : [
          slice.verifyReusedFrom ? `同树复用 · 来自 ${slice.verifyReusedFrom}` : null,
          slice.verify === 'pass' && slice.head && !slice.verifyReusedFrom ? `结果适用于 ${slice.head}` : null,
          previousReceipt ? `总验单对应 ${slice.verifyHead}${entry.result === 'merged' ? '' : '，当前提交待取得适用验单'}。` : null,
          baselineNote ? `${baselineNote}。` : null,
          slice.verify === 'fail' && slice.deliveryGaps.some((g) => /^(?:缺失检查|过期检查)\s*·/.test(g.trim()))
            ? slice.deliveryGaps.filter((g) => /^(?:缺失检查|过期检查)\s*·/.test(g.trim())).join(' · ')
            : null,
          verifyGaps.length && slice.verify !== 'pass' ? verifyGaps.join(' · ') : null
        ].filter(Boolean)
    const verifyDefaultOpen = verifyMark !== 'pass' || (slice.verify === 'fail' && twigs.length > 0)
    nodes.push({
      id: stageId('verification', slice.head),
      phase: 'verification',
      mark: verifyMark,
      label: dirtyDev ? '本地验证' : hasPriorRejection ? '重新验证' : '本地验证',
      result: verifyResult,
      defaultOpen: verifyDefaultOpen,
      twigs,
      note: verifyNoteParts.join(' ') || null,
      verifiedChip: null,
      reportAction: false,
      postAction: null
    })
  }

  const suppressStaleReviewInStage2 = slice.stage === 2 && review.kind === 'stale' && !isSliceCircuitOpen(slice) && Boolean(priorHead)
  const showReview = !suppressStaleReviewInStage2 && (
    review.kind !== 'not-started' || (slice.stage !== null && slice.stage >= 3) ||
    isSliceCircuitOpen(slice) || hasBlockingDeliveryGap(slice) || (dirtyDev && slice.reviewRestartRequired)
  )
  if (showReview) {
    const circuit = isSliceCircuitOpen(slice)
    const dirtyReviewRestart = dirtyDev && slice.reviewRestartRequired
    const reviewFail = !dirtyReviewRestart && (circuit || isFailedReview(review) || review.kind === 'invalid-receipt' || review.kind === 'invalid-report')
    const reviewMark: TreeMarkKind = dirtyReviewRestart
      ? 'dim'
      : reviewFail
        ? 'fail'
        : review.kind === 'in-progress'
          ? 'run'
          : review.kind === 'pass' && !hasBlockingDeliveryGap(slice)
            ? 'pass'
            : review.kind === 'awaiting-review-evidence' || review.kind === 'unverified-pass' ||
              review.kind === 'settled-void' || review.kind === 'stale' || hasBlockingDeliveryGap(slice)
              ? 'wait'
              : 'dim'
    const currentRound = review.kind !== 'stale' && review.kind !== 'not-started' ? review.round : null
    const reviewLabel = circuit
      ? '独立审查'
      : currentRound !== null && currentRound >= 2
        ? `R${currentRound} 复审`
        : '独立终审'
    let reviewResult: string
    if (dirtyReviewRestart) {
      reviewResult = '提交验证后需重新终审'
    } else if (circuit) {
      reviewResult = circuitBadgeText(slice)
    } else if (review.kind === 'in-progress') {
      reviewResult = review.label
    } else if (isFailedReview(review)) {
      const count = slice.blockingFindings.length
      reviewResult = review.processViolation ? review.label : currentRound !== null
        ? `R${currentRound} · ${count > 0 ? `${count} 项阻塞` : '未通过'}`
        : count > 0 ? `${count} 项阻塞` : '未通过'
    } else if (review.kind === 'pass') {
      if (hasBlockingDeliveryGap(slice)) reviewResult = '交付条件未齐'
      else if (detail.resolvedPriorBlocking) reviewResult = `R${currentRound ?? 2} 通过 · 解决 ${detail.resolvedPriorBlocking} 项`
      else if (detail.reviewReusedFrom) reviewResult = `同树复用 ${detail.reviewReusedFrom}`
      else reviewResult = review.label
    } else {
      reviewResult = review.badgeLabel
    }

    const twigs: ExecutionTwig[] = []
    const reviewerName = entry.participants.reviewer
      ? (entry.participants.reviewer.engine?.trim() || formatEngineModel(entry.participants.reviewer))
      : null
    if (!dirtyReviewRestart && review.kind !== 'not-started') {
      const reviewerStatus = review.kind === 'in-progress'
        ? (currentRound !== null && currentRound >= 2 ? '复核中' : '审查中')
        : review.opinion === 'pass'
          ? review.kind === 'pass' ? '通过' : '原审查意见通过'
          : review.opinion === 'fail' ? '未通过' : review.badgeLabel
      twigs.push({
        id: `rev:actor:${currentRound ?? 'x'}:${review.kind}`,
        mark: review.kind === 'in-progress' ? 'run' : review.opinion === 'pass' ? 'pass' : review.opinion === 'fail' ? 'fail' : 'wait',
        label: reviewerName ?? '终审成员',
        status: reviewerName ? reviewerStatus : `归属未确认 · ${reviewerStatus}`,
        tone: review.kind === 'in-progress' ? 'running' : review.opinion === 'pass' ? 'pass' : review.opinion === 'fail' ? 'fail' : 'warn'
      })
    }
    if (!dirtyReviewRestart && detail.resolvedPriorBlocking) {
      twigs.push({
        id: `rev:resolved:${detail.resolvedPriorBlocking}`,
        mark: 'pass',
        label: '原阻塞项',
        status: `已解决 ${detail.resolvedPriorBlocking} 项`,
        tone: 'pass'
      })
    }
    if (!dirtyReviewRestart && detail.repair) {
      if (detail.repair.reason && detail.repair.reason !== guidance.decisionHeadline) {
        twigs.push({
          id: `rev:blocking:${detail.repair.reason.slice(0, 24)}`,
          mark: 'fail',
          label: slice.blockingFindings.length > 1 ? `阻塞项（共 ${slice.blockingFindings.length} 项）` : '阻塞项',
          status: clipPathLine(detail.repair.reason, 56),
          tone: 'fail'
        })
      }
      if (!detail.repair.acknowledgment) {
        twigs.push({
          id: 'rev:rework:unconfirmed',
          mark: 'dim',
          label: '返工',
          status: '接手未确认',
          tone: 'muted'
        })
      }
    } else if (!dirtyReviewRestart && circuit && slice.blockingFindings.length > 0) {
      twigs.push({
        id: 'rev:circuit:blocking',
        mark: 'fail',
        label: slice.blockingFindings.length > 1 ? `阻塞项（共 ${slice.blockingFindings.length} 项）` : '阻塞项',
        status: clipPathLine(slice.blockingFindings[0]!, 56),
        tone: 'fail'
      })
    }
    if (!dirtyReviewRestart && hasBlockingDeliveryGap(slice)) {
      for (const gap of slice.deliveryGaps) {
        twigs.push({ id: `rev:gap:${gap}`, mark: 'wait', label: '交付缺口', status: clipPathLine(gap, 72), tone: 'warn' })
      }
    }
    const reviewNoteParts = dirtyReviewRestart
      ? ['派工规格已变更，旧终审仅属历史；提交改动并重新本地验证后需重新发起独立终审。']
      : [
          detail.reviewReusedFrom ? `同树复用 · 来自 ${detail.reviewReusedFrom}` : null,
          review.kind === 'in-progress' && slice.head ? `送审提交 · ${slice.head}` : null,
          !circuit && slice.failures !== null && slice.failures > 0 && reviewFail
            ? `当前连续失败 ${slice.failures} / ${CIRCUIT_LIMIT} 轮。`
            : null,
          review.kind === 'settled-void' || review.kind === 'invalid-receipt' || review.kind === 'invalid-report' || review.kind === 'unverified-pass' || review.kind === 'stale'
            ? review.detail
            : null
        ].filter(Boolean)
    nodes.push({
      id: stageId('review', slice.head, currentRound),
      phase: 'review',
      mark: reviewMark,
      label: reviewLabel,
      result: reviewResult,
      defaultOpen: !dirtyReviewRestart && reviewMark !== 'pass',
      twigs,
      note: reviewNoteParts.join(' ') || null,
      verifiedChip: verifiedPass ? `✓ 已验审:${slice.head ?? 'HEAD'}` : null,
      reportAction: Boolean(slice.reportRef),
      postAction: null
    })
  }

  const isCiBlocked = guidance.decisionKind === 'ci-blocked'
  const showCi = slice.pr != null || slice.ci != null || (slice.stage !== null && slice.stage >= 4) ||
    isCiBlocked || Boolean(slice.mergeRestriction) || Boolean(progress?.hasPr) || Boolean(progress?.hasCiReady)
  if (showCi) {
    const prLabel = formatSlicePr(slice) ?? 'PR / CI'
    const ciBoundToHead = isCiBoundToHead(slice, snapshot)
    let ciMark: TreeMarkKind = 'dim'
    let ciResult = 'PR 已关联'
    let ciNote: string | null = null
    const mergeHistory = historicalPrMerge(slice, snapshot)
    if (entry.result === 'merged') {
      ciMark = 'pass'
      ciResult = '已合并'
      ciNote = `${prLabel} 已合入${slice.targetBranch ?? '目标分支'}。`
    } else if (dirtyDev) {
      ciMark = 'dim'
      ciResult = mergeHistory ? '合并范围待确认' : '待新提交后更新'
      ciNote = mergeHistory
        ? '提交改动后重新验证并核对关联 PR。'
        : '当前工作树有未提交改动，待提交验证并推送后同步更新 PR 检查。'
    } else if (isCiBlocked) {
      ciMark = 'fail'
      ciResult = 'CI 受阻'
      ciNote = entry.intervention?.detail ?? null
    } else if (slice.mergeRestriction) {
      ciMark = 'wait'
      ciResult = '暂不能合并'
      ciNote = `合并条件受限：${slice.mergeRestriction}`
    } else if (slice.ci?.status === 'unconfirmed') {
      ciMark = 'wait'
      ciResult = 'CI 结果待确认'
      ciNote = '当前提交尚未确认新的 CI 监听回执，请复核后再放行。'
    } else if (slice.ci?.status === 'waiting') {
      ciMark = 'run'
      ciResult = '等待 CI'
      ciNote = ciBoundToHead
        ? `正在监听 ${slice.head} 的 CI 检查结果。`
        : `${prLabel} 尚无 CI 结论，监听回执未确认对应本地提交。`
    } else if (slice.ci?.status === 'ready' || (!slice.ci && progress?.hasCiReady)) {
      if (canConfirmMerge(slice, snapshot)) {
        ciMark = 'pass'
        ciResult = 'CI 已就绪'
        ciNote = ciBoundToHead || (!slice.ci && progress?.hasCiReady && slice.head)
          ? `CI 就绪，对应提交 ${slice.head}。`
          : `${prLabel} 的 CI 检查已就绪。`
      } else {
        ciMark = 'wait'
        ciResult = ACCEPTANCE_INCOMPLETE_LABEL
        ciNote = acceptanceDetail(slice, snapshot)
      }
    } else if (slice.ci?.status === 'closed') {
      ciMark = 'dim'
      ciResult = mergeHistory ? '合并范围待确认' : progress?.hasPr ? 'PR 已关联' : 'PR 已关闭或合并'
      ciNote = mergeHistory ? null : '关联 PR 已关闭，尚无合并入主分支的记录。'
    } else {
      ciMark = 'dim'
      ciResult = 'PR 已关联'
      ciNote = '请复核当前提交的 CI 和评审状态。'
    }
    nodes.push({
      id: stageId('ci', slice.head),
      phase: 'ci',
      mark: ciMark,
      label: prLabel,
      result: ciResult,
      defaultOpen: ciMark === 'fail' || ciMark === 'wait' || ciMark === 'run',
      twigs: [],
      note: [ciNote, mergeHistory].filter(Boolean).join(' ') || null,
      verifiedChip: null,
      reportAction: false,
      postAction: isCiBlocked ? entry.intervention?.post ?? null : null
    })
  }

  if (guidance.decisionKind === 'gate' && slice.stage === 5) {
    nodes.push({
      id: stageId('release', slice.head),
      phase: 'release',
      mark: 'ask',
      label: 'Gate 2',
      result: MERGE_READY_LABEL,
      defaultOpen: false,
      twigs: [],
      note: '当前面板仅核对证据，请在原会话确认是否放行并合并。',
      verifiedChip: null,
      reportAction: false,
      postAction: null
    })
  }

  return nodes
}

type DeliveryRoundEntry = SliceReviewEntry & {
  roundKey: string | null
  beforeRescue?: boolean
  reviewId?: string
  report?: BoardPost
  reportSummary?: string
}

function roundReport(snapshot: Snapshot, review: DeliveryReview) {
  return snapshot.board.find((post) => post.id === review.postId && post.kind === 'inbox' &&
    post.type.toLowerCase() === 'worker_done' && post.reviewId === review.id &&
    post.taskId === review.taskId && post.dispatchId === review.dispatchId)
}

export function deliveryReviewLabel(snapshot: Snapshot, entry: DeliveryEntry) {
  const record = entry.delivery
  if (!record) return null
  const current = currentDeliveryReview(record)
  const round = current ?? record.reviews.find((review) =>
    review.attemptId === record.currentAttemptId && review.applicability !== 'historical')
  if (!round) return record.reviews.length ? { text: '历史独审', tone: 'neutral' } : null
  const prefix = round.round === null ? '独审' : `第 ${round.round} 轮`
  const executing = !entry.ended && isDeliveryReviewExecuting(snapshot, current) &&
    (!entry.slice || !isSliceCircuitOpen(entry.slice) && !isDirtyWorktreeInProgress(entry.slice, snapshot))
  const state = round.postId && round.status === 'pending' ? 'unconfirmed'
    : !current && round.status === 'pass' ? 'unconfirmed'
    : round.status === 'pending' && !executing ? 'waiting' : round.status
  const [status, tone] = {
    pass: ['通过', 'pass'], fail: ['退回', 'rework'], pending: ['审查中', 'active'], unconfirmed: ['待核对', 'neutral'],
    waiting: ['等待审查', 'neutral']
  }[state]
  return { text: `${prefix} · ${status}`, tone }
}

export function deliveryReviewHistory(snapshot: Snapshot, entry: DeliveryEntry): DeliveryRoundEntry[] {
  const { slice, delivery } = entry
  const stageScope = [snapshot.stream, snapshot.project, snapshot.selectedRun, entry.id]
  const live = slice ? sliceReviewHistory(snapshot, slice) : []
  const liveRound = (item: SliceReviewEntry): DeliveryRoundEntry => ({
    ...item,
    roundKey: item.head !== null && item.round !== null ? JSON.stringify([...stageScope, item.head, item.round]) : null
  })
  if (!delivery) return live.map(liveRound)
  const current = currentDeliveryReview(delivery)
  const executing = !entry.ended && isDeliveryReviewExecuting(snapshot, current)
  const judgment = slice && resolveSliceReviewJudgment(slice, snapshot)
  const posts = new Map(snapshot.board.map((post) => [post.id, post]))
  const history = live.filter((item) => {
    const post = posts.get(item.id)
    return post && !post.deliveryId && (item.kind === 'unlock' || item.desc.isVoid || item.desc.processViolation)
  }).map(liveRound)
  const rescue = circuitHandoff(delivery)
  for (const round of delivery.reviews) {
    const status = { pass: 'VERIFIED', fail: 'REJECTED', pending: 'STARTED', unconfirmed: 'UNKNOWN' }[round.status]
    const verdict = { pass: 'PASS', fail: 'FAIL', pending: 'PENDING', unconfirmed: null }[round.status]
    const head = round.head.slice(0, 8)
    const metric = live.find((item) => {
      const post = posts.get(item.id)
      return post?.deliveryId === delivery.id && post.reviewId === round.id && post.type !== 'STARTED'
    })
    const exceptional = metric && (metric.desc.isVoid || metric.desc.processViolation)
    const report = roundReport(snapshot, round)
    history.push({
      id: metric?.id ?? round.id, reviewId: round.id, kind: 'review', round: round.round, head, at: round.at,
      ...(rescue && round.attemptId !== rescue.next.dispatchId && { beforeRescue: true }),
      roundKey: JSON.stringify([...stageScope, round.id, round.attemptId, round.head]),
      report, reportSummary: round.reportSummary || report?.body,
      desc: exceptional ? metric.desc : round === current && judgment?.kind === 'awaiting-review-evidence'
        ? { code: status, label: judgment.badgeLabel, detail: judgment.detail, tone: judgment.tone, isVoid: false, countsForBreaker: false }
        : describeReviewState({ status, verdict, round: round.round, head,
          currentHead: delivery.currentHead?.slice(0, 8) ?? null, historical: round.applicability === 'historical',
          rejectionReason: round.reason ?? undefined, isLiveOpenRound: round === current && executing }, entry.result === 'merged')
    })
  }
  return history.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
}

export function addRoundReport(ctx: SwarmViewContext, el: HTMLElement, item: Pick<DeliveryRoundEntry, 'report' | 'reportSummary'>,
  label = '查看该轮回报') {
  if (item.reportSummary) el.append(element('p', item.reportSummary, 'delivery-review-summary'))
  const post = item.report
  if (!post) return
  const button = element('button', label, 'link-btn')
  button.type = 'button'
  button.dataset.action = 'open-delivery-round-post'
  button.dataset.postId = post.id
  button.addEventListener('click', () => void ctx.openPostDetail(post, null, button))
  el.append(button)
}

function deliveryHistoryFold(className: string, label: string): HTMLDetailsElement {
  const fold = element('details', undefined, `delivery-history-fold ${className}`)
  const summary = element('summary')
  summary.append(swarmIcon('chevron', 12), document.createTextNode(label))
  fold.append(summary)
  return fold
}

export function circuitHistory(snapshot: Snapshot, entry: DeliveryEntry) {
  const record = entry.delivery
  const current = currentAttempt(record)
  const handoff = current?.circuitStop ? undefined : latestCircuitHandoff(record)
  const prior = handoff?.prior ?? current
  const stop = prior?.circuitStop
  if (!prior || !stop || !record) return
  const roster = normalizedRoster(snapshot)
  const index = deliveryIndex(snapshot)
  const actor = (key: string) => roster.find((member) => member.key === key)
  const engine = (key: string) => actor(key)?.modelEvidence?.runtime?.engine
  const name = (key: string, role: string) => {
    const number = handoff && engine(handoff.next.member) === engine(prior.member)
      ? `（派工 ${record.attempts.findIndex((attempt) => attempt.member === key) + 1}）` : ''
    return [role + number, engine(key)].filter(Boolean).join(' ')
  }
  const why = `${stop.failures} 轮独审退回${stop.premise ? '，前提存疑' : ''}`
  const stopped = `${why}，${name(prior.member, '原执行者')} 熔断停工。`
  const rows: string[] = []
  const attempts = handoff ? [prior, handoff.next] : [prior]
  if (handoff && current && current !== handoff.next) attempts.push(current)
  for (const attempt of attempts) {
    const member = actor(attempt.member)
    const tree = index.tasks.get(attempt.taskId)?.detail?.attempt?.worktreeKey
    const label = (tree && index.slices.get(tree)?.label) || member?.label || '工作树待核实'
    const when = attempt === prior ? attempt.completedAt : attempt.startedAt
    const position = record.attempts.indexOf(attempt) + 1
    const settings = formatModelEvidence(member?.modelEvidence ?? {})
    const event = attempt === prior ? '原执行结束' : attempt === handoff?.next ? '接手派工' : '后续派工'
    rows.push([when && formatClock(when), `派工 ${position}`, event, label].filter(Boolean).join(' · '),
      ...settings.length ? settings : ['执行配置待核实'])
    if (attempt === prior) {
      for (const review of record.reviews.filter((item) => item.attemptId === prior.dispatchId && item.status === 'fail').reverse()) {
        rows.push(`第 ${review.round ?? '?'} 轮退回 · ${review.reason || review.reportSummary || '原因待核实'}`)
      }
      if (stop.premise) rows.push(`共享前提存疑 · ${stop.premise}`)
    }
  }
  if (!handoff) return { title: stopped + '接手待核实。', rows }
  const { next } = handoff
  const active = current ?? next
  const pending = currentDeliveryReview(record)
  const state = active.report.state === 'delivered' ? active.report.outcome === 'failed' ? '已回报失败' : '已回报完成'
    : isDeliveryReviewExecuting(snapshot, pending) ? '独审中'
    : pending?.status === 'pending' && !pending.postId ? '等待独审'
    : !entry.ended && index.working.has(active.member) ? '执行中' : '进度待核实'
  const wait = entry.guidance.isWaitingOnHuman || entry.attention === 'human' ? '需要你处理'
    : entry.guidance.decisionKind || entry.attention === 'exception' ? '仍有阻塞' : '无需你操作'
  const review = deliveryReviewLabel(snapshot, entry)?.text
  rows.push(`当前 · ${state} · ${!record.reviews.some((round) => round.attemptId === active.dispatchId)
    ? '尚无本次独审记录' : review ?? '独审待核实'}`)
  const followUp = active === next ? '' : `${name(active.member, '后续执行者')} `
  return { title: `${stopped}${name(next.member, '新执行者')} 已接手，${followUp}${state}。${wait}。`, rows }
}

function compactReportLine(text: string | null | undefined): string | undefined {
  const lines = text?.split(/\n+/).map((line) => line.trim()).filter(Boolean) ?? []
  const line = lines.find((part) => /\p{Script=Han}/u.test(part)) ?? lines[0]
  return line ? clipPathLine(compactEvidenceText(line), 112) : undefined
}

function reviewRoundSummary(item: DeliveryRoundEntry, review: DeliveryReview): string {
  const { desc } = item
  if (desc.isVoid || desc.processViolation || desc.code === 'REJECTED/MISSING_REPORT') return desc.detail
  const reason = review.status === 'fail' ? review.reason?.trim() : null
  return reason || item.reportSummary || desc.detail
}

function syncDeliveryReviewSection(
  ctx: SwarmViewContext, mount: FocusCardMount, entry: DeliveryEntry, history: DeliveryRoundEntry[], rerender: () => void
) {
  const { reviewSection } = mount
  const record = entry.delivery!
  const rounds = history.filter((item) => item.reviewId !== undefined)
  const selected = rounds.find((item) => item.reviewId === ctx.deliveryReviewId)
  const current = deliveryReviewLabel(ctx.snapshot, entry)
  const latest = rounds.find((item) => item.reviewId === currentDeliveryReview(record)?.id) ?? rounds[0]
  const featured = selected ?? latest
  const signature = JSON.stringify([entry.id, selected?.reviewId, featured?.reviewId, current, rounds,
    record.attempts.map(({ dispatchId }) => dispatchId)])
  if (signature === mount.reviewSig) return
  mount.reviewSig = signature
  const wasOpen = reviewSection.dataset.entryId === entry.id && reviewSection.querySelector<HTMLDetailsElement>('.delivery-review-history')?.open
  reviewSection.dataset.entryId = entry.id
  const selectRound = (id: string | null, returnTo: string) => {
    ctx.deliveryReviewId = id
    rerender()
    const button = findDeliveryRoundControl(reviewSection, returnTo)
    const fold = reviewSection.querySelector<HTMLDetailsElement>('.delivery-review-history')
    if (fold && button && fold.contains(button)) fold.open = true
    button?.focus()
  }
  const children: HTMLElement[] = [mount.reviewHeading]
  mount.reviewHeading.textContent = latest ? `独审记录（${rounds.length} 轮）` : '暂无独审记录'
  if (selected && selected !== latest) {
    const comparison = element('div', undefined, 'delivery-round-comparison')
    comparison.append(element('span',
      `查看第 ${selected.round ?? '—'} 轮 · ${selected.head ?? '提交待核'} · 当前 ${current?.text ?? '结论待核'}`))
    const reset = element('button', '返回最新', 'link-btn')
    reset.type = 'button'
    reset.dataset.action = 'return-latest-review'
    reset.addEventListener('click', () => selectRound(null, selected.reviewId!))
    comparison.append(reset)
    children.push(comparison)
  }

  const renderRound = (item: DeliveryRoundEntry, featuredRound: boolean) => {
    const review = record.reviews.find(({ id }) => id === item.reviewId)!
    const attempt = record.attempts.findIndex(({ dispatchId }) => dispatchId === review.attemptId)
    const row = element('li', undefined, 'delivery-round')
    row.dataset.reviewId = review.id
    if (featuredRound) row.setAttribute('aria-current', 'true')
    const button = element('button', undefined, 'delivery-round-toggle')
    button.type = 'button'
    button.dataset.action = 'view-delivery-round'
    button.dataset.reviewRound = review.id
    button.setAttribute('aria-expanded', String(featuredRound))
    button.setAttribute('aria-pressed', String(item === selected))
    button.append(element('strong', item.round === null ? '独审' : `第 ${item.round} 轮独审`),
      element('span', item.head ?? '提交待核', 'mono'),
      element('span', attempt === 0 ? '首次实施' : attempt < 0 ? '派工待核'
        : record.attempts[attempt]?.followUpOf ? '续派实施' : `接手实施 ${attempt}`, 'muted'),
      element('span', item.desc.label, `delivery-review-status is-${review.status === 'pending' ? item.desc.tone : review.status}`))
    button.addEventListener('click', () => selectRound(item === selected ? null : review.id, review.id))
    row.append(button)
    const summary = element('div', undefined, 'delivery-round-body')
    const note = reviewRoundSummary(item, review)
    const historyNote = review.status === 'fail' ? note : review.reason
    const reportSummary = featuredRound ? compactReportLine(note)
      : historyNote ? compactEvidenceText(historyNote) : undefined
    addRoundReport(ctx, summary, { report: item.report, reportSummary }, '查看原文')
    if (featuredRound && review.postId && !item.report) {
      summary.append(element('p', '该轮原文未在已读范围内。', 'muted'))
    }
    if (summary.childNodes.length) row.append(summary)
    return row
  }

  if (featured) {
    const visible = element('ol', undefined, 'delivery-round-list')
    visible.append(renderRound(featured, true))
    children.push(visible)
  }
  if (rounds.length > 1) {
    const fold = deliveryHistoryFold('delivery-review-history', `历史独审记录 · 其余 ${rounds.length - 1} 轮`)
    fold.open = Boolean(wasOpen || (selected && selected !== latest))
    const list = element('ol', undefined, 'delivery-round-list')
    for (const item of rounds) {
      if (item !== featured) list.append(renderRound(item, false))
    }
    fold.append(list)
    children.push(fold)
  } else if (rounds.length === 1) {
    children.push(element('p', '暂无更早的独审记录', 'delivery-history-note muted'))
  }
  replaceViewChildren(reviewSection, ...children)
}

function findDeliveryRoundControl(root: HTMLElement, id: string) {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('[data-review-round]'))
    .find((button) => button.dataset.reviewRound === id)
}

export function buildDeliveryDetail(snapshot: Snapshot, entry: DeliveryEntry) {
  const { slice, guidance } = entry
  const review = slice ? resolveSliceReviewJudgment(slice, snapshot) : null
  const resolvedPriorBlocking = review?.kind === 'pass' && slice?.head && slice.lastRound?.head === slice.head &&
    slice.lastRound.status === 'VERIFIED' && slice.lastRound.verdict === 'PASS'
    ? slice.lastRound.attribution?.priorBlockingResolved ?? null : null
  const heroReportPost = entry.ended ? findHeroReportPost(snapshot, entry) : null
  const repair = slice && review && !review.processViolation && isFailedReview(review) ? {
    acknowledgment: repairAcknowledgment(snapshot, entry, review),
    reason: slice.blockingFindings[0] ?? null
  } : null
  const verification = slice ? verificationCheckViews(slice, snapshot) : []
  const record = entry.delivery
  const rounds = deliveryReviewHistory(snapshot, entry)
  const previousHead = rounds.find((round) => !round.beforeRescue && round.kind === 'review' && round.head && slice?.head && round.head !== slice.head)?.head ??
    (slice?.verify === 'stale' && slice.head && slice.verifyHead !== slice.head ? slice.verifyHead : null) ??
    verification.find((row) => row.applicability === 'previous')?.check?.head ?? null
  const previousChecks = !entry.ended && entry.attention === 'normal' &&
    slice?.stage === 2 && slice.verify === 'stale' &&
    slice.head && slice.verifyHead && slice.verifyHead !== slice.head &&
    previousHead === slice.verifyHead &&
    !slice.verifyReusedFrom && !slice.baselineStatus && !slice.deliveryGaps.length &&
    verification.length > 1 && verification.every((row) =>
      row.applicability === 'previous' && row.check?.head === slice.verifyHead &&
      row.status === 'PASS' && row.check.exitCode === 0)
    ? { head: slice.verifyHead, rows: verification }
    : null
  return {
    attention: entry.attention,
    record: record ?? null,
    execution: deriveTaskExecution(snapshot, entry),
    guidance,
    verification,
    previousHead,
    previousChecks,
    review,
    reviewReusedFrom: review?.kind === 'pass' ? slice?.reviewReusedFrom ?? null : null,
    rounds,
    resolvedPriorBlocking,
    repair,
    participants: entry.participants,
    heroReportPost,
    recent: buildRecentProgressEvents(snapshot, entry, heroReportPost, repair?.acknowledgment ?? null),
    conclusion: buildDeliveryConclusion(entry)
  }
}

export function renderDeliveryEvidence(ctx: SwarmViewContext, entry: DeliveryEntry, includeReviews = true, inline = false): HTMLElement | null {
  const record = entry.delivery
  if (!record) return null
  const root = element('section', undefined, 'inspector-subblock')
  if (!inline) root.append(element('h3', entry.title, 'inspector-subheading'))
  if (record.kind === 'explore') root.append(element('p', '只读演练', 'muted'))
  const attempts = element('ol', undefined, 'delivery-attempt-list')
  for (const [i, attempt] of record.attempts.entries()) {
    const report = attempt.report
    const text = report.state === 'delivered' ? '报告已送达' : report.state === 'unconfirmed' ? '报告待核' : '待回报'
    const outcome = attempt.outcome === 'failed' ? '执行未完成' : attempt.ended ? '执行已结束' : '执行未结束或待核'
    const role = record.kind === 'explore' ? '演练' : record.kind === 'unresolved' ? '派工'
      : i === 0 ? '首次实施' : attempt.followUpOf ? '续派实施' : '接手实施'
    const head = attempt.version?.reported?.slice(0, 8) ??
      (record.kind === 'implementation' && report.state === 'delivered' ? '版本待核' : null)
    const item = element('li')
    item.append(element('strong', role),
      element('span', [outcome, text, head, attempt.startedAt !== null ? formatClock(attempt.startedAt) : null].filter(Boolean).join(' · '), 'muted'))
    if (report.state === 'delivered') {
      const post = ctx.snapshot.board.find((item) => item.id === report.postId && item.deliveryId === record.id &&
        item.dispatchId === attempt.dispatchId && item.kind === 'inbox' && item.type.toLowerCase() === 'worker_done')
      addRoundReport(ctx, item, { report: post, reportSummary: inline && report.summary
        ? compactEvidenceText(report.summary) : report.summary }, '查看实施回报')
    }
    attempts.append(item)
  }
  if (attempts.childNodes.length) root.append(attempts)
  const rounds = element('ol')
  const currentReview = currentDeliveryReview(record)
  for (const review of includeReviews ? record.reviews : []) {
    const pendingLabel = !entry.ended && review === currentReview && isDeliveryReviewExecuting(ctx.snapshot, review) ? '审查中'
      : review.postId ? '待核实' : '等待审查'
    const outcome = { pass: '通过', fail: '退回', pending: pendingLabel, unconfirmed: '待核实' }[review.status]
    const applicability = { current: '覆盖当前版本', historical: '历史版本', unknown: '适用性待核' }[review.applicability]
    const item = element('li', `独审${review.round === null ? '' : ` R${review.round}`} · ${outcome} · ${applicability}`)
    item.dataset.reviewId = review.id
    if (ctx.deliveryReviewId === review.id) item.setAttribute('aria-current', 'true')
    item.append(element('p', `${review.id} · ${review.head.slice(0, 12)}`, 'mono'))
    if (review.reason) item.append(element('p', review.reason, 'muted'))
    const post = roundReport(ctx.snapshot, review)
    addRoundReport(ctx, item, { report: post, reportSummary: review.reportSummary || post?.body })
    rounds.append(item)
  }
  if (rounds.childNodes.length) root.append(rounds)
  if (record.unresolvedReview) {
    const { id, head } = record.unresolvedReview
    root.append(element('p', `待核实的审查 · ${id} · ${head.slice(0, 12)}`))
  }
  for (const { post, detail } of entry.linkedInterventions ?? []) {
    const button = element('button', post.ciState ? '查看 CI 交接原文' : '查看待回复原文', 'link-btn')
    button.type = 'button'
    button.addEventListener('click', () => void ctx.openPostDetail(post, null, button))
    const item = element('p', detail)
    item.append(button)
    root.append(item)
  }
  const accepted = record.acceptance
  if (accepted) {
    const scope = currentReception(record) ? '' : '历史版本 ' + accepted.sourceHead.slice(0, 12) + ' · '
    const target = accepted.target.replace(/^refs\/(?:remotes\/origin|heads)\//, '')
    root.append(element('p', `${scope}${accepted.pr === null ? '本地验收' : `#${accepted.pr} 已合并`} · ${target} · ${accepted.targetHead.slice(0, 12)}`))
    if (accepted.sourceBase && accepted.targetBase) {
      root.append(element('p', `接收范围 ${accepted.sourceBase.slice(0, 12)}…${accepted.sourceHead.slice(0, 12)} → ${accepted.targetBase.slice(0, 12)}…${accepted.acceptedHead.slice(0, 12)}`, 'mono'))
    }
    for (const { from, to } of accepted.rewritten ?? []) {
      root.append(element('p', `${from.slice(0, 12)} → ${to.slice(0, 12)}`, 'mono'))
    }
    if (!record.reviews.some(({ head, status, attemptId }) => attemptId === record.currentAttemptId && head === accepted.acceptedHead && status === 'pass')) {
      root.append(element('p', '接收版本未见通过的独审。', 'muted'))
    }
  } else if (record.pr !== null) root.append(element('p', `#${record.pr} · 合入待核实`))
  if (!entry.slice && record.kind === 'implementation') root.append(element('p', entry.intervention?.post.ciState === 'blocked'
    ? '本地检查结果待核实。远端 CI 受阻。' : '本地检查与远端检查结果待核实。', 'muted'))
  for (const gap of record.gaps) root.append(element('p', gap, 'muted'))
  if (!inline) return root
  const report = currentAttempt(record)?.report.state
  const outcome = report === 'delivered' ? '最新已回报' : report === 'unconfirmed' ? '回报待核对' : '最新待回报'
  const fold = deliveryHistoryFold('delivery-attempt-history',
    `派工记录 · 共 ${record.attempts.length} 次${record.attempts.length ? ` · ${outcome}` : ''}`)
  fold.append(root)
  return fold
}

function checkTwigLabel(row: VerificationCheckView): string {
  if (row.applicability === 'invalid' && row.status === 'FAIL' && row.check?.exitCode != null) {
    return `${row.label}（退出码 ${row.check.exitCode}）`
  }
  if (!row.check || row.applicability === 'current' || row.applicability === 'reused' ||
      row.applicability === 'edited' || row.applicability === 'invalid') return row.label
  if (row.status === 'FAIL') {
    const code = row.check?.exitCode
    return `${row.label} · 失败${code == null ? '' : `（退出码 ${code}）`}`
  }
  if (row.status === 'RUNNING') return `${row.label} · 运行中`
  if (row.status === 'PASS') return `${row.label} · 已通过`
  return row.applicability === 'previous' ? `${row.label} · 结果未确认` : row.label
}

function renderProvenanceRows(roleLabel: string, member: RosterMember): HTMLElement {
  const rows = describeMemberProvenance(member)
  const primary = rows[0]!
  const wrap = element('div', undefined, 'assignment-row')

  const roleVariant = resolveRoleChipVariant(member.role, member)
  const roleEl = element('span', roleLabel, `assignment-role role-chip role-${roleVariant}`)
  roleEl.dataset.roleVariant = roleVariant
  const body = element('div', undefined, 'assignment-body')

  const head = element('div', undefined, 'assignment-head')
  const cliText = primary.cli || formatEngineModel(member)
  head.append(element('strong', cliText, 'assignment-cli'))
  head.append(element('span', primary.sourceLabel, `assignment-source is-${primary.sourceKind}`))
  body.append(head)

  if (primary.model || primary.effort) {
    const spec = element('div', undefined, 'assignment-spec')
    if (primary.model) spec.append(element('span', primary.model, 'assignment-model mono'))
    if (primary.effort) spec.append(element('span', primary.effort, 'assignment-effort mono'))
    body.append(spec)
  }

  for (const extra of rows.slice(1)) {
    const diffParts = [extra.sourceLabel, [extra.cli, extra.model].filter(Boolean).join(' / '), extra.effort].filter(Boolean)
    const note = element('p', diffParts.join(' · '), `assignment-diff is-${extra.sourceKind}`)
    body.append(note)
  }

  wrap.append(roleEl, body)
  return wrap
}

function renderTreeMark(kind: TreeMarkKind, size: 'stage' | 'twig', spin = false): HTMLElement {
  const mark = element('span', undefined, `tree-mark is-${kind}`)
  mark.setAttribute('aria-hidden', 'true')
  if (spin && size === 'twig' && kind === 'run') mark.dataset.spin = 'true'
  const iconSize = size === 'stage' ? 11 : 10
  if (kind === 'pass') mark.append(treeIcon('check', iconSize))
  else if (kind === 'fail' || kind === 'wait') mark.append(treeIcon('bang', iconSize))
  else if (kind === 'ask') mark.append(treeIcon('question', iconSize))
  else if (kind === 'commit') mark.append(treeIcon('commit', size === 'stage' ? 14 : 11))
  else if (kind === 'past') mark.append(treeIcon('history', size === 'stage' ? 12 : 10))
  return mark
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function animateTwigboxToggle(twigbox: HTMLElement, opening: boolean, prevHeight?: number) {
  if (!opening) handoffFocus(twigbox, twigbox.previousElementSibling)
  if (typeof twigbox.getAnimations === 'function') {
    for (const anim of twigbox.getAnimations()) anim.cancel()
  }
  if (prefersReducedMotion() || typeof twigbox.animate !== 'function') {
    twigbox.hidden = !opening
    return
  }
  const fromH = prevHeight ?? (twigbox.hidden ? 0 : twigbox.offsetHeight)
  twigbox.hidden = false
  const toH = opening ? (twigbox.scrollHeight || twigbox.offsetHeight) : 0
  if (fromH === toH) {
    twigbox.hidden = !opening
    return
  }
  const frame = (h: number) => ({ height: `${h}px`, opacity: h > 0 ? 1 : 0, overflow: 'hidden' })
  const anim = twigbox.animate([frame(fromH), frame(toH)], {
    duration: opening ? 260 : 210,
    easing: 'cubic-bezier(0.22, 0.68, 0.25, 1)'
  })
  anim.onfinish = () => {
    const bar = twigbox.previousElementSibling
    if (!opening && bar?.getAttribute('aria-expanded') === 'false') {
      handoffFocus(twigbox, bar)
      twigbox.hidden = true
    }
  }
  if (opening) {
    const twigs = Array.from(twigbox.querySelectorAll<HTMLElement>('.tree-twig'))
    twigs.forEach((twig, idx) => {
      twig.animate?.(
        [{ opacity: 0, transform: 'translateY(-3px)' }, { opacity: 1, transform: 'none' }],
        { duration: 180, delay: idx * 32 + 24, fill: 'backwards', easing: 'ease-out' }
      )
    })
  }
}

export type FocusCardCallbacks = {
  isMultiItem: boolean
  isSelected: boolean
  formatTime: (latestAt: number | null, waitingSince: number | null) => string | null
  renderCausalChain: (ctx: SwarmViewContext, item: ProgressItem) => HTMLElement
  interventionActionLabel: (tone: 'danger' | 'warn') => string
  openIntervention: (ctx: SwarmViewContext, post: BoardPost, task: SwarmTask | null, fallbackLabel: string) => void
  onCollapse?: () => void
  onRerender: () => void
  onStageToggle?: (stageId: string, open: boolean, twigbox: HTMLElement) => void
}

export function deliveryStage(snapshot: Snapshot, entry: DeliveryEntry): { label: string; palette: BadgePalette } {
  const { slice, task, result } = entry
  if (!slice && entry.delivery?.kind === 'explore') return { label: '只读演练', palette: 'neutral' }
  if (!slice && entry.delivery?.kind === 'unresolved') return { label: '归属待核实', palette: 'warn' }
  if (entry.guidance.decisionKind === 'ci-blocked') return { label: 'CI 受阻', palette: 'danger' }
  if (slice && isSliceCircuitOpen(slice)) return { label: RETRY_PAUSED_LABEL, palette: 'circuit' }
  if (entry.guidance.decisionKind === 'question' &&
      !(slice?.crossReview === 'invalid' && sliceBlockingKind(slice, snapshot))) {
    return { label: '待决定', palette: 'warn' }
  }
  if (slice && mergeDecisionApplies(slice) && !canConfirmMerge(slice, snapshot) && !isCurrentDeliveryMerged(slice, snapshot) &&
      !sliceBlockingKind(slice, snapshot) && !slice.mergeRestriction) {
    return { label: ACCEPTANCE_INCOMPLETE_LABEL, palette: 'warn' }
  }
  if (result === 'reviewed' && !entry.intervention) return { label: DELIVERY_RESULT_LABELS.reviewed, palette: 'pass' }
  if (entry.ended && result) {
    const palette = result === 'merged' || result === 'verified' ? 'pass'
      : result === 'reported' ? 'submitted' : 'neutral'
    return { label: DELIVERY_RESULT_LABELS[result], palette }
  }
  if (slice) {
    if (isDirtyWorktreeInProgress(slice, snapshot)) {
      return { label: verifyBadgeLabel(slice, snapshot), palette: hasSliceLiveRunEvidence(snapshot, slice) ? 'active' : 'neutral' }
    }
    const judgment = resolveSliceReviewJudgment(slice, snapshot)
    if (isFailedReview(judgment) && !isSliceCircuitOpen(slice)) {
      return repairAcknowledgment(snapshot, entry, judgment)
        ? { label: '正在修改', palette: 'active' }
        : { label: judgment.label, palette: 'danger' }
    }
    if (entry.attention === 'normal') {
      if (isRunningVerification(slice)) return { label: verifyBadgeLabel(slice, snapshot), palette: 'active' }
      if (isRescueImplementation(snapshot, entry.delivery, slice)) return { label: '实现中', palette: 'active' }
      if (slice.crossReview === 'unknown' && slice.verify === 'unknown' && circuitHandoff(entry.delivery) &&
          currentDeliveryReview(entry.delivery)?.status === 'pass') return { label: '独审通过，待检查', palette: 'neutral' }
      if (slice.stage === 2 && slice.verify === 'stale' &&
          slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale') {
        return { label: verifyBadgeLabel(slice, snapshot), palette: 'neutral' }
      }
    }
  }
  const label = slice ? formatSliceStageSummary(slice, snapshot) : entry.intervention?.label ??
    (task ? resolveEffectiveTaskState(task, deliveryIndex(snapshot).taskList, normalizedRoster(snapshot), snapshot.slices).label : '已归档')
  const raw: BadgePalette = slice ? resolveSliceStagePalette(slice, snapshot)
    : entry.lane === 'passed' ? 'submitted' : entry.tone
  const palette: BadgePalette = entry.lane === 'pending' && (raw === 'neutral' || raw === 'active')
    ? (entry.tone === 'danger' ? 'danger' : 'warn') : raw
  return { label: label === '实现 / 修复' ? '实现中' : label, palette }
}

export function deliveryStatusIcon(entry: DeliveryEntry, palette: BadgePalette, reworking: boolean): SwarmIcon {
  if (palette === 'circuit' || (palette === 'danger' && entry.guidance.decisionKind === 'ci-blocked')) return 'circuit'
  if (entry.result === 'merged' && palette === 'pass') return 'merged'
  if (reworking) return 'rework'
  if (entry.attention === 'human' && (palette === 'warn' || palette === 'danger')) return 'gate'
  return statusIconForPalette(palette)
}

function nextStageHint(snapshot: Snapshot, slice: Slice | null, entry: DeliveryEntry, detail: ReturnType<typeof buildDeliveryDetail>): string | null {
  if (!slice || slice.explore || entry.ended || entry.attention === 'human' || isSliceCircuitOpen(slice)) return null
  if (isDirtyWorktreeInProgress(slice, snapshot)) return null
  const review = detail.review
  if (slice.stage === 1 && slice.verify === 'unknown' && review?.kind === 'not-started') return '提交后运行本地验证'
  if (slice.stage === 2 && (isRunningVerification(slice) || slice.verify === 'stale' || slice.verify === 'pending')) {
    return '验证齐备后发起独立终审'
  }
  if (review?.kind === 'in-progress') return null
  if (slice.ci?.status === 'waiting' && isCiBoundToHead(slice, snapshot)) return 'CI 就绪后由主控核对放行条件'
  return null
}

function buildNormalCallout(
  snapshot: Snapshot,
  entry: DeliveryEntry,
  detail: ReturnType<typeof buildDeliveryDetail>
): { tone: 'run' | 'pass' | 'neutral'; headline: string; body: string | null; sub: string | null; reportPost: BoardPost | null } | null {
  const { slice, guidance, task } = entry
  const report = currentAttempt(entry.delivery)?.report
  const rawReport = entry.delivery ? report?.state === 'delivered' ? report.summary : null : task?.detail?.report?.trim() || null
  const rawGoal = taskHeading(task?.detail?.goal)
  const reportPost = detail.heroReportPost

  if (entry.ended) {
    const passed = entry.result === 'merged' || entry.result === 'verified' || entry.result === 'reviewed'
    const subject = !entry.delivery && !passed && entry.result !== 'reported' ? reportPost?.subject?.trim() : null
    const headline = subject || detail.conclusion || guidance.action
    const body = entry.delivery ? null : compactReportLine(rawReport ?? reportPost?.body)
    return {
      tone: passed ? 'pass' : 'neutral',
      headline,
      body: body && body !== headline && body !== entry.title ? body : null,
      sub: subject ? detail.conclusion : entry.delivery ? null : deliveryReviewLabel(snapshot, entry)?.text ?? null,
      reportPost
    }
  }

  if (slice?.explore) {
    return {
      tone: 'neutral',
      headline: '探索模式 · 不合入主分支',
      body: guidance.action,
      sub: null,
      reportPost: null
    }
  }

  const implName = entry.participants.implementer?.engine?.trim() || null
  const revName = entry.participants.reviewer?.engine?.trim() || null
  const sub = entry.delivery ? null : '暂不需要你答复。'
  if (slice) {
    if (isDirtyWorktreeInProgress(slice, snapshot)) {
      return {
        tone: entry.tone === 'active' ? 'run' : 'neutral',
        headline: implName ? `${implName} 开发中` : '开发中',
        body: guidance.action,
        sub,
        reportPost: null
      }
    }
    const review = detail.review!
    if (isRunningVerification(slice)) {
      const running = detail.verification.filter((v) => v.tone === 'running').map((v) => v.name)
      const missing = detail.verification.filter((v) => v.applicability === 'missing').map((v) => v.name)
      return {
        tone: 'run',
        headline: running.length
          ? `${implName ? `${implName} 正在运行 ` : '正在运行 '}${running.join(' / ')}`
          : `${implName ? `${implName} 正在验证` : '正在运行本地验证'}`,
        body: missing.length ? `待当前检查结束后补齐 ${missing.join(' / ')}。` : guidance.action,
        sub,
        reportPost: null
      }
    }
    if (review.kind === 'in-progress') {
      const roundTag = review.round !== null ? ` R${review.round}` : ''
      return {
        tone: 'run',
        headline: `${revName ? `${revName} 正在进行` : '正在进行'}独立终审${roundTag}`,
        body: guidance.action,
        sub,
        reportPost: null
      }
    }
    if (review.kind === 'awaiting-review-evidence') {
      return { tone: 'neutral', headline: review.label, body: guidance.action, sub: null, reportPost: null }
    }
    if (slice.ci?.status === 'waiting') {
      const pr = formatSlicePr(slice)
      return {
        tone: 'neutral',
        headline: pr ? `${pr} 等待 CI` : '等待 PR 的 CI 结果',
        body: detail.resolvedPriorBlocking ? `复审已确认解决 ${detail.resolvedPriorBlocking} 项原阻塞。` : null,
        sub: isCiBoundToHead(slice, snapshot) && isSliceVerifiedPass(slice) ? null : guidance.action,
        reportPost: null
      }
    }
    if (slice.stage === 2 && slice.verify === 'stale') {
      const previous = detail.previousChecks
      return {
        tone: 'neutral',
        headline: previous
          ? `新版待检查，上轮 ${previous.rows.length} 项检查仅适用于 ${previous.head.slice(0, 8)}`
          : '新版待检查',
        body: !previous && detail.verification.some((row) => row.check?.head === slice.head && row.status)
          && slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale'
          ? '核对单项检查记录并更新当前提交的验单。' : guidance.action,
        sub: null,
        reportPost: null
      }
    }
    if (entry.lane === 'passed' && detail.conclusion) {
      return {
        tone: isSliceVerifiedPass(slice) ? 'pass' : 'neutral',
        headline: detail.conclusion,
        body: !entry.delivery && rawReport && rawReport !== rawGoal ? rawReport : null,
        sub: null,
        reportPost: null
      }
    }
  }

  return {
    tone: entry.tone === 'active' ? 'run' : entry.tone === 'pass' ? 'pass' : 'neutral',
    headline: `下一步 · ${guidance.owner}`,
    body: guidance.action,
    sub: null,
    reportPost: null
  }
}

function sourceLink(
  mount: FocusCardMount,
  postId: string,
  action: string,
  label = '查看原文 ›',
  className = 'focus-source-link'
) {
  const button = element('button', label, `link-btn ${className}`)
  button.type = 'button'
  button.dataset.action = action
  button.dataset.postId = postId
  button.addEventListener('click', () => mount.openSource(postId, button))
  return button
}

const STAGE_TO_PHASE: Record<StageKey, ExecutionStageNode['phase']> = {
  dispatch: 'planning',
  implementation: 'implementation',
  verification: 'verification',
  review: 'review',
  ci: 'ci',
  merge: 'release'
}

const FIXED_STAGE_KEYS: readonly StageKey[] = ['dispatch', 'implementation', 'verification', 'review', 'ci', 'merge']

function setDataAttr(el: HTMLElement, key: string, value: string | null | undefined) {
  if (value === null || value === undefined) {
    if (el.dataset[key] !== undefined) delete el.dataset[key]
  } else if (el.dataset[key] !== value) {
    el.dataset[key] = value
  }
}

function setAttr(el: HTMLElement, name: string, value: string | null) {
  if (value === null) {
    el.removeAttribute(name)
  } else if (typeof el.getAttribute !== 'function' || el.getAttribute(name) !== value) {
    el.setAttribute(name, value)
  }
}

type OwnershipCapsuleDom = {
  btn: HTMLButtonElement
  roleEl: HTMLElement
  sepEl: HTMLElement
  summaryEl: HTMLElement
  flagEl: HTMLElement | null
  getPayload: () => LgPopoverPayload
}

type StageSegDom = {
  key: StageKey
  btn: HTMLButtonElement
  bar: HTMLElement
  label: HTMLElement
  status: HTMLElement
  node: HTMLElement
  nodeKey: string
  getPayload: () => LgPopoverPayload
  onActivate: () => void
  onKeydown: (event: KeyboardEvent) => void
}

function renderStageNode(icon: SwarmIcon | null, dotted: boolean, active: boolean): SVGSVGElement {
  const svg = linearSvg(active ? 34 : 24, '0 0 36 36')
  svg.setAttribute('class', 'stage-point')
  if (active) {
    const pulse = svgCircle(18, 18, 8)
    pulse.setAttribute('class', 'pulse-ring')
    const halo = svgCircle(18, 18, 10.5)
    halo.setAttribute('class', 'stage-halo')
    const core = svgCircle(18, 18, 4.8)
    core.setAttribute('class', 'stage-core')
    svg.append(pulse, halo, core)
    return svg
  }
  const rim = svgCircle(18, 18, 16)
  rim.setAttribute('class', 'stage-point-rim')
  if (dotted) rim.setAttribute('stroke-dasharray', '3 3')
  svg.append(rim)
  if (icon) {
    const mark = swarmIcon(icon, 21)
    mark.setAttribute('x', '7.5')
    mark.setAttribute('y', '7.5')
    svg.append(mark)
  }
  return svg
}

function stageNodeIcon(stage: StageRulerModel['stages'][number], boundPr: boolean): SwarmIcon | null {
  const { key, state } = stage
  if (state === 'pass') {
    if (key === 'merge') return 'merged'
    return 'check_solid'
  }
  if (state === 'danger') return 'circuit'
  if (state === 'running') return 'running'
  if (key === 'ci' && boundPr && state !== 'na') return 'pr'
  if (state === 'rework' || state === 'stall' || state === 'wait') return 'rework'
  return null
}

type TreeRailDom = {
  rail: HTMLElement
  bar: HTMLButtonElement
  markSlot: HTMLElement
  labelEl: HTMLElement
  resultWrap: HTMLElement
  chevronEl: SVGSVGElement
  twigbox: HTMLElement
  nodeId: string
  mark: TreeMarkKind
  hasDetails: boolean
  resultSig: string
  twigsSig: string
  explainSig: string
  onToggle: () => void
}

type FooterBtnDom = {
  btn: HTMLButtonElement
  iconEl: SVGSVGElement
  labelEl: HTMLElement
  iconKey: string
  onClick: (event: MouseEvent, btn: HTMLButtonElement) => void
}

export type FocusCardMount = {
  card: HTMLElement
  cardBody: HTMLElement
  pathway: HTMLElement
  support: HTMLElement
  hero: HTMLElement
  head: HTMLElement
  titleRow: HTMLElement
  worktreeEl: HTMLElement
  tierEl: HTMLElement
  prEl: HTMLElement
  stageBadgeEl: HTMLSpanElement
  headRight: HTMLElement
  timeEl: HTMLElement
  collapseBtn: HTMLButtonElement
  collapseText: HTMLElement
  onCollapse: (() => void) | null
  titleEl: HTMLElement
  metaRow: HTMLElement
  commitTag: HTMLElement
  commitText: Text
  diffTag: HTMLElement
  factsPr: HTMLElement
  goalP: HTMLElement
  handoff: HTMLDetailsElement
  goalText: Text
  execStrip: HTMLElement
  execState: HTMLElement
  execDot: HTMLElement
  execStateText: HTMLElement
  execRecent: HTMLElement
  capsuleBar: HTMLElement
  capsules: Map<string, OwnershipCapsuleDom>
  rulerWrap: HTMLElement
  rulerEl: HTMLElement
  stageSegs: StageSegDom[]
  inspectBar: HTMLElement
  inspectNote: HTMLElement
  inspectResetBtn: HTMLButtonElement
  onInspectReset: (() => void) | null
  reviewSection: HTMLElement
  reviewHeading: HTMLElement
  reviewSig: string
  deliveryEvidenceSection: HTMLElement
  deliveryEvidenceSig: string
  openSource: (postId: string, trigger: HTMLButtonElement) => void
  calloutEl: HTMLElement | null
  calloutSig: string
  treeSection: HTMLElement
  treeHistory: HTMLDetailsElement
  treeHistoryLabel: HTMLElement
  treeEl: HTMLElement
  treeRails: Map<string, TreeRailDom>
  treeHintP: HTMLElement
  treeHintText: Text
  noTreeNote: HTMLElement
  noTreeLine: HTMLElement
  visibilityNote: HTMLElement
  visibilityLine: HTMLElement
  assignmentSection: HTMLElement
  assignmentSig: string
  eventsSection: HTMLElement
  eventsSig: string
  priorSection: HTMLElement
  priorSig: string
  situation: HTMLElement
  actionsGroup: HTMLElement
  actionsToolbar: ToolbarNavigationHandle
  footerButtons: Map<string, FooterBtnDom>
  footerSeps: HTMLElement[]
  chainWrap: HTMLElement
  chainSig: string
}

function createFocusCardMount(): FocusCardMount {
  const card = element('article', undefined, 'surface-card progress-card focus-task-card')
  card.setAttribute('aria-label', '任务详情')

  const cardBody = element('div', undefined, 'focus-card-body')
  const pathway = element('div', undefined, 'focus-pathway')
  const support = element('div', undefined, 'focus-support')
  cardBody.append(pathway)

  const hero = element('div', undefined, 'focus-section focus-hero')
  const head = element('div', undefined, 'progress-card-head focus-card-head')
  const titleRow = element('div', undefined, 'progress-title-row')
  const worktreeEl = element('span', '', 'focus-worktree mono')
  const tierEl = element('span', '', 'tier-pill')
  const prEl = element('span', '', 'pr-tag mono')
  const stageBadgeEl = renderStatusBadge({ label: '', palette: 'neutral' })
  const headRight = element('div', undefined, 'progress-head-right')
  const timeEl = element('span', '', 'progress-time muted')
  const collapseBtn = element('button', undefined, 'link-btn progress-collapse-btn')
  collapseBtn.type = 'button'
  collapseBtn.dataset.action = 'collapse-task-detail'
  const collapseIcon = swarmIcon('chevron', 12)
  const collapseText = element('span', '收起详情')
  collapseBtn.append(collapseIcon, collapseText)
  head.append(titleRow, headRight)

  const titleEl = element('h2', '', 'focus-title')

  const metaRow = element('div', undefined, 'focus-meta-row muted')
  const commitTag = element('span', undefined, 'focus-commit-inline mono')
  const commitText = document.createTextNode('')
  commitTag.append(treeIcon('commit', 12), commitText)
  const diffTag = element('span', '', 'focus-diff-inline')
  const factsPr = element('span', '', 'focus-fact-pr')

  const goalP = element('p', undefined, 'focus-goal')
  const goalText = document.createTextNode('')
  goalP.append(element('span', '目标 · ', 'focus-meta-key muted'), goalText)

  const execStrip = element('div', undefined, 'focus-execution-strip')
  const execState = element('span', undefined, 'focus-exec-state')
  const execDot = element('span', undefined, 'focus-exec-dot')
  execDot.setAttribute('aria-hidden', 'true')
  const execStateText = element('span', '', 'focus-exec-state-label')
  execState.append(execDot, execStateText)
  const execRecent = element('span', '', 'focus-exec-recent muted')
  execStrip.append(execState, execRecent)

  const capsuleBar = element('div', undefined, 'ownership-capsule-bar')
  capsuleBar.setAttribute('role', 'group')

  const rulerWrap = element('div', undefined, 'lg-stage-ruler-wrap')
  const rulerEl = element('div', undefined, 'lg-stage-ruler')
  rulerEl.setAttribute('role', 'tablist')
  rulerEl.setAttribute('aria-label', '交付阶段标尺')
  const stageSegs: StageSegDom[] = FIXED_STAGE_KEYS.map((key, idx) => {
    const btn = element('button', undefined, 'lg-stage-seg')
    btn.type = 'button'
    btn.setAttribute('role', 'tab')
    btn.dataset.action = 'inspect-stage'
    btn.dataset.stageKey = key
    btn.dataset.stageIndex = String(idx)
    const bar = element('span', undefined, 'lg-stage-bar')
    bar.setAttribute('aria-hidden', 'true')
    const label = element('span', '', 'lg-stage-label')
    const status = element('span', '', 'lg-stage-status')
    const node = element('span', undefined, 'lg-stage-node')
    node.setAttribute('aria-hidden', 'true')
    btn.append(bar, node, label, status)
    rulerEl.append(btn)
    const seg: StageSegDom = {
      key,
      btn,
      bar,
      label,
      status,
      node,
      nodeKey: '',
      getPayload: () => ({ id: '', title: '' }),
      onActivate: () => {},
      onKeydown: () => {}
    }
    btn.addEventListener('click', () => seg.onActivate())
    btn.addEventListener('keydown', (event) => seg.onKeydown(event as KeyboardEvent))
    return seg
  })
  rulerWrap.append(rulerEl)

  const inspectBar = element('div', undefined, 'lg-stage-inspect-bar')
  const inspectNote = element('span', '', 'lg-stage-inspect-note muted')
  const inspectResetBtn = element('button', '返回当前阶段', 'link-btn lg-stage-reset-btn')
  inspectResetBtn.type = 'button'
  inspectResetBtn.dataset.action = 'reset-inspected-stage'
  inspectBar.append(inspectNote, inspectResetBtn)
  const reviewSection = element('section', undefined, 'focus-section delivery-review-section')
  const reviewHeading = element('h3', '', 'focus-section-title')
  reviewHeading.tabIndex = -1
  const deliveryEvidenceSection = element('div', undefined, 'focus-section delivery-evidence-section')

  const treeSection = element('div', undefined, 'focus-section focus-tree-section')
  const treeHistory = deliveryHistoryFold('delivery-check-history', '执行与检查')
  const treeHistoryLabel = treeHistory.firstChild as HTMLElement
  const treeEl = element('div', undefined, 'delivery-tree')
  treeEl.setAttribute('role', 'list')
  treeEl.setAttribute('aria-label', '执行进展树')
  const treeHintP = element('p', undefined, 'tree-next-hint muted')
  const treeHintText = document.createTextNode('')
  treeHintP.append(element('span', '接下来 · ', 'tree-next-key'), treeHintText)
  treeSection.append(treeEl)

  const noTreeNote = element('div', undefined, 'focus-section focus-converged')
  const noTreeLine = element('p', '', 'focus-meta-line muted')
  noTreeNote.append(noTreeLine)

  const visibilityNote = element('div', undefined, 'focus-section focus-worktree-visibility')
  const visibilityLine = element('p', '', 'focus-meta-line muted')
  visibilityNote.append(visibilityLine)

  const assignmentSection = element('div', undefined, 'focus-section focus-assignment')
  const eventsSection = element('div', undefined, 'focus-section focus-events')
  const priorSection = element('div', undefined, 'focus-section focus-prior-attempts')

  const situation = element('div', undefined, 'focus-situation')
  const actionsGroup = element('div', undefined, 'glass-btn-group progress-card-actions')
  actionsGroup.setAttribute('role', 'toolbar')
  actionsGroup.setAttribute('aria-label', '工作树操作')
  const actionsToolbar = wireGlassToolbarNavigation(actionsGroup)

  const chainWrap = element('div', undefined, 'focus-section focus-chain-wrap')

  const mount: FocusCardMount = {
    card,
    cardBody,
    pathway,
    support,
    hero,
    head,
    titleRow,
    worktreeEl,
    tierEl,
    prEl,
    stageBadgeEl,
    headRight,
    timeEl,
    collapseBtn,
    collapseText,
    onCollapse: null,
    titleEl,
    metaRow,
    commitTag,
    commitText,
    diffTag,
    factsPr,
    goalP,
    handoff: deliveryHistoryFold('delivery-circuit-history', ''),
    goalText,
    execStrip,
    execState,
    execDot,
    execStateText,
    execRecent,
    capsuleBar,
    capsules: new Map(),
    rulerWrap,
    rulerEl,
    stageSegs,
    inspectBar,
    inspectNote,
    inspectResetBtn,
    onInspectReset: null,
    reviewSection,
    reviewHeading,
    reviewSig: '',
    deliveryEvidenceSection,
    deliveryEvidenceSig: '',
    openSource: () => {},
    calloutEl: null,
    calloutSig: '',
    treeSection,
    treeHistory,
    treeHistoryLabel,
    treeEl,
    treeRails: new Map(),
    treeHintP,
    treeHintText,
    noTreeNote,
    noTreeLine,
    visibilityNote,
    visibilityLine,
    assignmentSection,
    assignmentSig: '',
    eventsSection,
    eventsSig: '',
    priorSection,
    priorSig: '',
    situation,
    actionsGroup,
    actionsToolbar,
    footerButtons: new Map(),
    footerSeps: [],
    chainWrap,
    chainSig: ''
  }

  collapseBtn.addEventListener('click', () => mount.onCollapse?.())
  inspectResetBtn.addEventListener('click', () => mount.onInspectReset?.())

  card.append(cardBody)
  return mount
}

function buildCalloutElement(
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  delivery: ReturnType<typeof buildDeliveryDetail>,
  rootCause: ReturnType<typeof deriveRootCauseModel>,
  mount: FocusCardMount
): { el: HTMLElement | null; sig: string } {
  const { slice, intervention } = entry
  const { attention, guidance, repair } = delivery
  const needsDecision = attention === 'human'
  const blockerSuffix = slice && slice.blockingFindings.length > 1 ? `（共 ${slice.blockingFindings.length} 项阻塞）` : ''
  const hasScopedAttempt = Boolean(entry.task?.detail?.attempt)

  if (rootCause.kind === 'circuit') {
    const sig = JSON.stringify([
      'circuit',
      entry.id,
      slice?.key,
      slice?.label,
      rootCause.summary,
      blockerSuffix,
      rootCause.circuitReason,
      rootCause.streakLabel,
      rootCause.unlockQuotaLabel,
      rootCause.canOfferUnlock,
      slice?.unlockable ?? false,
      slice?.unlocksUsed ?? null,
      slice?.unlockLimit ?? null,
      ctx.snapshot.availability,
      guidance.owner,
      guidance.action,
      rootCause.post?.id ?? null
    ])
    const callout = element('div', undefined, 'focus-callout focus-root-cause focus-decision is-danger is-circuit-cause')
    callout.dataset.causeKind = 'circuit'
    const headlineP = element('p', undefined, 'focus-decision-text')
    headlineP.append(
      element('strong', '熔断阻塞项 · ', 'focus-decision-label'),
      document.createTextNode(`${rootCause.summary}${blockerSuffix}`)
    )
    const metaParts = [
      rootCause.circuitReason,
      rootCause.streakLabel ? `连续失败 ${rootCause.streakLabel}` : null,
      rootCause.unlockQuotaLabel
    ].filter(Boolean)
    callout.append(headlineP, element('p', metaParts.join(' · '), 'focus-callout-body'))
    if (guidance.action && guidance.action !== rootCause.summary) {
      const nextP = element('p', undefined, 'focus-next is-human')
      nextP.append(element('strong', `下一步 · ${guidance.owner}`, 'focus-next-owner'), document.createTextNode(` · ${guidance.action}`))
      callout.append(nextP)
    }
    const actionRow = element('div', undefined, 'focus-root-cause-actions')
    if (rootCause.canOfferUnlock && slice) {
      const unlockBtn = ctx.unlock.offer(slice)
      if (unlockBtn) actionRow.append(unlockBtn)
    }
    if (rootCause.post) {
      actionRow.append(sourceLink(mount, rootCause.post.id, 'focus-open-post-detail', '查看原文 ›'))
    }
    if (actionRow.childNodes.length) callout.append(actionRow)
    callout.append(element('p', '核对完整证据后，可直接按确认流程申请解锁。', 'focus-boundary-note muted'))
    callout.dataset.calloutSig = JSON.stringify(['circuit', rootCause.summary, rootCause.streakLabel, rootCause.canOfferUnlock])
    return { el: callout, sig }
  }

  if (rootCause.kind === 'human-decision') {
    const post = rootCause.post ?? intervention?.post ?? null
    const sig = JSON.stringify([
      'human-decision',
      entry.id,
      rootCause.decision,
      rootCause.summary,
      blockerSuffix,
      rootCause.implicitDecisions,
      rootCause.notCovered,
      slice?.independentVerification ?? null,
      rootCause.action,
      guidance.owner,
      needsDecision,
      post?.id ?? null
    ])
    const calloutTone = rootCause.decision === 'ci-blocked' ? 'danger' : 'warn'
    const callout = element('div', undefined, `focus-callout focus-root-cause focus-decision is-${calloutTone}`)
    callout.dataset.causeKind = 'human-decision'
    const decisionTag = rootCause.decision === 'question'
      ? '待决定'
      : rootCause.decision === 'ci-blocked'
        ? 'CI 阻塞原因'
        : '待确认事项'
    const headlineP = element('p', undefined, `focus-decision-text${rootCause.decision === 'question' ? ' progress-summary is-quote' : ''}`)
    headlineP.append(
      element('strong', `${decisionTag} · `, 'focus-decision-label'),
      document.createTextNode(`${rootCause.summary}${rootCause.decision === 'question' ? '' : blockerSuffix}`)
    )
    callout.append(headlineP)
    if (rootCause.implicitDecisions.length > 0) {
      const p = element('p', undefined, 'focus-audit-line')
      p.append(element('strong', '主要取舍 · '), document.createTextNode(rootCause.implicitDecisions.join('；')))
      callout.append(p)
    }
    if (rootCause.notCovered.length > 0) {
      const p = element('p', undefined, 'focus-audit-line')
      p.append(element('strong', '未查证 · '), document.createTextNode(rootCause.notCovered.join('；')))
      callout.append(p)
    }
    if (slice?.independentVerification && (slice.independentVerification.execution === 'ENV_BLOCKED' ||
        slice.independentVerification.result === 'NOT_RUN' || slice.independentVerification.kind === 'env-blocked')) {
      const p = element('p', undefined, 'focus-audit-line')
      p.append(
        element('strong', '独立验证 · '),
        document.createTextNode([slice.independentVerification.execution, slice.independentVerification.result, slice.independentVerification.summary].filter(Boolean).join(' · '))
      )
      callout.append(p)
    }
    if (rootCause.action && rootCause.action !== rootCause.summary) {
      const nextP = element('p', undefined, `focus-next${needsDecision ? ' is-human' : ''}`)
      nextP.append(element('strong', `下一步 · ${guidance.owner}`, 'focus-next-owner'), document.createTextNode(` · ${rootCause.action}`))
      callout.append(nextP)
    }
    if (post) {
      callout.append(sourceLink(mount, post.id, 'focus-open-post-detail', '查看交接原文 ›'))
    }
    if (rootCause.decision !== 'ci-blocked') {
      callout.append(element('p', '请在原会话确认决策，面板仅核对证据。', 'focus-boundary-note muted'))
    }
    callout.dataset.calloutSig = JSON.stringify(['human-decision', rootCause.decision, rootCause.summary, rootCause.action])
    return { el: callout, sig }
  }

  if (rootCause.kind === 'rework') {
    const isNewCommitReverify = Boolean(
      rootCause.rejectedHead && rootCause.currentHead &&
      rootCause.rejectedHead !== rootCause.currentHead && !rootCause.dirtyWorktree
    )
    const isActiveRework = !isNewCommitReverify && (Boolean(rootCause.reworkAck) || rootCause.dirtyWorktree)
    const nextActionText = repair && !rootCause.reworkAck && guidance.action.includes('接手未确认')
      ? guidance.action
      : rootCause.action
    const sig = JSON.stringify([
      'rework',
      entry.id,
      isNewCommitReverify,
      isActiveRework,
      slice ? isRunningVerification(slice) : false,
      rootCause.rejectedRound,
      rootCause.rejectedRoundLabel,
      rootCause.streakLabel,
      rootCause.rejectedHead,
      rootCause.currentHead,
      rootCause.dirtyWorktree,
      delivery.previousChecks?.head ?? null,
      delivery.previousChecks?.rows.length ?? 0,
      rootCause.summary,
      blockerSuffix,
      rootCause.post?.id ?? null,
      slice?.implicitDecisions ?? [],
      slice?.notCovered ?? [],
      nextActionText,
      guidance.owner,
      rootCause.reworkAck ? [rootCause.reworkAck.actor, rootCause.reworkAck.at, rootCause.reworkAck.post.id] : null
    ])
    const callout = element('div', undefined, 'focus-callout focus-root-cause focus-decision is-warn is-rework-cause')
    callout.dataset.causeKind = 'rework'
    const topStrip = element('div', undefined, 'focus-rework-strip')
    const stripTag = isNewCommitReverify
      ? (slice && isRunningVerification(slice) ? '暂无需人工介入 · 返工重验中' : '暂无需人工介入 · 返工已提交')
      : isActiveRework
        ? '正在修改'
        : '终审退回 · 暂无需人工介入'
    const roundMeta = isNewCommitReverify
      ? rootCause.rejectedRound === null ? '历史 · 审查退回' : `历史 · 第 ${rootCause.rejectedRound} 轮退回`
      : rootCause.rejectedRoundLabel
    topStrip.append(
      element('span', stripTag, 'focus-rework-tag'),
      element('span', [roundMeta, rootCause.streakLabel].filter(Boolean).join(' · '), 'focus-rework-round muted')
    )
    callout.append(topStrip)

    if (isNewCommitReverify && delivery.previousChecks) {
      const oldHead = (rootCause.rejectedHead ?? delivery.previousChecks.head).slice(0, 8)
      const curHead = (rootCause.currentHead ?? slice?.head)?.slice(0, 8) ?? '未知'
      callout.append(
        element(
          'p',
          `新版待检查，上轮 ${delivery.previousChecks.rows.length} 项检查仅适用于退回提交 ${oldHead} → 当前 ${curHead}`,
          'focus-rework-heads muted'
        )
      )
    } else if (rootCause.rejectedHead || rootCause.currentHead) {
      const dirtySuffix = rootCause.dirtyWorktree ? '（有未提交改动）' : ''
      callout.append(
        element(
          'p',
          `退回提交 ${rootCause.rejectedHead?.slice(0, 8) ?? '未知'} → 当前 ${rootCause.currentHead?.slice(0, 8) ?? '未知'}${dirtySuffix}`,
          'focus-rework-heads mono muted'
        )
      )
    }

    const headlineP = element('p', undefined, 'focus-decision-text')
    headlineP.append(
      element('strong', `${rootCause.reworkAck || isNewCommitReverify ? '原阻塞项' : '阻塞项'} · `, 'focus-decision-label'),
      document.createTextNode(`${rootCause.summary}${blockerSuffix}`)
    )
    if (rootCause.post) {
      headlineP.append(document.createTextNode(' '), sourceLink(mount, rootCause.post.id, 'focus-open-post-detail', '查看原文 ›'))
    }
    callout.append(headlineP)

    if (slice) {
      const audit = element('div', undefined, 'focus-audit-extra muted')
      if (slice.implicitDecisions.length > 0) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(element('strong', '主要取舍 · '), document.createTextNode(slice.implicitDecisions.join('；')))
        audit.append(p)
      }
      if (slice.notCovered.length > 0) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(element('strong', '未查证 · '), document.createTextNode(slice.notCovered.join('；')))
        audit.append(p)
      }
      if (audit.childNodes.length) callout.append(audit)
    }

    if (nextActionText) {
      const nextP = element('p', undefined, 'focus-next')
      nextP.append(
        element('strong', `下一步 · ${isActiveRework ? '工作树执行者' : guidance.owner}`, 'focus-next-owner'),
        document.createTextNode(` · ${nextActionText}`)
      )
      callout.append(nextP)
    }

    if (rootCause.reworkAck && !isNewCommitReverify) {
      const ack = rootCause.reworkAck
      const ackLine = element('p', undefined, 'focus-callout-inline muted')
      ackLine.append(
        treeIcon('clock', 12),
        document.createTextNode(`${formatClock(ack.at)} · ${ack.actor} 已接手返工`),
        sourceLink(mount, ack.post.id, 'focus-open-rework-post', '查看原文 ›')
      )
      callout.append(ackLine)
    }

    callout.dataset.calloutSig = JSON.stringify(['rework', isNewCommitReverify, isActiveRework, rootCause.rejectedRoundLabel, rootCause.rejectedHead, rootCause.currentHead, rootCause.summary, rootCause.reworkAck?.post.id ?? null])
    return { el: callout, sig }
  }

  if (rootCause.kind === 'stall') {
    const durationText = hasScopedAttempt
      ? `未见新推进 ${rootCause.stalledMinutesLabel}`
      : `停滞 ${rootCause.stalledMinutesLabel}`
    const sig = JSON.stringify([
      'stall',
      entry.id,
      rootCause.stageKey,
      rootCause.summary,
      durationText,
      rootCause.disclaimer,
      rootCause.canLocateTerminal,
      entry.jumpMember?.key ?? null
    ])
    const callout = element('div', undefined, 'focus-callout focus-root-cause is-warn is-stall-cause')
    callout.dataset.causeKind = 'stall'
    const stallHead = element('div', undefined, 'focus-stall-head')
    stallHead.append(
      treeIcon('clock', 14, 'stall-clock-icon'),
      element('strong', rootCause.summary, 'focus-callout-title'),
      element('span', durationText, 'focus-stall-duration mono')
    )
    callout.append(stallHead, element('p', rootCause.disclaimer, 'focus-callout-body'))
    if (rootCause.canLocateTerminal && entry.jumpMember) {
      const jumpKey = entry.jumpMember.key
      const locateBtn = element('button', undefined, 'toolbar-btn')
      locateBtn.append(swarmIcon('terminal', 13), document.createTextNode('定位终端'))
      locateBtn.type = 'button'
      locateBtn.dataset.action = 'stall-locate-terminal'
      locateBtn.addEventListener('click', () => void focusWorkspace(ctx, jumpKey, locateBtn))
      const actionRow = element('div', undefined, 'focus-root-cause-actions')
      actionRow.append(locateBtn)
      callout.append(actionRow)
    }
    callout.dataset.calloutSig = JSON.stringify(['stall', rootCause.stageKey, rootCause.stalledMinutesLabel])
    return { el: callout, sig }
  }

  if (rootCause.kind === 'verify-issue') {
    const isDirtyActive = rootCause.dirtyWorktree && slice !== null && isDirtyWorktreeInProgress(slice, ctx.snapshot)
    const isCompactPrev = !rootCause.dirtyWorktree && Boolean(delivery.previousChecks)
    const implName = entry.participants.implementer?.engine?.trim() || null
    const sig = JSON.stringify([
      'verify-issue',
      entry.id,
      isDirtyActive,
      isCompactPrev,
      entry.tone,
      implName,
      delivery.previousChecks?.head ?? null,
      delivery.previousChecks?.rows.length ?? 0,
      slice?.stage ?? null,
      slice?.verify ?? null,
      slice?.baselineStatus ?? null,
      rootCause.summary,
      rootCause.lines.slice(0, 4),
      guidance.action,
      intervention?.post.id ?? null
    ])
    const toneClass = isDirtyActive
      ? (entry.tone === 'active' ? 'is-run' : 'is-neutral')
      : isCompactPrev
        ? 'is-neutral'
        : 'is-warn'
    const callout = element('div', undefined, `focus-callout focus-root-cause ${toneClass} is-verify-cause`)
    callout.dataset.causeKind = 'verify-issue'
    if (isDirtyActive) {
      callout.append(
        element('strong', implName ? `${implName} 开发中` : '开发中', 'focus-callout-title'),
        element('p', `${rootCause.summary} · ${guidance.action}`, 'focus-callout-body')
      )
      if (!entry.delivery) callout.append(element('p', '暂不需要你答复。', 'focus-callout-sub muted'))
    } else if (isCompactPrev && delivery.previousChecks) {
      callout.append(
        element('strong', `新版待检查，上轮 ${delivery.previousChecks.rows.length} 项检查仅适用于 ${delivery.previousChecks.head.slice(0, 8)}`, 'focus-callout-title'),
        element('p', guidance.action, 'focus-callout-body')
      )
    } else {
      const staleVerifyTitle = slice && slice.stage === 2 && slice.verify === 'stale' &&
        slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale'
        ? '新版待检查'
        : rootCause.summary
      callout.append(element('strong', staleVerifyTitle, 'focus-callout-title'))
      const uniqueLines = rootCause.lines.filter((line) => line !== staleVerifyTitle && line !== rootCause.summary).slice(0, 4)
      for (const line of uniqueLines) {
        callout.append(element('p', line, 'focus-callout-body'))
      }
      if (guidance.action && !uniqueLines.includes(guidance.action)) {
        callout.append(element('p', `预计后续 · ${guidance.action}`, 'focus-callout-sub muted'))
      }
    }
    if (intervention?.post) {
      callout.append(sourceLink(mount, intervention.post.id, 'focus-open-post-detail', '查看交接原文 ›'))
    }
    callout.dataset.calloutSig = JSON.stringify(['verify-issue', rootCause.summary, rootCause.lines.slice(0, 2)])
    return { el: callout, sig }
  }

  if (guidance.decisionHeadline) {
    const calloutTone = entry.tone === 'danger' || guidance.decisionKind === 'ci-blocked' ? 'danger' : 'warn'
    const sig = JSON.stringify([
      'blocker',
      entry.id,
      guidance.decisionKind,
      calloutTone,
      guidance.decisionHeadline,
      blockerSuffix,
      slice?.implicitDecisions ?? [],
      slice?.notCovered ?? [],
      guidance.owner,
      guidance.action,
      intervention?.post.id ?? null
    ])
    const callout = element('div', undefined, `focus-callout focus-root-cause focus-decision is-${calloutTone}`)
    callout.dataset.causeKind = 'normal'
    const headlineP = element('p', undefined, 'focus-decision-text')
    headlineP.append(
      element('strong', guidance.decisionKind === 'ci-blocked' ? 'CI 阻塞原因 · ' : '阻塞项 · ', 'focus-decision-label'),
      document.createTextNode(`${guidance.decisionHeadline}${blockerSuffix}`)
    )
    callout.append(headlineP)
    if (slice && (slice.implicitDecisions.length > 0 || slice.notCovered.length > 0)) {
      const audit = element('div', undefined, 'focus-audit-extra muted')
      if (slice.implicitDecisions.length > 0) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(element('strong', '主要取舍 · '), document.createTextNode(slice.implicitDecisions.join('；')))
        audit.append(p)
      }
      if (slice.notCovered.length > 0) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(element('strong', '未查证 · '), document.createTextNode(slice.notCovered.join('；')))
        audit.append(p)
      }
      callout.append(audit)
    }
    if (guidance.action && guidance.action !== guidance.decisionHeadline) {
      const nextP = element('p', undefined, 'focus-next')
      nextP.append(element('strong', `下一步 · ${guidance.owner}`, 'focus-next-owner'), document.createTextNode(` · ${guidance.action}`))
      callout.append(nextP)
    }
    if (intervention?.post) {
      callout.append(sourceLink(mount, intervention.post.id, 'focus-open-post-detail', '查看交接原文 ›'))
    }
    callout.dataset.calloutSig = JSON.stringify(['blocker', guidance.decisionKind, calloutTone, guidance.decisionHeadline, guidance.action])
    return { el: callout, sig }
  }

  const summary = buildNormalCallout(ctx.snapshot, entry, delivery)
  if (!summary) return { el: null, sig: '' }
  const upcoming = !entry.ended && (!entry.delivery || !summary.body)
    ? (nextStageHint(ctx.snapshot, slice, entry, delivery) ?? rootCause.nextStageHint) : null
  const sig = JSON.stringify([
    'normal',
    entry.id,
    summary.tone,
    summary.headline,
    summary.body,
    summary.sub,
    upcoming,
    summary.reportPost ? [summary.reportPost.id, summary.reportPost.at, summary.reportPost.type, summary.reportPost.from] : null
  ])
  const callout = element('div', undefined, `focus-callout focus-root-cause is-${summary.tone}`)
  callout.dataset.causeKind = 'normal'
  const inlineNext = entry.delivery && summary.headline.startsWith('下一步 · ') && summary.body
  callout.append(element('strong', compactEvidenceText(inlineNext ? `${summary.headline} · ${inlineNext}` : summary.headline), 'focus-callout-title'))
  if (!inlineNext && summary.body) {
    callout.append(element('p', compactEvidenceText(summary.body), 'focus-callout-body'))
  }
  if (summary.sub) callout.append(element('p', compactEvidenceText(summary.sub), 'focus-callout-sub muted'))
  if (upcoming && upcoming !== summary.body && upcoming !== summary.sub && upcoming !== summary.headline) {
    callout.append(element('p', `预计后续 · ${upcoming}`, 'focus-callout-sub muted'))
  }
  if (summary.reportPost) {
    const post = summary.reportPost
    const inline = element('div', undefined, 'focus-callout-inline muted')
    const sourceName = post.type.toLowerCase() === 'worker_done'
      ? '执行回报'
      : post.from === '@reviewer'
        ? '终审消息'
        : '交付记录'
    inline.append(
      treeIcon('clock', 12),
      element('span', formatClock(post.at), 'focus-report-time mono'),
      document.createTextNode(` · ${sourceName}`)
    )
    inline.append(sourceLink(mount, post.id, 'focus-open-report-post'))
    callout.append(inline)
  }
  callout.dataset.calloutSig = JSON.stringify(['normal', summary.tone, summary.headline, summary.body, summary.sub])
  return { el: callout, sig }
}

function syncFooterButton(
  mount: FocusCardMount,
  spec: {
    key: string
    label: string
    iconSize?: number
    className: string
    disabled?: boolean
    ariaExpanded?: boolean
    onClick: (event: MouseEvent, btn: HTMLButtonElement) => void
  } & ({ icon: SwarmIcon; iconPath?: never } | { icon?: never; iconPath: string })
): HTMLButtonElement {
  let dom = mount.footerButtons.get(spec.key)
  const iconSize = spec.iconSize ?? 13
  const iconKey = `${spec.icon ?? spec.iconPath}:${iconSize}`
  const renderIcon = () => spec.icon ? swarmIcon(spec.icon, iconSize) : iconSvg(spec.iconPath, iconSize)
  if (!dom) {
    const btn = element('button', undefined, `${spec.className} glass-group-item`)
    btn.type = 'button'
    btn.dataset.action = spec.key
    const iconEl = renderIcon()
    const labelEl = element('span', spec.label, 'glass-item-label')
    btn.append(iconEl, labelEl)
    dom = { btn, iconEl, labelEl, iconKey, onClick: spec.onClick }
    const ref = dom
    btn.addEventListener('click', (event) => ref.onClick(event as MouseEvent, ref.btn))
    mount.footerButtons.set(spec.key, dom)
  }
  dom.onClick = spec.onClick
  const nextClass = `${spec.className} glass-group-item`
  if (dom.btn.className !== nextClass) dom.btn.className = nextClass
  if (dom.iconKey !== iconKey) {
    const nextIcon = renderIcon()
    dom.iconEl.remove()
    dom.btn.insertBefore(nextIcon, dom.labelEl)
    dom.iconEl = nextIcon
    dom.iconKey = iconKey
  }
  if (dom.labelEl.textContent !== spec.label) dom.labelEl.textContent = spec.label
  const nextDisabled = Boolean(spec.disabled)
  if (nextDisabled) handoffFocus(dom.btn)
  if (dom.btn.disabled !== nextDisabled) dom.btn.disabled = nextDisabled
  if (spec.ariaExpanded !== undefined) setAttr(dom.btn, 'aria-expanded', String(spec.ariaExpanded))
  else setAttr(dom.btn, 'aria-expanded', null)
  return dom.btn
}

export function syncFocusDeliveryCard(
  existing: FocusCardMount | null,
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  cb: FocusCardCallbacks
): FocusCardMount {
  const mount = existing ?? createFocusCardMount()

  const { slice, progress, task, intervention } = entry
  const detail = task?.detail
  const delivery = buildDeliveryDetail(ctx.snapshot, entry)
  const { attention, execution, guidance, participants } = delivery
  const treeNodes = buildExecutionTree(ctx.snapshot, entry, delivery)
  const rootCause = deriveRootCauseModel(ctx.snapshot, entry, delivery, ctx.snapshot.at ?? NaN)
  const rulerModel = deriveStageRulerModel(ctx.snapshot, entry, delivery)
  const motionBudget = deriveMotionBudget(ctx.snapshot, entry, treeNodes ?? [], rootCause)
  const ownershipCapsules = deriveOwnershipCapsules(ctx.snapshot, entry)
  const scope = progressScope(ctx.snapshot)
  const reviewLabels = deliveryReviewLabel(ctx.snapshot, entry)?.text
  const runningStage = rulerModel.stages.find((stage) => stage.state === 'running' &&
    stage.key === motionBudget.glowStageKey) ??
    rulerModel.stages.find((stage) => stage.state === 'running')
  const inspectedStage = resolveInspectedStage(scope, entry.id, rulerModel.currentStageIndex, ctx.inspectedStage)
  ctx.inspectedStage = inspectedStage
  const reworkHeadCmp: InspectorHeadComparison | null = rootCause.kind === 'rework'
    ? { rejectedHead: rootCause.rejectedHead, currentHead: rootCause.currentHead, dirtyWorktree: rootCause.dirtyWorktree }
    : null
  const posts = ctx.snapshot.board
  mount.openSource = (postId, trigger) => {
    const post = posts.find((item) => item.id === postId)
    if (post) void ctx.openPostDetail(post, reworkHeadCmp, trigger)
  }
  const needsDecision = attention === 'human'
  const showCardSelected = cb.isSelected && !cb.isMultiItem
  const isStalled = rootCause.kind === 'stall'

  const nextCardClass = `surface-card progress-card focus-task-card is-${entry.tone}${!cb.isMultiItem ? ' is-wide-single' : ''}${showCardSelected ? ' is-selected' : ''}`
  if (mount.card.className !== nextCardClass) mount.card.className = nextCardClass
  setDataAttr(mount.card, 'sliceKey', slice?.key ?? null)
  setDataAttr(mount.card, 'taskId', task?.id ?? null)
  setDataAttr(mount.card, 'postId', entry.unmapped?.post.id ?? null)
  setDataAttr(mount.card, 'progressTier', entry.lane)
  setDataAttr(mount.card, 'tone', entry.tone)
  setDataAttr(mount.card, 'focusEntryId', entry.id)
  setDataAttr(mount.card, 'attention', attention)
  setDataAttr(mount.card, 'stalled', isStalled ? 'true' : null)

  const nextHeroClass = `focus-section focus-hero${needsDecision ? ' is-decide' : ''}`
  if (mount.hero.className !== nextHeroClass) mount.hero.className = nextHeroClass

  const { label: badgeLabel, palette: stagePalette } = deliveryStage(ctx.snapshot, entry)
  const effectiveStagePalette: BadgePalette = isStalled && stagePalette === 'active' ? 'warn' : stagePalette
  const stageTone = paletteToSemanticTone(effectiveStagePalette)
  const reworkBadge = rootCause.kind === 'rework' && (effectiveStagePalette === 'danger' || badgeLabel === '正在修改')
  const badgeIcon = deliveryStatusIcon(entry, effectiveStagePalette, reworkBadge)
  const titleChildren: HTMLElement[] = [mount.titleEl]
  if (!entry.delivery && entry.worktreeLabel && entry.worktreeLabel !== entry.title) {
    if (mount.worktreeEl.textContent !== entry.worktreeLabel) mount.worktreeEl.textContent = entry.worktreeLabel
    titleChildren.push(mount.worktreeEl)
  }
  if (slice?.tier) {
    const nextTierClass = `tier-pill tier-${slice.tier.toLowerCase()}`
    if (mount.tierEl.textContent !== slice.tier) mount.tierEl.textContent = slice.tier
    if (mount.tierEl.className !== nextTierClass) mount.tierEl.className = nextTierClass
    titleChildren.push(mount.tierEl)
  }
  const prLabel = formatSlicePr({ pr: deliveryPr(entry.delivery, slice) })
  if (prLabel && !entry.delivery) {
    if (mount.prEl.textContent !== prLabel) mount.prEl.textContent = prLabel
    titleChildren.push(mount.prEl)
  }
  if (
    mount.stageBadgeEl.textContent !== badgeLabel ||
    mount.stageBadgeEl.dataset.palette !== effectiveStagePalette ||
    mount.stageBadgeEl.dataset.tone !== stageTone ||
    mount.stageBadgeEl.dataset.icon !== badgeIcon
  ) {
    renderStatusBadge({ label: badgeLabel, palette: effectiveStagePalette, tone: stageTone, icon: badgeIcon, target: mount.stageBadgeEl })
  }
  titleChildren.push(mount.stageBadgeEl)
  reconcileKeyedChildren(mount.titleRow, titleChildren)

  const headRightChildren: HTMLElement[] = []
  const timeText = entry.delivery && entry.latestAt !== null ? `更新 ${formatClock(entry.latestAt)}`
    : cb.formatTime(entry.latestAt, entry.waitingSince)
  if (timeText) {
    if (mount.timeEl.textContent !== timeText) mount.timeEl.textContent = timeText
  }
  mount.onCollapse = cb.isMultiItem && cb.onCollapse ? cb.onCollapse : null
  const collapseLabel = entry.delivery && ctx.isDrawerViewport() ? '返回列表' : '收起详情'
  if (mount.collapseText.textContent !== collapseLabel) mount.collapseText.textContent = collapseLabel
  if (mount.onCollapse) headRightChildren.push(mount.collapseBtn)
  reconcileKeyedChildren(mount.headRight, headRightChildren)

  if (mount.titleEl.textContent !== entry.title) mount.titleEl.textContent = entry.title

  const heroChildren: HTMLElement[] = [mount.head, mount.actionsGroup]
  const metaChildren: HTMLElement[] = []
  const shortHead = (entry.delivery?.currentHead ?? slice?.head)?.slice(0, 8)
  if (entry.delivery) {
    const text = prLabel ?? '无绑定 PR'
    if (mount.factsPr.textContent !== text) mount.factsPr.textContent = text
    metaChildren.push(mount.factsPr)
  }
  if (shortHead) {
    if (mount.commitText.textContent !== shortHead) mount.commitText.textContent = shortHead
    metaChildren.push(mount.commitTag)
  }
  if (slice?.diffScope && !entry.delivery) {
    const diffText = `改动 · ${slice.diffScope.files} 个文件 · 新增 ${slice.diffScope.added} 行`
    if (mount.diffTag.textContent !== diffText) mount.diffTag.textContent = diffText
    metaChildren.push(mount.diffTag)
  }
  if (timeText) metaChildren.push(mount.timeEl)
  reconcileKeyedChildren(mount.metaRow, metaChildren)

  const history = circuitHistory(ctx.snapshot, entry)
  if (history) {
    const fold = mount.handoff
    if (fold.dataset.entryId !== entry.id) fold.open = false
    fold.dataset.entryId = entry.id
    const summary = fold.querySelector('summary')!
    if (summary.lastChild?.textContent !== history.title) summary.lastChild!.textContent = history.title
    const rows = history.rows.map((row) => element('p', row, 'focus-callout-body'))
    reconcileKeyedChildren(fold, [summary, ...rows])
    heroChildren.push(fold)
  }
  const rawGoal = taskHeading(detail?.goal)
  if (!entry.delivery && rawGoal && rawGoal !== entry.title && rawGoal !== guidance.decisionHeadline &&
      rawGoal !== guidance.action && !entry.ended) {
    const goal = compactEvidenceText(rawGoal)
    if (mount.goalText.textContent !== goal) mount.goalText.textContent = goal
    heroChildren.push(mount.goalP)
  }

  const showExecStrip = !entry.ended && (!entry.delivery || execution.status !== 'ended') && Boolean(
    detail?.attempt || (entry.task && !entry.guidance.isWaitingOnHuman && execution.status !== 'ended')
  )
  if (showExecStrip) {
    setDataAttr(mount.execStrip, 'execStatus', execution.status)
    setDataAttr(mount.execStrip, 'execPhase', execution.phase)
    const nextStateClass = `focus-exec-state is-${execution.status}`
    if (mount.execState.className !== nextStateClass) mount.execState.className = nextStateClass
    const nextDotClass = `focus-exec-dot is-${execution.status}`
    if (mount.execDot.className !== nextDotClass) mount.execDot.className = nextDotClass
    if (mount.execStateText.textContent !== execution.statusLabel) mount.execStateText.textContent = execution.statusLabel
    const execChildren: HTMLElement[] = [mount.execState]
    if (execution.recentLabel) {
      const recent = compactEvidenceText(execution.recentLabel)
      if (mount.execRecent.textContent !== recent) mount.execRecent.textContent = recent
      execChildren.push(mount.execRecent)
    }
    reconcileKeyedChildren(mount.execStrip, execChildren)
  }

  if (ownershipCapsules.length > 0) {
    setAttr(mount.capsuleBar, 'aria-label', entry.ended ? '当时分工' : '本次分工')
    const activeRoles = new Set<string>()
    const desiredCapsules: HTMLElement[] = []
    for (const capsule of ownershipCapsules) {
      activeRoles.add(capsule.role)
      let dom = mount.capsules.get(capsule.role)
      if (!dom) {
        const btn = element('button', undefined, `ownership-capsule is-${capsule.provenanceState}`)
        btn.type = 'button'
        btn.dataset.action = 'ownership-capsule'
        btn.dataset.role = capsule.role
        btn.setAttribute('aria-expanded', 'false')
        btn.setAttribute('aria-controls', 'lg-popover')
        const roleEl = element('span', capsule.label, 'ownership-capsule-role')
        const sepEl = element('span', '·', 'ownership-capsule-sep')
        const summaryEl = element('span', capsule.summary, 'ownership-capsule-summary')
        btn.append(roleEl, sepEl, summaryEl)
        dom = {
          btn,
          roleEl,
          sepEl,
          summaryEl,
          flagEl: null,
          getPayload: () => ({ id: '', title: '' })
        }
        mount.capsules.set(capsule.role, dom)
      }
      const nextBtnClass = `ownership-capsule is-${capsule.provenanceState}`
      if (dom.btn.className !== nextBtnClass) dom.btn.className = nextBtnClass
      setDataAttr(dom.btn, 'provenanceState', capsule.provenanceState)
      if (dom.roleEl.textContent !== capsule.label) dom.roleEl.textContent = capsule.label
      if (dom.summaryEl.textContent !== capsule.summary) dom.summaryEl.textContent = capsule.summary
      if (capsule.provenanceState === 'mismatch') {
        if (!dom.flagEl) {
          dom.flagEl = element('span', '!', 'ownership-capsule-flag')
          dom.flagEl.setAttribute('aria-hidden', 'true')
        }
        if (dom.flagEl.parentNode !== dom.btn) dom.btn.append(dom.flagEl)
      } else if (dom.flagEl?.parentNode === dom.btn) {
        dom.flagEl.remove()
      }
      const capsuleRef = capsule
      const domRef = dom
      dom.getPayload = (): LgPopoverPayload => {
        const actions: LgPopoverAction[] = []
        if (capsuleRef.previewTaskId) {
          actions.push({
            label: '预览预计终审',
            action: 'popover-preview-review',
            primary: true,
            onClick: () => ctx.openRoutes(capsuleRef.previewTaskId!, domRef.btn)
          })
        }
        if (ctx.snapshot.availability === 'ready') {
          actions.push({
            label: '模型路由',
            action: 'popover-open-routes',
            onClick: () => ctx.openRoutes(undefined, domRef.btn)
          })
        }
        return {
          id: `ownership:${entry.id}:${capsuleRef.role}`,
          title: `${capsuleRef.label} · 模型来源`,
          subtitle: capsuleRef.summary,
          tone: capsuleRef.provenanceState === 'mismatch'
            ? 'warn'
            : capsuleRef.provenanceState === 'confirmed'
              ? 'pass'
              : 'neutral',
          rows: capsuleRef.popoverRows.map((row) => ({
            sourceLabel: row.sourceLabel,
            sourceKind: row.sourceKind,
            detail: [row.cli, row.model, row.effort].filter(Boolean).join(' · ') || '未确认'
          })),
          lines: capsuleRef.popoverRows.length ? undefined : [capsuleRef.summary],
          actions
        }
      }
      ctx.popover.wireTrigger(dom.btn, () => domRef.getPayload(), {
        openOnHover: false,
        toggleOnClick: true,
        setAriaExpanded: true,
        popoverKey: `ownership:${entry.id}:${capsule.role}`
      })
      desiredCapsules.push(dom.btn)
    }
    for (const role of [...mount.capsules.keys()]) {
      if (!activeRoles.has(role)) mount.capsules.delete(role)
    }
    reconcileKeyedChildren(mount.capsuleBar, desiredCapsules)
  }

  const boundPr = deliveryPr(entry.delivery, slice) !== null
  rulerModel.stages.forEach((stage, idx) => {
    const segDom = mount.stageSegs[idx]!
    const isCurrent = idx === rulerModel.currentStageIndex
    const isSelected = idx === inspectedStage.inspectedStageIndex
    const isGlow = !entry.ended && !isStalled && !needsDecision && rootCause.kind !== 'circuit' &&
      ctx.snapshot.availability === 'ready' && runningStage?.key === stage.key
    const nextSegClass = `lg-stage-seg is-${stage.state}${isGlow ? ' is-glow' : ''}`
    if (segDom.btn.className !== nextSegClass) segDom.btn.className = nextSegClass
    setDataAttr(segDom.btn, 'stageKey', stage.key)
    setDataAttr(segDom.btn, 'stageState', stage.state)
    setDataAttr(segDom.btn, 'currentStage', String(isCurrent))
    setAttr(segDom.btn, 'aria-selected', String(isSelected))
    const nextTab = isSelected ? 0 : -1
    if (segDom.btn.tabIndex !== nextTab) segDom.btn.tabIndex = nextTab
    const ciUnconfirmed = boundPr && stage.key === 'ci' && (stage.state === 'pending' || stage.state === 'wait')
    const pendingEvidence = stage.state === 'pending' && (entry.ended || execution.worktreeVisibility !== null)
    const gate = needsDecision && isCurrent && (stage.key === 'dispatch' || stage.key === 'merge')
    const hint = ciUnconfirmed ? 'CI待核实'
      : gate ? '待决关卡'
      : stage.state === 'danger' ? (rootCause.kind === 'circuit' ? '熔断' : '受阻')
      : stage.state === 'running' ? '进行中'
      : stage.state === 'rework' ? (!entry.ended && rootCause.kind === 'rework' && rootCause.reworkAck ? '返工中' : '已退回')
      : stage.state === 'stall' ? '停滞'
      : stage.key === 'review' && stage.state === 'wait' && reviewLabels?.includes('待核对') ? '待核对'
      : stage.key === 'review' && stage.state === 'wait' && reviewLabels?.includes('等待审查') ? '等待审查'
      : stage.state === 'wait' && (isCurrent || stage.digest.statusLabel.includes('待核对'))
        ? (entry.ended ? '待核对' : stage.digest.statusLabel.includes('待核') ? '待核对' : '等待中') : ''
    const { label } = stage
    if (segDom.label.textContent !== label) segDom.label.textContent = label
    if (segDom.status.textContent !== hint) segDom.status.textContent = hint
    segDom.status.hidden = !hint
    const statusCaption = hint || stage.digest.statusLabel
    setAttr(segDom.btn, 'aria-label', `${label} · ${statusCaption}`)
    setDataAttr(segDom.btn, 'ciUnconfirmed', ciUnconfirmed ? 'true' : null)
    const next = rulerModel.stages[idx + 1]
    setDataAttr(segDom.bar, 'rail', !next ? null
      : stage.state === 'pass' && (next.state === 'pass' || next.state === 'running') ? 'done' : 'pending')
    const icon = gate ? 'gate' : stageNodeIcon(stage, boundPr)
    const dotted = ciUnconfirmed || pendingEvidence || stage.state === 'wait'
    const nodeKey = `${icon}:${dotted}:${isGlow}`
    if (segDom.nodeKey !== nodeKey) {
      segDom.nodeKey = nodeKey
      segDom.node.replaceChildren(renderStageNode(icon, dotted, isGlow))
    }

    const buildStagePayload = (): LgPopoverPayload => {
      const actions: LgPopoverAction[] = []
      if (stage.digest.canOpenReport && slice) {
        actions.push({
          label: '打开终审报告',
          action: 'popover-open-report',
          onClick: () => void ctx.openReport(slice.key)
        })
      }
      if (stage.digest.post) {
        const stagePost = stage.digest.post
        actions.push({
          label: '查看原文',
          action: 'popover-open-post',
          onClick: () => void ctx.openPostDetail(stagePost, reworkHeadCmp, segDom.btn)
        })
      }
      return {
        id: `stage:${entry.id}:${stage.key}`,
        title: stage.digest.title,
        subtitle: [statusCaption, stage.digest.head].filter(Boolean).join(' · '),
        tone: stage.digest.tone,
        lines: stage.digest.lines.length ? stage.digest.lines : [statusCaption],
        actions
      }
    }

    segDom.getPayload = buildStagePayload
    ctx.popover.wireTrigger(segDom.btn, () => segDom.getPayload(), {
      toggleOnClick: false,
      setAriaExpanded: false,
      popoverKey: `stage:${entry.id}:${stage.key}`
    })

    segDom.onActivate = () => {
      if (!ctx.isDrawerViewport()) {
        ctx.popover.close(false)
        ctx.inspectedStage = resolveInspectedStage(scope, entry.id, rulerModel.currentStageIndex, ctx.inspectedStage, {
          type: 'inspect',
          stageIndex: idx
        })
        const matchingNode = treeNodes?.find((node) => node.phase === STAGE_TO_PHASE[stage.key])
        if (matchingNode) ctx.stageToggleOverrides.set(matchingNode.id, true)
        cb.onRerender()
      } else {
        ctx.popover.toggle(segDom.btn, buildStagePayload())
      }
    }

    segDom.onKeydown = (event) => {
      const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      const targetIdx = event.key === 'Home' ? 0
        : event.key === 'End' ? mount.stageSegs.length - 1
          : offset ? (idx + offset + mount.stageSegs.length) % mount.stageSegs.length : -1
      if (targetIdx < 0) return
      event.preventDefault()
      mount.stageSegs[targetIdx]?.btn.focus()
      if (!ctx.isDrawerViewport()) {
        ctx.inspectedStage = resolveInspectedStage(scope, entry.id, rulerModel.currentStageIndex, ctx.inspectedStage, {
          type: 'inspect',
          stageIndex: targetIdx
        })
        cb.onRerender()
      }
    }
  })

  const rulerWrapChildren: HTMLElement[] = [mount.rulerEl]
  const inspecting = inspectedStage.isInspectingOther && !ctx.isDrawerViewport()
  const inspectedIndex = inspecting ? inspectedStage.inspectedStageIndex : rulerModel.currentStageIndex
  const inspectedObj = rulerModel.stages[inspectedIndex]!
  const caption = mount.stageSegs[inspectedIndex]?.status.textContent || inspectedObj.digest.statusLabel
  const noteText = `${inspecting ? '正在查看' : '当前阶段'}「${inspectedObj.label}」· ${caption}`
  if (mount.inspectNote.textContent !== noteText) mount.inspectNote.textContent = noteText
  if (!inspecting) handoffFocus(mount.inspectResetBtn, mount.stageSegs[inspectedIndex]?.btn)
  mount.inspectResetBtn.hidden = !inspecting
  mount.onInspectReset = inspecting ? () => {
    ctx.inspectedStage = resolveInspectedStage(scope, entry.id, rulerModel.currentStageIndex, ctx.inspectedStage, { type: 'reset' })
    cb.onRerender()
    mount.stageSegs[rulerModel.currentStageIndex]?.btn.focus()
  } : null
  rulerWrapChildren.push(mount.inspectBar)
  reconcileKeyedChildren(mount.rulerWrap, rulerWrapChildren)
  heroChildren.push(mount.rulerWrap)

  const builtCallout = buildCalloutElement(ctx, entry, delivery, rootCause, mount)
  if (builtCallout.el) {
    if (mount.calloutSig !== builtCallout.sig || !mount.calloutEl) {
      mount.calloutSig = builtCallout.sig
      mount.calloutEl = builtCallout.el
    }
  } else {
    mount.calloutSig = ''
    mount.calloutEl = null
  }

  const situationChildren: HTMLElement[] = []
  if (mount.calloutEl) situationChildren.push(mount.calloutEl)
  if (execution.worktreeVisibility || (!entry.ended && (entry.jumpMember || (slice && execution.status === 'working')))) {
    const label = execution.worktreeVisibility ? '工作树已回收' : '工作树活跃'
    if (mount.visibilityLine.textContent !== label) mount.visibilityLine.textContent = label
    situationChildren.push(mount.visibilityNote)
  }
  reconcileKeyedChildren(mount.situation, situationChildren)
  if (situationChildren.length) heroChildren.push(mount.situation)
  if (showExecStrip) heroChildren.push(mount.execStrip)
  if (ownershipCapsules.length) heroChildren.push(mount.capsuleBar)
  if (metaChildren.length) heroChildren.push(mount.metaRow)
  reconcileKeyedChildren(mount.hero, heroChildren)

  const pathwayChildren: HTMLElement[] = [mount.hero]
  if (delivery.record) {
    syncDeliveryReviewSection(ctx, mount, entry, delivery.rounds, cb.onRerender)
    pathwayChildren.push(mount.reviewSection)
  }
  if (delivery.record) {
    const signature = JSON.stringify([delivery.record, Boolean(slice), entry.linkedInterventions,
      ctx.snapshot.board.filter((post) => post.deliveryId === delivery.record?.id && post.type.toLowerCase() === 'worker_done')])
    if (mount.deliveryEvidenceSig !== signature) {
      mount.deliveryEvidenceSig = signature
      const section = mount.deliveryEvidenceSection
      const wasOpen = section.dataset.entryId === entry.id && section.querySelector<HTMLDetailsElement>('details')?.open
      const evidence = renderDeliveryEvidence(ctx, entry, false, true)
      if (evidence?.tagName.toLowerCase() === 'details') (evidence as HTMLDetailsElement).open = Boolean(wasOpen)
      section.dataset.entryId = entry.id
      replaceViewChildren(section, ...(evidence ? [evidence] : []))
    }
  }

  if (treeNodes && treeNodes.length > 0) {
    const spinSet = new Set(entry.delivery ? [] : motionBudget.spinTwigIds)
    const inspectedPhase = inspectedStage.isInspectingOther && !ctx.isDrawerViewport()
      ? STAGE_TO_PHASE[rulerModel.stages[inspectedStage.inspectedStageIndex]!.key]
      : null
    const desiredRails: HTMLElement[] = []
    const activeRailKeys = new Set<string>()

    for (const node of treeNodes) {
      const railKey = node.phase
      activeRailKeys.add(railKey)
      const isInspectedRail = inspectedPhase !== null && node.phase === inspectedPhase
      const open = isInspectedRail ? true : (ctx.stageToggleOverrides.get(node.id) ?? node.defaultOpen)
      const hasDetails = node.twigs.length > 0 || Boolean(node.note) || node.reportAction || Boolean(node.postAction)
      const twigboxId = `twigbox-${node.phase}-${entry.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`

      let railDom = mount.treeRails.get(railKey)
      if (!railDom) {
        const rail = element('div', undefined, `tree-rail is-${node.mark}`)
        rail.setAttribute('role', 'listitem')
        const bar = element('button', undefined, 'tree-rail-bar')
        bar.type = 'button'
        bar.dataset.action = 'toggle-tree-stage'
        const markSlot = renderTreeMark(node.mark, 'stage', false)
        const labelEl = element('span', node.label, 'tree-rail-label')
        const resultWrap = element('span', undefined, 'tree-rail-result-wrap')
        const chevronEl = treeIcon('chevron', 12, 'tree-chevron')
        bar.append(markSlot, labelEl, document.createTextNode(' '), resultWrap)
        const twigbox = element('div', undefined, 'tree-twigbox')
        rail.append(bar, twigbox)
        railDom = {
          rail,
          bar,
          markSlot,
          labelEl,
          resultWrap,
          chevronEl,
          twigbox,
          nodeId: node.id,
          mark: node.mark,
          hasDetails: false,
          resultSig: '',
          twigsSig: '',
          explainSig: '',
          onToggle: () => {}
        }
        const ref = railDom
        bar.addEventListener('click', () => {
          if (ref.hasDetails) ref.onToggle()
        })
        mount.treeRails.set(railKey, railDom)
      }

      const nextRailClass = `tree-rail is-${node.mark}${isInspectedRail ? ' is-inspected-stage' : ''}`
      if (railDom.rail.className !== nextRailClass) railDom.rail.className = nextRailClass
      railDom.nodeId = node.id
      railDom.hasDetails = hasDetails
      setDataAttr(railDom.rail, 'stageId', node.id)
      setDataAttr(railDom.rail, 'stagePhase', node.phase)
      const stageSig = JSON.stringify([node.mark, node.label, node.result, node.verifiedChip])
      setDataAttr(railDom.rail, 'stageSig', stageSig)
      setDataAttr(railDom.rail, 'stageOpen', String(open))
      setDataAttr(railDom.bar, 'stageId', node.id)
      setAttr(railDom.bar, 'aria-expanded', String(open && hasDetails))
      if (!hasDetails) handoffFocus(railDom.bar)
      if (railDom.bar.disabled !== !hasDetails) railDom.bar.disabled = !hasDetails
      setAttr(railDom.bar, 'aria-controls', twigboxId)
      if (railDom.twigbox.id !== twigboxId) railDom.twigbox.id = twigboxId
      const nextHidden = !open || !hasDetails
      if (nextHidden) handoffFocus(railDom.twigbox, railDom.bar)
      if (railDom.twigbox.hidden !== nextHidden) railDom.twigbox.hidden = nextHidden

      if (railDom.mark !== node.mark) {
        const nextMark = renderTreeMark(node.mark, 'stage', false)
        railDom.bar.insertBefore(nextMark, railDom.markSlot)
        railDom.markSlot.remove()
        railDom.markSlot = nextMark
        railDom.mark = node.mark
      }
      if (railDom.labelEl.textContent !== node.label) railDom.labelEl.textContent = node.label

      const nextResultSig = JSON.stringify([node.verifiedChip, node.result])
      if (railDom.resultSig !== nextResultSig) {
        railDom.resultSig = nextResultSig
        if (node.verifiedChip) {
          railDom.resultWrap.replaceChildren(renderStatusBadge({
            kind: StatusBadgeKind.proof,
            label: compactEvidenceText(node.verifiedChip),
            palette: 'pass',
            tone: 'pass'
          }))
        } else {
          railDom.resultWrap.replaceChildren(element('span', compactEvidenceText(node.result), 'tree-rail-result'))
        }
      }

      if (hasDetails) {
        if (railDom.chevronEl.parentNode !== railDom.bar) railDom.bar.append(railDom.chevronEl)
      } else if (railDom.chevronEl.parentNode === railDom.bar) {
        railDom.chevronEl.remove()
      }

      const nextTwigsSig = JSON.stringify(node.twigs.map((t) => [t.id, t.mark, t.label, t.status, t.tone, Boolean(t.isCheck), spinSet.has(t.id)]))
      const nextExplainSig = JSON.stringify([
        node.verifiedChip ? node.result : null,
        node.note,
        node.reportAction ? slice?.key ?? null : null,
        node.postAction?.id ?? null
      ])
      if (railDom.twigsSig !== nextTwigsSig || railDom.explainSig !== nextExplainSig) {
        railDom.twigsSig = nextTwigsSig
        railDom.explainSig = nextExplainSig
        const boxChildren: HTMLElement[] = []
        if (node.twigs.length > 0) {
          const twigList = element('div', undefined, 'tree-twig-list')
          for (const twig of node.twigs) {
            const row = element('div', undefined, `tree-twig is-${twig.mark}${twig.isCheck ? ' is-check' : ''}`)
            row.dataset.twigId = twig.id
            row.dataset.twigSig = JSON.stringify([twig.mark, twig.label, twig.status])
            row.dataset.checkTone = twig.tone
            row.append(
              renderTreeMark(twig.mark, 'twig', spinSet.has(twig.id)),
              element('span', compactEvidenceText(twig.label), 'tree-twig-label'),
              document.createTextNode(' '),
              element('span', compactEvidenceText(twig.status), 'tree-twig-status')
            )
            twigList.append(row)
          }
          boxChildren.push(twigList)
        }

        if (node.note || node.reportAction || node.postAction || (node.verifiedChip && node.result)) {
          const explain = element('div', undefined, 'tree-explain')
          const explainText = [node.verifiedChip ? node.result : null, node.note].filter(Boolean).join(' · ')
          if (explainText) explain.append(element('p', compactEvidenceText(explainText), 'tree-explain-text'))
          if (node.reportAction && slice) {
            const sliceKey = slice.key
            const rptBtn = element('button', '查看终审报告 ›', 'link-btn tree-explain-link')
            rptBtn.type = 'button'
            rptBtn.dataset.action = 'tree-open-report'
            rptBtn.addEventListener('click', () => void ctx.openReport(sliceKey))
            explain.append(rptBtn)
          }
          if (node.postAction) {
            explain.append(sourceLink(mount, node.postAction.id, 'tree-open-post', '查看原消息 ›', 'tree-explain-link'))
          }
          boxChildren.push(explain)
        }
        replaceViewChildren(railDom.twigbox, ...boxChildren)
      }

      const domRef = railDom
      railDom.onToggle = () => {
        const prevOpen = domRef.rail.dataset.stageOpen === 'true'
        const nextOpen = !prevOpen
        ctx.stageToggleOverrides.set(domRef.nodeId, nextOpen)
        domRef.bar.setAttribute('aria-expanded', String(nextOpen))
        domRef.rail.dataset.stageOpen = String(nextOpen)
        if (cb.onStageToggle) cb.onStageToggle(domRef.nodeId, nextOpen, domRef.twigbox)
        else animateTwigboxToggle(domRef.twigbox, nextOpen)
      }

      desiredRails.push(railDom.rail)
    }

    for (const key of [...mount.treeRails.keys()]) {
      if (!activeRailKeys.has(key)) mount.treeRails.delete(key)
    }
    reconcileKeyedChildren(mount.treeEl, desiredRails)

    const treeSectionChildren: HTMLElement[] = [mount.treeEl]
    const hint = nextStageHint(ctx.snapshot, slice, entry, delivery)
    if (hint) {
      if (mount.treeHintText.textContent !== hint) mount.treeHintText.textContent = hint
      treeSectionChildren.push(mount.treeHintP)
    }
    if (delivery.record?.reviews.length) {
      if (mount.treeHistory.dataset.entryId !== entry.id) {
        mount.treeHistory.dataset.entryId = entry.id
        mount.treeHistory.open = false
      }
      if (inspectedPhase && treeNodes.some((node) => node.phase === inspectedPhase)) mount.treeHistory.open = true
      reconcileKeyedChildren(mount.treeHistory, [mount.treeHistoryLabel, ...treeSectionChildren])
      pathwayChildren.push(mount.treeHistory)
    } else {
      reconcileKeyedChildren(mount.treeSection, treeSectionChildren)
      pathwayChildren.push(mount.treeSection)
    }
  } else if (!slice && !execution.worktreeVisibility) {
    if (mount.noTreeLine.textContent !== NO_WORKTREE_EVIDENCE) mount.noTreeLine.textContent = NO_WORKTREE_EVIDENCE
    pathwayChildren.push(mount.noTreeNote)
  }

  if (delivery.record) pathwayChildren.push(mount.deliveryEvidenceSection)
  reconcileKeyedChildren(mount.pathway, pathwayChildren)

  const supportChildren: HTMLElement[] = []

  const { implementer, reviewer, watchPr, coordinator, member } = participants
  const hasAnyParticipant = Boolean(implementer || reviewer || watchPr || coordinator || member || detail?.canPreviewReview || slice?.explore)
  const sparseEnded = entry.ended && !slice && !hasAnyParticipant
  if (!sparseEnded) {
    const nextAssignmentSig = JSON.stringify([
      entry.id,
      entry.ended,
      ctx.snapshot.availability === 'ready',
      implementer ? [implementer.key, describeMemberProvenance(implementer)] : null,
      reviewer ? [reviewer.key, describeMemberProvenance(reviewer)] : null,
      slice?.explore ?? false,
      detail?.canPreviewReview ? task?.id ?? null : null,
      watchPr ? [watchPr.key, describeMemberProvenance(watchPr)] : null,
      coordinator ? [coordinator.key, describeMemberProvenance(coordinator)] : null,
      member ? [member.key, describeMemberProvenance(member)] : null
    ])
    if (mount.assignmentSig !== nextAssignmentSig || mount.assignmentSection.childNodes.length === 0) {
      mount.assignmentSig = nextAssignmentSig
      const assignmentHead = element('div', undefined, 'focus-section-head')
      assignmentHead.append(element('h3', entry.ended ? '当时分工' : '本次分工', 'focus-section-title'))
      if (ctx.snapshot.availability === 'ready') {
        const routeLink = element('button', '查看路由依据 ›', 'link-btn focus-route-link')
        routeLink.type = 'button'
        routeLink.dataset.action = 'focus-open-routes'
        routeLink.addEventListener('click', () => ctx.openRoutes(undefined, routeLink))
        assignmentHead.append(routeLink)
      }

      const list = element('div', undefined, 'assignment-list')
      if (implementer) {
        list.append(renderProvenanceRows('执行', implementer))
      } else {
        const unknownRow = element('div', undefined, 'assignment-row')
        const roleEl = element('span', '执行', 'assignment-role role-chip role-implementer')
        roleEl.dataset.roleVariant = 'implementer'
        unknownRow.append(roleEl, element('div', '归属未确认', 'assignment-body muted'))
        list.append(unknownRow)
      }

      if (reviewer) {
        list.append(renderProvenanceRows('终审', reviewer))
      } else if (slice?.explore) {
        const expRow = element('div', undefined, 'assignment-row')
        const roleEl = element('span', '终审', 'assignment-role role-chip role-reviewer')
        roleEl.dataset.roleVariant = 'reviewer'
        expRow.append(roleEl, element('div', '探索模式不适用', 'assignment-body muted'))
        list.append(expRow)
      } else if (detail?.canPreviewReview && task) {
        const taskId = task.id
        const planRow = element('div', undefined, 'assignment-row is-projected')
        const roleEl = element('span', '终审', 'assignment-role role-chip role-reviewer')
        roleEl.dataset.roleVariant = 'reviewer'
        planRow.append(roleEl)
        const body = element('div', undefined, 'assignment-body')
        const headRow = element('div', undefined, 'assignment-head')
        headRow.append(
          element('strong', '尚未启动', 'assignment-cli'),
          element('span', '预计', 'assignment-source is-plan')
        )
        const previewBtn = element('button', '预览预计终审 ›', 'link-btn focus-preview-review-link')
        previewBtn.type = 'button'
        previewBtn.dataset.action = 'focus-preview-review'
        previewBtn.addEventListener('click', () => ctx.openRoutes(taskId, previewBtn))
        body.append(headRow, previewBtn)
        planRow.append(body)
        list.append(planRow)
      }

      if (watchPr) list.append(renderProvenanceRows('PR 监听', watchPr))
      if (coordinator) list.append(renderProvenanceRows('主控', coordinator))
      if (member) list.append(renderProvenanceRows('成员', member))

      const children: HTMLElement[] = [assignmentHead, list]
      if (entry.ended) {
        children.push(element('p', '仅展示当时留存的模型记录，切换路由预览不会改写历史。', 'focus-boundary-note muted'))
      }
      replaceViewChildren(mount.assignmentSection, ...children)
    }
    supportChildren.push(mount.assignmentSection)
  } else {
    mount.assignmentSig = ''
  }

  const citedReworkAckId = rootCause.kind === 'rework' ? rootCause.reworkAck?.post.id ?? null : null
  const visibleRecent = citedReworkAckId
    ? delivery.recent.items.filter((ev) => ev.post?.id !== citedReworkAckId)
    : delivery.recent.items
  if (visibleRecent.length > 0) {
    const chainOpen = progress ? ctx.expandedProgressChains.has(progress.slice.key) : false
    const nextEventsSig = JSON.stringify([
      entry.id,
      entry.ended,
      progress?.slice.key ?? null,
      progress?.chain.length ?? 0,
      chainOpen,
      visibleRecent.map((ev) => [ev.id, ev.at, ev.label, ev.detail, ev.tone, ev.post?.id ?? null])
    ])
    if (mount.eventsSig !== nextEventsSig || mount.eventsSection.childNodes.length === 0) {
      mount.eventsSig = nextEventsSig
      const eventsHead = element('div', undefined, 'focus-section-head')
      eventsHead.append(element('h3', entry.ended ? '最后记录' : '最近推进', 'focus-section-title'))
      if (progress && progress.chain.length > 3) {
        const sliceKey = progress.slice.key
        const moreBtn = element('button', chainOpen ? '收起完整推进' : `全部 ${progress.chain.length} 条 ›`, 'link-btn')
        moreBtn.type = 'button'
        moreBtn.dataset.action = 'focus-toggle-all-events'
        moreBtn.setAttribute('aria-expanded', String(chainOpen))
        moreBtn.addEventListener('click', () => {
          if (ctx.expandedProgressChains.has(sliceKey)) ctx.expandedProgressChains.delete(sliceKey)
          else ctx.expandedProgressChains.add(sliceKey)
          cb.onRerender()
        })
        eventsHead.append(moreBtn)
      }

      const ol = element('ol', undefined, 'focus-event-list')
      visibleRecent.forEach((ev, idx) => {
        const li = element('li', undefined, `focus-event-item is-${ev.tone}${idx === 0 ? ' is-latest' : ''}`)
        const timeEl = element('span', ev.at !== null ? formatClock(ev.at) : '--:--', 'focus-event-time mono muted')
        const dot = element('span', undefined, `focus-event-dot is-${ev.tone}`)
        dot.setAttribute('aria-hidden', 'true')
        const textWrap = element('div', undefined, 'focus-event-text')
        textWrap.append(element('span', compactEvidenceText(ev.label), 'focus-event-label'))
        if (!entry.delivery && ev.detail && ev.detail !== ev.label) {
          textWrap.append(element('p', compactEvidenceText(ev.detail), 'focus-event-detail muted'))
        }
        if (ev.post && ev.post.kind === 'inbox') {
          textWrap.append(sourceLink(mount, ev.post.id, 'focus-event-open', '查看原文', 'focus-event-open'))
        }
        li.append(timeEl, dot, textWrap)
        ol.append(li)
      })
      replaceViewChildren(mount.eventsSection, eventsHead, ol)
    }
    supportChildren.push(mount.eventsSection)
  } else {
    mount.eventsSig = ''
  }

  if (!delivery.record && execution.previous.length > 0) {
    const index = deliveryIndex(ctx.snapshot)
    const priorItems = execution.previous.map((prev) => ({
      taskId: prev.taskId,
      dispatchId: prev.dispatchId,
      title: taskHeading(index.tasks.get(prev.taskId)?.title) || '前序实施',
      outcome: prev.outcome,
      outcomeLabel: prev.outcome === 'failed' ? '前序失败' : prev.outcome === 'succeeded' ? '前序已回报' : '前序结果待确认',
      timeLabel: prev.completedAt !== null ? formatClock(prev.completedAt) : null
    }))
    const nextPriorSig = JSON.stringify([entry.id, priorItems])
    if (mount.priorSig !== nextPriorSig || mount.priorSection.childNodes.length === 0) {
      mount.priorSig = nextPriorSig
      const priorHead = element('div', undefined, 'focus-section-head')
      priorHead.append(element('h3', `${entry.delivery ? '前序尝试' : '同工作树前序尝试'}（${priorItems.length}）`, 'focus-section-title'))
      const ul = element('ul', undefined, 'focus-prior-list')
      for (const item of priorItems) {
        const li = element('li', undefined, `focus-prior-item is-${item.outcome}`)
        li.dataset.priorTaskId = item.taskId
        li.append(
          element('span', item.title, 'focus-prior-title'),
          element('span', item.outcomeLabel, `focus-prior-outcome is-${item.outcome}`)
        )
        if (item.timeLabel) {
          li.append(element('span', item.timeLabel, 'focus-prior-time mono muted'))
        }
        ul.append(li)
      }
      replaceViewChildren(mount.priorSection, priorHead, ul)
    }
    supportChildren.push(mount.priorSection)
  } else {
    mount.priorSig = ''
  }

  reconcileKeyedChildren(mount.support, supportChildren)
  reconcileKeyedChildren(mount.cardBody, supportChildren.length > 0 ? [mount.pathway, mount.support] : [mount.pathway])

  const desiredActionBtns: HTMLButtonElement[] = []
  if (intervention) {
    desiredActionBtns.push(syncFooterButton(mount, {
      key: 'open-intervention-board',
      label: cb.interventionActionLabel(intervention.tone),
      iconPath: 'M3 4 H13 V10.5 H7.5 L4.5 13 V10.5 H3 Z',
      iconSize: 13,
      className: 'toolbar-btn',
      onClick: () => cb.openIntervention(ctx, intervention.post, intervention.task, slice?.label ?? entry.title)
    }))
  }

  if (entry.jumpMember?.jump) {
    const jumpMember = entry.jumpMember
    desiredActionBtns.push(syncFooterButton(mount, {
      key: 'progress-jump',
      label: jumpMember.jump === 'terminal' ? '定位终端' : '定位工作区',
      icon: jumpMember.jump === 'terminal' ? 'terminal' : 'workspace',
      iconSize: 13,
      className: 'ghost-btn',
      onClick: (_event, btn) => void focusWorkspace(ctx, jumpMember.key, btn)
    }))
    if (jumpMember.workspaceJumpKey) {
      const key = jumpMember.workspaceJumpKey
      desiredActionBtns.push(syncFooterButton(mount, {
        key: 'progress-jump-workspace', label: '定位工作区', icon: 'workspace', iconSize: 13,
        className: 'ghost-btn', onClick: (_event, btn) => void focusWorkspace(ctx, key, btn)
      }))
    }
  }

  if (progress) {
    const sliceKey = progress.slice.key
    const chainOpen = ctx.expandedProgressChains.has(sliceKey)
    desiredActionBtns.push(syncFooterButton(mount, {
      key: 'toggle-causal-chain',
      label: progress.chain.length ? `${progress.chain.length} 条推进记录` : '暂无推进记录',
      iconPath: 'M4.5 3.5 V12.5 M4.5 6 H11.5 M4.5 10 H9.5',
      iconSize: 13,
      className: `toolbar-btn progress-chain-toggle${chainOpen ? ' is-open' : ''}`,
      ariaExpanded: chainOpen,
      disabled: progress.chain.length === 0,
      onClick: () => {
        if (ctx.expandedProgressChains.has(sliceKey)) ctx.expandedProgressChains.delete(sliceKey)
        else ctx.expandedProgressChains.add(sliceKey)
        cb.onRerender()
      }
    }))
  }

  {
    const sliceKey = slice?.key ?? null
    desiredActionBtns.push(syncFooterButton(mount, {
      key: 'progress-inspect-evidence',
      label: '核对证据',
      icon: 'evidence',
      iconSize: 13,
      className: 'toolbar-btn',
      onClick: (_event, btn) => ctx.inspectSliceEvidence(sliceKey, btn)
    }))
  }

  if (slice?.reportRef) {
    const sliceKey = slice.key
    desiredActionBtns.push(syncFooterButton(mount, {
      key: 'progress-open-report',
      label: '打开报告',
      iconPath: 'M4.5 2.5 H9.5 L12 5 V13.5 H4.5 Z M9.5 2.5 V5 H12 M6.5 8 H10 M6.5 10.5 H9',
      iconSize: 13,
      className: 'toolbar-btn',
      onClick: () => void ctx.openReport(sliceKey)
    }))
  }

  if (desiredActionBtns.length > 0) {
    const groupNodes: HTMLElement[] = []
    desiredActionBtns.forEach((btn, idx) => {
      if (idx > 0) {
        let sep = mount.footerSeps[idx - 1]
        if (!sep) {
          sep = element('span', undefined, 'glass-group-sep')
          sep.setAttribute('role', 'separator')
          sep.setAttribute('aria-orientation', 'vertical')
          mount.footerSeps[idx - 1] = sep
        }
        groupNodes.push(sep)
      }
      groupNodes.push(btn)
    })
    reconcileKeyedChildren(mount.actionsGroup, groupNodes)
    mount.actionsToolbar.sync()
  }

  const cardChildren: HTMLElement[] = [mount.cardBody]

  if (progress && ctx.expandedProgressChains.has(progress.slice.key) && progress.chain.length > 0) {
    const nextChainSig = JSON.stringify([
      progress.slice.key,
      progress.chain.map((item) => [item.id, item.kind, item.at, item.tone, item.title, item.meta, item.detail, item.blockingExcerpt, item.post?.id ?? null])
    ])
    if (mount.chainSig !== nextChainSig || mount.chainWrap.childNodes.length === 0) {
      mount.chainSig = nextChainSig
      replaceViewChildren(mount.chainWrap, cb.renderCausalChain(ctx, progress))
    }
    cardChildren.push(mount.chainWrap)
  } else {
    mount.chainSig = ''
  }

  reconcileKeyedChildren(mount.card, cardChildren)

  return mount
}

export function renderFocusDeliveryCard(
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  cb: FocusCardCallbacks
): HTMLElement {
  return syncFocusDeliveryCard(null, ctx, entry, cb).card
}
