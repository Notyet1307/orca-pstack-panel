import { mainActivity, normalizedRoster } from '../graph-state.ts'
import { ACCEPTANCE_INCOMPLETE_LABEL, RETRY_PAUSED_LABEL, CIRCUIT_LIMIT, MIN_UNLOCK_REASON, taskOutcome, unlockReason } from '../protocol.ts'
import type { BoardPost, CanvasIntent, ExternalAlert, ProjectDecision, RosterMember, Slice, Snapshot, TaskDeliveryEvent } from '../protocol.ts'
import {
  describeReviewState,
  formatTaskDeliveryEvent,
  formatClock,
  acceptanceDetail,
  canConfirmMerge,
  mergeDecisionApplies,
  earlyCircuitReason,
  formatSlicePr,
  formatSliceStageSummary,
  formatUnlockQuota,
  isCiBoundToHead,
  isDirtyWorktreeInProgress,
  isReadOnlyMainSlice,
  isRunningVerification,
  isSliceCircuitOpen,
  sliceBlockingKind,
  isSliceVerifiedPass,
  newestBoard,
  postConflictsWithTaskAttempt,
  resolveSliceReviewJudgment,
  verificationBaselineNote,
  verificationCheckViews,
  verifyBadgeLabel
} from './format.ts'
import type { SemanticTone, SliceReviewJudgment, VerificationCheckView } from './format.ts'
import { circuitHandoff, currentAttempt, currentDeliveryReview, deliveryIndex, hasTaskActivity, isDeliveryReviewExecuting, isMemberWorking, isRescueImplementation } from './delivery-state.ts'
import { deliveryReviewHistory, describeMemberProvenance, findRejectedRoundPost, findReworkAckForRound } from './task-detail.ts'
import type { buildDeliveryDetail, DeliveryEntry, ExecutionStageNode, ProvenanceRow } from './task-detail.ts'

const STAGE_LABELS = {
  dispatch: '派工',
  implementation: '开发',
  verification: '检查',
  review: '独审',
  ci: 'PR/CI',
  merge: '合入'
} as const
const STAGE_KEYS = Object.keys(STAGE_LABELS) as StageKey[]
const STAGE_STATUS = {
  pass: ['已通过', 'pass'],
  running: ['进行中', 'active'],
  danger: ['受阻', 'danger'],
  rework: ['返工中', 'warn'],
  stall: ['停滞', 'warn'],
  wait: ['等待中', 'warn'],
  pending: ['待开始', 'neutral'],
  na: ['不适用', 'neutral']
} as const satisfies Record<StageState, readonly [string, SemanticTone]>

export type StageKey = keyof typeof STAGE_LABELS
export type StageState = 'pass' | 'running' | 'danger' | 'rework' | 'stall' | 'wait' | 'pending' | 'na'
export type StageDigest = {
  title: string
  statusLabel: string
  tone: SemanticTone
  lines: string[]
  head: string | null
  canOpenReport: boolean
  post: BoardPost | null
}
export type StageRulerModel = {
  stages: { key: StageKey; label: string; state: StageState; digest: StageDigest }[]
  currentStageIndex: number
}

export type LgFusionDeliveryDetail = Pick<ReturnType<typeof buildDeliveryDetail>,
  'review' | 'rounds' | 'previousHead' | 'verification' | 'conclusion' | 'heroReportPost'>

type CauseBase = { summary: string; requiresHuman: boolean; post: BoardPost | null }
export type ReworkAcknowledgment = { actor: string; at: number; post: BoardPost }
type ReworkCause = CauseBase & {
  kind: 'rework'
  requiresHuman: false
  rejectedRound: number | null
  rejectedRoundLabel: string
  streakLabel: string | null
  rejectedHead: string | null
  currentHead: string | null
  dirtyWorktree: boolean
  reworkAck: ReworkAcknowledgment | null
  action: string
}
export type RootCauseModel =
  | (CauseBase & {
      kind: 'circuit'; requiresHuman: true; canOfferUnlock: boolean
      streakLabel: string | null; circuitReason: string; unlockQuotaLabel: string
    })
  | (CauseBase & {
      kind: 'human-decision'; requiresHuman: true; decision: 'gate1' | 'gate2' | 'question' | 'ci-blocked'
      implicitDecisions: readonly string[]; notCovered: readonly string[]; action: string
    })
  | ReworkCause
  | (CauseBase & {
      kind: 'verify-issue'; requiresHuman: false; checks: VerificationCheckView[]; gaps: string[]
      lines: string[]; dirtyWorktree: boolean
    })
  | (CauseBase & {
      kind: 'stall'; requiresHuman: false; stageKey: StageKey; stageLabel: string; lastEventAt: number
      stalledDurationMs: number; stalledMinutesLabel: string; disclaimer: string; isStaticStall: true
      canLocateTerminal: boolean
    })
  | (CauseBase & { kind: 'normal'; requiresHuman: false; nextStageHint: string | null })

const DIRTY_GAP = '工作树有未提交的产品改动'
const STALL_MS = 20 * 60_000

function worktreeIsDirty(snapshot: Snapshot, slice: Slice): boolean {
  return isDirtyWorktreeInProgress(slice, snapshot) || slice.deliveryGaps.some((gap) => gap.includes(DIRTY_GAP))
}

function entryIsFinished(snapshot: Snapshot, entry: DeliveryEntry): boolean {
  return entry.ended || entry.result === 'merged' || entry.lane === 'archived' ||
    !entry.delivery && snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)
}

function currentReviewPost(snapshot: Snapshot, slice: Slice): BoardPost | null {
  const sourceHead = slice.reviewReusedFrom
  const delivery = deliveryIndex(snapshot).bySlice.get(slice.key)
  return snapshot.board.find((post) => post.id === slice.reviewMessageId && post.kind === 'inbox' &&
    post.from === '@reviewer' && (!delivery || post.deliveryId === delivery.id) && (!post.sliceKey || post.sliceKey === slice.key) &&
    (!post.head || post.head === slice.head || (slice.crossReview === 'pass' && post.head === sourceHead))) ?? null
}

function failureStreak(slice: Slice, remaining: boolean): string | null {
  if (slice.failures !== null) {
    const count = `${slice.failures}/${CIRCUIT_LIMIT}`
    return remaining ? `${count} · 距熔断余 ${Math.max(0, CIRCUIT_LIMIT - slice.failures)} 次` : count
  }
  return slice.failuresLowerBound === null ? null : `至少 ${slice.failuresLowerBound}/${CIRCUIT_LIMIT}`
}

function circuitReason(slice: Slice): string {
  const round = slice.lastRound
  if (round?.reasonCode === 'PREMISE_SUSPECT' || round?.attribution?.premiseSuspect) {
    return ['共享前提冲突，已提前熔断', round.attribution?.premiseSuspect].filter(Boolean).join(' · ')
  }
  return earlyCircuitReason(slice) ?? '连续终审未通过，已触发熔断保护'
}

