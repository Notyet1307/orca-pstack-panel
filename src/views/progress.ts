import { element, reconcileSelectOptions } from '../frame.ts'
import { currentAttempt, deliveryIndex, deliveryPr, isMemberWorking, reportedVersionApplies } from './delivery-state.ts'
import { WORKSPACE_TARGET_ICON, focusWorkspace, handoffFocus, replaceViewChildren } from './focus.ts'
import { attachedMainMembers, displayHandle, mainActivity, normalizedRoster } from '../graph-state.ts'
import type { BoardPost, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'
import type { ProgressFilter, SwarmViewContext } from './context.ts'
import {
  ALERT_LABELS,
  EXTERNAL_ALERT_REASONS,
  buildDispatchGroups,
  buildPendingCandidates,
  circuitBadgeText,
  clipPathLine,
  currentTaskMemberKeys,
  describeBoardReviewPost,
  describeReviewState,
  disambiguateMemberLabels,
  EVENT_LABELS,
  formatClock,
  formatDecision,
  formatEngineModel,
  formatHandleLabel,
  formatOutcome,
  formatRoleEngineChip,
  formatSlicePr,
  formatSliceStageSummary,
  formatTaskDeliveryEvent,
  hasBlockingDeliveryGap,
  iconSvg,
  isCiBoundToHead,
  isCurrentDeliveryMerged,
  isDirtyWorktreeInProgress,
  isReadOnlyMainSlice,
  isRunningVerification,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  isSuccessfulWorkReport,
  newestBoard,
  nextStepSuggestion,
  openInterventions,
  paletteToSemanticTone,
  postConflictsWithTaskAttempt,
  postReference,
  reconcileKeyedChildren,
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  sliceName,
  statusGlyphForPalette,
  statusGlyphForTone,
  verificationCheckViews,
  visibleSlices
} from './format.ts'
import type { BadgePalette, DispatchGroup, OpenIntervention, SemanticTone } from './format.ts'
import type { SlidingLensHandle } from './glass.ts'
import {
  deriveIdleWorktreesFold,
  deriveOtherActiveTasks,
  deriveRootCauseModel,
  deriveStageRulerModel
} from './lg-fusion-model.ts'
import { renderMembersInto } from './members.ts'
import {
  analyzeDeliveryRelationships,
  animateTwigboxToggle,
  buildDeliveryEntries,
  DELIVERY_RESULT_LABELS,
  deliveryReviewLabel,
  deliveryStage,
  filterDeliveryEntries,
  isRetiredDeliveryRun,
  matchesDeliveryFilter,
  progressScope,
  resolveDeliverySelection,
  queryDeliveryEntries,
  syncFocusDeliveryCard,
  treeIcon
} from './task-detail.ts'
import type { DeliveryEntry, DeliveryParallelGroup, DeliveryRelationTag, FocusCardMount } from './task-detail.ts'

export type ProgressTier = 'pending' | 'active' | 'passed' | 'archived'

export type CausalChainKind =
  | 'task'
  | 'handoff'
  | 'commit'
  | 'verify'
  | 'review'
  | 'unlock'
  | 'milestone'
  | 'decision'

export type CausalChainItem = {
  id: string
  kind: CausalChainKind
  at: number | null
  tone: SemanticTone
  title: string
  meta: string | null
  detail: string | null
  blockingExcerpt: string | null
  head: string | null
  post: BoardPost | null
  commitCount: number
  round?: number | null
  reviewStarted?: boolean
}

export type ProgressItem = {
  slice: Slice
  tier: ProgressTier
  tone: SemanticTone
  glyph: string
  verifiedPass: boolean
  reportedOnly: boolean
  hasReportedEvidence: boolean
  summaryLine: string
  latestAt: number | null
  waitingSince: number | null
  members: RosterMember[]
  activeJumpMember: RosterMember | null
  tasks: SwarmTask[]
  chain: CausalChainItem[]
  intervention: OpenIntervention | null
  hasPr: boolean
  hasCiReady: boolean
}

export type UnmappedProgressItem = {
  slice: null
  title: string
  label: string
  detail: string
  tone: 'danger' | 'warn'
  post: BoardPost
  task: SwarmTask | null
  latestAt: number | null
  waitingSince: number | null
}

export type ProgressLedger = {
  pending: (ProgressItem | UnmappedProgressItem)[]
  active: ProgressItem[]
  passed: ProgressItem[]
  archived: ProgressItem[]
  readOnlyMain: Slice | null
  totalCount: number
}

type StageMotionSnapshot = {
  sig: string
  open: boolean
  height: number
  twigs: Map<string, string>
}

type ProgressMotionState = {
  entryId: string | null
  calloutSig: string
  stages: Map<string, StageMotionSnapshot>
}

type MainIndicatorDom = {
  el: HTMLElement
  dot: HTMLElement
  label: HTMLElement
}

type FilterPillDom = {
  key: ProgressFilter
  btn: HTMLButtonElement
  labelEl: HTMLElement
  numEl: HTMLElement
  onClick: () => void
}

type QueueRowDom = {
  row: HTMLElement
  mainBtn: HTMLButtonElement
  head: HTMLElement
  lead: HTMLElement
  glyph: HTMLElement
  titleEl: HTMLElement
  badgeEl: HTMLSpanElement | null
  microbar: HTMLElement
  stageSegs: HTMLElement[]
  metaLine: HTMLElement
  footer: HTMLElement
  context: HTMLElement
  right: HTMLElement
  jumpBtn: HTMLButtonElement
  reviewBtn: HTMLButtonElement
  openReview: () => void
  jumpIconKind: 'terminal' | 'workspace' | null
  jumpMemberKey: string | null
  ctx: SwarmViewContext | null
  onSelect: () => void
  sig: string
}

type ForkGroupDom = {
  wrap: HTMLElement
  labelEl: HTMLElement
  list: HTMLElement
  branches: Map<string, HTMLElement>
}

type OtherActivePillDom = {
  entryId: string
  btn: HTMLButtonElement
  dot: HTMLElement
  titleEl: HTMLElement
  statusEl: HTMLElement
  metaEl: HTMLElement
  ctaEl: HTMLElement
  onSelect: () => void
}

type TierDom = {
  section: HTMLElement
  titleEl: HTMLElement
  stack: HTMLElement
}

export type ProgressMount = {
  root: HTMLElement
  listHost: HTMLElement
  worktreesFold: HTMLDetailsElement
  worktreesSummary: HTMLElement
  worktreesBody: HTMLElement
  worktreesMainDot: HTMLElement
  worktreesMainEl: HTMLElement
  worktreesMetaEl: HTMLElement
  rulerLens: SlidingLensHandle | null
  entries: readonly DeliveryEntry[]
  active: DeliveryEntry | undefined
  motion: ProgressMotionState
  singleBar: HTMLElement
  singleTextEl: HTMLElement
  singleIndicators: HTMLElement
  singleMain: MainIndicatorDom
  singleExtBtn: HTMLButtonElement
  summaryBar: HTMLElement
  filterGroup: HTMLElement
  filterPills: Map<ProgressFilter, FilterPillDom>
  summaryIndicators: HTMLElement
  summaryMain: MainIndicatorDom
  summaryExtBtn: HTMLButtonElement
  emptyExtBar: HTMLElement
  emptyExtBtn: HTMLButtonElement
  extPanel: HTMLElement
  extPanelTitle: HTMLElement
  extPanelList: HTMLElement
  extPanelSig: string
  emptyHost: HTMLElement
  emptySig: string
  filterEmptyBox: HTMLElement
  filterEmptyText: HTMLElement
  filterResetBtn: HTMLButtonElement
  deliveryControls: HTMLElement
  deliverySearch: HTMLInputElement
  deliveryFilter: HTMLSelectElement
  deliveryPageText: HTMLElement
  previousDeliveryPage: HTMLButtonElement
  nextDeliveryPage: HTMLButtonElement
  clearDeliveryFilter: HTMLButtonElement
  otherActiveStrip: HTMLElement
  otherActiveViewing: HTMLElement
  otherActiveHeading: HTMLElement
  otherActiveToggleBtn: HTMLButtonElement
  otherActiveExpanded: boolean
  otherActiveList: HTMLElement
  otherActivePills: Map<string, OtherActivePillDom>
  queueCol: HTMLElement
  jumpPendingBtn: HTMLButtonElement
  onJumpPending: (() => void) | null
  queueWrap: HTMLElement
  compactBar: HTMLElement
  compactInfo: HTMLElement
  compactTitle: HTMLElement
  urgentBtn: HTMLButtonElement
  onUrgent: (() => void) | null
  compactControls: HTMLElement
  prevBtn: HTMLButtonElement
  nextBtn: HTMLButtonElement
  onPrev: (() => void) | null
  onNext: (() => void) | null
  collapseQueueBtn: HTMLButtonElement
  queueBody: HTMLElement
  tiers: Record<ProgressTier, TierDom>
  queueRows: Map<string, QueueRowDom>
  forkGroups: Map<string, ForkGroupDom>
  archivedSection: HTMLElement
  archivedToggle: HTMLButtonElement
  archivedCountEl: HTMLElement
  archivedChevron: HTMLElement
  archivedStack: HTMLElement
  detailCol: HTMLElement
  focusSection: HTMLElement
  focusCard: FocusCardMount | null
  collapsedBar: HTMLElement
  collapsedText: HTMLElement
  collapsedExpandBtn: HTMLButtonElement
  onExpandCollapsed: (() => void) | null
  onRerender: () => void
  cleanup: () => void
}

function chainKindPriority(kind: CausalChainKind): number {
  switch (kind) {
    case 'unlock': return 7
    case 'review': return 6
    case 'milestone': return 5
    case 'verify': return 4
    case 'handoff': return 3
    case 'task': return 2
    case 'decision': return 1
    case 'commit': return 0
  }
}

function foldAdjacentCommits(items: CausalChainItem[]): CausalChainItem[] {
  const out: CausalChainItem[] = []
  let i = 0
  while (i < items.length) {
    const cur = items[i]
    if (cur.kind !== 'commit') {
      out.push(cur)
      i += 1
      continue
    }
    let j = i + 1
    while (j < items.length && items[j].kind === 'commit') j += 1
    const count = j - i
    if (count === 1) {
      out.push(cur)
    } else {
      const latest = items[i]
      const heads = items.slice(i, j).map((item) => item.head).filter((h): h is string => Boolean(h))
      const uniqueHeads = [...new Set(heads)]
      out.push({
        id: `commits:${latest.id}:${count}`,
        kind: 'commit',
        at: latest.at,
        tone: 'neutral',
        title: `${count} 次提交（已折叠）`,
        meta: uniqueHeads.length ? `最新 ${uniqueHeads[0]}` : null,
        detail: uniqueHeads.length > 1 ? `包含 ${uniqueHeads.slice(0, 3).join(' · ')}${uniqueHeads.length > 3 ? ' …' : ''}` : null,
        blockingExcerpt: null,
        head: latest.head,
        post: null,
        commitCount: count
      })
    }
    i = j
  }
  return out
}

function boundBlockingExcerpt(
  slice: Slice,
  round: number | null,
  head: string | null,
  isLatest: boolean
): string | null {
  if (!isLatest || !slice.blockingFindings.length) return null
  if (slice.head && head && head !== slice.head) return null
  if (slice.lastRound?.round !== null && slice.lastRound?.round !== undefined && round !== null && round !== slice.lastRound.round) {
    return null
  }
  return clipPathLine(slice.blockingFindings[0], 120)
}

function inboxBelongsToSlice(
  snapshot: Snapshot,
  slice: Slice,
  post: BoardPost,
  tasks: readonly SwarmTask[],
  memberKeys: ReadonlySet<string>,
  reviewDispatches?: ReadonlySet<string>
) {
  if (post.sliceKey !== null && post.sliceKey !== slice.key) return false
  if (post.dispatchId !== null && reviewDispatches?.has(post.dispatchId)) return true
  if (post.taskOmitted) return post.sliceKey === slice.key
  if (post.taskId !== null) {
    const task = tasks.find((candidate) => candidate.id === post.taskId)
    if (task) return !postConflictsWithTaskAttempt(snapshot, post, task)
    if (deliveryIndex(snapshot).tasks.has(post.taskId)) return false
  }
  return post.sliceKey === slice.key || (post.member !== null && memberKeys.has(post.member)) ||
    (post.recipient !== null && memberKeys.has(post.recipient))
}

function tasksForSlice(snapshot: Snapshot, slice: Slice, memberKeys: ReadonlySet<string>) {
  return deliveryIndex(snapshot).taskList.filter((task) => task.detail
    ? task.detail.sliceKey === slice.key
    : task.members.some((id) => memberKeys.has(id)))
}

export function buildCausalChain(
  snapshot: Snapshot,
  slice: Slice,
  roster: readonly RosterMember[]
): CausalChainItem[] {
  const memberLabels = disambiguateMemberLabels(roster)
  const bothPass = isSliceVerifiedPass(slice)
  const sliceMembers = roster.filter((m) =>
    m.slice === slice.key || (slice.main && m.role === 'main' && !m.slice)
  )
  const nonMainMemberKeys = new Set(
    sliceMembers.filter((m) => slice.main || m.role !== 'main').map((m) => m.key)
  )
  const sliceTasks = tasksForSlice(snapshot, slice, nonMainMemberKeys)
  const raw: CausalChainItem[] = []

  for (const task of sliceTasks) {
    const badge = resolveEffectiveTaskState(task, deliveryIndex(snapshot).taskList, roster, snapshot.slices)
    raw.push({
      id: `task:${task.id}`,
      kind: 'task',
      at: task.at,
      tone: badge.tone,
      title: `派工 · ${clipPathLine(task.title, 72)}`,
      meta: badge.label,
      detail: task.summary && task.summary !== task.title ? clipPathLine(task.summary, 110) : null,
      blockingExcerpt: null,
      head: null,
      post: null,
      commitCount: 0
    })
  }

  const record = deliveryIndex(snapshot).bySlice.get(slice.key)
  const posts = newestBoard(snapshot).filter((post) => !record || !post.deliveryId || record.id === post.deliveryId)
  const sliceReviewDispatches = new Set(
    posts.flatMap((p) => p.kind === 'review' && p.sliceKey === slice.key && p.dispatchId ? [p.dispatchId] : [])
  )
  const coveredReviews = new Set<string>()
  const reviewEventKey = (round: number, head: string | null, kind: string) => JSON.stringify([round, head, kind])
  const latestReviewPostId = posts.find((p) => p.kind === 'review' && p.sliceKey === slice.key)?.id ?? null

  for (const post of posts) {
    if (post.kind === 'review' || post.kind === 'unlock') {
      if (post.sliceKey !== slice.key) continue
      const desc = describeBoardReviewPost(snapshot, post)!
      if (post.kind === 'review' && post.round !== null) {
        const kind = desc.code === 'STARTED' ? 'review-start'
          : post.outcome?.toUpperCase() === 'PASS' ? 'review-pass'
            : desc.countsForBreaker || post.outcome?.toUpperCase() === 'FAIL' ? 'review-fail' : null
        if (kind) coveredReviews.add(reviewEventKey(post.round, post.head, kind))
      }
      const isFail = desc.countsForBreaker || post.outcome?.toUpperCase() === 'FAIL'
      const blockingExcerpt = isFail
        ? boundBlockingExcerpt(slice, post.round, post.head, post.id === latestReviewPostId)
        : null
      const tag = post.kind === 'unlock'
        ? '熔断解锁'
        : post.round !== null
          ? `终审 R${post.round} · ${desc.label}`
          : desc.label
      raw.push({
        id: `post:${post.id}`,
        kind: post.kind === 'unlock' ? 'unlock' : 'review',
        at: post.at,
        tone: desc.tone,
        title: tag,
        meta: post.head,
        reviewStarted: desc.code === 'STARTED',
        detail: clipPathLine(desc.detail, 110),
        blockingExcerpt,
        head: post.head,
        round: post.round,
        post,
        commitCount: 0
      })
      continue
    }

    if (!inboxBelongsToSlice(snapshot, slice, post, sliceTasks, nonMainMemberKeys, sliceReviewDispatches)) continue

    const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, [...roster])
    const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, [...roster])
    const out = formatOutcome(post.outcome, post)
    const ref = postReference(post)
    const isFailPost = out?.tone === 'danger' ||
      post.type.toLowerCase() === 'escalation' ||
      (/^handoff$/i.test(post.type) && (/^\[ci-blocked\]/i.test(post.body.trim()) || /^\[ci-blocked\]/i.test(post.subject.trim())))
    const isReadyHandoff = /^handoff$/i.test(post.type) &&
      (/^\[ready\]/i.test(post.body.trim()) || /^\[ready\]/i.test(post.subject.trim()))
    const tone: SemanticTone = isFailPost
      ? 'danger'
      : isReadyHandoff
        ? slice.ci?.status === 'unconfirmed' ? 'warn' : 'pass'
        : out?.tone ?? 'neutral'
    raw.push({
      id: `post:${post.id}`,
      kind: 'handoff',
      at: post.at,
      tone,
      title: `${fromLabel} → ${toLabel}${out ? ` · ${out.label}` : ''}`,
      meta: ref,
      detail: clipPathLine(post.body || post.subject, 110),
      blockingExcerpt: null,
      head: post.head,
      post,
      commitCount: 0
    })
  }

  const sliceEvents = snapshot.timeline.filter((ev) => ev.slice === slice.key)
  const currentVerifyEvent = sliceEvents.reduce<Snapshot['timeline'][number] | null>((latest, event) =>
    event.head !== null && event.head === slice.head && event.at !== null &&
    (event.kind === 'verify-pass' || event.kind === 'verify-fail') && event.at > (latest?.at ?? -1) ? event : latest, null)
  sliceEvents.forEach((ev, idx) => {
    if (ev.kind === 'commit') {
      raw.push({
        id: `ev:commit:${ev.head ?? idx}:${ev.at ?? idx}`,
        kind: 'commit',
        at: ev.at,
        tone: 'neutral',
        title: ev.head ? `提交 ${ev.head}` : EVENT_LABELS.commit,
        meta: null,
        detail: null,
        blockingExcerpt: null,
        head: ev.head,
        post: null,
        commitCount: 1
      })
      return
    }
    if (ev.kind === 'verify-pass' || ev.kind === 'verify-fail') {
      const status = ev.kind === 'verify-fail' ? 'FAIL' : 'PASS'
      const current = ev === currentVerifyEvent &&
        (slice.verify === (status === 'PASS' ? 'pass' : 'fail') || (status === 'FAIL' && slice.verify === 'invalid'))
      const previous = Boolean(slice.head && ev.head && ev.head !== slice.head)
      const rows = current ? verificationCheckViews(slice, snapshot).filter((row) => row.status === status &&
        (row.applicability === 'current' || row.applicability === 'reused' ||
          (row.applicability === 'invalid' && row.check?.head === slice.head))) : []
      const summaryParts = rows.flatMap(({ check }) => check ? [[
        check.name, check.exitCode !== null ? `退出码 ${check.exitCode}` : null,
        check.durationMs !== null ? `${check.durationMs}ms` : null
      ].filter(Boolean).join(' · ')] : []).filter(Boolean).join(' / ')
      const detail = summaryParts || (current && status === 'FAIL' ? slice.deliveryGaps[0] : null)
      raw.push({
        id: `ev:${ev.kind}:${ev.head ?? idx}:${ev.at ?? idx}`,
        kind: 'verify',
        at: ev.at,
        tone: current && status === 'FAIL' ? 'danger' : current && bothPass ? 'pass' : 'neutral',
        title: current ? EVENT_LABELS[ev.kind] : previous ? `历史 · ${EVENT_LABELS[ev.kind]}` : '历史验证记录',
        meta: ev.head,
        detail: detail ? clipPathLine(detail, 110) : null,
        blockingExcerpt: null,
        head: ev.head,
        post: null,
        commitCount: 0
      })
      return
    }
    if (ev.kind === 'review-start' || ev.kind === 'review-pass' || ev.kind === 'review-fail') {
      if (ev.round !== null && coveredReviews.has(reviewEventKey(ev.round, ev.head, ev.kind))) return
      const isFail = ev.kind === 'review-fail'
      const lastRound = slice.lastRound
      const roundDescription = isFail && lastRound?.at === ev.at && lastRound.head === ev.head && lastRound.round === ev.round
        ? describeReviewState({ ...lastRound, currentHead: slice.head, currentAssessment: slice.crossReview })
        : null
      const isCurrentPass = ev.kind === 'review-pass' && bothPass && (!ev.head || ev.head === slice.head)
      const isLatestFail = isFail && !latestReviewPostId &&
        (slice.lastRound?.round === null || slice.lastRound?.round === undefined || ev.round === slice.lastRound.round)
      raw.push({
        id: `ev:${ev.kind}:${ev.round ?? idx}:${ev.at ?? idx}`,
        kind: 'review',
        at: ev.at,
        tone: isFail ? 'danger' : isCurrentPass ? 'pass' : ev.kind === 'review-start' ? 'active' : 'neutral',
        title: roundDescription?.processViolation ? roundDescription.label
          : ev.head && slice.head && ev.head !== slice.head && ev.kind !== 'review-start'
          ? ev.kind === 'review-pass' ? '历史 · 审查通过' : `历史 · ${ev.round === null ? '审查' : `第 ${ev.round} 轮`}退回`
          : ev.round !== null ? `终审 R${ev.round} · ${EVENT_LABELS[ev.kind]}` : EVENT_LABELS[ev.kind],
        reviewStarted: ev.kind === 'review-start',
        meta: ev.head,
        detail: roundDescription?.processViolation ? clipPathLine(roundDescription.detail, 110) : null,
        blockingExcerpt: isFail ? boundBlockingExcerpt(slice, ev.round, ev.head, isLatestFail) : null,
        head: ev.head,
        round: ev.round,
        post: null,
        commitCount: 0
      })
      return
    }
    if (ev.kind === 'pr' || ev.kind === 'ci-ready') {
      raw.push({
        id: `ev:${ev.kind}:${ev.head ?? idx}:${ev.at ?? idx}`,
        kind: 'milestone',
        at: ev.at,
        tone: ev.kind === 'ci-ready' ? (bothPass ? 'pass' : 'warn') : 'neutral',
        title: EVENT_LABELS[ev.kind],
        meta: ev.head,
        detail: null,
        blockingExcerpt: null,
        head: ev.head,
        post: null,
        commitCount: 0
      })
    }
  })

  if (slice.lastRound && !raw.some((item) => item.kind === 'review' &&
    item.at === slice.lastRound?.at && item.head === slice.lastRound?.head && item.round === slice.lastRound?.round)) {
    const desc = describeReviewState({
      ...slice.lastRound,
      currentHead: slice.head,
      currentAssessment: slice.crossReview,
      reusedFrom: slice.reviewReusedFrom,
      unlockLimit: slice.unlockLimit
    }, isCurrentDeliveryMerged(slice, snapshot))
    const isFail = desc.countsForBreaker || slice.lastRound.verdict?.toUpperCase() === 'FAIL'
    const roundTone: SemanticTone = desc.tone === 'pass' && !bothPass ? 'neutral' : desc.tone
    raw.push({
      id: `round:${slice.key}:${slice.lastRound.round ?? 'x'}:${slice.lastRound.status}`,
      kind: slice.lastRound.status.toUpperCase().startsWith('CIRCUIT_') ? 'unlock' : 'review',
      at: slice.lastRound.at,
      tone: roundTone,
      title: slice.lastRound.round !== null ? `终审 R${slice.lastRound.round} · ${desc.label}` : desc.label,
      meta: slice.lastRound.head,
      reviewStarted: desc.code === 'STARTED',
      detail: clipPathLine(desc.detail, 110),
      blockingExcerpt: isFail ? boundBlockingExcerpt(slice, slice.lastRound.round, slice.lastRound.head, true) : null,
      head: slice.lastRound.head,
      round: slice.lastRound.round,
      post: null,
      commitCount: 0
    })
  }

  const sliceDecisions = snapshot.decisions.filter((d) => d.slice === slice.key)
  sliceDecisions.forEach((d, idx) => {
    raw.push({
      id: `dec:${d.at}:${idx}`,
      kind: 'decision',
      at: d.at,
      tone: 'neutral',
      title: `决策 · ${clipPathLine(d.decision, 72)}`,
      meta: d.result || null,
      detail: clipPathLine(formatDecision(d), 110),
      blockingExcerpt: null,
      head: null,
      post: null,
      commitCount: 0
    })
  })

  raw.sort((a, b) =>
    (b.at ?? -1) - (a.at ?? -1) ||
    chainKindPriority(b.kind) - chainKindPriority(a.kind) ||
    a.id.localeCompare(b.id)
  )

  return foldAdjacentCommits(raw)
}

