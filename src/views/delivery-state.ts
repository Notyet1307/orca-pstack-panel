import { corroboratedVersion } from '../delivery-versions.ts'
import { isExecuting, normalizedRoster } from '../graph-state.ts'
import { currentTaskMemberKeys } from '../task-attempts.ts'
import type { DeliveryRecord, DeliveryReview, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'

export function sameVersion(a?: string | null, b?: string | null) {
  return !!a && !!b && Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a))
}

export function atDeliveryHead(record: DeliveryRecord, head: string | null): DeliveryRecord {
  const attempt = currentAttempt(record)
  const reviewHeads = record.reviews.filter(({ attemptId }) => attemptId === attempt?.dispatchId).map(({ head }) => head)
  const currentHead = corroboratedVersion(head, [...(attempt?.version?.commits ?? []), ...reviewHeads])
  const reviews = record.reviews.map((review) => ({
    ...review, applicability: review.attemptId !== record.currentAttemptId ? 'historical' as const
      : !currentHead ? 'unknown' as const : sameVersion(review.head, currentHead) ? 'current' as const : 'historical' as const
  }))
  return { ...record, currentHead, reviews }
}

export function currentAttempt(record?: DeliveryRecord) {
  return record?.attempts.find((item) => item.dispatchId === record.currentAttemptId)
}

export function latestCircuitHandoff(record?: DeliveryRecord) {
  const prior = record?.attempts.filter((attempt) => attempt.circuitStop?.resumedBy).at(-1)
  if (!prior?.circuitStop) return
  const next = record?.attempts.find((attempt) => attempt.dispatchId === prior.circuitStop?.resumedBy)
  if (next) return { prior, next, stop: prior.circuitStop }
}

export function circuitHandoff(record?: DeliveryRecord) {
  const handoff = latestCircuitHandoff(record)
  return handoff?.next.dispatchId === record?.currentAttemptId ? handoff : undefined
}

export function matchesHistoricalStop(slice: Slice, stop?: DeliveryReview) {
  const round = slice.lastRound
  return !!stop && !!round && round.status === 'REJECTED' && round.verdict === 'FAIL' &&
    round.at === stop.at && sameVersion(round.head, stop.head) && slice.failures !== null
}

export function isRescueImplementation(snapshot: Snapshot, record: DeliveryRecord | undefined, slice: Slice) {
  const handoff = circuitHandoff(record)
  const start = handoff?.next.startedAt
  const previousReceipt = slice.verify === 'stale' && start != null && slice.verifiedAt != null && slice.verifiedAt < start
  return !!handoff && deliveryIndex(snapshot).working.has(handoff.next.member) &&
    !record?.reviews.some((review) => review.attemptId === handoff.next.dispatchId) &&
    !handoff.next.version?.commits.length && !slice.circuitOpen && (slice.verify === 'unknown' || previousReceipt) &&
    slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale' &&
    slice.verifyChecks.every((check) => check.status === 'PASS' && (check.startedAt == null || start != null && check.startedAt < start)) &&
    slice.crossReview === 'unknown' && !slice.lastRound && !slice.ci && !slice.pr && !slice.mergeRestriction &&
    slice.deliveryGaps.every((gap) => gap.startsWith('缺失检查 · ')) && slice.stage !== 0 && (slice.stage ?? 1) <= 3
}

export function currentDeliveryReview(record?: DeliveryRecord) {
  const attempt = record?.currentAttemptId
  return attempt ? record?.reviews.find((round) => round.attemptId === attempt &&
    round.applicability === 'current' && sameVersion(round.head, record.currentHead)) : undefined
}

export function isDeliveryReviewExecuting(snapshot: Snapshot, review?: DeliveryReview) {
  return !!review && deliveryIndex(snapshot).runningReviews.has(review)
}

export function isMemberWorking(snapshot: Snapshot, member: RosterMember) {
  return snapshot.deliveryCatalog ? deliveryIndex(snapshot).working.has(member.key) : !member.retired && isExecuting(member)
}

export function hasTaskActivity(snapshot: Snapshot, task: SwarmTask) {
  const { byTask, working, workingTasks } = deliveryIndex(snapshot)
  return byTask.has(task.id) ? workingTasks.has(task.id) : currentTaskMemberKeys(task).some((key) => working.has(key))
}