function findRework(
  snapshot: Snapshot, entry: DeliveryEntry, slice: Slice, review: SliceReviewJudgment,
  dirtyWorktree: boolean, runningCheck: boolean, detail?: LgFusionDeliveryDetail
): ReworkCause | null {
  if (slice.explore || isSliceCircuitOpen(slice) || review.kind === 'pass' || review.processViolation) return null

  const last = slice.lastRound
  const lastDescription = last ? describeReviewState(last) : null
  const rejectedCurrentRound = last?.head === slice.head && lastDescription?.countsForBreaker && !lastDescription.processViolation
  const currentFailed = (['settled-fail', 'unsettled-fail'].includes(review.kind) && (!last?.head || last.head === slice.head)) ||
    (dirtyWorktree && rejectedCurrentRound)
  const canBeReworking = dirtyWorktree || runningCheck || review.kind === 'stale' || review.kind === 'not-started'
  if (!currentFailed && (!canBeReworking || !slice.head)) return null

  const rounds = (detail?.rounds ?? deliveryReviewHistory(snapshot, entry)).filter((round) => !round.beforeRescue)
  const previousHead = detail?.previousHead ?? rounds.find((round) =>
    round.kind === 'review' && round.head && round.head !== slice.head)?.head ??
    (last?.head !== slice.head ? last?.head : null)
  const priorOutcome = rounds.find((round) => round.kind === 'review' && round.head === previousHead &&
    (round.desc.countsForBreaker || round.desc.code === 'VERIFIED/PASS'))
  const priorFailed = priorOutcome?.desc.countsForBreaker ? priorOutcome : null
  const prior = priorFailed ?? (last && last.head === previousHead && lastDescription?.countsForBreaker && !priorOutcome
    ? { ...last, id: '', desc: lastDescription } : null)
  if (!currentFailed && (!prior || prior.desc.processViolation)) return null

  const rejectedHead = currentFailed ? review.sourceHead ?? slice.head : previousHead ?? null
  const round = currentFailed ? review.round ?? (rejectedCurrentRound ? last?.round : null) ?? null : prior?.round ?? null
  const at = currentFailed ? review.at ?? (rejectedCurrentRound ? last?.at : null) ?? null : prior?.at ?? null
  const priorPost = prior && rejectedHead && !currentFailed
    ? findRejectedRoundPost(snapshot, entry, slice, rejectedHead, prior)
    : null
  const post = currentFailed ? currentReviewPost(snapshot, slice) : priorPost?.post ?? null
  const ack = findReworkAckForRound(snapshot, entry, rejectedHead, at, priorPost?.nextCommitAt)
  const actor = ack && normalizedRoster(snapshot).find((member) => member.key === ack.member)
  const currentReason = rejectedCurrentRound ? lastDescription.detail : review.detail
  const summary = (currentFailed ? slice.blockingFindings[0] : null) ||
    post?.body.trim() || (currentFailed ? currentReason : prior?.desc.detail) || '等待核对退回原因'
  const action = dirtyWorktree ? '提交修复后重新运行本地检查并发起复审。'
    : runningCheck ? '当前提交正在重跑本地检查，通过后发起复审。'
    : currentFailed ? '修复阻塞项并提交，重新验证后发起复审。'
    : '完成当前提交的本地检查后发起复审。'
  return {
    kind: 'rework', requiresHuman: false, summary, post, rejectedRound: round,
    rejectedRoundLabel: round === null ? '终审退回' : `R${round} 退回`,
    streakLabel: failureStreak(slice, true), rejectedHead, currentHead: slice.head, dirtyWorktree,
    reworkAck: ack ? { actor: (actor && (actor.engine || actor.label)) || ack.from, at: ack.at, post: ack } : null,
    action
  }
}

function hasCiIntervention(entry: DeliveryEntry): boolean {
  return entry.guidance.decisionKind === 'ci-blocked' || entry.intervention?.label === 'CI 受阻'
}

function humanDecision(
  snapshot: Snapshot, entry: DeliveryEntry, facts?: DeliveryFacts
): Extract<RootCauseModel, { kind: 'human-decision' }> | null {
  if (facts?.finished ?? entryIsFinished(snapshot, entry)) return null
  const { slice, task, intervention, guidance } = entry
  const gateQuestion = task?.detail?.gateQuestion?.trim()
  const ciBlocked = !slice?.explore && (!!slice?.mergeRestriction || slice?.ci?.status === 'restricted')
  const question = gateQuestion || guidance.decisionKind === 'question' || (!hasCiIntervention(entry) && intervention?.tone === 'warn')
  const decision = ciBlocked ? 'ci-blocked' : question ? 'question' : facts?.gate1 ? 'gate1' : facts?.gate2Ready ? 'gate2' : null
  if (!decision) return null

  const post = intervention?.post ?? (decision === 'question' && task
    ? newestBoard(snapshot).find((row) => row.kind === 'inbox' && row.taskId === task.id &&
        row.questionState === 'open' && (!row.sliceKey || row.sliceKey === slice?.key) &&
        !postConflictsWithTaskAttempt(snapshot, row, task)) ?? null
    : null)
  const headline = {
    gate1: '等待 Gate 1 规划与范围确认',
    gate2: '等待 Gate 2 放行与收口',
    question: '等待回复提问',
    'ci-blocked': slice?.mergeRestriction || 'CI 受阻'
  }
  return {
    kind: 'human-decision', requiresHuman: true, decision, post,
    summary: gateQuestion || intervention?.detail || guidance.decisionHeadline || headline[decision],
    implicitDecisions: slice?.implicitDecisions ?? [], notCovered: slice?.notCovered ?? [], action: guidance.action
  }
}

function inspectDelivery(snapshot: Snapshot, entry: DeliveryEntry, slice: Slice, detail?: LgFusionDeliveryDetail) {
  const finished = entryIsFinished(snapshot, entry)
  const gate1 = !slice.explore && (slice.stage === 0 && slice.tier === 'L3' ||
    snapshot.alerts.some((alert) => alert.slice === slice.key && alert.kind === 'gate1'))
  const implementing = isRescueImplementation(snapshot, entry.delivery, slice)
  const local = inspectLocalEvidence(snapshot, slice, finished, detail, implementing)
  const { dirty, review, runningCheck, localVerifyReady, localReviewReady } = local
  const workingMembers = normalizedRoster(snapshot).filter((member) =>
    member.slice === slice.key && isMemberWorking(snapshot, member))
  const taskActive = entry.task !== null && /^(running|working|in_progress|started|open)$/i.test(entry.task.state.trim())
  const working = entry.task?.detail?.attempt ? deriveTaskExecution(snapshot, entry).status === 'working'
    : !finished && (workingMembers.some((member) => member.role === 'implementer' || member.role === 'member') ||
    (!snapshot.deliveryCatalog && taskActive && entry.guidance.decisionKind === null && entry.attention === 'normal'))
  const rework = gate1 || finished ? null : findRework(snapshot, entry, slice, review, dirty, runningCheck, detail)
  const hasPr = slice.pr != null || !!slice.ci || !!entry.progress?.hasPr
  const boundCi = isCiBoundToHead(slice, snapshot)
  const ciPassed = slice.ci ? slice.ci.status === 'ready' && boundCi : !!slice.head && !!entry.progress?.hasCiReady
  const ciBlocked = !slice.explore && (hasCiIntervention(entry) || slice.ci?.status === 'restricted' || !!slice.mergeRestriction)
  const localVerified = localVerifyReady && localReviewReady
  const gate2Ready = !gate1 && !ciBlocked && localVerified && canConfirmMerge(slice, snapshot)
  return {
    ...local, finished, workingMembers, working, rework, gate1, implementing,
    hasPr, boundCi, ciPassed, ciBlocked, localVerified, gate2Ready
  }
}

type DeliveryFacts = ReturnType<typeof inspectDelivery>