export function formatProgressTime(latestAt: number | null, waitingSince: number | null, now = Date.now()): string | null {
  const at = waitingSince ?? latestAt
  if (at === null || !Number.isFinite(at)) return null
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes === 0 && waitingSince === null) return '最近进展 刚刚'
  const duration = minutes >= 1440 ? `${Math.floor(minutes / 1440)} 天`
    : minutes >= 60 ? `${Math.floor(minutes / 60)} 小时` : `${minutes} 分钟`
  return waitingSince === null ? `最近进展 ${duration}前` : `已等待 ${duration}`
}

function stageWaitingSince(slice: Slice, events: Snapshot['timeline'], snapshot: Snapshot): number | null {
  if (isDirtyWorktreeInProgress(slice, snapshot)) return null
  if (slice.crossReview === 'pending' && resolveSliceReviewJudgment(slice, snapshot).kind === 'in-progress') {
    const round = slice.lastRound
    if (round?.status === 'STARTED' && round.head === slice.head && round.at !== null) return round.at
    const starts = events.filter((event) => event.kind === 'review-start' && event.head === slice.head &&
      (round?.round == null || event.round === round.round)).flatMap(({ at }) => at === null ? [] : [at])
    return starts.length ? Math.max(...starts) : null
  }
  if (isRunningVerification(slice)) {
    const starts = slice.verifyChecks.flatMap((check) =>
      check.status === 'RUNNING' && check.head === slice.head && check.startedAt != null ? [check.startedAt] : [])
    if (starts.length) return Math.min(...starts)
  }
  if (slice.ci?.status === 'waiting' && slice.ci.armedAt !== null && isCiBoundToHead(slice, snapshot)) {
    const commits = events.filter((event) => event.kind === 'commit').flatMap(({ at }) => at === null ? [] : [at])
    if (commits.length && slice.ci.armedAt >= Math.max(...commits)) return slice.ci.armedAt
  }
  return null
}

export function formatCompactActiveStage(slice: Slice, snapshot?: Snapshot): string {
  const summary = formatSliceStageSummary(slice, snapshot)
  return summary === '实现 / 修复' ? '实现中' : summary
}

export function formatPendingAuditHint(slice: Pick<Slice, 'implicitDecisions' | 'notCovered'>): string | null {
  const parts: string[] = []
  if (slice.implicitDecisions.length > 0) parts.push(`${slice.implicitDecisions.length} 项隐含决策`)
  if (slice.notCovered.length > 0) parts.push(`${slice.notCovered.length} 项未覆盖`)
  return parts.length ? `含 ${parts.join(' · ')}` : null
}

function resolveSliceLatestGroup(
  slice: Slice,
  groups: readonly DispatchGroup[],
  tasks: readonly SwarmTask[],
  roster: readonly RosterMember[],
  slices: readonly Slice[]
): DispatchGroup | null {
  const matching = groups.filter(({ sliceKey, latest }) => sliceKey === slice.key &&
    (!latest.detail || latest.detail.sliceKey === slice.key))
  if (!matching.length) return null
  const rankOf = (group: DispatchGroup): number => {
    const eff = resolveEffectiveTaskState(group.latest, tasks, roster, slices)
    if (eff.kind === 'active') return 0
    if (eff.kind === 'waiting' || eff.kind === 'pending' || eff.kind === 'blocked') return 1
    if (!group.closed) return 2
    return 3
  }
  const timeOf = (task: SwarmTask) => task.at ?? task.completedAt ?? -1
  const endOf = (task: SwarmTask) => task.completedAt ?? task.at ?? -1
  return matching
    .map((group, idx) => ({ group, idx, rank: rankOf(group) }))
    .sort((a, b) =>
      a.rank - b.rank ||
      timeOf(b.group.latest) - timeOf(a.group.latest) ||
      endOf(b.group.latest) - endOf(a.group.latest) ||
      b.idx - a.idx
    )[0]?.group ?? null
}

function resolveActiveTaskTitle(
  item: ProgressItem,
  latestGroup: DispatchGroup | null,
  tasks: readonly SwarmTask[],
  roster: readonly RosterMember[],
  slices: readonly Slice[]
): string | null {
  const groupTitle = latestGroup?.latest.title.trim()
  if (groupTitle) return groupTitle
  const rankOf = (task: SwarmTask): number => {
    const eff = resolveEffectiveTaskState(task, tasks, roster, slices)
    if (eff.kind === 'active') return 0
    if (eff.kind === 'waiting' || eff.kind === 'pending' || eff.kind === 'blocked') return 1
    return 2
  }
  const latestTask = [...item.tasks].sort(
    (a, b) =>
      rankOf(a) - rankOf(b) ||
      (b.at ?? b.completedAt ?? -1) - (a.at ?? a.completedAt ?? -1) ||
      (b.completedAt ?? -1) - (a.completedAt ?? -1)
  )[0]
  return latestTask?.title.trim() || null
}

function formatActiveStageWithMeta(
  item: ProgressItem,
  latestGroup: DispatchGroup | null,
  snapshot: Snapshot
): string {
  const { slice } = item
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  let stage = formatCompactActiveStage(slice, snapshot)
  if (judgment.kind === 'in-progress') {
    stage = judgment.label
  }

  const assigned = latestGroup?.latest
  const activeMembers = item.members.filter((m) => !m.retired &&
    (!assigned?.detail || !assigned.members.includes(m.key) || currentTaskMemberKeys(assigned).includes(m.key)))
  const hasProvider = (m: RosterMember) => {
    const raw = m.engine?.trim() ?? ''
    return Boolean((raw && raw.toLowerCase() !== 'local') || m.model?.trim())
  }
  const primaryMember = judgment.kind === 'in-progress'
    ? activeMembers.find((m) => m.role === 'reviewer' && hasProvider(m)) ??
      activeMembers.find((m) => m.state === 'working' && hasProvider(m)) ??
      activeMembers.find(hasProvider) ??
      null
    : activeMembers.find((m) => m.role === 'implementer' && m.state === 'working' && hasProvider(m)) ??
      activeMembers.find((m) => m.state === 'working' && hasProvider(m)) ??
      activeMembers.find((m) => m.role === 'implementer' && hasProvider(m)) ??
      activeMembers.find(hasProvider) ??
      null

  const rawEngine = primaryMember?.engine?.trim() ?? ''
  const engine = rawEngine && rawEngine.toLowerCase() !== 'local'
    ? rawEngine
    : (primaryMember?.model?.trim() ?? '')
  const attemptLabel = latestGroup && latestGroup.totalAttempts > 1
    ? `第${latestGroup.totalAttempts}次`
    : ''
  const meta = [engine, attemptLabel].filter(Boolean)
  return meta.length ? `${stage} (${meta.join(' · ')})` : stage
}