export function currentReception(record?: DeliveryRecord) {
  return record?.acceptance && sameVersion(record.currentHead, record.acceptance.sourceHead) ? record.acceptance : null
}

export function reportedVersionApplies(record: DeliveryRecord) {
  const reported = record.acceptance?.sourceHead ?? record.reportedHead
  return !reported || sameVersion(record.currentHead, reported)
}

export function prEvent(kind: string) {
  return kind === 'pr' || kind === 'ci-ready' || kind === 'merged'
}

export function deliveryPr(record: DeliveryRecord | undefined, slice: Slice | null | undefined) {
  return record?.prScoped ? record.pr : record?.pr ?? slice?.pr ?? null
}

type PrScope = Pick<DeliveryRecord, 'pr' | 'prScoped'>

export function isLinkedToDeliveryPr(record: PrScope | undefined, slice: Slice) {
  return !record?.prScoped || (record.pr !== null && record.pr === slice.pr)
}

export function scopeDeliveryPr(slice: Slice, record?: PrScope): Slice {
  if (!record || isLinkedToDeliveryPr(record, slice)) return slice
  const { pr } = record
  const stage = slice.stage != null && slice.stage >= 4 ? pr === null ? 3 : 4 : slice.stage
  return { ...slice, pr, ci: undefined, mergeRestriction: null, stage }
}

function scopedEvidence(slice: Slice, record: DeliveryRecord, blocked: boolean, reviewOwners: Map<string, string | null>): Slice {
  slice = scopeDeliveryPr(slice, record)
  const moved = !reportedVersionApplies(record)
  const reviewId = slice.reportRef?.reviewId
  const attempt = currentAttempt(record)
  const start = attempt?.startedAt
  const beforeDispatch = (at?: number | null) => start != null && at != null && at < start
  const otherReview = beforeDispatch(slice.lastRound?.at) ||
    (reviewId && reviewOwners.has(reviewId) && reviewOwners.get(reviewId) !== record.currentAttemptId)
  const verifyOutdated = beforeDispatch(slice.verifiedAt) ||
    (attempt?.followUpOf && slice.verify === 'pass' && (slice.verifiedAt == null || !sameVersion(slice.verifyHead, record.currentHead))) ||
    (moved && slice.verify === 'pass' &&
    !slice.verifyReusedFrom && !sameVersion(slice.verifyHead, slice.head))
  const reviewOutdated = otherReview ||
    (attempt?.followUpOf && slice.crossReview === 'pass' &&
      (!sameVersion(slice.receiptHead, record.currentHead) || currentDeliveryReview(record)?.status !== 'pass')) ||
    (moved && slice.crossReview === 'pass' &&
    !slice.reviewReusedFrom && !sameVersion(slice.receiptHead, slice.head))
  const priorPr = record.acceptance && (slice.pr == null || slice.pr === record.acceptance.pr)
  const oldCi = beforeDispatch(slice.ci?.at ?? slice.ci?.armedAt) ||
    moved && (priorPr || !slice.ci?.at || slice.ci.at <= (record.acceptance?.at ?? 0))
  const hideCi = oldCi || (blocked && !slice.ci?.merged && !slice.mergeRestriction && slice.ci?.status !== 'restricted')
  if (!verifyOutdated && !reviewOutdated && !hideCi) return slice
  return {
    ...slice,
    ...(verifyOutdated && { verify: 'stale' as const, verifyReusedFrom: null }),
    ...(reviewOutdated && { crossReview: 'unknown' as const, lastRound: null, review: null, receiptHead: null,
      report: null, reportRef: null, reviewMessageId: null, reviewReusedFrom: null, blockingFindings: [],
      implicitDecisions: [], notCovered: [], independentVerification: null }),
    ...(hideCi && { ci: undefined, mergeRestriction: null }),
    ...(slice.stage && slice.stage >= 3 && { stage: verifyOutdated ? 2 : reviewOutdated ? 3 : slice.pr == null ? slice.stage : 4 })
  }
}

type DeliveryLocation = { deliveryId: string; reviewId: string | null }
const deliveryIndexes = new WeakMap<Snapshot, ReturnType<typeof indexDeliveries>>()