function inspectLocalEvidence(snapshot: Snapshot, slice: Slice, finished: boolean, detail?: LgFusionDeliveryDetail, implementing = false) {
  const dirty = worktreeIsDirty(snapshot, slice)
  const review = detail?.review ?? resolveSliceReviewJudgment(slice, snapshot)
  const verification = detail?.verification ?? verificationCheckViews(slice, snapshot)
  const runningCheck = !finished && !dirty && verification.some((row) =>
    row.status === 'RUNNING' && row.applicability === 'current')
  const hasCommit = slice.head !== null && (slice.stage === 2 || slice.stage === 3 || slice.verifyHead === slice.head ||
    snapshot.timeline.some((event) => event.slice === slice.key && event.kind === 'commit' && event.head === slice.head))
  const developing = dirty || (slice.verify === 'unknown' && (review.kind === 'not-started' || review.kind === 'stale'))
  const currentFailure = !dirty && verification.some((row) => row.status === 'FAIL' &&
    row.check?.head === slice.head && slice.head !== null && ['current', 'invalid'].includes(row.applicability))
  const invalidBaseline = slice.baselineStatus === 'base_behind' || slice.baselineStatus === 'baseline_stale'
  const awaitingRequiredChecks = !dirty && !currentFailure && !invalidBaseline &&
    (implementing || (!hasCommit && developing) || (slice.stage === 0 && slice.verify === 'unknown') || (runningCheck && slice.verify === 'pending'))
  const checkGap = (row: VerificationCheckView) => (!awaitingRequiredChecks && row.applicability === 'missing') ||
    ['stale', 'base-behind', 'baseline-stale'].includes(row.applicability)
  const checks = verification.filter((row) => row.status === 'FAIL' || row.applicability === 'invalid' ||
    (!implementing && (checkGap(row) || row.applicability === 'previous')))
  const gaps = slice.deliveryGaps.filter((gap) => {
    if (gap === '探索轮次无法交付' || gap.includes(DIRTY_GAP)) return false
    const named = /^(缺失检查|过期检查)\s*·\s*(.+)$/.exec(gap.trim())
    if (!named) return true
    const applicability = named[1] === '缺失检查' ? 'missing' : 'stale'
    if (applicability === 'missing' && awaitingRequiredChecks) return false
    return !named[2]!.split('、').every((name) => verification.some((row) => row.name.toLowerCase() === name.trim().toLowerCase() &&
      (row.applicability === applicability || (applicability === 'missing' && row.applicability === 'current'))))
  })
  const baselineNote = invalidBaseline ? verificationBaselineNote(slice, snapshot) : null
  if (baselineNote && !gaps.includes(baselineNote)) gaps.push(baselineNote)
  const independent = slice.independentVerification
  if ((independent?.kind === 'env-blocked' || independent?.execution === 'ENV_BLOCKED') &&
      !gaps.some((gap) => gap.includes('ENV_BLOCKED'))) {
    const summary = independent.summary.trim()
    gaps.push(summary.includes('ENV_BLOCKED') ? summary : ['ENV_BLOCKED', summary].filter(Boolean).join(' · '))
  }
  const invalidReview = ['invalid-receipt', 'invalid-report'].includes(review.kind) && !dirty
  const invalidVerify = !dirty && slice.verify === 'invalid'
  const aggregateFailure = !dirty && slice.verify === 'fail' && checks.length === 0 && gaps.length === 0
  const hardVerifyFailure = currentFailure || invalidVerify || aggregateFailure
  const checkGapNeedsAttention = invalidBaseline || (!implementing && slice.verify === 'stale') || checks.some(checkGap) ||
    gaps.some((gap) => /^(?:缺失检查|过期检查)\s*·/.test(gap.trim()))
  const needsAttention = checks.some((row) => !dirty || row.status === 'FAIL') || gaps.length > 0 ||
    hardVerifyFailure || checkGapNeedsAttention || invalidReview
  const lines = [
    dirty ? '有未提交改动' : hardVerifyFailure || (checks.length === 0 && slice.verify === 'stale')
      ? verifyBadgeLabel(slice, snapshot) : null,
    ...checks.map((row) => `${row.name} · ${checkLine(row)}`),
    ...gaps,
    invalidReview ? review.detail : null
  ].filter((line): line is string => line !== null)
  const issue = { checks, gaps, lines, needsAttention, hardVerifyFailure, checkGapNeedsAttention, invalidReview }
  const circuit = isSliceCircuitOpen(slice)
  const hasReview = circuit || !slice.explore ||
    (review.kind !== 'not-started' && review.kind !== 'stale') || !!slice.reportRef
  const reviewRestart = slice.reviewRestartRequired && !circuit
  const reviewPassing = !dirty && !reviewRestart && review.kind === 'pass' && !!slice.head
  const localVerifyReady = !dirty && slice.head !== null && slice.verify === 'pass' &&
    !hardVerifyFailure && !checkGapNeedsAttention
  const localReviewReady = !hasReview || (reviewPassing && !invalidBaseline && !invalidReview &&
    !slice.deliveryGaps.length && !gaps.length)
  return {
    dirty, review, verification, runningCheck, hasCommit, developing, issue,
    hasReview, reviewRestart, reviewPassing, localVerifyReady, localReviewReady
  }
}

function checkLine(row: VerificationCheckView): string {
  if (row.status === null) return row.label
  const exit = row.check?.exitCode
  return [row.status, exit == null ? null : `退出码 ${exit}`,
    row.check?.head ? `HEAD ${row.check.head}` : null, row.applicability === 'current' ? null : row.label].filter(Boolean).join(' · ')
}

const EXECUTOR_STATUS = {
  working: '执行者工作中',
  waiting: '等待中',
  blocked: '已阻塞',
  offline: '已离线',
  unknown: '状态无法确认',
  ended: '已结束'
} as const

export function deriveTaskExecution(snapshot: Snapshot, entry: DeliveryEntry) {
  const { task, slice } = entry
  const attempt = task?.detail?.attempt
  const member = task?.detail?.attemptMember
    ? normalizedRoster(snapshot).find((candidate) => candidate.key === task.detail?.attemptMember &&
        (!attempt || candidate.slice === attempt.worktreeKey)) ?? null
    : null
  const record = entry.delivery
  const currentAttempt = record?.attempts.find(({ dispatchId }) => dispatchId === attempt?.dispatchId)
  const receipt = currentAttempt?.report
  const events = record ? attempt?.events.filter((event) => event.kind !== 'report' ||
    (receipt?.state === 'delivered' && receipt.at === event.at && receipt.outcome === event.outcome)) : attempt?.events
  const reported = events?.find((event) => event.kind === 'report' || event.kind === 'merged')
  const blocked = task?.state.trim().toLowerCase() === 'blocked'
  const outcome = reported?.kind === 'merged' || reported?.outcome === 'succeeded' ? 'passed'
    : reported?.outcome === 'failed' ? 'failed' : task ? taskOutcome(task) : 'active'
  const ended = entryIsFinished(snapshot, entry) || outcome === 'passed' ||
    (outcome === 'failed' && (reported != null || task?.completedAt != null || !blocked))
  const status = ended ? 'ended' : member?.offline ? 'offline'
    : blocked ? 'blocked' : !member || member.retired || member.state === 'done' ||
      (member.state === 'working' && !isMemberWorking(snapshot, member)) ? 'unknown' : member.state
  const latest: TaskDeliveryEvent | null = events?.[0] ??
    (!attempt && member && task?.at != null ? { kind: 'dispatch', at: task.at } : null)
  const label = latest?.kind === 'dispatch' ? '已派工，尚无新提交' : latest ? formatTaskDeliveryEvent(latest) : null
  const now = snapshot.at ?? Date.now()
  const previous = record ? record.attempts.filter(({ dispatchId }) => dispatchId !== record.currentAttemptId)
    .map(({ taskId, dispatchId, outcome, completedAt }) => ({ taskId, dispatchId, outcome, completedAt })) : attempt?.previous ?? []
  const afterHandoff = previous.length > 0
  const currentPhaseEvent = attempt?.events.find((event) => event.head === slice?.head &&
    (event.kind.startsWith('verify-') || event.kind.startsWith('review-')))
  const blocker = slice && sliceBlockingKind(slice, snapshot)
  const phase = slice && isSliceCircuitOpen(slice) ? 'paused'
    : reported?.outcome === 'failed' ? 'ended'
    : slice && isRunningVerification(slice) && (!afterHandoff || currentPhaseEvent?.kind === 'verify-start') ? 'checking'
    : (record ? isDeliveryReviewExecuting(snapshot, currentDeliveryReview(record))
      : slice && resolveSliceReviewJudgment(slice, snapshot).kind === 'in-progress' &&
        (!afterHandoff || currentPhaseEvent?.kind === 'review-start')) ? 'reviewing'
    : slice && (blocker && (!afterHandoff || currentPhaseEvent?.kind === blocker) ||
      isSliceVerifiedPass(slice) && (!attempt || currentPhaseEvent?.kind === 'review-pass')) ? 'result'
    : ended ? 'ended' : outcome === 'failed' ? 'result' : 'execution'
  const minutes = latest ? Math.floor((now - latest.at) / 60_000) : null
  const stall = snapshot.availability === 'ready' && status === 'working' && phase === 'execution' &&
    !entry.guidance.isWaitingOnHuman && minutes !== null && minutes >= 20 ? {
      minutes,
      label: `${minutes} 分钟没有新的推进记录`,
      detail: '未见本次派工的新提交、检查、审查或执行回报。'
    } : null
  const worktreeVisibility = attempt?.worktreeRecycled
    ? entry.delivery ? '工作树已回收。可核对已保留的交付证据。' :
      '工作树已回收。当前仅可查看仍保留的记录，交付结果待确认。' : null
  return {
    taskId: task?.id ?? null, entryId: entry.id, title: entry.title,
    status, statusLabel: record && status === 'unknown' ? '执行者状态待核' : EXECUTOR_STATUS[status], phase,
    activityAt: status !== 'ended' && !member?.retired ? member?.since ?? null : null,
    observedAt: member?.observedAt ?? null,
    latest, recentLabel: latest && label ? `最近记录 · ${formatClock(latest.at, now)} ${label}` : null,
    stall, previous, worktreeVisibility
  }
}