function formatActiveMicroEvent(item: ProgressItem, snapshot: Snapshot): string | null {
  const { slice } = item
  const checks = verificationCheckViews(slice, snapshot)
  const runningChecks = checks.filter((check) => check.tone === 'running').map(({ name }) => name)
  if (runningChecks.length) return `运行中 ${[...new Set(runningChecks)].slice(0, 2).join('/')}`

  const passedChecks = checks.filter((check) => check.applicability === 'current' && check.tone === 'pass').map(({ name }) => name)
  if (passedChecks.length && slice.verifyChecks.length) {
    return `已通过 ${[...new Set(passedChecks)].slice(0, 2).join('/')}`
  }

  const latestSignal = item.chain.find((entry) => entry.kind === 'verify' || entry.kind === 'commit')
  if (latestSignal) {
    if (latestSignal.kind === 'verify') {
      if (slice.verify === 'pass' && slice.verifySummary?.name) {
        return `已通过 ${slice.verifySummary.name}`
      }
      return latestSignal.head ? `${latestSignal.title} ${latestSignal.head}` : latestSignal.title
    }
    return latestSignal.head ? `提交 ${latestSignal.head}` : latestSignal.title
  }

  if (slice.verify === 'pass' && slice.verifySummary?.name) {
    return `已通过 ${slice.verifySummary.name}`
  }
  return null
}

function interventionActionLabel(tone: 'danger' | 'warn'): string {
  return tone === 'warn' ? '查看提问' : '查看上报'
}

function openInterventionInBoard(
  ctx: SwarmViewContext,
  post: BoardPost,
  task: SwarmTask | null,
  fallbackLabel: string
) {
  ctx.boardHandoffMode = 'all'
  ctx.boardKindFilter = 'all'
  ctx.boardQuery = ''
  if (post.taskId) {
    const matchedGroup = buildDispatchGroups(ctx.snapshot).find((g) => g.taskIds.includes(post.taskId!))
    const matchedTask = task ?? (post.taskId ? deliveryIndex(ctx.snapshot).tasks.get(post.taskId) : undefined) ?? null
    ctx.boardTaskFilter = {
      ids: matchedGroup ? [...matchedGroup.taskIds] : [post.taskId],
      label: matchedTask?.title ?? fallbackLabel
    }
    ctx.boardMemberFilter = null
  } else if (post.member) {
    ctx.boardTaskFilter = null
    ctx.boardMemberFilter = {
      key: post.member,
      label: formatHandleLabel(post.from, post.member, normalizedRoster(ctx.snapshot)),
      isMain: post.from === '@main' || post.from === '@coordinator'
    }
  } else {
    ctx.boardTaskFilter = null
    ctx.boardMemberFilter = null
    const fallbackQuery = (post.subject || post.body).trim().slice(0, 48)
    if (fallbackQuery) ctx.boardQuery = fallbackQuery
  }
  ctx.dispatch({ type: 'switchTab', tab: 'board' })
}

function appendBlockingCount(summary: string, slice: Pick<Slice, 'blockingFindings'>): string {
  if (slice.blockingFindings.length <= 1) return summary
  const suffix = `（共 ${slice.blockingFindings.length} 项阻塞）`
  return summary.endsWith(suffix) ? summary : `${summary}${suffix}`
}

function buildProgressSummary(
  slice: Slice,
  chain: readonly CausalChainItem[],
  tasks: readonly SwarmTask[],
  snapshot: Snapshot
): string {
  if (slice.mergeRestriction || slice.ci?.status === 'unconfirmed') return nextStepSuggestion(slice, snapshot)
  if (isReadOnlyMainSlice(slice)) {
    return '主工作树仅用于只读协调与派发，不在 main 上直接提交或验审。'
  }
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  if (
    (judgment.kind === 'settled-fail' || judgment.kind === 'unsettled-fail' ||
      isSliceCircuitOpen(slice)) &&
    slice.blockingFindings[0]
  ) {
    return clipPathLine(`阻塞项：${slice.blockingFindings[0]}`, 220)
  }
  if (slice.verify === 'fail' || slice.verify === 'invalid') {
    const failedCheck = chain.find((item) => item.kind === 'verify' && item.tone === 'danger' && item.head === slice.head)
    if (failedCheck?.detail) return clipPathLine(failedCheck.detail, 240)
    if (slice.deliveryGaps[0]) return clipPathLine(slice.deliveryGaps[0], 240)
    return clipPathLine(nextStepSuggestion(slice, snapshot), 240)
  }
  if (hasBlockingDeliveryGap(slice) && slice.deliveryGaps[0]) {
    return clipPathLine(`交付条件未齐：${slice.deliveryGaps[0]}`, 240)
  }
  if ((slice.tier === 'L3' && slice.stage === 0) || slice.stage === 5) {
    return clipPathLine(nextStepSuggestion(slice, snapshot), 240)
  }
  const latestWithDetail = chain.find((item) => item.kind !== 'commit' && (item.detail || item.blockingExcerpt))
  if (latestWithDetail) {
    return clipPathLine(latestWithDetail.blockingExcerpt || latestWithDetail.detail || latestWithDetail.title, 240)
  }
  if (tasks[0]?.summary) return clipPathLine(tasks[0].summary, 240)
  return clipPathLine(nextStepSuggestion(slice, snapshot), 240)
}

const ledgerCache = new WeakMap<Snapshot, ProgressLedger>()

export function buildProgressLedger(snapshot: Snapshot): ProgressLedger {
  const cached = snapshot.deliveryCatalog && ledgerCache.get(snapshot)
  if (cached) return cached
  const slices = visibleSlices(snapshot)
  const roster = normalizedRoster(snapshot)
  const slicePending = new Map(buildPendingCandidates(snapshot).map((item) => [item.slice.key, item]))
  const interventions = openInterventions(snapshot)
  const isRetiredRun = isRetiredDeliveryRun(snapshot)

  const nonReadOnlySlices = slices.filter((s) => !isReadOnlyMainSlice(s))
  const readOnlyMain = slices.find((s) => isReadOnlyMainSlice(s)) ??
    snapshot.slices.find((s) => isReadOnlyMainSlice(s)) ?? null

  const active: ProgressItem[] = []
  const pending: ProgressLedger['pending'] = interventions.filter(({ slice }) => !slice || isReadOnlyMainSlice(slice))
    .map(({ task, label, tone, detail, post }) => ({
      slice: null, title: task?.title ?? post.subject, label, tone, detail, post, task,
      latestAt: Math.max(post.at, task?.at ?? -1, task?.completedAt ?? -1),
      waitingSince: tone === 'warn' ? post.at : null
    }))
  const passed: ProgressItem[] = []
  const archived: ProgressItem[] = []

  for (const slice of nonReadOnlySlices) {
    const judgment = resolveSliceReviewJudgment(slice, snapshot)
    const intervention = interventions.find((item) => item.slice?.key === slice.key)
    const candidate = slicePending.get(slice.key)
    const members = roster.filter((m) => m.slice === slice.key)
    const nonMainKeys = new Set(members.filter((m) => m.role !== 'main').map((m) => m.key))
    const tasks = tasksForSlice(snapshot, slice, nonMainKeys)
    const taskKinds = tasks.map((t) => resolveEffectiveTaskState(t, deliveryIndex(snapshot).taskList, roster, snapshot.slices).kind)
    const hasActiveMember = members.some((m) => !m.retired && (isMemberWorking(snapshot, m) || m.state === 'waiting'))
    const hasActiveTask = taskKinds.some((k) => k === 'active' || k === 'waiting' || k === 'pending')
    const hasReportedTask = tasks.length > 0 && taskKinds.some((k) => k === 'reported')
    const allTasksReported = tasks.length > 0 && taskKinds.every((k) => k === 'reported' || k === 'superseded' || k === 'cancelled')
    const allMembersRetired = members.length > 0 && members.every((m) => m.retired)
    const hasWorkerDonePost = snapshot.board.some((p) =>
      isSuccessfulWorkReport(p) && inboxBelongsToSlice(snapshot, slice, p, tasks, nonMainKeys)
    )
    const delivery = deliveryIndex(snapshot).bySlice.get(slice.key)
    const hasReportedEvidence = (!delivery || reportedVersionApplies(delivery)) && (hasReportedTask || hasWorkerDonePost)
    const chain = buildCausalChain(snapshot, slice, roster)
    const sliceEvents = snapshot.timeline.filter((ev) => ev.slice === slice.key)
    const hasPr = Boolean(formatSlicePr(slice)) || sliceEvents.some((ev) => ev.kind === 'pr')
    const hasCiReady = slice.head !== null && (!delivery || slice.ci?.status === 'ready') &&
      sliceEvents.some((ev) => ev.kind === 'ci-ready' && ev.head === slice.head)

    const blocked = taskKinds.includes('blocked') || members.some((member) => !member.retired && member.state === 'blocked')
    const needsIntervention = Boolean(candidate || intervention || blocked)
    const verifiedPass = isSliceVerifiedPass(slice)
    const ongoing = judgment.kind === 'in-progress' || judgment.kind === 'awaiting-review-evidence' || slice.verify === 'pending' || slice.ci?.status === 'waiting' ||
      hasActiveMember || hasActiveTask || (slice.ci?.merged && isDirtyWorktreeInProgress(slice, snapshot))

    let tier: ProgressTier
    if (isRetiredRun) {
      tier = 'archived'
    } else if (isCurrentDeliveryMerged(slice, snapshot)) {
      tier = 'passed'
    } else if (needsIntervention) {
      tier = 'pending'
    } else if (ongoing) {
      tier = 'active'
    } else if (verifiedPass) {
      tier = 'passed'
    } else if (hasReportedEvidence && allTasksReported) {
      tier = 'passed'
    } else if (allMembersRetired && !hasActiveTask) {
      tier = 'archived'
    } else if (slice.stage !== null) {
      tier = 'active'
    } else {
      tier = 'archived'
    }

    const reportedOnly = tier === 'passed' && hasReportedEvidence && !verifiedPass
    const itemTone: SemanticTone = tier === 'pending' ?
      blocked || intervention?.tone === 'danger' || (candidate?.priority ?? Infinity) <= 3 ? 'danger' : 'warn'
      : tier === 'active' ? paletteToSemanticTone(resolveSliceStagePalette(slice, snapshot)) : verifiedPass ? 'pass' : 'neutral'

    const activeJumpMember = members.find((m) => !m.retired && m.jump === 'terminal') ??
      members.find((m) => !m.retired && m.jump === 'workspace') ??
      null
    const ciAt = slice.ci?.status === 'closed' ? null : slice.ci?.at
    const latestAt = Math.max(chain.find((c) => c.at !== null)?.at ?? -1, slice.lastRound?.at ?? -1, ciAt ?? -1,
      intervention?.post.at ?? -1, ...tasks.map((task) => task.completedAt ?? -1))
    const waitingSince = intervention?.tone === 'warn' ? intervention.post.at
      : tier === 'active' ? stageWaitingSince(slice, sliceEvents, snapshot) : null

    const rawSummary = intervention?.detail
      ? clipPathLine(intervention.detail, 220)
      : buildProgressSummary(slice, chain, tasks, snapshot)
    const item: ProgressItem = {
      slice,
      tier,
      tone: itemTone,
      glyph: statusGlyphForTone(itemTone),
      verifiedPass,
      reportedOnly,
      hasReportedEvidence,
      summaryLine: tier === 'pending' ? appendBlockingCount(rawSummary, slice) : rawSummary,
      latestAt: latestAt >= 0 ? latestAt : null,
      waitingSince,
      members,
      activeJumpMember,
      tasks,
      chain,
      intervention: intervention ?? null,
      hasPr,
      hasCiReady
    }

    if (tier === 'pending') pending.push(item)
    else if (tier === 'active') active.push(item)
    else if (tier === 'passed') passed.push(item)
    else archived.push(item)
  }

  const severityRank = (tone: SemanticTone) =>
    tone === 'danger' ? 0 : tone === 'warn' ? 1 : tone === 'active' ? 2 : tone === 'pass' ? 3 : 4
  pending.sort((a, b) => severityRank(a.tone) - severityRank(b.tone) || (b.latestAt ?? -1) - (a.latestAt ?? -1))
  active.sort((a, b) => (b.latestAt ?? -1) - (a.latestAt ?? -1))
  passed.sort((a, b) => Number(b.verifiedPass) - Number(a.verifiedPass) || (b.latestAt ?? -1) - (a.latestAt ?? -1))
  archived.sort((a, b) => (b.latestAt ?? -1) - (a.latestAt ?? -1))

  const ledger = {
    pending, active,
    passed,
    archived,
    readOnlyMain,
    totalCount: pending.length + active.length + passed.length + archived.length
  }
  if (snapshot.deliveryCatalog) ledgerCache.set(snapshot, ledger)
  return ledger
}