function indexDeliveries(snapshot: Snapshot) {
  const taskList = [...snapshot.tasks, ...snapshot.deliveryCatalog?.extraTasks ?? []]
  const tasks = new Map(taskList.map((task) => [task.id, task]))
  const slices = new Map(snapshot.slices.map((slice) => [slice.key, slice]))
  const bySlice = new Map<string, DeliveryRecord>()
  const byTask = new Map<string, DeliveryRecord>()
  const byMember = new Map<string, DeliveryLocation[]>()
  const byId = new Map<string, DeliveryRecord>()
  const reviewOwners = new Map<string, string | null>()
  const link = (member: string, location: DeliveryLocation) => {
    const locations = byMember.get(member) ?? []
    if (!locations.some((item) => item.deliveryId === location.deliveryId && item.reviewId === location.reviewId)) locations.push(location)
    byMember.set(member, locations)
  }
  for (const raw of snapshot.deliveryCatalog?.records ?? []) {
    const task = tasks.get(raw.taskId)
    const sliceKey = task?.detail?.sliceKey
    const live = sliceKey ? slices.get(sliceKey) : undefined
    const record = live && (!live.head || !raw.currentHead?.startsWith(live.head))
      ? atDeliveryHead(raw, live.head) : raw
    if (live && record.currentAttemptId && record.currentAttemptId === task?.detail?.attempt?.dispatchId) {
      bySlice.set(live.key, record)
    }
    byId.set(record.id, record)
    byTask.set(record.taskId, record)
    for (const attempt of record.attempts) {
      byTask.set(attempt.taskId, record)
      link(attempt.member, { deliveryId: record.id, reviewId: null })
    }
    for (const review of record.reviews) {
      reviewOwners.set(review.id, reviewOwners.has(review.id) ? null : review.attemptId)
      byTask.set(review.taskId, record)
      link(review.member, { deliveryId: record.id, reviewId: review.id })
    }
  }
  const historicalTrees = new Map<string, DeliveryReview>()
  for (const record of byId.values()) {
    const handoff = latestCircuitHandoff(record)
    if (!handoff) continue
    const key = tasks.get(handoff.prior.taskId)?.detail?.sliceKey
    const stop = record.reviews.find((round) => round.id === handoff.stop.reviewId)
    if (key && stop && !bySlice.has(key)) historicalTrees.set(key, stop)
  }
  const blocked = new Set(snapshot.board.flatMap((post) =>
    post.ciState === 'blocked' && post.deliveryId && (!post.head || sameVersion(post.head, byId.get(post.deliveryId)?.currentHead))
      ? [post.deliveryId] : []))
  for (const [key, record] of bySlice) {
    const slice = slices.get(key)!
    slices.set(key, scopedEvidence(slice, record, blocked.has(record.id), reviewOwners))
  }
  const active = new Set(normalizedRoster(snapshot).filter((member) => !member.retired && isExecuting(member)).map((m) => m.key))
  const working = new Set([...active].filter((key) => !byMember.has(key)))
  const workingTasks = new Set<string>()
  const runningReviews = new Set<DeliveryReview>()
  for (const record of byId.values()) {
    const detail = tasks.get(record.taskId)?.detail
    const attempt = currentAttempt(record)
    if (!attempt || detail?.attempt?.dispatchId !== attempt.dispatchId || detail.attempt.worktreeRecycled ||
        currentReception(record) || detail.sliceKey && bySlice.get(detail.sliceKey) !== record) continue
    if (attempt.report.state !== 'delivered' && active.has(attempt.member)) {
      working.add(attempt.member)
      workingTasks.add(record.taskId)
    }
    const review = currentDeliveryReview(record)
    const slice = detail.sliceKey ? slices.get(detail.sliceKey) : null
    if (!review || review.status !== 'pending' || review.postId || !active.has(review.member) ||
        snapshot.availability !== 'ready' || slice?.circuitOpen || slice?.reviewRestartRequired) continue
    runningReviews.add(review)
    working.add(review.member)
    workingTasks.add(record.taskId)
    workingTasks.add(review.taskId)
  }
  return { tasks, taskList, byTask, byId, byMember, bySlice, historicalTrees, slices, working, workingTasks, runningReviews }
}

export function deliveryIndex(snapshot: Snapshot) {
  const cached = deliveryIndexes.get(snapshot)
  if (cached) return cached
  const index = indexDeliveries(snapshot)
  deliveryIndexes.set(snapshot, index)
  return index
}