export function deriveOtherActiveTasks(snapshot: Snapshot, selected: DeliveryEntry | null, entries: readonly DeliveryEntry[]) {
  return entries.filter((entry) => entry.task && entry.task.id !== selected?.task?.id &&
    entry.id !== selected?.id && !entry.guidance.isWaitingOnHuman &&
    !entry.ended && (snapshot.deliveryCatalog
      ? hasTaskActivity(snapshot, entry.task) || (entry.slice && isRunningVerification(entry.slice))
      : /^(dispatched|running|working|in_progress|started|open|waiting|blocked)$/i.test(entry.task.state.trim())))
    .map((entry) => deriveTaskExecution(snapshot, entry))
    .filter(({ status, phase }) => status !== 'ended' || phase === 'checking' || phase === 'reviewing')
}

function stallCause(
  snapshot: Snapshot, entry: DeliveryEntry, slice: Slice, facts: DeliveryFacts, nowMs: number
): Extract<RootCauseModel, { kind: 'stall' }> | null {
  if (entry.task?.detail?.attempt) return scopedTaskStall(snapshot, entry, nowMs)
  const remoteAlert = slice.ci?.status === 'unconfirmed' || slice.ci?.status === 'ready'
  const editedReceipt = facts.dirty && (slice.verify === 'invalid' || facts.review.kind === 'invalid-receipt')
  if (snapshot.availability !== 'ready' || facts.finished || entry.lane === 'passed' || entry.intervention ||
      entry.progress?.members.some((member) => !member.retired && member.state === 'blocked') ||
      (entry.attention === 'exception' && !remoteAlert && !editedReceipt) ||
      ((entry.tone === 'danger' || facts.review.tone === 'danger') && !editedReceipt) ||
      (entry.task && taskOutcome(entry.task) === 'failed') || slice.verify === 'fail' || slice.crossReview === 'fail') return null

  if (facts.dirty && facts.review.kind === 'in-progress') return null
  const stageKey = facts.runningCheck ? 'verification'
    : facts.review.kind === 'in-progress' ? 'review'
    : facts.working && facts.developing ? 'implementation' : null
  if (!stageKey) return null

  const eventTimes = [entry.latestAt, stageKey === 'review' ? facts.review.at : null,
    ...snapshot.timeline.filter((event) => event.slice === slice.key).map((event) => event.at),
    ...slice.verifyChecks.filter((check) => check.head === slice.head).map((check) => check.startedAt),
    ...facts.workingMembers.map((member) => member.since)
  ].filter((at): at is number => typeof at === 'number' && Number.isFinite(at))
  const lastEventAt = Math.max(...eventTimes)
  const stalledDurationMs = nowMs - lastEventAt
  if (!Number.isFinite(stalledDurationMs) || stalledDurationMs < STALL_MS) return null

  const stageLabel = STAGE_LABELS[stageKey]
  const stalledMinutesLabel = `${Math.floor(stalledDurationMs / 60_000)}m`
  return {
    kind: 'stall', requiresHuman: false, post: null, summary: `${stageLabel}已 ${stalledMinutesLabel} 无新事件`,
    stageKey, stageLabel, lastEventAt, stalledDurationMs, stalledMinutesLabel,
    disclaimer: '尚无失败退出码，长耗时不等同于失败', isStaticStall: true,
    canLocateTerminal: entry.jumpMember?.jump === 'terminal' || facts.workingMembers.some((member) => member.jump === 'terminal')
  }
}

function scopedTaskStall(snapshot: Snapshot, entry: DeliveryEntry, nowMs: number): Extract<RootCauseModel, { kind: 'stall' }> | null {
  const { stall, latest } = deriveTaskExecution({ ...snapshot, at: nowMs }, entry)
  if (!stall || !latest) return null
  return {
    kind: 'stall', requiresHuman: false, post: null, summary: stall.label,
    stageKey: 'implementation', stageLabel: STAGE_LABELS.implementation,
    stalledDurationMs: nowMs - latest.at, stalledMinutesLabel: `${stall.minutes} 分钟`,
    lastEventAt: latest.at, disclaimer: stall.detail, isStaticStall: true,
    canLocateTerminal: entry.jumpMember?.jump === 'terminal'
  }
}

function rootCause(
  snapshot: Snapshot, entry: DeliveryEntry, detail: LgFusionDeliveryDetail | undefined, nowMs: number,
  facts?: DeliveryFacts
): RootCauseModel {
  const { slice } = entry
  if (slice && isSliceCircuitOpen(slice)) {
    const circuitReasonText = circuitReason(slice)
    const post = currentReviewPost(snapshot, slice)
    return {
      kind: 'circuit', requiresHuman: true, post, summary: slice.blockingFindings[0] || RETRY_PAUSED_LABEL,
      streakLabel: failureStreak(slice, false), circuitReason: circuitReasonText, unlockQuotaLabel: formatUnlockQuota(slice),
      canOfferUnlock: snapshot.availability === 'ready' && slice.circuitOpen
    }
  }
  const decision = humanDecision(snapshot, entry, facts)
  if (decision) return decision
  if (hasCiIntervention(entry) && entry.intervention) {
    return { kind: 'normal', requiresHuman: false, summary: entry.intervention.detail,
      post: entry.intervention.post, nextStageHint: entry.guidance.action }
  }

  if (slice && facts && !facts.finished) {
    if (facts.rework) return facts.rework
    if (facts.review.processViolation) {
      return { kind: 'normal', requiresHuman: false, post: currentReviewPost(snapshot, slice),
        summary: facts.review.label, nextStageHint: facts.review.detail }
    }
    const { issue } = facts
    if (!issue.needsAttention) {
      const stall = stallCause(snapshot, entry, slice, facts, nowMs)
      if (stall) return stall
    }
    if (issue.needsAttention || facts.dirty) {
      return {
        kind: 'verify-issue', requiresHuman: false, post: null,
        summary: facts.dirty ? '有未提交改动' : issue.hardVerifyFailure ? verifyBadgeLabel(slice, snapshot)
          : issue.invalidReview ? facts.review.label
          : issue.gaps.length ? '交付条件未齐' : verifyBadgeLabel(slice, snapshot),
        checks: issue.checks, gaps: issue.gaps, lines: issue.lines, dirtyWorktree: facts.dirty
      }
    }
  }

  if (!slice && entry.task?.detail?.attempt) {
    const stall = scopedTaskStall(snapshot, entry, nowMs)
    if (stall) return stall
  }
  const finished = facts?.finished ?? entryIsFinished(snapshot, entry)
  if (!finished && slice && facts && mergeDecisionApplies(slice) && !facts.gate2Ready) {
    return {
      kind: 'normal', requiresHuman: false, post: null,
      summary: ACCEPTANCE_INCOMPLETE_LABEL,
      nextStageHint: acceptanceDetail(slice, snapshot)
    }
  }
  const concluded = entry.result === 'merged' ? '已合并'
    : entry.result === 'reviewed' ? '独审通过'
    : entry.result === 'verified' ? '验审通过'
    : entry.result === 'reported' ? '执行者已回报' : finished ? '已结束' : null
  return {
    kind: 'normal', requiresHuman: false, post: detail?.heroReportPost ?? null,
    summary: detail?.conclusion ?? concluded ?? entry.guidance.decisionHeadline ??
      (slice ? formatSliceStageSummary(slice, snapshot) : entry.guidance.action || '等待派工'),
    nextStageHint: finished ? null : entry.guidance.action || null
  }
}