function renderCausalChain(ctx: SwarmViewContext, item: ProgressItem): HTMLElement {
  const wrap = element('div', undefined, 'causal-chain')
  wrap.dataset.sliceKey = item.slice.key

  if (!item.chain.length) {
    wrap.append(element('p', '当前工作树暂无推进记录。', 'causal-empty muted'))
    return wrap
  }

  const list = element('ol', undefined, 'causal-chain-list')
  item.chain.forEach((entry, idx) => {
    const li = element('li', undefined, `causal-node is-${entry.tone}${idx === 0 ? ' is-latest' : ''}`)
    li.dataset.chainKind = entry.kind
    li.dataset.tone = entry.tone

    const rail = element('span', undefined, 'causal-rail')
    const dot = element('span', idx === 0 ? '●' : '○', `causal-dot is-${entry.tone}`)
    dot.setAttribute('aria-hidden', 'true')
    rail.append(dot)

    const body = element('div', undefined, 'causal-body')
    const head = element('div', undefined, 'causal-head')
    const titleWrap = element('div', undefined, 'causal-title-wrap')
    titleWrap.append(element('span', entry.title, 'causal-title'))
    if (entry.meta) {
      const isMono = /^(?:[a-f0-9]{7,40}|#\d+|最新\s+[a-f0-9]{7,40})$/i.test(entry.meta)
      titleWrap.append(element('span', entry.meta, isMono ? 'causal-meta mono' : 'causal-meta'))
    }
    head.append(titleWrap)
    if (entry.at !== null) {
      head.append(element('span', formatClock(entry.at), 'causal-time mono muted'))
    }
    body.append(head)

    if (entry.detail) {
      body.append(element('p', entry.detail, 'causal-detail'))
    }
    if (entry.blockingExcerpt) {
      const quote = element('p', `BLOCKING · ${entry.blockingExcerpt}`, 'causal-blocking')
      body.append(quote)
    }

    if (entry.post && entry.post.kind === 'inbox') {
      const postId = entry.post.id
      const sliceKey = item.slice.key
      const currentPost = () => ctx.snapshot.board.find((post) => post.id === postId)
      const postActions = element('div', undefined, 'causal-actions')
      const detailBtn = element('button', '查看完整交接', 'link-btn causal-link')
      detailBtn.type = 'button'
      detailBtn.dataset.action = 'chain-open-post'
      detailBtn.dataset.postId = postId
      detailBtn.addEventListener('click', () => {
        const post = currentPost()
        if (post) void ctx.openPostDetail(post, null, detailBtn)
      })
      const boardBtn = element('button', '转到交接记录', 'link-btn causal-link')
      boardBtn.type = 'button'
      boardBtn.dataset.action = 'chain-open-board'
      boardBtn.dataset.postId = postId
      boardBtn.addEventListener('click', () => {
        const post = currentPost()
        if (!post) return
        ctx.boardHandoffMode = 'all'
        ctx.boardQuery = ''
        ctx.boardKindFilter = 'all'
        ctx.boardTaskFilter = post.taskId
          ? { ids: [post.taskId], label: deliveryIndex(ctx.snapshot).tasks.get(post.taskId)?.title ?? sliceName(ctx.snapshot, sliceKey) }
          : null
        ctx.boardMemberFilter = !post.taskId && post.member
          ? {
              key: post.member,
              label: formatHandleLabel(post.from, post.member, normalizedRoster(ctx.snapshot)),
              isMain: post.from === '@main' || post.from === '@coordinator'
            }
          : null
        ctx.dispatch({ type: 'switchTab', tab: 'board' })
      })
      postActions.append(detailBtn, boardBtn)
      body.append(postActions)
    }

    li.append(rail, body)
    list.append(li)
  })

  wrap.append(list)
  return wrap
}

function setProgressData(el: HTMLElement, key: string, value: string | null | undefined) {
  if (value === null || value === undefined) {
    if (el.dataset[key] !== undefined) delete el.dataset[key]
  } else if (el.dataset[key] !== value) {
    el.dataset[key] = value
  }
}

function setProgressAttr(el: HTMLElement, name: string, value: string | null) {
  if (value === null) el.removeAttribute(name)
  else if (typeof el.getAttribute !== 'function' || el.getAttribute(name) !== value) el.setAttribute(name, value)
}

function createMainIndicatorDom(): MainIndicatorDom {
  const el = element('span', undefined, 'progress-main-indicator')
  const dot = element('span', undefined, 'main-status-dot is-unattached')
  dot.setAttribute('aria-hidden', 'true')
  const label = element('span', 'main 只读', 'progress-main-label')
  el.append(dot, label)
  return { el, dot, label }
}

function syncMainIndicator(ctx: SwarmViewContext, dom: MainIndicatorDom) {
  const { members: attachedMains, working, label } = mainActivity(ctx.snapshot)
  const mainAttached = attachedMains.length > 0
  const botManaged = ctx.snapshot.slices.some((slice) => !slice.main && slice.botManaged) ||
    visibleSlices(ctx.snapshot).some((slice) => slice.botManaged)
  const online = working || botManaged
  const nextClass = `progress-main-indicator${online ? ' is-online' : ''}`
  if (dom.el.className !== nextClass) dom.el.className = nextClass
  setProgressData(dom.el, 'mainAttached', String(mainAttached))
  const nextDotClass = `main-status-dot${online ? ' is-online' : ' is-unattached'}`
  if (dom.dot.className !== nextDotClass) dom.dot.className = nextDotClass
  const nextLabel = mainAttached || label === '主控已结束' ? `main ${label}` : botManaged ? 'Bot 托管' : 'main 只读'
  if (dom.label.textContent !== nextLabel) dom.label.textContent = nextLabel
  const nextTitle = mainAttached
    ? `main ${label} · ${formatEngineModel(attachedMains[0]!)}`
    : botManaged ? '由 Orca Bot 托管协调，main 保持只读' : 'main 只读协调'
  if (dom.el.title !== nextTitle) dom.el.title = nextTitle
}

function createExternalAlertButton(ctx: SwarmViewContext, onToggle: () => void): HTMLButtonElement {
  const btn = element('button', '', 'progress-external-btn')
  btn.type = 'button'
  btn.dataset.action = 'toggle-external-alerts'
  btn.addEventListener('click', () => {
    ctx.externalAlertsExpanded = !ctx.externalAlertsExpanded
    onToggle()
  })
  return btn
}

function syncExternalAlertButton(ctx: SwarmViewContext, btn: HTMLButtonElement): boolean {
  const extCount = ctx.snapshot.externalAlerts.length
  if (extCount === 0) return false
  const nextText = `! 外部提醒 ${extCount}`
  if (btn.textContent !== nextText) btn.textContent = nextText
  setProgressAttr(btn, 'aria-expanded', String(ctx.externalAlertsExpanded))
  const nextTitle = `查看 ${extCount} 项跨运行外部工作树提醒`
  if (btn.title !== nextTitle) btn.title = nextTitle
  return true
}

function syncSingleContextBar(ctx: SwarmViewContext, mount: ProgressMount, entry: DeliveryEntry) {
  setProgressData(mount.singleBar, 'attention', entry.attention)
  const runLabel = isRetiredDeliveryRun(ctx.snapshot) ? '历史运行' : entry.lane === 'archived' ? '历史记录' : '本次运行'
  const summaryText = entry.ended && entry.result
    ? `${runLabel} · ${DELIVERY_RESULT_LABELS[entry.result]}`
    : entry.attention === 'human'
      ? '等你决定 · 1 项'
      : entry.attention === 'exception'
        ? '有异常 · 1 项'
        : entry.lane === 'passed' && entry.result
          ? `本次运行 · ${DELIVERY_RESULT_LABELS[entry.result]}`
          : '本次运行 · 进行中 1'
  if (mount.singleTextEl.textContent !== summaryText) mount.singleTextEl.textContent = summaryText
  syncMainIndicator(ctx, mount.singleMain)
  const showExt = syncExternalAlertButton(ctx, mount.singleExtBtn)
  reconcileKeyedChildren(mount.singleIndicators, showExt ? [mount.singleMain.el, mount.singleExtBtn] : [mount.singleMain.el])
}

const CURRENT_FILTER_LABELS = {
  all: '全部', pending: '待处理', active: '进行中', passed: '已通过 / 执行者已回报'
} as const
const RETIRED_FILTER_LABELS = {
  all: '全部', pending: '待处理', reported: DELIVERY_RESULT_LABELS.reported, reviewed: DELIVERY_RESULT_LABELS.reviewed, verified: DELIVERY_RESULT_LABELS.verified,
  merged: DELIVERY_RESULT_LABELS.merged, unfinished: DELIVERY_RESULT_LABELS.unfinished,
  unconfirmed: DELIVERY_RESULT_LABELS.unconfirmed
} as const
const DELIVERY_FILTER_LABELS = {
  ...RETIRED_FILTER_LABELS, active: '进行中'
} as const

function syncProgressSummaryBar(
  ctx: SwarmViewContext,
  mount: ProgressMount,
  allEntries: readonly DeliveryEntry[],
  retired: boolean
) {
  setProgressAttr(mount.filterGroup, 'aria-label', retired ? '按历史结果筛选' : '按进展状态筛选')
  const labels: Partial<Record<ProgressFilter, string>> = ctx.snapshot.deliveryCatalog ? {}
    : retired ? RETIRED_FILTER_LABELS : CURRENT_FILTER_LABELS
  const desiredBtns: HTMLElement[] = []
  for (const key of Object.keys(labels) as ProgressFilter[]) {
    const entries = allEntries.filter((entry) => matchesDeliveryFilter(entry, key, retired))
    const pressed = ctx.progressFilter === key
    if (retired && entries.length === 0 && !pressed) continue
    const tone = key === 'pending' && entries.length
      ? (entries.some((entry) => entry.tone === 'danger') ? 'danger' : 'warn')
      : key === 'active' && entries.some((entry) => entry.tone === 'active') ? 'active' : 'neutral'
    let pill = mount.filterPills.get(key)
    if (!pill) {
      const btn = element('button', undefined, 'progress-filter-pill')
      btn.type = 'button'
      btn.dataset.stat = key
      btn.dataset.progressFilter = key
      const labelEl = element('span', labels[key] ?? '', 'progress-summary-label')
      const numEl = element('strong', '0', 'progress-summary-num')
      btn.append(labelEl, numEl)
      pill = {
        key,
        btn,
        labelEl,
        numEl,
        onClick: () => {}
      }
      const ref = pill
      btn.addEventListener('click', () => ref.onClick())
      mount.filterPills.set(key, pill)
    }
    pill.onClick = () => {
      if (ctx.progressFilter === key) return
      ctx.progressFilter = key
      ctx.deliveryPage = 0
      mount.onRerender()
    }
    setProgressAttr(pill.btn, 'aria-pressed', String(pressed))
    const nextLabel = labels[key] ?? ''
    if (pill.labelEl.textContent !== nextLabel) pill.labelEl.textContent = nextLabel
    const nextCount = String(entries.length)
    if (pill.numEl.textContent !== nextCount) pill.numEl.textContent = nextCount
    const numClass = tone === 'neutral' ? 'progress-summary-num' : `progress-summary-num is-${tone}`
    if (pill.numEl.className !== numClass) pill.numEl.className = numClass
    desiredBtns.push(pill.btn)
  }
  reconcileKeyedChildren(mount.filterGroup, desiredBtns)

  syncMainIndicator(ctx, mount.summaryMain)
  const showExt = syncExternalAlertButton(ctx, mount.summaryExtBtn)
  reconcileKeyedChildren(mount.summaryIndicators, showExt ? [mount.summaryMain.el, mount.summaryExtBtn] : [mount.summaryMain.el])
}

function syncExternalAlertsPanel(ctx: SwarmViewContext, mount: ProgressMount): boolean {
  const alerts = ctx.snapshot.externalAlerts
  if (!ctx.externalAlertsExpanded || !alerts.length) {
    mount.extPanelSig = ''
    return false
  }
  const nextSig = JSON.stringify(alerts)
  if (mount.extPanelSig !== nextSig) {
    mount.extPanelSig = nextSig
    mount.extPanelTitle.textContent = `外部工作树提醒（${alerts.length}）`
    const items = alerts.map((item) => {
      const li = element('li', undefined, 'progress-external-item')
      const reason = EXTERNAL_ALERT_REASONS[item.reason]
      li.append(
        element('strong', item.label),
        document.createTextNode(` · ${ALERT_LABELS[item.kind]}（${reason}）`)
      )
      return li
    })
    replaceViewChildren(mount.extPanelList, ...items)
  }
  return true
}

function isSameRunEntry(
  snapshot: Snapshot,
  viewing: DeliveryEntry | null | undefined,
  candidate: DeliveryEntry
): boolean {
  const viewingRun = viewing?.task?.detail?.runId ?? null
  const candidateRun = candidate.task?.detail?.runId ?? null
  if (snapshot.selectedRun !== null) {
    return viewingRun === null || candidateRun === null || viewingRun === candidateRun
  }
  if (viewingRun !== null) return candidateRun === viewingRun
  if (candidateRun !== null) return false
  return snapshot.runs.length <= 1
}

function syncOtherActiveStrip(
  ctx: SwarmViewContext,
  mount: ProgressMount,
  viewing: DeliveryEntry | undefined,
  allEntries: readonly DeliveryEntry[],
  onSelectEntry: (entry: DeliveryEntry) => void
): boolean {
  const sameRunEntries = allEntries.filter((entry) => isSameRunEntry(ctx.snapshot, viewing, entry))
  const otherActive = deriveOtherActiveTasks(ctx.snapshot, viewing ?? null, sameRunEntries)
  if (!otherActive.length) return false

  const viewingText = viewing ? `正在查看 · ${viewing.title}` : '当前视图'
  if (mount.otherActiveViewing.textContent !== viewingText) mount.otherActiveViewing.textContent = viewingText
  const headingText = `同运行正在执行（${otherActive.length}）`
  if (mount.otherActiveHeading.textContent !== headingText) mount.otherActiveHeading.textContent = headingText

  const extraCount = Math.max(0, otherActive.length - 1)
  if (extraCount === 0) mount.otherActiveExpanded = false
  const toggleHidden = extraCount === 0
  if (toggleHidden) handoffFocus(mount.otherActiveToggleBtn)
  if (mount.otherActiveToggleBtn.hidden !== toggleHidden) mount.otherActiveToggleBtn.hidden = toggleHidden
  if (!toggleHidden) {
    const toggleLabel = mount.otherActiveExpanded ? '收起' : `展开其余 ${extraCount} 项`
    if (mount.otherActiveToggleBtn.textContent !== toggleLabel) mount.otherActiveToggleBtn.textContent = toggleLabel
    setProgressAttr(mount.otherActiveToggleBtn, 'aria-expanded', String(mount.otherActiveExpanded))
  }
  const visibleItems = mount.otherActiveExpanded ? otherActive : otherActive.slice(0, 1)

  const byId = new Map(allEntries.map((entry) => [entry.id, entry]))
  const activeIds = new Set<string>()
  const desiredPills: HTMLElement[] = []

  for (const item of visibleItems) {
    const targetEntry = byId.get(item.entryId)
    if (!targetEntry) continue
    activeIds.add(item.entryId)
    let pill = mount.otherActivePills.get(item.entryId)
    if (!pill) {
      const btn = element('button', undefined, 'other-active-pill')
      btn.type = 'button'
      btn.dataset.action = 'switch-other-active'
      const dot = element('span', undefined, 'other-active-dot')
      dot.setAttribute('aria-hidden', 'true')
      const body = element('span', undefined, 'other-active-pill-body')
      const top = element('span', undefined, 'other-active-pill-top')
      const titleEl = element('strong', '', 'other-active-title')
      const statusEl = element('span', '', 'other-active-status')
      top.append(titleEl, statusEl)
      const metaEl = element('span', '', 'other-active-meta muted')
      body.append(top, metaEl)
      const ctaEl = element('span', '切换查看 →', 'other-active-cta')
      btn.append(dot, body, ctaEl)
      pill = {
        entryId: item.entryId,
        btn,
        dot,
        titleEl,
        statusEl,
        metaEl,
        ctaEl,
        onSelect: () => {}
      }
      const ref = pill
      btn.addEventListener('click', () => ref.onSelect())
      mount.otherActivePills.set(item.entryId, pill)
    }

    pill.onSelect = () => onSelectEntry(targetEntry)
    setProgressData(pill.btn, 'entryId', item.entryId)
    setProgressData(pill.btn, 'taskId', item.taskId)
    setProgressData(pill.btn, 'execStatus', item.status)
    const nextBtnClass = `other-active-pill is-${item.status}${item.stall ? ' is-stalled' : ''}`
    if (pill.btn.className !== nextBtnClass) pill.btn.className = nextBtnClass
    const nextDotClass = `other-active-dot is-${item.status}`
    if (pill.dot.className !== nextDotClass) pill.dot.className = nextDotClass
    if (pill.titleEl.textContent !== item.title) pill.titleEl.textContent = item.title
    const nextStatusClass = `other-active-status is-${item.status}`
    if (pill.statusEl.className !== nextStatusClass) pill.statusEl.className = nextStatusClass
    const label = item.phase === 'reviewing' ? '独审中' : item.phase === 'checking' ? '检查中' : item.statusLabel
    if (pill.statusEl.textContent !== label) pill.statusEl.textContent = label
    const metaText = [item.recentLabel, item.stall?.label].filter(Boolean).join(' · ')
    if (pill.metaEl.textContent !== metaText) pill.metaEl.textContent = metaText
    const metaHidden = !metaText
    if (pill.metaEl.hidden !== metaHidden) pill.metaEl.hidden = metaHidden
    desiredPills.push(pill.btn)
  }

  for (const id of [...mount.otherActivePills.keys()]) {
    if (!activeIds.has(id)) mount.otherActivePills.delete(id)
  }
  if (!desiredPills.length) return false
  reconcileKeyedChildren(mount.otherActiveList, desiredPills)
  return true
}

function syncDeliveryQueueRow(
  ctx: SwarmViewContext,
  mount: ProgressMount,
  entry: DeliveryEntry,
  latestGroup: DispatchGroup | null,
  roster: readonly RosterMember[],
  relation: DeliveryRelationTag,
  isSelected: boolean,
  onSelect: () => void
): HTMLElement {
  const { slice, progress, delivery: record } = entry
  const tierClass = entry.lane === 'pending'
    ? 'progress-row-pending'
    : entry.lane === 'active'
      ? 'progress-row-active'
      : 'progress-row-passed'
  const { palette: stagePalette, label: stageLabel } = deliveryStage(ctx.snapshot, entry)
  const glyphPalette: BadgePalette = progress?.verifiedPass && entry.lane === 'passed'
    ? 'pass'
    : progress?.reportedOnly
      ? 'submitted'
      : stagePalette
  const ruler = deriveStageRulerModel(ctx.snapshot, entry)
  const cause = deriveRootCauseModel(ctx.snapshot, entry, undefined, ctx.snapshot.at ?? NaN)
  const rowStalled = cause.kind === 'stall'
  const effectiveStagePalette: BadgePalette = rowStalled && stagePalette === 'active' ? 'warn' : stagePalette
  const effectiveGlyphPalette: BadgePalette = rowStalled && glyphPalette === 'active' ? 'warn' : glyphPalette
  const toneClass = entry.lane === 'passed' || entry.lane === 'archived'
    ? (progress?.verifiedPass ? 'pass' : 'neutral')
    : effectiveStagePalette

  const badgeSpec: { label: string; palette: BadgePalette; tone?: SemanticTone } | null = record || entry.ended
    ? { label: stageLabel, palette: effectiveStagePalette }
    : entry.lane === 'pending'
      ? {
          label: slice && isSliceCircuitOpen(slice) ? circuitBadgeText(slice) : stageLabel,
          palette: effectiveStagePalette,
          tone: rowStalled ? 'warn' : entry.tone
        }
      : entry.lane === 'passed'
        ? entry.result === 'verified' || entry.result === 'reviewed'
          ? { label: entry.result === 'verified' ? '已验审' : stageLabel, palette: 'pass', tone: 'pass' }
          : slice && hasBlockingDeliveryGap(slice)
            ? { label: '交付条件未齐', palette: 'warn', tone: 'warn' }
            : entry.result === 'reported'
              ? { label: slice && (slice.tier !== null || slice.verify !== 'unknown') ? '执行者已回报（待确认交付）' : '执行者已回报', palette: 'submitted', tone: 'neutral' }
              : null
        : null

  const metaParts: string[] = []
  const tree = entry.worktreeLabel !== entry.title ? entry.worktreeLabel : null
  if (!record && tree) metaParts.push(tree)
  if (relation?.kind === 'sequential') {
    metaParts.push(`${relation.parentDone ? '接续' : '依赖'} ${clipPathLine(relation.parentTitle, 28)}`)
  } else if (relation?.kind === 'succession') {
    const alreadyInStage = !entry.task?.detail && entry.lane === 'active'
    if (!alreadyInStage) {
      const action = currentAttempt(record)?.followUpOf ? '续派实施' : relation.priorReason ? `接替${relation.priorReason}` : null
      metaParts.push([`第 ${relation.attemptNumber} 次尝试`, action].filter(Boolean).join(' · '))
    }
  }
  if (entry.lane === 'pending') {
    const pr = formatSlicePr({ pr: deliveryPr(record, slice) })
    if (pr) metaParts.push(pr)
    const hint = entry.task?.detail?.gateQuestion ||
      (entry.intervention ? clipPathLine(entry.intervention.detail, 64) : null) ||
      (slice?.blockingFindings[0] ? clipPathLine(slice.blockingFindings[0], 64) : null) ||
      (cause.kind === 'rework' ? `${cause.rejectedRoundLabel} · ${clipPathLine(cause.summary, 48)}` : null) ||
      (cause.kind === 'circuit' || cause.kind === 'verify-issue' ? clipPathLine(cause.summary, 64) : null) ||
      (slice ? formatPendingAuditHint(slice) : null)
    if (hint) metaParts.push(hint)
  } else if (record) {
    const pr = formatSlicePr({ pr: deliveryPr(record, slice) })
    if (pr) metaParts.push(pr)
    if (record.currentHead) metaParts.push(record.currentHead.slice(0, 8))
    if (cause.kind === 'stall' && entry.waitingSince === null) metaParts.push(cause.summary)
  } else if (entry.lane === 'active' && progress && slice) {
    const role = entry.guidance.owner === '终审成员' ? entry.participants.reviewer
      : entry.guidance.owner === 'PR 监听' ? entry.participants.watchPr : entry.participants.implementer
    const engine = role && formatEngineModel(role)
    const stageText = entry.task?.detail ? engine ? `${stageLabel} (${engine})` : stageLabel
      : formatActiveStageWithMeta(progress, latestGroup, ctx.snapshot)
    const prLabel = formatSlicePr(slice)
    const attempt = entry.task?.detail?.attempt
    const latest = attempt?.events[0]
    const microEvent = attempt ? (latest ? formatTaskDeliveryEvent(latest) : null) : formatActiveMicroEvent(progress, ctx.snapshot)
    const taskTitle = resolveActiveTaskTitle(progress, latestGroup, deliveryIndex(ctx.snapshot).taskList, roster, ctx.snapshot.slices)
    if (!entry.task?.detail && taskTitle && taskTitle !== entry.title) metaParts.push(taskTitle)
    if (stageText) metaParts.push(stageText)
    if (cause.kind === 'stall' && entry.waitingSince === null) metaParts.push(cause.summary)
    if (prLabel) metaParts.push(prLabel)
    if (microEvent) metaParts.push(microEvent)
  } else if (slice && progress) {
    if (entry.lane === 'passed') {
      if (slice.head) metaParts.push(slice.head)
      else if (!badgeSpec) metaParts.push(formatSliceStageSummary(slice, ctx.snapshot))
    } else {
      const statusText = slice.explore
        ? formatSliceStageSummary(slice, ctx.snapshot)
        : `已归档${slice.head ? ` ${slice.head}` : ''}`
      if (statusText) metaParts.push(statusText)
    }
    const prLabel = formatSlicePr(slice)
    if (prLabel) metaParts.push(prLabel)
  } else if (entry.task && !badgeSpec) {
    metaParts.push(resolveEffectiveTaskState(entry.task, deliveryIndex(ctx.snapshot).taskList, roster, ctx.snapshot.slices).label)
  }
  const review = deliveryReviewLabel(ctx.snapshot, entry)
  const timeText = formatProgressTime(entry.latestAt, entry.waitingSince)
  const contextParts: string[] = []
  if (record) {
    const owner = entry.participants.implementer ?? entry.participants.member
    const name = owner && displayHandle(owner)
    if (name && name !== tree && name !== entry.title) contextParts.push(name)
    if (tree) contextParts.push(tree)
    if (entry.task?.detail?.attempt?.worktreeRecycled) contextParts.push('工作树已回收')
    if (record.attempts.length) metaParts.push(`派工 ${record.attempts.length} · 独审 ${record.reviews.length}`)
  }
  if (timeText && (!record || !entry.ended)) metaParts.push(timeText)
  const contextText = contextParts.join(' · ')
  const metaText = metaParts.join(' · ')
  const titleClass = ctx.snapshot.deliveryCatalog || tree ? 'delivery-queue-title' : 'progress-row-label'
  const jumpKind = entry.jumpMember?.jump ?? null
  const jumpLabel = jumpKind === 'terminal'
    ? `定位 ${entry.worktreeLabel ?? entry.title} 终端`
    : jumpKind === 'workspace'
      ? `定位 ${entry.worktreeLabel ?? entry.title} 工作区`
      : ''

  const nextSig = JSON.stringify([
    tierClass,
    toneClass,
    isSelected,
    slice?.key ?? null,
    entry.task?.id ?? null,
    entry.unmapped?.post.id ?? null,
    entry.lane,
    entry.tone,
    entry.attention,
    rowStalled,
    relation?.kind ?? null,
    effectiveGlyphPalette,
    entry.title,
    titleClass,
    badgeSpec,
    ruler.currentStageIndex,
    ruler.stages.map((s) => [s.key, s.state]),
    metaText,
    contextText,
    jumpKind,
    entry.jumpMember?.key ?? null,
    jumpLabel,
    review
  ])

  let dom = mount.queueRows.get(entry.id)
  if (!dom) {
    const row = element('div', undefined, 'delivery-queue-row')
    const mainBtn = element('button', undefined, 'delivery-queue-main')
    mainBtn.type = 'button'
    mainBtn.dataset.action = 'select-progress-slice'
    const head = element('span', undefined, 'delivery-queue-head')
    const lead = element('span', undefined, 'delivery-queue-lead')
    const glyph = element('span', '', 'status-glyph')
    glyph.setAttribute('aria-hidden', 'true')
    const titleEl = element('strong', '', 'delivery-queue-title')
    lead.append(glyph, titleEl)
    head.append(lead)
    const microbar = element('span', undefined, 'queue-stage-microbar')
    microbar.setAttribute('aria-hidden', 'true')
    const stageSegs: HTMLElement[] = []
    for (let i = 0; i < 6; i += 1) {
      const seg = element('span', undefined, 'queue-stage-seg')
      stageSegs.push(seg)
      microbar.append(seg)
    }
    const metaLine = element('span', '', 'delivery-queue-meta muted')
    mainBtn.append(head, microbar)
    const right = element('div', undefined, 'progress-row-right')
    const jumpBtn = element('button', undefined, 'progress-row-jump-btn')
    jumpBtn.type = 'button'
    jumpBtn.dataset.action = 'progress-row-jump'
    const reviewBtn = element('button', '', 'delivery-review-shortcut')
    reviewBtn.type = 'button'
    reviewBtn.dataset.action = 'open-delivery-reviews'
    row.append(mainBtn)

    dom = {
      row,
      mainBtn,
      head,
      lead,
      glyph,
      titleEl,
      badgeEl: null,
      microbar,
      stageSegs,
      metaLine,
      footer: element('span', undefined, 'delivery-queue-footer'),
      context: element('span', '', 'muted'),
      right,
      jumpBtn,
      reviewBtn,
      openReview: () => {},
      jumpIconKind: null,
      jumpMemberKey: null,
      ctx: null,
      onSelect,
      sig: ''
    }
    const ref = dom
    mainBtn.addEventListener('click', () => ref.onSelect())
    reviewBtn.addEventListener('click', () => ref.openReview())
    jumpBtn.addEventListener('click', (event) => {
      event?.stopPropagation()
      if (ref.ctx && ref.jumpMemberKey) void focusWorkspace(ref.ctx, ref.jumpMemberKey, ref.jumpBtn)
    })
    mount.queueRows.set(entry.id, dom)
  }

  dom.ctx = ctx
  dom.onSelect = onSelect
  dom.openReview = () => {
    ctx.popover.close(false)
    selectDirectDelivery(ctx, buildDeliveryEntries(ctx.snapshot, buildProgressLedger(ctx.snapshot), 'all'), entry)
    ctx.renderActiveTab()
    const heading = ctx.progressMount?.focusCard?.reviewHeading
    heading?.focus({ preventScroll: true })
    heading?.scrollIntoView?.({ block: 'center' })
  }
  dom.jumpMemberKey = entry.jumpMember?.key ?? null

  if (dom.sig === nextSig) return dom.row
  dom.sig = nextSig

  const nextRowClass = `delivery-queue-row ${tierClass} is-${toneClass}${isSelected ? ' is-selected' : ''}`
  if (dom.row.className !== nextRowClass) dom.row.className = nextRowClass
  setProgressData(dom.row, 'sliceKey', slice?.key ?? null)
  setProgressData(dom.row, 'taskId', entry.task?.id ?? null)
  setProgressData(dom.row, 'postId', entry.unmapped?.post.id ?? null)
  setProgressData(dom.row, 'focusEntryId', entry.id)
  setProgressData(dom.row, 'progressTier', entry.lane)
  setProgressData(dom.row, 'tone', entry.tone)
  setProgressData(dom.row, 'attention', entry.attention)
  setProgressData(dom.row, 'stalled', rowStalled ? 'true' : null)
  setProgressData(dom.row, 'relationKind', relation?.kind ?? null)
  setProgressAttr(dom.mainBtn, 'aria-pressed', String(isSelected))

  const nextGlyphText = statusGlyphForPalette(effectiveGlyphPalette)
  const nextGlyphClass = `status-glyph is-${effectiveGlyphPalette}`
  if (dom.glyph.textContent !== nextGlyphText) dom.glyph.textContent = nextGlyphText
  if (dom.glyph.className !== nextGlyphClass) dom.glyph.className = nextGlyphClass
  if (dom.titleEl.textContent !== entry.title) dom.titleEl.textContent = entry.title
  if (dom.titleEl.className !== titleClass) dom.titleEl.className = titleClass

  if (badgeSpec) {
    if (!dom.badgeEl) {
      dom.badgeEl = renderStatusBadge(badgeSpec)
    } else if (
      dom.badgeEl.textContent !== badgeSpec.label ||
      dom.badgeEl.dataset.palette !== badgeSpec.palette ||
      dom.badgeEl.dataset.tone !== badgeSpec.tone
    ) {
      renderStatusBadge({ ...badgeSpec, target: dom.badgeEl })
    }
  }
  reconcileKeyedChildren(dom.head, !record && badgeSpec && dom.badgeEl ? [dom.lead, dom.badgeEl] : [dom.lead])

  ruler.stages.forEach((stage, idx) => {
    const seg = dom.stageSegs[idx]!
    const nextSegClass = `queue-stage-seg is-${stage.state}${idx === ruler.currentStageIndex ? ' is-current' : ''}`
    if (seg.className !== nextSegClass) seg.className = nextSegClass
    setProgressData(seg, 'stageKey', stage.key)
    setProgressData(seg, 'stageState', stage.state)
  })

  const lines = [dom.head, dom.microbar]
  if (metaText) {
    if (dom.metaLine.textContent !== metaText) dom.metaLine.textContent = metaText
    lines.push(dom.metaLine)
  }
  if (record && dom.badgeEl) {
    if (dom.context.textContent !== contextText) dom.context.textContent = contextText
    reconcileKeyedChildren(dom.footer, contextText ? [dom.context, dom.badgeEl] : [dom.badgeEl])
    lines.push(dom.footer)
  }
  reconcileKeyedChildren(dom.mainBtn, lines)

  const actions: HTMLElement[] = []
  if (review) {
    dom.reviewBtn.textContent = review.text
    dom.reviewBtn.className = `delivery-review-shortcut is-${review.tone}`
    dom.reviewBtn.setAttribute('aria-label', `查看 ${entry.title} 的独审 · ${review.text}`)
    actions.push(dom.reviewBtn)
  }
  if (jumpKind) {
    setProgressAttr(dom.jumpBtn, 'aria-label', jumpLabel)
    const nextTitle = jumpKind === 'terminal' ? '定位终端' : '定位工作区'
    if (dom.jumpBtn.title !== nextTitle) dom.jumpBtn.title = nextTitle
    if (dom.jumpIconKind !== jumpKind) {
      dom.jumpIconKind = jumpKind
      if (jumpKind === 'terminal') dom.jumpBtn.replaceChildren(element('span', '>_', 'mono'))
      else dom.jumpBtn.replaceChildren(iconSvg(WORKSPACE_TARGET_ICON, 13))
    }
    actions.push(dom.jumpBtn)
  }
  reconcileKeyedChildren(dom.right, actions)
  reconcileKeyedChildren(dom.row, actions.length ? [dom.mainBtn, dom.right] : [dom.mainBtn])

  return dom.row
}

function renderReadOnlyMainCard(ctx: SwarmViewContext, mainSlice: Slice): HTMLElement {
  const attachedMain = attachedMainMembers(ctx.snapshot)[0] ?? null

  const card = element('section', undefined, 'surface-card progress-card is-neutral progress-main-readonly')
  card.dataset.sliceKey = mainSlice.key

  const head = element('div', undefined, 'progress-card-head')
  const titleRow = element('div', undefined, 'progress-title-row')
  const roBadge = renderStatusBadge({ label: '只读协调', palette: 'neutral' })
  titleRow.append(
    element('span', '○', 'status-glyph is-neutral'),
    element('strong', mainSlice.label, 'progress-title'),
    roBadge
  )
  head.append(titleRow)
  if (mainSlice.head) {
    head.append(element('span', `HEAD ${mainSlice.head}`, 'progress-time mono muted'))
  }
  card.append(head)

  const summaryText = attachedMain
    ? `主控会话：${displayHandle(attachedMain)}（${formatRoleEngineChip(attachedMain)}），当前暂无活跃子工作树交付。`
    : '主控会话未附着；主工作树 main 仅用于只读协调与派发，当前暂无活跃子工作树。'
  card.append(element('p', summaryText, 'progress-summary'))

  return card
}

function focusQueueItem(host: HTMLElement, entryId: string, reveal = false) {
  if (typeof host.querySelectorAll !== 'function') return
  for (const el of Array.from(host.querySelectorAll<HTMLElement>('[data-focus-entry-id]'))) {
    if (el.dataset.focusEntryId !== entryId) continue
    const btn = el.querySelector<HTMLElement>('[data-action="select-progress-slice"], [data-action="expand-task-detail"]')
    if (btn && typeof btn.focus === 'function') {
      btn.focus({ preventScroll: reveal })
      if (reveal) el.scrollIntoView?.({ block: 'center' })
      return
    }
  }
}

export function targetWorktree(ctx: SwarmViewContext, key: string) {
  if (ctx.ui.tab !== 'progress') {
    ctx.inspectorSliceKey = key
    return
  }
  const entries = buildDeliveryEntries(ctx.snapshot, buildProgressLedger(ctx.snapshot), 'all')
  const selected = entries.all.find((item) => item.id === ctx.taskSelection.target && item.slice?.key === key)
  if (selected && ctx.taskSelection.choice === 'manual') return
  const entry = selected ?? entries.all.find((item) => item.slice?.key === key)
  if (!entry) return
  selectDirectDelivery(ctx, entries, entry)
}

function selectDirectDelivery(ctx: SwarmViewContext, entries: ReturnType<typeof buildDeliveryEntries>, entry: DeliveryEntry) {
  if (!matchesDeliveryFilter(entry, ctx.progressFilter, entries.retired)) ctx.progressFilter = 'all'
  if (entry.lane === 'archived') ctx.archivedProgressExpanded = true
  if (ctx.taskSelection.target !== entry.id) ctx.deliveryReviewId = null
  if (ctx.snapshot.deliveryCatalog) {
    const find = () => queryDeliveryEntries(entries, {
      query: ctx.deliveryQuery ?? '', filter: ctx.progressFilter, page: ctx.deliveryPage ?? 0, locateId: entry.id
    })
    let target = find()
    if (target.locate === 'filtered' && ctx.deliveryQuery) {
      ctx.deliveryQuery = ''
      target = find()
    }
    ctx.deliveryPage = target.page
    ctx.deliveryLocate = undefined
  }
  ctx.taskSelection = { scope: progressScope(ctx.snapshot), choice: 'manual', target: entry.id }
}

export function locateDelivery(ctx: SwarmViewContext, id: string, reviewId: string | null = null) {
  const all = buildDeliveryEntries(ctx.snapshot, buildProgressLedger(ctx.snapshot), 'all')
  const result = queryDeliveryEntries(all, {
    query: ctx.deliveryQuery ?? '', filter: ctx.progressFilter, page: ctx.deliveryPage ?? 0, locateId: id
  })
  if (result.locate === 'filtered') {
    ctx.deliveryLocate = { id, reviewId }
    ctx.renderActiveTab()
    return false
  }
  if (result.locate !== 'found') return false
  ctx.deliveryLocate = undefined
  ctx.deliveryPage = result.page
  ctx.deliveryReviewId = reviewId
  ctx.archivedProgressExpanded = true
  ctx.queueCollapsed = false
  ctx.taskSelection = { scope: progressScope(ctx.snapshot), choice: 'manual', target: id }
  ctx.renderActiveTab()
  if (reviewId) {
    const row = ctx.progressMount?.listHost
    const trigger = row && Array.from(row.querySelectorAll<HTMLElement>('.delivery-queue-row'))
      .find((item) => item.dataset.focusEntryId === id)?.querySelector<HTMLButtonElement>('.delivery-queue-main')
    ctx.inspectSliceEvidence(ctx.progressMount?.active?.slice?.key ?? null, trigger)
    const inspector = document.querySelector<HTMLElement>('#inspector')
    if (inspector) {
      const round = Array.from(inspector.querySelectorAll<HTMLElement>('[data-review-id]'))
        .find((item) => item.dataset.reviewId === reviewId)
      if (round) {
        const element = round.querySelector<HTMLElement>('button') ?? round
        if (element === round) round.tabIndex = -1
        element.focus({ preventScroll: true })
        round.scrollIntoView?.({ block: 'nearest' })
      }
    }
  } else if (ctx.progressMount) focusQueueItem(ctx.progressMount.listHost, id, true)
  return true
}

function captureMotionState(host: HTMLElement): ProgressMotionState {
  const empty: ProgressMotionState = { entryId: null, calloutSig: '', stages: new Map() }
  if (typeof host.querySelector !== 'function') return empty
  const card = host.querySelector<HTMLElement>('.focus-task-card')
  if (!card) return empty
  const entryId = card.dataset.focusEntryId ?? null
  const calloutSig = card.querySelector<HTMLElement>('.focus-callout')?.dataset.calloutSig ?? ''
  const stages = new Map<string, StageMotionSnapshot>()
  for (const rail of Array.from(card.querySelectorAll<HTMLElement>('.tree-rail[data-stage-id]'))) {
    const id = rail.dataset.stageId
    if (!id) continue
    const twigbox = rail.querySelector<HTMLElement>('.tree-twigbox')
    const open = rail.dataset.stageOpen === 'true'
    const twigs = new Map<string, string>()
    for (const twig of Array.from(rail.querySelectorAll<HTMLElement>('.tree-twig[data-twig-id]'))) {
      if (twig.dataset.twigId) twigs.set(twig.dataset.twigId, twig.dataset.twigSig ?? '')
    }
    stages.set(id, {
      sig: rail.dataset.stageSig ?? '',
      open,
      height: open && twigbox && !twigbox.hidden ? (twigbox.offsetHeight || twigbox.scrollHeight || 0) : 0,
      twigs
    })
  }
  return { entryId, calloutSig, stages }
}

function applyDeliveryTransitions(host: HTMLElement, prev: ProgressMotionState, next: ProgressMotionState) {
  if (!prev.entryId || prev.entryId !== next.entryId) return
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return
  }
  if (typeof host.querySelector !== 'function') return
  const card = host.querySelector<HTMLElement>('.focus-task-card')
  if (!card) return

  if (prev.calloutSig && next.calloutSig && prev.calloutSig !== next.calloutSig) {
    const callout = card.querySelector<HTMLElement>('.focus-callout')
    callout?.animate?.(
      [{ opacity: 0.58, transform: 'translateY(-2px)' }, { opacity: 1, transform: 'none' }],
      { duration: 180, easing: 'ease-out' }
    )
  }

  for (const rail of Array.from(card.querySelectorAll<HTMLElement>('.tree-rail[data-stage-id]'))) {
    const id = rail.dataset.stageId
    if (!id) continue
    const before = prev.stages.get(id)
    const after = next.stages.get(id)
    if (!after) continue
    const bar = rail.querySelector<HTMLElement>('.tree-rail-bar')
    const twigbox = rail.querySelector<HTMLElement>('.tree-twigbox')

    if (!before || before.sig !== after.sig) {
      bar?.animate?.(
        [{ opacity: 0.48, transform: 'translateY(-2px)' }, { opacity: 1, transform: 'none' }],
        { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
    }

    if (twigbox) {
      if (before && before.open !== after.open) {
        animateTwigboxToggle(twigbox, after.open, before.height)
      } else if (!before && after.open) {
        animateTwigboxToggle(twigbox, true, 0)
      } else if (before && before.open && after.open) {
        for (const twig of Array.from(rail.querySelectorAll<HTMLElement>('.tree-twig[data-twig-id]'))) {
          const tid = twig.dataset.twigId
          if (!tid) continue
          const prevTwigSig = before.twigs.get(tid)
          if (prevTwigSig !== twig.dataset.twigSig) {
            twig.animate?.(
              [{ opacity: 0.42, transform: 'translateY(-2px)' }, { opacity: 1, transform: 'none' }],
              { duration: 180, easing: 'ease-out' }
            )
          }
        }
      }
    }
  }
}

function renderWorktreesFold(
  ctx: SwarmViewContext,
  mount: ProgressMount,
  allEntries: readonly DeliveryEntry[]
) {
  const foldModel = deriveIdleWorktreesFold(ctx.snapshot, allEntries)
  const roster = normalizedRoster(ctx.snapshot)
  const activeCount = roster.filter((member) => isMemberWorking(ctx.snapshot, member)).length
  const completedCount = roster.filter((member) => !member.retired && member.state === 'done').length
  const { members: attachedMains, working, label } = mainActivity(ctx.snapshot)
  const mainLabel = attachedMains.length || label === '主控已结束'
    ? `main ${label}`
    : foldModel.mainWorktrees.length
      ? 'main 只读协调'
      : '主控会话未附着'

  const nextDotClass = `main-status-dot${working ? ' is-online' : ' is-unattached'}`
  if (mount.worktreesMainDot.className !== nextDotClass) mount.worktreesMainDot.className = nextDotClass
  if (mount.worktreesMainEl.textContent !== mainLabel) mount.worktreesMainEl.textContent = mainLabel

  const metaParts = [
    `${roster.length} 名成员`,
    `空闲工作树 ${foldModel.idleWorktrees.length}`,
    `执行中 ${activeCount}`,
    completedCount ? `已结束 ${completedCount}` : null,
    foldModel.retiredMemberCount > 0 ? `已退出 ${foldModel.retiredMemberCount}` : null,
    foldModel.externalAlerts.length > 0 ? `外部提醒 ${foldModel.externalAlerts.length}` : null
  ].filter((part): part is string => Boolean(part))
  const nextMeta = metaParts.join(' · ')
  if (mount.worktreesMetaEl.textContent !== nextMeta) mount.worktreesMetaEl.textContent = nextMeta

  const shouldOpen = ctx.worktreesFoldOpen ?? (!ctx.snapshot.deliveryCatalog && allEntries.length === 0)
  if (mount.worktreesFold.open !== shouldOpen) {
    mount.worktreesFold.dataset.syncing = 'true'
    if (!shouldOpen) handoffFocus(mount.worktreesBody, mount.worktreesFold.querySelector('summary'))
    mount.worktreesFold.open = shouldOpen
    delete mount.worktreesFold.dataset.syncing
  }
  if (shouldOpen) {
    renderMembersInto(ctx, mount.worktreesBody)
  }
}

function renderProgressList(ctx: SwarmViewContext, mount: ProgressMount) {
  const host = mount.listHost
  const ledger = buildProgressLedger(ctx.snapshot)
  const allDelivery = buildDeliveryEntries(ctx.snapshot, ledger, 'all')
  const legacyFiltered = filterDeliveryEntries(allDelivery, ctx.progressFilter)
  const query = ctx.snapshot.deliveryCatalog ? queryDeliveryEntries(allDelivery, {
    query: ctx.deliveryQuery ?? '', filter: ctx.progressFilter, page: ctx.deliveryPage ?? 0
  }) : null
  host.classList.toggle('is-delivery-catalog', Boolean(query))
  mount.root.classList.toggle('is-delivery-catalog', Boolean(query))
  reconcileKeyedChildren(mount.root, query ? [mount.worktreesFold, host] : [host, mount.worktreesFold])
  if (query) ctx.deliveryPage = query.page
  const filteredDelivery = query ? { ...legacyFiltered, primary: query.rows, archived: [] } : legacyFiltered
  const rerender = () => ctx.renderActiveTab()
  mount.onRerender = rerender
  const scope = progressScope(ctx.snapshot)
  const selectable = query ? query.matches :
    ctx.archivedProgressExpanded && ctx.progressFilter === 'all' ? allDelivery.all : legacyFiltered.primary
  const { selection, selected: focusEntry, collapsedTarget } = resolveDeliverySelection(ctx.taskSelection, scope, selectable)
  ctx.taskSelection = selection
  mount.entries = allDelivery.all
  mount.active = focusEntry ?? collapsedTarget
  renderWorktreesFold(ctx, mount, allDelivery.all)

  if (query) {
    if (mount.deliverySearch.value !== (ctx.deliveryQuery ?? '')) mount.deliverySearch.value = ctx.deliveryQuery ?? ''
    reconcileSelectOptions(mount.deliveryFilter, Object.entries(DELIVERY_FILTER_LABELS)
      .filter(([key]) => key !== 'active' || !allDelivery.retired)
      .map(([value, label]) => ({ value, label })), ctx.progressFilter)
    const { attempts, rounds } = query.matches.reduce((total, { delivery }) => ({
      attempts: total.attempts + (delivery?.attempts.length ?? 0), rounds: total.rounds + (delivery?.reviews.length ?? 0)
    }), { attempts: 0, rounds: 0 })
    const count = [
      `${query.total} 项交付`,
      attempts ? `${attempts} 次派工` : null,
      rounds ? `${rounds} 轮独审` : null,
      query.pages > 1 ? `第 ${query.page + 1} / ${query.pages} 页` : null
    ].filter(Boolean).join(' · ')
    if (mount.deliveryPageText.textContent !== count) mount.deliveryPageText.textContent = count
    mount.previousDeliveryPage.hidden = mount.nextDeliveryPage.hidden = query.pages === 1
    mount.previousDeliveryPage.disabled = query.page === 0
    mount.nextDeliveryPage.disabled = query.page + 1 >= query.pages
    mount.clearDeliveryFilter.hidden = !ctx.deliveryLocate
  }

  if (allDelivery.all.length === 0) {
    host.classList.remove('has-multi-layout')
    const desiredTop: HTMLElement[] = []
    if (syncExternalAlertButton(ctx, mount.emptyExtBtn)) {
      desiredTop.push(mount.emptyExtBar)
      if (syncExternalAlertsPanel(ctx, mount)) desiredTop.push(mount.extPanel)
    }
    const main = ledger.readOnlyMain
    const attachedMain = attachedMainMembers(ctx.snapshot)[0] ?? null
    const nextEmptySig = JSON.stringify([
      main ? [main.key, main.label, main.head] : null,
      attachedMain ? [attachedMain.key, attachedMain.engine, attachedMain.model, attachedMain.role] : null
    ])
    if (mount.emptySig !== nextEmptySig || mount.emptyHost.childNodes.length === 0) {
      mount.emptySig = nextEmptySig
      if (main) {
        replaceViewChildren(mount.emptyHost, renderReadOnlyMainCard(ctx, main))
      } else {
        const empty = element('div', undefined, 'surface-card board-empty-guide')
        empty.append(
          element('h3', '当前运行暂无交付线程', 'empty-guide-title'),
          element('p', '尚未发现子工作树或交付任务。可打开「工作树与成员」或「交接与审计」查看全局状态。', 'empty-guide-body')
        )
        replaceViewChildren(mount.emptyHost, empty)
      }
    }
    if (query) {
      reconcileKeyedChildren(mount.queueCol, [mount.deliveryControls, mount.emptyHost])
      desiredTop.push(mount.queueCol)
    } else {
      desiredTop.push(mount.emptyHost)
    }
    reconcileKeyedChildren(host, desiredTop)
    return
  }

  mount.emptySig = ''
  const isSingleOverall = allDelivery.all.length === 1 && ctx.progressFilter === 'all'
  const topChildren: HTMLElement[] = []
  if (isSingleOverall && (!query || ctx.snapshot.externalAlerts.length)) {
    syncSingleContextBar(ctx, mount, allDelivery.all[0]!)
    topChildren.push(mount.singleBar)
  } else if (!query || ctx.snapshot.externalAlerts.length) {
    syncProgressSummaryBar(ctx, mount, allDelivery.all, allDelivery.retired)
    topChildren.push(mount.summaryBar)
  }
  if (syncExternalAlertsPanel(ctx, mount)) topChildren.push(mount.extPanel)

  if (query ? query.total === 0 : filteredDelivery.primary.length === 0 && filteredDelivery.archived.length === 0) {
    host.classList.remove('has-multi-layout')
    const emptyLabels: Partial<Record<ProgressFilter, string>> = allDelivery.retired || ctx.snapshot.deliveryCatalog
      ? { ...CURRENT_FILTER_LABELS, ...RETIRED_FILTER_LABELS } : CURRENT_FILTER_LABELS
    const incomplete = ctx.snapshot.deliveryCatalog?.scope
    const nextText = incomplete && (!incomplete.known || incomplete.limited)
      ? '已读取范围内无匹配交付，来源覆盖不全。'
      : `当前筛选下暂无${emptyLabels[ctx.progressFilter] ?? ''}项。`
    if (mount.filterEmptyText.textContent !== nextText) mount.filterEmptyText.textContent = nextText
    if (query) {
      reconcileKeyedChildren(mount.queueCol, [mount.deliveryControls, mount.filterEmptyBox])
      topChildren.push(mount.queueCol)
    } else {
      topChildren.push(mount.filterEmptyBox)
    }
    reconcileKeyedChildren(host, topChildren)
    return
  }

  const dispatchGroups = buildDispatchGroups(ctx.snapshot)
  const roster = normalizedRoster(ctx.snapshot)
  const relationships = analyzeDeliveryRelationships(ctx.snapshot, allDelivery.all, dispatchGroups)
  const isMultiItem = Boolean(query) ||
    filteredDelivery.primary.length > 1 || (ctx.archivedProgressExpanded && filteredDelivery.archived.length > 0)
  const hasArchivedBlock = ctx.progressFilter === 'all' && filteredDelivery.archived.length > 0
  host.classList.toggle('has-multi-layout', isMultiItem)

  const selectEntry = (entry: DeliveryEntry, focusRow = true) => {
    ctx.popover.close(false)
    selectDirectDelivery(ctx, allDelivery, entry)
    rerender()
    if (focusRow && query && ctx.isDrawerViewport()) {
      const title = mount.focusCard?.titleEl
      if (title) title.tabIndex = -1
      title?.focus({ preventScroll: true })
      title?.scrollIntoView?.({ block: 'center' })
    } else if (focusRow) focusQueueItem(host, entry.id)
  }

  const usedRowIds = new Set<string>()
  const usedForkIds = new Set<string>()
  const makeQueueRow = (entry: DeliveryEntry, rel: DeliveryRelationTag) => {
    usedRowIds.add(entry.id)
    const latestGroup = entry.slice
      ? resolveSliceLatestGroup(entry.slice, dispatchGroups, deliveryIndex(ctx.snapshot).taskList, roster, ctx.snapshot.slices)
      : null
    return syncDeliveryQueueRow(ctx, mount, entry, latestGroup, roster, rel, mount.active === entry, () => selectEntry(entry))
  }

  const syncArchivedSection = () => {
    setProgressAttr(mount.archivedToggle, 'aria-expanded', String(ctx.archivedProgressExpanded))
    const nextCount = String(filteredDelivery.archived.length)
    if (mount.archivedCountEl.textContent !== nextCount) mount.archivedCountEl.textContent = nextCount
    const nextChevronClass = `chevron${ctx.archivedProgressExpanded ? ' is-open' : ''}`
    if (mount.archivedChevron.className !== nextChevronClass) mount.archivedChevron.className = nextChevronClass
    if (ctx.archivedProgressExpanded) {
      const archivedRowEls = filteredDelivery.archived.map((entry) =>
        makeQueueRow(entry, relationships.byEntryId.get(entry.id) ?? null)
      )
      reconcileKeyedChildren(mount.archivedStack, archivedRowEls)
      reconcileKeyedChildren(mount.archivedSection, [mount.archivedToggle, mount.archivedStack])
    } else {
      reconcileKeyedChildren(mount.archivedSection, [mount.archivedToggle])
    }
    return mount.archivedSection
  }

  const humanPending = query ? [] : allDelivery.all.filter((e) => e.attention === 'human')
  const exceptionPending = allDelivery.all.filter((e) => e.attention === 'exception')

  if (isMultiItem) {
    const queueColChildren: HTMLElement[] = query ? [mount.deliveryControls] : []
    if (ctx.progressFilter !== 'all' && ctx.progressFilter !== 'pending' && humanPending.length > 0) {
      const nextJumpText = `有 ${humanPending.length} 项等你决定 ›`
      if (mount.jumpPendingBtn.textContent !== nextJumpText) mount.jumpPendingBtn.textContent = nextJumpText
      mount.onJumpPending = () => {
        ctx.progressFilter = 'pending'
        selectEntry(humanPending[0]!, false)
      }
      queueColChildren.push(mount.jumpPendingBtn)
    } else {
      mount.onJumpPending = null
    }

    ctx.queueCollapsed ??= !query && ctx.surface === 'panel' && ctx.isDrawerViewport() && allDelivery.primary.length > 6
    if (ctx.queueCollapsed) handoffFocus(mount.queueBody, mount.collapseQueueBtn)
    const nextQueueWrapClass = `delivery-queue${ctx.queueCollapsed ? ' is-collapsed' : ''}`
    if (mount.queueWrap.className !== nextQueueWrapClass) mount.queueWrap.className = nextQueueWrapClass

    const activeIdx = mount.active ? selectable.findIndex((e) => e.id === mount.active?.id) : 0
    const nextCompactTitle = ctx.queueCollapsed
      ? `${mount.active?.title ?? '任务列表'}（${Math.max(1, activeIdx + 1)}/${selectable.length}）`
      : `任务队列 · ${selectable.length} 项`
    if (mount.compactTitle.textContent !== nextCompactTitle) mount.compactTitle.textContent = nextCompactTitle

    const compactInfoChildren: HTMLElement[] = [mount.compactTitle]
    const urgentTarget = humanPending[0] ?? exceptionPending[0] ?? null
    if (ctx.queueCollapsed && urgentTarget) {
      const urgentLabel = humanPending.length > 0 ? `等你决定 ${humanPending.length}` : `有异常 ${exceptionPending.length}`
      const urgentClass = `queue-urgent-pill is-${humanPending.length > 0 ? 'human' : 'exception'}`
      if (mount.urgentBtn.textContent !== urgentLabel) mount.urgentBtn.textContent = urgentLabel
      if (mount.urgentBtn.className !== urgentClass) mount.urgentBtn.className = urgentClass
      mount.onUrgent = () => {
        if (ctx.progressFilter !== 'all' && ctx.progressFilter !== urgentTarget.lane) ctx.progressFilter = 'all'
        selectEntry(urgentTarget, false)
      }
      compactInfoChildren.push(mount.urgentBtn)
    } else {
      mount.onUrgent = null
    }
    reconcileKeyedChildren(mount.compactInfo, compactInfoChildren)

    const compactControlChildren: HTMLElement[] = []
    if (ctx.queueCollapsed && selectable.length > 1) {
      mount.onPrev = () => {
        const nextIdx = (activeIdx - 1 + selectable.length) % selectable.length
        selectEntry(selectable[nextIdx]!, false)
      }
      mount.onNext = () => {
        const nextIdx = (activeIdx + 1) % selectable.length
        selectEntry(selectable[nextIdx]!, false)
      }
      compactControlChildren.push(mount.prevBtn, mount.nextBtn)
    } else {
      mount.onPrev = null
      mount.onNext = null
    }
    const nextCollapseLabel = ctx.queueCollapsed ? '展开队列' : '收起队列'
    if (mount.collapseQueueBtn.textContent !== nextCollapseLabel) mount.collapseQueueBtn.textContent = nextCollapseLabel
    setProgressAttr(mount.collapseQueueBtn, 'aria-expanded', String(!ctx.queueCollapsed))
    compactControlChildren.push(mount.collapseQueueBtn)
    reconcileKeyedChildren(mount.compactControls, compactControlChildren)

    if (mount.queueBody.hidden !== ctx.queueCollapsed) mount.queueBody.hidden = ctx.queueCollapsed

    const pendingItems = filteredDelivery.primary.filter((e) => e.lane === 'pending')
    const activeItems = filteredDelivery.primary.filter((e) => e.lane === 'active')
    const passedItems = filteredDelivery.primary.filter((e) => e.lane === 'passed')
    const archivedPrimaryItems = filteredDelivery.primary.filter((e) => e.lane === 'archived')

    const forkById = new Map<string, DeliveryParallelGroup>(relationships.parallelGroups.map((g) => [g.id, g]))

    const renderTierItems = (stack: HTMLElement, items: readonly DeliveryEntry[]) => {
      const renderedForks = new Set<string>()
      const desiredStackChildren: HTMLElement[] = []
      for (const entry of items) {
        const rel = relationships.byEntryId.get(entry.id) ?? null
        if (rel?.kind === 'parallel') {
          const group = forkById.get(rel.groupId)
          const siblingsInTier = group ? items.filter((item) => group.entryIds.includes(item.id)) : []
          if (group && siblingsInTier.length >= 2) {
            if (renderedForks.has(group.id)) continue
            renderedForks.add(group.id)
            usedForkIds.add(group.id)
            let forkDom = mount.forkGroups.get(group.id)
            if (!forkDom) {
              const wrap = element('div', undefined, 'queue-fork-group')
              wrap.dataset.forkGroupId = group.id
              const forkHead = element('div', undefined, 'queue-fork-head muted')
              const labelEl = element('span', '', 'queue-fork-label')
              forkHead.append(treeIcon('branch', 13, 'queue-fork-icon'), labelEl)
              const list = element('div', undefined, 'queue-fork-branches')
              wrap.append(forkHead, list)
              forkDom = { wrap, labelEl, list, branches: new Map() }
              mount.forkGroups.set(group.id, forkDom)
            }
            const nextForkLabel = `${group.parentTitle} · ${siblingsInTier.length} 项并行`
            if (forkDom.labelEl.textContent !== nextForkLabel) forkDom.labelEl.textContent = nextForkLabel
            const activeSibIds = new Set<string>()
            const desiredBranches: HTMLElement[] = []
            for (const sib of siblingsInTier) {
              activeSibIds.add(sib.id)
              let branch = forkDom.branches.get(sib.id)
              if (!branch) {
                branch = element('div', undefined, 'queue-fork-branch')
                forkDom.branches.set(sib.id, branch)
              }
              const rowEl = makeQueueRow(sib, rel)
              reconcileKeyedChildren(branch, [rowEl])
              desiredBranches.push(branch)
            }
            for (const id of [...forkDom.branches.keys()]) {
              if (!activeSibIds.has(id)) forkDom.branches.delete(id)
            }
            reconcileKeyedChildren(forkDom.list, desiredBranches)
            desiredStackChildren.push(forkDom.wrap)
            continue
          }
        }
        desiredStackChildren.push(makeQueueRow(entry, rel))
      }
      reconcileKeyedChildren(stack, desiredStackChildren)
    }

    const queueBodyChildren: HTMLElement[] = []
    const syncTier = (tier: ProgressTier, title: string, items: readonly DeliveryEntry[]) => {
      if (!items.length) return
      const tierDom = mount.tiers[tier]
      if (tierDom.titleEl.textContent !== title) tierDom.titleEl.textContent = title
      renderTierItems(tierDom.stack, items)
      queueBodyChildren.push(tierDom.section)
    }

    if (query) {
      renderTierItems(mount.archivedStack, query.rows)
      queueBodyChildren.push(mount.archivedStack)
    } else {
      syncTier('pending', '待处理', pendingItems)
      syncTier('active', '进行中', activeItems)
      syncTier('passed', '已通过 / 执行者已回报', passedItems)
      syncTier('archived', '已归档 / 历史', archivedPrimaryItems)
      if (hasArchivedBlock) queueBodyChildren.push(syncArchivedSection())
    }
    reconcileKeyedChildren(mount.queueBody, queueBodyChildren)

    queueColChildren.push(mount.queueWrap)
    reconcileKeyedChildren(mount.queueCol, queueColChildren)
    topChildren.push(mount.queueCol)
  }

  const detailChildren: HTMLElement[] = []
  const hasOtherActive = syncOtherActiveStrip(ctx, mount, mount.active, allDelivery.all, (target) => selectEntry(target, false))
  const deferOtherActive = Boolean(hasOtherActive && focusEntry && isMultiItem && ctx.isDrawerViewport() && ctx.queueCollapsed)
  if (hasOtherActive && !deferOtherActive) detailChildren.push(mount.otherActiveStrip)

  if (focusEntry) {
    const nextSectionClass = `progress-tier progress-tier-${focusEntry.lane} is-focus-section`
    if (mount.focusSection.className !== nextSectionClass) mount.focusSection.className = nextSectionClass
    setProgressData(mount.focusSection, 'tier', focusEntry.lane)
    mount.focusCard = syncFocusDeliveryCard(mount.focusCard, ctx, focusEntry, {
      isMultiItem,
      isSelected: false,
      formatTime: formatProgressTime,
      renderCausalChain,
      interventionActionLabel,
      openIntervention: openInterventionInBoard,
      onCollapse: isMultiItem
        ? () => {
            if (query && ctx.isDrawerViewport()) {
              selectDirectDelivery(ctx, allDelivery, focusEntry)
              ctx.queueCollapsed = false
              rerender()
              focusQueueItem(host, focusEntry.id, true)
              return
            }
            ctx.taskSelection = { scope, choice: 'closed', target: focusEntry.id }
            rerender()
            focusQueueItem(host, focusEntry.id)
          }
        : undefined,
      onRerender: rerender,
      onRegisterRulerLens: (lens) => {
        mount.rulerLens = lens
      },
      onStageToggle: (stageId, open, twigbox) => {
        animateTwigboxToggle(twigbox, open)
        const tracked = mount.motion.stages.get(stageId)
        if (tracked) {
          tracked.open = open
          tracked.height = open ? (twigbox.scrollHeight || twigbox.offsetHeight || 0) : 0
        }
      }
    })
    reconcileKeyedChildren(mount.focusSection, [mount.focusCard.card])
    detailChildren.push(mount.focusSection)
    if (deferOtherActive) detailChildren.push(mount.otherActiveStrip)
  } else if (collapsedTarget) {
    setProgressData(mount.collapsedBar, 'focusEntryId', collapsedTarget.id)
    const nextText = `已收起任务详情 · ${collapsedTarget.title}`
    if (mount.collapsedText.textContent !== nextText) mount.collapsedText.textContent = nextText
    mount.onExpandCollapsed = () => {
      ctx.taskSelection = { scope, choice: 'manual', target: collapsedTarget.id }
      rerender()
    }
    detailChildren.push(mount.collapsedBar)
  }

  for (const id of [...mount.queueRows.keys()]) {
    if (!usedRowIds.has(id)) mount.queueRows.delete(id)
  }
  for (const id of [...mount.forkGroups.keys()]) {
    if (!usedForkIds.has(id)) mount.forkGroups.delete(id)
  }

  if (isMultiItem) {
    reconcileKeyedChildren(mount.detailCol, detailChildren)
    topChildren.push(mount.detailCol)
  } else {
    topChildren.push(...detailChildren)
    if (hasArchivedBlock) topChildren.push(syncArchivedSection())
  }

  reconcileKeyedChildren(host, topChildren)
}

function createTierDom(tier: ProgressTier): TierDom {
  const section = element('section', undefined, `progress-tier progress-tier-${tier}`)
  section.dataset.tier = tier
  const head = element('div', undefined, 'progress-tier-head')
  const titleEl = element('h2', '', 'progress-tier-title')
  head.append(titleEl)
  const stack = element('div', undefined, 'progress-card-stack delivery-queue-stack')
  section.append(head, stack)
  return { section, titleEl, stack }
}

function createProgressMount(ctx: SwarmViewContext): ProgressMount {
  const root = element('div', undefined, 'progress-view')
  const listHost = element('div', undefined, 'progress-ledger')
  const worktreesFold = element('details', undefined, 'surface-card worktrees-fold')
  worktreesFold.id = 'overview-worktrees-fold'
  const worktreesSummary = element('summary', undefined, 'worktrees-fold-summary')
  const worktreesBody = element('div', undefined, 'worktrees-fold-body')

  const summaryLeft = element('span', undefined, 'worktrees-fold-title-group')
  const worktreesMainDot = element('span', undefined, 'main-status-dot is-unattached')
  worktreesMainDot.setAttribute('aria-hidden', 'true')
  const worktreesTitleEl = element('strong', '工作树与成员', 'worktrees-fold-title')
  const worktreesMainEl = element('span', 'main 只读协调', 'worktrees-fold-main muted')
  summaryLeft.append(worktreesMainDot, worktreesTitleEl, worktreesMainEl)

  const summaryRight = element('span', undefined, 'worktrees-fold-right')
  const worktreesMetaEl = element('span', '', 'worktrees-fold-meta muted')
  const worktreesChevron = element('span', undefined, 'worktrees-fold-chevron')
  worktreesChevron.append(iconSvg('M4.5 6.5 L8 10 L11.5 6.5', 13))
  summaryRight.append(worktreesMetaEl, worktreesChevron)
  worktreesSummary.append(summaryLeft, summaryRight)

  worktreesFold.append(worktreesSummary, worktreesBody)
  worktreesSummary.addEventListener('click', (event) => {
    if (!worktreesFold.open || !ctx.snapshot.deliveryCatalog) return
    const trigger = document.querySelector<HTMLButtonElement>('#worktrees-toggle')
    if (!trigger) return
    event.preventDefault()
    trigger.focus({ preventScroll: true })
    ctx.worktreesFoldOpen = false
    ctx.renderActiveTab()
  })
  worktreesFold.addEventListener('toggle', () => {
    if (worktreesFold.dataset.syncing === 'true') return
    ctx.worktreesFoldOpen = worktreesFold.open
    if (ctx.snapshot.deliveryCatalog) ctx.syncSourceNotice()
    if (worktreesFold.open) renderMembersInto(ctx, worktreesBody)
  })
  root.append(listHost, worktreesFold)

  let mountRef: ProgressMount
  const triggerRerender = () => mountRef.onRerender()

  const singleBar = element('div', undefined, 'progress-summary-bar is-single')
  const singleTextEl = element('span', '', 'progress-single-context muted')
  const singleIndicators = element('div', undefined, 'progress-baseline-indicators')
  const singleMain = createMainIndicatorDom()
  const singleExtBtn = createExternalAlertButton(ctx, triggerRerender)
  singleIndicators.append(singleMain.el)
  singleBar.append(singleTextEl, singleIndicators)

  const summaryBar = element('div', undefined, 'progress-summary-bar')
  const filterGroup = element('div', undefined, 'progress-filter-group')
  filterGroup.setAttribute('role', 'group')
  const summaryIndicators = element('div', undefined, 'progress-baseline-indicators')
  const summaryMain = createMainIndicatorDom()
  const summaryExtBtn = createExternalAlertButton(ctx, triggerRerender)
  summaryIndicators.append(summaryMain.el)
  summaryBar.append(filterGroup, summaryIndicators)

  const emptyExtBar = element('div', undefined, 'progress-empty-external-bar')
  const emptyExtBtn = createExternalAlertButton(ctx, triggerRerender)
  emptyExtBar.append(emptyExtBtn)

  const extPanel = element('section', undefined, 'progress-external-panel')
  extPanel.setAttribute('aria-label', '外部工作树提醒')
  const extPanelHead = element('div', undefined, 'progress-external-panel-head')
  const extPanelTitle = element('strong', '', 'progress-external-panel-title')
  const extCloseBtn = element('button', '收起', 'link-btn')
  extCloseBtn.type = 'button'
  extCloseBtn.dataset.action = 'close-external-alerts'
  extCloseBtn.addEventListener('click', () => {
    ctx.externalAlertsExpanded = false
    triggerRerender()
  })
  extPanelHead.append(extPanelTitle, extCloseBtn)
  const extPanelList = element('ul', undefined, 'progress-external-list')
  extPanel.append(extPanelHead, extPanelList)

  const emptyHost = element('div', undefined, 'progress-empty-host')
  const deliveryControls = element('div', undefined, 'progress-filter-group delivery-search-controls')
  const deliverySearch = element('input') as HTMLInputElement
  deliverySearch.type = 'search'
  deliverySearch.setAttribute('aria-label', '搜索交付')
  deliverySearch.placeholder = '搜任务、提交、独审'
  deliverySearch.maxLength = 144
  deliverySearch.addEventListener('input', () => {
    ctx.deliveryQuery = deliverySearch.value
    ctx.deliveryPage = 0
    ctx.deliveryLocate = undefined
    triggerRerender()
  })
  const deliveryFilter = element('select')
  deliveryFilter.setAttribute('aria-label', '筛选交付')
  deliveryFilter.addEventListener('change', () => {
    ctx.progressFilter = deliveryFilter.value as ProgressFilter
    ctx.deliveryPage = 0
    ctx.deliveryLocate = undefined
    triggerRerender()
  })
  const deliveryPageText = element('span', '', 'muted')
  deliveryPageText.setAttribute('role', 'status')
  const previousDeliveryPage = element('button', '上一页', 'link-btn')
  const nextDeliveryPage = element('button', '下一页', 'link-btn')
  for (const [button, delta] of [[previousDeliveryPage, -1], [nextDeliveryPage, 1]] as const) {
    button.type = 'button'
    button.addEventListener('click', () => {
      const model = queryDeliveryEntries(buildDeliveryEntries(ctx.snapshot, buildProgressLedger(ctx.snapshot), 'all'),
        { query: ctx.deliveryQuery ?? '', filter: ctx.progressFilter, page: ctx.deliveryPage ?? 0 })
      ctx.deliveryPage = model.page + delta
      ctx.archivedProgressExpanded = true
      ctx.queueCollapsed = false
      triggerRerender()
    })
  }
  const clearDeliveryFilter = element('button', '清除冲突筛选并定位', 'link-btn')
  clearDeliveryFilter.type = 'button'
  clearDeliveryFilter.addEventListener('click', () => {
    const target = ctx.deliveryLocate
    if (!target) return
    ctx.progressFilter = 'all'
    ctx.deliveryQuery = ''
    locateDelivery(ctx, target.id, target.reviewId)
  })
  deliveryControls.append(deliverySearch, deliveryFilter, deliveryPageText, previousDeliveryPage, nextDeliveryPage, clearDeliveryFilter)

  const filterEmptyBox = element('div', undefined, 'progress-filter-empty muted')
  const filterEmptyText = element('span', '')
  const filterResetBtn = element('button', '查看全部', 'link-btn')
  filterResetBtn.type = 'button'
  filterResetBtn.dataset.action = 'reset-progress-filter'
  filterResetBtn.addEventListener('click', () => {
    ctx.progressFilter = 'all'
    ctx.deliveryQuery = ''
    ctx.deliveryPage = 0
    ctx.deliveryLocate = undefined
    triggerRerender()
  })
  filterEmptyBox.append(filterEmptyText, filterResetBtn)

  const otherActiveStrip = element('section', undefined, 'other-active-strip')
  otherActiveStrip.setAttribute('aria-label', '同运行正在执行的任务')
  const otherActiveHead = element('div', undefined, 'other-active-head')
  const otherActiveHeading = element('span', '同运行正在执行', 'other-active-heading')
  const otherActiveViewing = element('span', '', 'other-active-viewing muted')
  const otherActiveToggleBtn = element('button', '', 'link-btn other-active-toggle')
  otherActiveToggleBtn.type = 'button'
  otherActiveToggleBtn.dataset.action = 'toggle-other-active'
  otherActiveToggleBtn.hidden = true
  otherActiveToggleBtn.addEventListener('click', () => {
    mountRef.otherActiveExpanded = !mountRef.otherActiveExpanded
    triggerRerender()
  })
  otherActiveHead.append(otherActiveHeading, otherActiveViewing, otherActiveToggleBtn)
  const otherActiveList = element('div', undefined, 'other-active-list')
  otherActiveStrip.append(otherActiveHead, otherActiveList)

  const queueCol = element('div', undefined, 'progress-queue-column')
  const jumpPendingBtn = element('button', '', 'link-btn queue-pending-alert')
  jumpPendingBtn.type = 'button'
  jumpPendingBtn.dataset.action = 'jump-pending-filter'
  jumpPendingBtn.addEventListener('click', () => mountRef.onJumpPending?.())

  const queueWrap = element('div', undefined, 'delivery-queue')
  queueWrap.setAttribute('aria-label', '任务列表')
  const compactBar = element('div', undefined, 'delivery-queue-compact-bar')
  const compactInfo = element('div', undefined, 'delivery-queue-compact-info')
  const compactTitle = element('span', '', 'delivery-queue-compact-title')
  const urgentBtn = element('button', '', 'queue-urgent-pill')
  urgentBtn.type = 'button'
  urgentBtn.dataset.action = 'queue-jump-urgent'
  urgentBtn.addEventListener('click', () => mountRef.onUrgent?.())
  compactInfo.append(compactTitle)

  const compactControls = element('div', undefined, 'delivery-queue-compact-controls')
  const prevBtn = element('button', '‹', 'queue-nav-btn')
  prevBtn.type = 'button'
  prevBtn.dataset.action = 'queue-prev'
  prevBtn.setAttribute('aria-label', '上一项任务')
  prevBtn.title = '上一项任务'
  prevBtn.addEventListener('click', () => mountRef.onPrev?.())

  const nextBtn = element('button', '›', 'queue-nav-btn')
  nextBtn.type = 'button'
  nextBtn.dataset.action = 'queue-next'
  nextBtn.setAttribute('aria-label', '下一项任务')
  nextBtn.title = '下一项任务'
  nextBtn.addEventListener('click', () => mountRef.onNext?.())

  const collapseQueueBtn = element('button', '收起队列', 'link-btn queue-collapse-toggle')
  collapseQueueBtn.type = 'button'
  collapseQueueBtn.dataset.action = 'toggle-queue-collapse'
  collapseQueueBtn.addEventListener('click', () => {
    ctx.queueCollapsed = !ctx.queueCollapsed
    triggerRerender()
  })
  compactControls.append(collapseQueueBtn)
  compactBar.append(compactInfo, compactControls)
  const queueBody = element('div', undefined, 'delivery-queue-body')
  queueWrap.append(compactBar, queueBody)

  const tiers: Record<ProgressTier, TierDom> = {
    pending: createTierDom('pending'),
    active: createTierDom('active'),
    passed: createTierDom('passed'),
    archived: createTierDom('archived')
  }

  const archivedSection = element('section', undefined, 'progress-tier progress-tier-archived')
  archivedSection.dataset.tier = 'archived'
  const archivedToggle = element('button', undefined, 'retired-toggle progress-archived-toggle')
  archivedToggle.type = 'button'
  archivedToggle.dataset.action = 'toggle-archived-progress'
  const archivedLabel = element('span', undefined, 'retired-label')
  const archivedCountEl = element('span', '0', 'muted')
  archivedLabel.append(element('span', '已归档 / 历史'), archivedCountEl)
  const archivedChevron = element('span', undefined, 'chevron')
  archivedChevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
  archivedToggle.append(archivedLabel, archivedChevron)
  archivedToggle.addEventListener('click', () => {
    ctx.archivedProgressExpanded = !ctx.archivedProgressExpanded
    triggerRerender()
  })
  const archivedStack = element('div', undefined, 'progress-card-stack progress-archived-list')
  archivedSection.append(archivedToggle)

  const detailCol = element('div', undefined, 'progress-detail-column')
  const focusSection = element('section', undefined, 'progress-tier is-focus-section')
  const collapsedBar = element('div', undefined, 'surface-card focus-collapsed-bar')
  const collapsedText = element('span', '', 'focus-collapsed-text muted')
  const collapsedExpandBtn = element('button', '展开详情', 'link-btn')
  collapsedExpandBtn.type = 'button'
  collapsedExpandBtn.dataset.action = 'expand-task-detail'
  collapsedExpandBtn.addEventListener('click', () => mountRef.onExpandCollapsed?.())
  collapsedBar.append(collapsedText, collapsedExpandBtn)

  mountRef = {
    root,
    listHost,
    worktreesFold,
    worktreesSummary,
    worktreesBody,
    worktreesMainDot,
    worktreesMainEl,
    worktreesMetaEl,
    rulerLens: null,
    entries: [],
    active: undefined,
    motion: { entryId: null, calloutSig: '', stages: new Map() },
    singleBar,
    singleTextEl,
    singleIndicators,
    singleMain,
    singleExtBtn,
    summaryBar,
    filterGroup,
    filterPills: new Map(),
    summaryIndicators,
    summaryMain,
    summaryExtBtn,
    emptyExtBar,
    emptyExtBtn,
    extPanel,
    extPanelTitle,
    extPanelList,
    extPanelSig: '',
    emptyHost,
    emptySig: '',
    filterEmptyBox,
    filterEmptyText,
    filterResetBtn,
    deliveryControls,
    deliverySearch,
    deliveryFilter,
    deliveryPageText,
    previousDeliveryPage,
    nextDeliveryPage,
    clearDeliveryFilter,
    otherActiveStrip,
    otherActiveViewing,
    otherActiveHeading,
    otherActiveToggleBtn,
    otherActiveExpanded: false,
    otherActiveList,
    otherActivePills: new Map(),
    queueCol,
    jumpPendingBtn,
    onJumpPending: null,
    queueWrap,
    compactBar,
    compactInfo,
    compactTitle,
    urgentBtn,
    onUrgent: null,
    compactControls,
    prevBtn,
    nextBtn,
    onPrev: null,
    onNext: null,
    collapseQueueBtn,
    queueBody,
    tiers,
    queueRows: new Map(),
    forkGroups: new Map(),
    archivedSection,
    archivedToggle,
    archivedCountEl,
    archivedChevron,
    archivedStack,
    detailCol,
    focusSection,
    focusCard: null,
    collapsedBar,
    collapsedText,
    collapsedExpandBtn,
    onExpandCollapsed: null,
    onRerender: () => ctx.renderActiveTab(),
    cleanup() {
      this.focusCard?.cleanup()
      this.focusCard = null
      this.rulerLens = null
    }
  }
  return mountRef
}

export function renderProgress(ctx: SwarmViewContext) {
  if (!ctx.progressMount || !ctx.contentEl.contains(ctx.progressMount.root)) {
    ctx.progressMount?.cleanup()
    ctx.progressMount = createProgressMount(ctx)
    replaceViewChildren(ctx.contentEl, ctx.progressMount.root)
  }
  const { listHost } = ctx.progressMount
  const prevMotion = captureMotionState(listHost)
  const focused = document.activeElement && listHost.contains(document.activeElement) ? document.activeElement as HTMLElement : null
  const entryId = focused?.closest?.<HTMLElement>('[data-focus-entry-id]')?.dataset.focusEntryId
  const { action, progressFilter, postId, stageId, stageKey, role, reviewRound } = focused?.dataset ?? {}
  const scope = ctx.taskSelection.scope
  const scrollHost = listHost.closest?.('.canvas-inner') ?? document.scrollingElement
  const scrollTop = scrollHost?.scrollTop
  renderProgressList(ctx, ctx.progressMount)
  const nextMotion = captureMotionState(listHost)
  applyDeliveryTransitions(listHost, prevMotion, nextMotion)
  ctx.progressMount.motion = nextMotion
  if (scope !== ctx.taskSelection.scope) return
  if (scrollHost && scrollTop !== undefined && scrollHost.scrollTop !== scrollTop) scrollHost.scrollTop = scrollTop
  if (focused && !focused.isConnected && (action || progressFilter || stageKey || role)) {
    const replacement = Array.from(listHost.querySelectorAll<HTMLButtonElement>('button')).find((control) =>
      control.dataset.action === action &&
      control.dataset.progressFilter === progressFilter &&
      control.dataset.postId === postId &&
      control.dataset.stageId === stageId &&
      control.dataset.stageKey === stageKey &&
      control.dataset.role === role &&
      control.dataset.reviewRound === reviewRound &&
      control.closest?.<HTMLElement>('[data-focus-entry-id]')?.dataset.focusEntryId === entryId)
    replacement?.focus({ preventScroll: true })
  }
}