export function deriveRootCauseModel(
  snapshot: Snapshot, entry: DeliveryEntry, detail?: LgFusionDeliveryDetail, nowMs = snapshot.at ?? Date.now()
): RootCauseModel {
  return rootCause(snapshot, entry, detail, nowMs, entry.slice ? inspectDelivery(snapshot, entry, entry.slice, detail) : undefined)
}

function stage(
  key: StageKey, state: StageState, lines: (string | null | undefined)[] = [], head: string | null = null,
  post: BoardPost | null = null, canOpenReport = false
): StageRulerModel['stages'][number] {
  const label = STAGE_LABELS[key]
  const [statusLabel, tone] = STAGE_STATUS[state]
  return { key, label, state, digest: {
    title: label, statusLabel, tone, lines: [...new Set(lines.filter((line): line is string => Boolean(line)))],
    head, canOpenReport, post
  } }
}

export function deriveStageRulerModel(snapshot: Snapshot, entry: DeliveryEntry, detail?: LgFusionDeliveryDetail): StageRulerModel {
  const { slice, result } = entry
  if (!slice) {
    const record = entry.delivery
    const review = currentDeliveryReview(record)
    const attempt = currentAttempt(record)
    const blocked = hasCiIntervention(entry)
    const working = !entry.ended && record?.kind !== 'unresolved' && deriveTaskExecution(snapshot, entry).status === 'working'
    const activeReview = !entry.ended && isDeliveryReviewExecuting(snapshot, review)
    const states: Record<StageKey, StageState> = {
      dispatch: attempt ? 'pass' : 'pending',
      implementation: attempt?.outcome === 'succeeded' ? 'pass' : working && !activeReview ? 'running' : 'pending',
      verification: 'pending',
      review: review?.status === 'pass' ? 'pass' : review?.status === 'fail' ? 'rework'
        : activeReview ? 'running' : review ? 'wait' : 'pending',
      ci: blocked ? 'danger' : 'pending',
      merge: result === 'merged' ? 'pass' : 'pending'
    }
    const stages = STAGE_KEYS.map((key) => {
      const post = key === 'ci' && blocked ? entry.intervention?.post ?? null : null
      const item = stage(key, states[key], [post?.body], key === 'dispatch' ? null : record?.currentHead?.slice(0, 8), post)
      if (record && item.state === 'pending') item.digest.statusLabel = '待核实'
      if (key === 'review' && item.state === 'wait' && review) {
        item.digest.statusLabel = review.status === 'unconfirmed' || review.postId ? '待核对' : '等待审查'
        if (review.postId) item.digest.lines.push('独审报告已收到，结论待核对。')
      }
      if (item.state === 'rework' && entry.ended) item.digest.statusLabel = '已退回'
      return item
    })
    return { stages, currentStageIndex: result === 'merged' ? 5 : blocked ? 4 : review ? 3 : working ? 1 : 0 }
  }
  const facts = inspectDelivery(snapshot, entry, slice, detail)
  const { finished, dirty, review, verification, runningCheck, working, rework, hasCommit, developing, issue,
    hasReview, reviewRestart, reviewPassing, localVerifyReady, localReviewReady,
    hasPr, boundCi, ciPassed, ciBlocked, localVerified, gate2Ready } = facts
  const cause = rootCause(snapshot, entry, detail, snapshot.at ?? NaN, facts)
  const circuit = cause.kind === 'circuit'
  const decision = cause.kind === 'human-decision' ? cause.decision : null
  const implementing = facts.implementing && working && !finished && !decision && !runningCheck && !issue.hardVerifyFailure
  const reached = implementing ? 1 : slice.stage ?? 0
  const localDelivery = !hasPr && (reached === 5 || result === 'verified' || result === 'merged' || localVerified)
  const reportHead = slice.reportRef?.head
  const canOpenReport = snapshot.availability === 'ready' && !!slice.head && !!reportHead &&
    (reportHead === slice.head || (slice.head.length === 8 && [40, 64].includes(reportHead.length) && reportHead.startsWith(slice.head)))
  const dispatched = reached > 0 || entry.task?.detail?.attemptMember != null || working || localVerifyReady || reviewPassing || circuit
  const reworkLines = rework ? [rework.rejectedRoundLabel, rework.streakLabel] : []
  const currentRejectedHead = rework !== null && rework.rejectedHead === slice.head
  const verifyIssue = dirty || issue.hardVerifyFailure || issue.checkGapNeedsAttention
  const reviewRunning = !dirty && !finished && review.kind === 'in-progress'
  const confirmedReview = !dirty && slice.crossReview === 'unknown' &&
    (currentAttempt(entry.delivery)?.followUpOf || circuitHandoff(entry.delivery)) &&
    currentDeliveryReview(entry.delivery)?.status === 'pass'
  const receiptStage = !localVerifyReady ? 2 : !localReviewReady ? 3 : 4
  const localStage = reached >= 4 || ciBlocked ? receiptStage
    : currentRejectedHead || reviewRunning || review.kind === 'awaiting-review-evidence' || issue.invalidReview ? 3
    : verifyIssue || (confirmedReview && !localVerifyReady) ? 2 : reached
  const states: Record<StageKey, StageState> = {
    dispatch: decision === 'gate1' ? 'wait' : dispatched ? 'pass' : 'pending',
    implementation: implementing ? 'running' : dirty ? (working ? 'running' : 'wait') : rework ? 'rework'
      : hasCommit || runningCheck || localVerifyReady || reviewPassing ? 'pass'
      : developing && working && !facts.gate1 ? 'running' : reached === 1 && !finished ? 'wait' : 'pending',
    verification: dirty ? 'wait' : issue.hardVerifyFailure && !finished ? 'danger'
      : runningCheck ? 'running' : verifyIssue ? 'wait' : localVerifyReady ? 'pass'
      : localStage >= 2 ? 'wait' : 'pending',
    review: circuit ? 'danger' : !hasReview ? 'na' : reviewRestart ? 'pending'
      : issue.invalidReview ? 'danger' : currentRejectedHead ? 'rework' : reviewPassing || confirmedReview ? 'pass'
      : reviewRunning ? 'running'
      : rework || review.kind !== 'not-started' || localStage >= 3 ? 'wait' : 'pending',
    ci: slice.explore || localDelivery ? 'na' : ciBlocked ? 'danger' : ciPassed ? 'pass'
      : slice.ci?.status === 'waiting' && boundCi && !finished ? 'running'
      : hasPr || reached >= 4 ? 'wait' : 'pending',
    merge: slice.explore ? 'na' : gate2Ready ? 'wait' : 'pending'
  }
  if (result === 'merged' && !circuit) {
    if (entry.delivery) states.merge = 'pass'
    else for (const key of STAGE_KEYS) if (states[key] !== 'na') states[key] = 'pass'
  }
  if (cause.kind === 'stall') states[cause.stageKey] = 'stall'

  const reviewPost = circuit ? cause.post : currentReviewPost(snapshot, slice)
  const prLabel = slice.explore || localDelivery ? null : formatSlicePr(slice)
  const stages = [
    stage('dispatch', states.dispatch, decision === 'gate1' ? [cause.summary] : [], null, decision === 'gate1' ? cause.post : null),
    stage('implementation', states.implementation, reworkLines, slice.head),
    stage('verification', states.verification, [
      verifyIssue ? (dirty ? '有未提交改动' : verifyBadgeLabel(slice, snapshot)) : null,
      ...verification.map((row) => `${row.name} · ${checkLine(row)}`)
    ], runningCheck || dirty ? slice.head : slice.verifyHead ?? slice.head),
    stage('review', states.review, !hasReview ? [] : [
      circuit ? RETRY_PAUSED_LABEL : reviewRestart ? '提交验证后需重新终审'
        : confirmedReview ? '本版独审已通过，验收回执待核实。' : review.kind !== 'not-started' ? review.label : null,
      ...reworkLines, circuit ? cause.streakLabel : null
    ], hasReview ? slice.head : null, hasReview ? reviewPost : null, hasReview && canOpenReport),
    stage('ci', states.ci, [prLabel, ciBlocked && states.ci !== 'na' ? cause.summary : null],
      states.ci === 'na' ? null : slice.head, ciBlocked && states.ci !== 'na' ? entry.intervention?.post ?? cause.post : null),
    stage('merge', states.merge, [prLabel, decision === 'gate2' ? cause.summary
      : mergeDecisionApplies(slice) && !finished ? acceptanceDetail(slice, snapshot) : null],
      states.merge === 'na' ? null : slice.head, decision === 'gate2' ? cause.post : null)
  ]
  if (circuit) stages[3]!.digest.statusLabel = RETRY_PAUSED_LABEL
  if (verifyIssue) stages[2]!.digest.statusLabel = verifyBadgeLabel(slice, snapshot)
  if (!circuit && issue.invalidReview) stages[3]!.digest.statusLabel = review.label
  if (states.review === 'wait' && review.kind === 'awaiting-review-evidence') stages[3]!.digest.statusLabel = review.badgeLabel
  const preferredIndex = circuit ? 3 : result === 'merged' ? 5 : decision === 'gate1' ? 0 : hasCiIntervention(entry) ? 4
    : dirty || states.implementation === 'stall' ? 1 : runningCheck || issue.hardVerifyFailure ? 2
    : gate2Ready ? 5 : localStage
  const currentStageIndex = stages.reduce((last, item, index) =>
    index <= preferredIndex && item.state !== 'na' ? index : last, 0)
  return { stages, currentStageIndex }
}

export type InspectedStageState = {
  scopeKey: string
  entryId: string
  currentStageIndex: number
  inspectedStageIndex: number
  isInspectingOther: boolean
}
export type InspectedStageAction = { type: 'inspect'; stageIndex: number } | { type: 'reset' }

function validStageIndex(index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < STAGE_KEYS.length
}

export function resolveInspectedStage(
  scopeKey: string, entryId: string, currentStageIndex: number,
  prevState?: InspectedStageState | null, action?: InspectedStageAction
): InspectedStageState {
  const current = validStageIndex(currentStageIndex) ? currentStageIndex : 0
  let inspected = current
  if (prevState?.scopeKey === scopeKey && prevState.entryId === entryId) {
    if (action?.type === 'inspect' && validStageIndex(action.stageIndex)) {
      inspected = action.stageIndex
    } else if (action?.type !== 'reset' && prevState.isInspectingOther && validStageIndex(prevState.inspectedStageIndex)) {
      inspected = prevState.inspectedStageIndex
    }
  }
  return { scopeKey, entryId, currentStageIndex: current, inspectedStageIndex: inspected, isInspectingOther: inspected !== current }
}

export type SourceCoverage = { loaded: number; total: number | null; label: string }
export type HeaderSourceModel = {
  showUnavailableBanner: boolean
  unavailableText: string | null
  freezeWriteAndMotion: boolean
  compactPill: {
    mainLabel: string
    mainWorking: boolean
    decisionCount: number
    runCoverage: SourceCoverage
    taskCoverage: SourceCoverage
    hasPartialWarning: boolean
    summary: string
    popoverLines: string[]
  } | null
}

function coverage(loaded: number, total: number | null | undefined): SourceCoverage {
  const known = typeof total === 'number' && Number.isFinite(total) ? total : null
  return { loaded, total: known, label: known === null ? `${loaded} 项已载入` : `${loaded}/${known}` }
}

export function personalDecisions(snapshot: Snapshot): ProjectDecision[] {
  if (snapshot.availability !== 'ready') return []
  if (snapshot.projectDecisions) return [...new Map(snapshot.projectDecisions.map((item) => [item.id, item])).values()]
  const decisions: ProjectDecision[] = []
  const index = deliveryIndex(snapshot)
  for (const task of index.taskList) {
    const detail = task.detail
    if (!detail?.gateQuestion || detail.history || taskOutcome(task) !== 'active') continue
    const slice = detail.sliceKey ? index.slices.get(detail.sliceKey) : undefined
    if (slice?.tier !== 'L3' || !snapshot.alerts.some((item) => item.kind === 'gate1' && item.slice === slice.key)) continue
    const runId = detail.runId ?? snapshot.selectedRun
    decisions.push({ id: `gate1:${task.id}`, kind: 'gate1', runId, taskId: task.id,
      sliceKey: detail.sliceKey, label: task.title, question: detail.gateQuestion })
  }
  return decisions
}

export function decisionBelongsToEntry(decision: ProjectDecision, entry: Pick<DeliveryEntry, 'task' | 'slice' | 'delivery'>) {
  const run = entry.delivery?.runId ?? entry.task?.detail?.runId
  if (run && decision.runId !== null && decision.runId !== run) return false
  if (decision.taskId !== null) return decision.taskId === entry.task?.id ||
    decision.taskId === currentAttempt(entry.delivery)?.taskId
  return decision.sliceKey !== null && decision.sliceKey === entry.slice?.key
}

export function deriveHeaderSourceModel(snapshot: Snapshot): HeaderSourceModel {
  const unavailable = snapshot.availability === 'unavailable'
  const model = {
    showUnavailableBanner: unavailable,
    unavailableText: unavailable ? '项目来源不可用，写入操作与动态效果已暂停。' : null,
    freezeWriteAndMotion: unavailable
  }
  if (snapshot.availability !== 'ready') return { ...model, compactPill: null }

  const { members: mains, working: mainWorking, label: mainLabel } = mainActivity(snapshot)
  const scope = snapshot.runCoverage
  const decisions = personalDecisions(snapshot)
  const decisionCount = decisions.length
  const runTotal = typeof snapshot.runCount === 'number' && Number.isFinite(snapshot.runCount)
    ? snapshot.runCount
    : snapshot.runs.length
  const runCoverage = scope && !scope.identifiedComplete
    ? { loaded: scope.recent, total: null, label: `最近 ${scope.recent}` }
    : coverage(scope?.recent ?? snapshot.runs.length, scope?.identified ?? runTotal)
  const taskCoverage = coverage(snapshot.tasks.length, snapshot.taskScope?.total ?? null)
  const { inboxScope, taskScope } = snapshot
  const catalog = snapshot.deliveryCatalog
  const warnings = [
    snapshot.orchestration !== 'available' ? '编排来源覆盖不全' : null,
    snapshot.metricsReason === 'malformed' ? '指标含无效行' : snapshot.metricsReason === 'size-limit' ? '指标超出上限'
      : snapshot.metrics !== 'available' ? '指标来源覆盖不全' : null,
    snapshot.inventoryTruncated ? '工作树清单已截断' : null,
    !scope && runCoverage.loaded < runTotal ? '运行列表已截断' : null,
    !scope && taskCoverage.total !== null && taskCoverage.loaded < taskCoverage.total ? '任务窗口已截断' : null,
    !scope && taskScope && taskScope.total === null ? '任务窗口总数待确认' : null,
    taskScope?.readFailures ? `${taskScope.readFailures} 次运行任务读取不全` : null,
    catalog?.scope.limited ? '交付检索范围达到读取上限' : null,
    !scope && (inboxScope.truncated || inboxScope.totalKnown === false) ? '运行消息覆盖不全' : null,
    inboxScope.failedRuns ? `${inboxScope.failedRuns} 次运行消息读取失败` : null,
    inboxScope.limitedRuns ? `${inboxScope.limitedRuns} 次运行消息读取范围有限` : null,
    !scope && inboxScope.postsLimited ? '部分消息触及展示上限' : null,
    snapshot.workerDetailFailures ? `${snapshot.workerDetailFailures} 个成员详情读取失败` : null
  ].filter((line): line is string => line !== null)
  const hasPartialWarning = warnings.length > 0
  const summary = [mainLabel, `运行 ${runCoverage.label}`, `任务 ${taskCoverage.label}`,
    hasPartialWarning ? '数据不完整' : null].filter(Boolean).join(' · ')
  return {
    ...model,
    compactPill: {
      mainLabel, mainWorking, decisionCount, runCoverage, taskCoverage, hasPartialWarning, summary,
      popoverLines: [
        mains.length ? `${mainLabel} · ${mains.map((member) => member.label).join('、')}` : mainLabel,
        ...(scope ? [
          `已展开最近 ${scope.recent} 次运行 · 项目已识别 ${scope.identified} 次${scope.identifiedComplete ? '' : '，识别范围待核对'}`,
          `项目关卡已核查 ${scope.gatesChecked} 次运行${scope.gatesComplete ? '' : '，待办范围未核全'}`,
          taskScope ? `${snapshot.selectedRun ? '当前运行' : '全部运行'}任务 ${taskCoverage.loaded}${taskCoverage.total === null
            ? ' 项，总数待核对' : ` / ${taskCoverage.total}`}（上限 ${taskScope.limit}）` : '任务范围待核对'
        ] : [`运行列表 · ${runCoverage.label}`, `任务窗口 · ${taskCoverage.label}`]),
        ...(catalog ? [`原始记录已读取 ${catalog.scope.raw} 条 · 可查交付 ${catalog.records.length} 项${catalog.scope.known ? '' : ' · 来源待核全'}`] : []),
        `运行消息 · ${inboxScope.loadedRuns}${inboxScope.totalKnown === false ? ' 次运行已读取，范围待核对'
          : `/${inboxScope.totalRuns} 次运行`}`,
        ...(hasPartialWarning ? ['数据不完整', ...warnings] : [])
      ]
    }
  }
}

export type OwnershipCapsule = {
  role: 'implementer' | 'reviewer' | 'watch-pr' | 'main'
  label: string
  summary: string
  memberKey: string | null
  previewTaskId: string | null
  provenanceState: 'confirmed' | 'configured' | 'unconfirmed' | 'mismatch' | 'preview' | 'na'
  popoverRows: ProvenanceRow[]
}

const OWNERSHIP_LABELS = { implementer: '执行', reviewer: '终审', 'watch-pr': 'PR 监听', main: '主控' } as const

function ownershipCapsule(
  role: OwnershipCapsule['role'], member: RosterMember | undefined,
  fallback = '归属未确认', fallbackState: OwnershipCapsule['provenanceState'] = 'unconfirmed', previewTaskId: string | null = null
): OwnershipCapsule {
  const base = { role, label: OWNERSHIP_LABELS[role], memberKey: member?.key ?? null, previewTaskId }
  if (!member) return { ...base, summary: fallback, provenanceState: fallbackState, popoverRows: [] }

  const popoverRows = describeMemberProvenance(member)
  const primary = popoverRows[0]!
  const provenanceState = popoverRows.some((row) => row.sourceKind === 'diff') ? 'mismatch'
    : primary.sourceKind === 'actual' ? 'confirmed'
    : primary.sourceKind === 'configured' ? 'configured' : 'unconfirmed'
  return {
    ...base, provenanceState, popoverRows,
    summary: [primary.cli, primary.model, primary.effort].filter(Boolean).join(' · ') || member.label
  }
}

export function deriveOwnershipCapsules(snapshot: Snapshot, entry: DeliveryEntry): OwnershipCapsule[] {
  const { participants, task, slice } = entry
  const retired = entryIsFinished(snapshot, entry)
  const rescue = circuitHandoff(entry.delivery)
  const current = (role: OwnershipCapsule['role'], member: RosterMember | undefined) => {
    if (!member) return undefined
    if (role === 'implementer' && member.key === rescue?.next.member) return member
    if (member.role !== role) return undefined
    const attempt = task?.detail?.attemptMember
    if (attempt === member.key) return member
    if (task?.members.includes(member.key) && attempt !== undefined) return undefined
    if (role === 'implementer' && attempt !== undefined) return undefined
    return member
  }
  const implementer = current('implementer', participants.implementer)
  const reviewer = current('reviewer', participants.reviewer)
  const watchPr = current('watch-pr', participants.watchPr)
  const coordinator = current('main', participants.coordinator)
  const previewTaskId = task?.detail?.canPreviewReview && !retired && !reviewer ? task.id : null
  return [
    ownershipCapsule('implementer', implementer),
    slice?.explore ? ownershipCapsule('reviewer', undefined, '探索模式不适用', 'na')
      : previewTaskId ? ownershipCapsule('reviewer', undefined, '预计', 'preview', previewTaskId)
      : rescue && !reviewer && !entry.delivery?.reviews.some((round) => round.attemptId === rescue.next.dispatchId)
        ? ownershipCapsule('reviewer', undefined, '暂无本次独审记录')
      : ownershipCapsule('reviewer', reviewer),
    ...(watchPr && !slice?.explore ? [ownershipCapsule('watch-pr', watchPr)] : []),
    ...(coordinator ? [ownershipCapsule('main', coordinator)] : [])
  ]
}

export type PrimaryTab = 'progress' | 'board'

export function normalizePrimaryTab(tab: CanvasIntent['tab']): { tab: PrimaryTab; expandWorktreesFold: boolean } {
  return { tab: tab === 'board' ? 'board' : 'progress', expandWorktreesFold: tab === 'members' }
}

export type InspectorScope = {
  projectKey: string | null
  runId: string | null
  tab: PrimaryTab
  entryId: string | null
  sliceKey: string | null
}
export type InspectorHeadComparison = { rejectedHead: string | null; currentHead: string | null; dirtyWorktree: boolean }
type InspectorReturnState = Readonly<{ scope: InspectorScope | null } & (
  | { open: false; kind: null }
  | { open: true; kind: 'default' }
  | { open: true; kind: 'evidence' }
  | { open: true; kind: 'source'; headComparison: InspectorHeadComparison | null }
)>
export type OnDemandInspectorState = InspectorReturnState | Readonly<{
  scope: InspectorScope | null
  open: true
  kind: 'routes'
  previewTaskId: string | null
  returnTo: InspectorReturnState
}>
export type OnDemandInspectorAction =
  | { type: 'sync-context'; scope: InspectorScope }
  | { type: 'open-default'; drawerViewport: boolean }
  | { type: 'sync-viewport'; drawerViewport: boolean }
  | { type: 'open-evidence' }
  | { type: 'open-source'; headComparison?: InspectorHeadComparison }
  | { type: 'open-routes'; previewTaskId?: string }
  | { type: 'close-routes' }
  | { type: 'close' }

export function initialOnDemandInspectorState(scope: InspectorScope | null = null): InspectorReturnState {
  return { open: false, kind: null, scope }
}

export function reduceOnDemandInspector(
  state: OnDemandInspectorState, action: OnDemandInspectorAction
): OnDemandInspectorState {
  const { scope } = state
  switch (action.type) {
    case 'open-default':
    case 'sync-viewport': {
      const next = action.type === 'open-default' ? { scope, open: true, kind: 'default' } as const : state
      if (action.drawerViewport || scope?.tab !== 'board') return next
      if (next.kind === 'default') return initialOnDemandInspectorState(scope)
      if (next.kind === 'routes' && next.returnTo.kind === 'default') {
        return { ...next, returnTo: initialOnDemandInspectorState(scope) }
      }
      return next
    }
    case 'open-evidence':
      return { scope, open: true, kind: 'evidence' }
    case 'open-source':
      return { scope, open: true, kind: 'source', headComparison: action.headComparison ?? null }
    case 'open-routes':
      return {
        scope, open: true, kind: 'routes', previewTaskId: action.previewTaskId ?? null,
        returnTo: state.kind === 'routes' ? state.returnTo : state
      }
    case 'close-routes':
      return state.kind === 'routes' ? state.returnTo : state
    case 'close':
      return initialOnDemandInspectorState(scope)
    case 'sync-context': {
      const next = action.scope
      if (scope?.projectKey !== next.projectKey || scope.runId !== next.runId) return initialOnDemandInspectorState(next)
      if (scope.tab === next.tab) {
        if (scope.entryId === next.entryId && scope.sliceKey === next.sliceKey) return state
        if (next.tab === 'board' && state.kind === 'default') return { ...state, scope: next }
      }
      if (state.kind === 'routes') return { ...state, scope: next, returnTo: initialOnDemandInspectorState(next) }
      return initialOnDemandInspectorState(next)
    }
  }
}

export function deriveInspectorVisibility(state: OnDemandInspectorState, tab: PrimaryTab, drawerViewport: boolean) {
  return {
    drawerOpen: drawerViewport && state.open,
    inlineOpen: !drawerViewport && (tab === 'board' || state.open)
  }
}

export type IdleWorktreesFold = {
  mainWorktrees: Slice[]
  idleWorktrees: Slice[]
  retiredMemberCount: number
  externalAlerts: readonly ExternalAlert[]
}

export function deriveIdleWorktreesFold(snapshot: Snapshot, entries: readonly DeliveryEntry[]): IdleWorktreesFold {
  const busy = new Set(entries.filter((entry) => !entryIsFinished(snapshot, entry) && entry.slice).map((entry) => entry.slice!.key))
  const roster = normalizedRoster(snapshot)
  for (const member of roster) {
    if (!member.retired && (isMemberWorking(snapshot, member) || member.state === 'waiting' || member.state === 'blocked')) busy.add(member.slice)
  }
  for (const alert of [...snapshot.alerts, ...snapshot.externalAlerts]) busy.add(alert.slice)
  return {
    mainWorktrees: snapshot.slices.filter(isReadOnlyMainSlice),
    idleWorktrees: snapshot.slices.filter((slice) => !slice.main && !busy.has(slice.key) &&
      !isSliceCircuitOpen(slice) && slice.ci?.status !== 'waiting' && !isRunningVerification(slice) &&
      resolveSliceReviewJudgment(slice, snapshot).kind !== 'in-progress'),
    retiredMemberCount: roster.filter((member) => member.retired).length,
    externalAlerts: snapshot.externalAlerts
  }
}

export type MotionBudget = { spinTwigIds: string[]; glowStageKey: StageKey | null }

export function deriveMotionBudget(
  snapshot: Snapshot, entry: DeliveryEntry, treeNodes: readonly ExecutionStageNode[], rootCause: RootCauseModel
): MotionBudget {
  if (snapshot.availability !== 'ready' || rootCause.kind === 'stall' || rootCause.kind === 'circuit' ||
      entryIsFinished(snapshot, entry) || (entry.slice && isSliceCircuitOpen(entry.slice))) {
    return { spinTwigIds: [], glowStageKey: null }
  }
  const phaseKeys = { planning: 'dispatch', implementation: 'implementation', verification: 'verification',
    review: 'review', ci: 'ci', release: 'merge', history: null } as const
  const active = treeNodes.filter((node) => node.phase !== 'history')
  return {
    spinTwigIds: [...new Set(active.flatMap((node) => node.twigs.filter((twig) => twig.mark === 'run').map((twig) => twig.id)))],
    glowStageKey: phaseKeys[active.find((node) => node.mark === 'run')?.phase ?? 'history']
  }
}

const stripInvisible = /[\s\p{Cf}]/gu
const hasVisibleBase = /[^\s\u2800\p{Cc}\p{M}\p{Default_Ignorable_Code_Point}\p{Emoji_Modifier}]/u
const fallbackClusters = /\p{Regional_Indicator}{1,2}|\p{Extended_Pictographic}(?:\p{M}|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\p{M}|\p{Emoji_Modifier})*)*|[\x21-\x7E\p{Script=Han}\p{Script=Latin}\p{P}]\p{M}*/gu

export function countVisibleUnlockGraphemes(value: unknown): number {
  const reason = unlockReason(value)
  if (reason === null) return 0
  // Keep joiners only as segmentation hints so a family emoji counts as one cluster.
  const text = reason.replace(/[\s\p{Cf}]/gu, (char) => char === '\u200D' ? char : '')
  const clusters = typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), ({ segment }) => segment)
    : text.match(fallbackClusters) ?? []
  return clusters.filter((cluster) => hasVisibleBase.test(cluster.replace(stripInvisible, ''))).length
}

export function isUnlockReasonVisiblyValid(value: unknown): boolean {
  return countVisibleUnlockGraphemes(value) >= MIN_UNLOCK_REASON
}

export type PopoverRect = { left: number; top: number; width: number; height: number }
export type PopoverPlacementInput = {
  triggerRect: PopoverRect
  popoverSize: Pick<PopoverRect, 'width' | 'height'>
  viewport: { width: number; height: number; margin?: number }
  gap?: number
  protectedRects?: readonly PopoverRect[]
}
export type PopoverPlacement = {
  rect: PopoverRect & { placement: 'bottom' | 'top' }
  morphFrom: { translateX: number; translateY: number; scaleX: number; scaleY: number }
}

function clamp(value: number, lower: number, upper: number): number {
  return Math.max(lower, Math.min(value, upper))
}

export function computePopoverPlacement(input: PopoverPlacementInput): PopoverPlacement {
  const { triggerRect: trigger, viewport, popoverSize, gap = 7, protectedRects = [] } = input
  const margin = clamp(viewport.margin ?? 8, 0, Math.min(viewport.width, viewport.height) / 2)
  const bottom = Math.max(margin, viewport.height - margin)
  const width = clamp(popoverSize.width, 0, viewport.width - 2 * margin)
  const left = clamp(trigger.left, margin, viewport.width - margin - width)
  const requestedHeight = clamp(popoverSize.height, 0, bottom - margin)
  const blockers = protectedRects
    .filter((rect) => rect.width > 0 && rect.height > 0 && rect.left < left + width && rect.left + rect.width > left)
    .map((rect) => ({ start: clamp(rect.top, margin, bottom), end: clamp(rect.top + rect.height, margin, bottom) }))
    .filter(({ start, end }) => end > start)
    .sort((a, b) => a.start - b.start)
  const freeSpans: { start: number; end: number }[] = []
  let start = margin
  for (const blocker of blockers) {
    if (blocker.start > start) freeSpans.push({ start, end: blocker.start })
    start = Math.max(start, blocker.end)
  }
  if (start < bottom) freeSpans.push({ start, end: bottom })

  const maxFreeHeight = Math.max(0, ...freeSpans.map((span) => span.end - span.start))
  const height = freeSpans.length ? Math.min(requestedHeight, maxFreeHeight) : 0
  const below = trigger.top + trigger.height + gap
  const above = trigger.top - gap - height
  const spans = freeSpans.filter((span) => span.end - span.start >= height)
  const contained = (top: number) => spans.some((span) => top >= span.start && top + height <= span.end)
  const belowCandidates = spans.filter((span) => span.end - height >= below).map((span) => Math.max(below, span.start))
  const aboveCandidates = spans.filter((span) => span.start <= above).map((span) => Math.min(above, span.end - height))
  const closestBelow = Math.min(...belowCandidates)
  const closestAbove = Math.max(...aboveCandidates)
  const top = contained(below) ? below : contained(above) ? above
    : closestBelow - below <= above - closestAbove && Number.isFinite(closestBelow) ? closestBelow
    : Number.isFinite(closestAbove) ? closestAbove
    : clamp(below, spans[0]?.start ?? margin, (spans[0]?.end ?? bottom) - height)
  const placement = top === above || top < trigger.top ? 'top' : 'bottom'
  return {
    rect: { left, top, width, height, placement },
    morphFrom: { translateX: trigger.left - left, translateY: trigger.top - top,
      scaleX: width > 0 ? trigger.width / width : 1, scaleY: height > 0 ? trigger.height / height : 1 }
  }
}
