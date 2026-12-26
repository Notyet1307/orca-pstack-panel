import { element } from '../frame.ts'
import { attachedMainMembers, displayHandle, normalizedRoster } from '../graph-state.ts'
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
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  statusGlyphForPalette,
  statusGlyphForTone,
  verificationCheckViews,
  visibleSlices
} from './format.ts'
import type { BadgePalette, DispatchGroup, OpenIntervention, SemanticTone } from './format.ts'
import type { SlidingLensHandle } from './glass.ts'
import { deriveIdleWorktreesFold, deriveRootCauseModel, deriveStageRulerModel } from './lg-fusion-model.ts'
import { renderMembersInto } from './members.ts'
import {
  analyzeDeliveryRelationships,
  animateTwigboxToggle,
  buildDeliveryEntries,
  DELIVERY_RESULT_LABELS,
  deliveryStage,
  filterDeliveryEntries,
  isRetiredDeliveryRun,
  matchesDeliveryFilter,
  progressScope,
  renderFocusDeliveryCard,
  resolveDeliverySelection,
  treeIcon
} from './task-detail.ts'
import type { DeliveryEntry, DeliveryParallelGroup, DeliveryRelationTag } from './task-detail.ts'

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

export type ProgressMount = {
  root: HTMLElement
  listHost: HTMLElement
  worktreesFold: HTMLDetailsElement
  worktreesSummary: HTMLElement
  worktreesBody: HTMLElement
  rulerLens: SlidingLensHandle | null
  entries: readonly DeliveryEntry[]
  active: DeliveryEntry | undefined
  motion: ProgressMotionState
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
    if (snapshot.tasks.some((candidate) => candidate.id === post.taskId)) return false
  }
  return post.sliceKey === slice.key || (post.member !== null && memberKeys.has(post.member)) ||
    (post.recipient !== null && memberKeys.has(post.recipient))
}

function tasksForSlice(snapshot: Snapshot, slice: Slice, memberKeys: ReadonlySet<string>) {
  return snapshot.tasks.filter((task) => task.detail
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
    const badge = resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices)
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

  const posts = newestBoard(snapshot)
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

function stageWaitingSince(slice: Slice, events: Snapshot['timeline'], snapshot?: Snapshot): number | null {
  if (isDirtyWorktreeInProgress(slice, snapshot)) return null
  if (slice.crossReview === 'pending' && resolveSliceReviewJudgment(slice).kind === 'in-progress') {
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
  const judgment = resolveSliceReviewJudgment(slice)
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
    const matchedTask = task ?? ctx.snapshot.tasks.find((t) => t.id === post.taskId) ?? null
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
  snapshot?: Snapshot
): string {
  if (slice.mergeRestriction || slice.ci?.status === 'unconfirmed') return nextStepSuggestion(slice, snapshot)
  if (isReadOnlyMainSlice(slice)) {
    return '主工作树仅用于只读协调与派发，不在 main 上直接提交或验审。'
  }
  const judgment = resolveSliceReviewJudgment(slice)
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

export function buildProgressLedger(snapshot: Snapshot): ProgressLedger {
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
    const judgment = resolveSliceReviewJudgment(slice)
    const intervention = interventions.find((item) => item.slice?.key === slice.key)
    const candidate = slicePending.get(slice.key)
    const members = roster.filter((m) => m.slice === slice.key)
    const nonMainKeys = new Set(members.filter((m) => m.role !== 'main').map((m) => m.key))
    const tasks = tasksForSlice(snapshot, slice, nonMainKeys)
    const taskKinds = tasks.map((t) => resolveEffectiveTaskState(t, snapshot.tasks, roster, snapshot.slices).kind)
    const hasActiveMember = members.some((m) => !m.retired && (m.state === 'working' || m.state === 'waiting'))
    const hasActiveTask = taskKinds.some((k) => k === 'active' || k === 'waiting' || k === 'pending')
    const hasReportedTask = tasks.length > 0 && taskKinds.some((k) => k === 'reported')
    const allTasksReported = tasks.length > 0 && taskKinds.every((k) => k === 'reported' || k === 'superseded' || k === 'cancelled')
    const allMembersRetired = members.length > 0 && members.every((m) => m.retired)
    const hasWorkerDonePost = snapshot.board.some((p) =>
      isSuccessfulWorkReport(p) && inboxBelongsToSlice(snapshot, slice, p, tasks, nonMainKeys)
    )
    const hasReportedEvidence = hasReportedTask || hasWorkerDonePost
    const chain = buildCausalChain(snapshot, slice, roster)
    const sliceEvents = snapshot.timeline.filter((ev) => ev.slice === slice.key)
    const hasPr = Boolean(formatSlicePr(slice)) || sliceEvents.some((ev) => ev.kind === 'pr')
    const hasCiReady = slice.head !== null && sliceEvents.some((ev) => ev.kind === 'ci-ready' && ev.head === slice.head)

    const blocked = taskKinds.includes('blocked') || members.some((member) => !member.retired && member.state === 'blocked')
    const needsIntervention = Boolean(candidate || intervention || blocked)
    const verifiedPass = isSliceVerifiedPass(slice)
    const ongoing = judgment.kind === 'in-progress' || slice.verify === 'pending' || slice.ci?.status === 'waiting' ||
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

  return {
    pending, active,
    passed,
    archived,
    readOnlyMain,
    totalCount: pending.length + active.length + passed.length + archived.length
  }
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
      const post = entry.post
      const postActions = element('div', undefined, 'causal-actions')
      const detailBtn = element('button', '查看完整交接', 'link-btn causal-link')
      detailBtn.type = 'button'
      detailBtn.addEventListener('click', () => void ctx.openPostDetail(post, null, detailBtn))
      const boardBtn = element('button', '转到交接记录', 'link-btn causal-link')
      boardBtn.type = 'button'
      boardBtn.addEventListener('click', () => {
        ctx.boardHandoffMode = 'all'
        ctx.boardQuery = ''
        ctx.boardKindFilter = 'all'
        ctx.boardTaskFilter = post.taskId
          ? { ids: [post.taskId], label: ctx.snapshot.tasks.find((t) => t.id === post.taskId)?.title ?? item.slice.label }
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

function renderMainIndicator(ctx: SwarmViewContext): HTMLElement {
  const attachedMains = attachedMainMembers(ctx.snapshot)
  const mainAttached = attachedMains.length > 0
  const botManaged = ctx.snapshot.slices.some((slice) => !slice.main && slice.botManaged) ||
    visibleSlices(ctx.snapshot).some((slice) => slice.botManaged)
  const online = mainAttached || botManaged
  const mainEl = element('span', undefined, `progress-main-indicator${online ? ' is-online' : ''}`)
  mainEl.dataset.mainAttached = String(mainAttached)
  const mainDot = element('span', undefined, `main-status-dot${online ? ' is-online' : ' is-unattached'}`)
  mainDot.setAttribute('aria-hidden', 'true')
  mainEl.append(mainDot, element('span', mainAttached ? 'main 主控在线' : botManaged ? 'Bot 托管' : 'main 只读', 'progress-main-label'))
  mainEl.title = mainAttached
    ? `main 主控在线 · ${formatEngineModel(attachedMains[0]!)}`
    : botManaged ? '由 Orca Bot 托管协调，main 保持只读' : 'main 只读协调'
  return mainEl
}

function renderExternalAlertButton(ctx: SwarmViewContext, onRerender: () => void): HTMLButtonElement | null {
  const extCount = ctx.snapshot.externalAlerts.length
  if (extCount === 0) return null
  const extBtn = element('button', `! 外部提醒 ${extCount}`, 'progress-external-btn')
  extBtn.type = 'button'
  extBtn.dataset.action = 'toggle-external-alerts'
  extBtn.setAttribute('aria-expanded', String(ctx.externalAlertsExpanded))
  extBtn.title = `查看 ${extCount} 项跨运行外部工作树提醒`
  extBtn.addEventListener('click', () => {
    ctx.externalAlertsExpanded = !ctx.externalAlertsExpanded
    onRerender()
  })
  return extBtn
}

function renderSingleContextBar(
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  onRerender: () => void
): HTMLElement {
  const bar = element('div', undefined, 'progress-summary-bar is-single')
  bar.dataset.attention = entry.attention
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
  bar.append(element('span', summaryText, 'progress-single-context muted'))
  const indicators = element('div', undefined, 'progress-baseline-indicators')
  indicators.append(renderMainIndicator(ctx))
  const extBtn = renderExternalAlertButton(ctx, onRerender)
  if (extBtn) indicators.append(extBtn)
  bar.append(indicators)
  return bar
}

const CURRENT_FILTER_LABELS = {
  all: '全部', pending: '待处理', active: '进行中', passed: '已通过 / 执行者已回报'
} as const
const RETIRED_FILTER_LABELS = {
  all: '全部', reported: DELIVERY_RESULT_LABELS.reported, verified: DELIVERY_RESULT_LABELS.verified,
  merged: DELIVERY_RESULT_LABELS.merged, unfinished: DELIVERY_RESULT_LABELS.unfinished,
  unconfirmed: DELIVERY_RESULT_LABELS.unconfirmed
} as const

function renderProgressSummaryBar(
  ctx: SwarmViewContext,
  allEntries: readonly DeliveryEntry[],
  retired: boolean,
  onRerender: () => void
): HTMLElement {
  const bar = element('div', undefined, 'progress-summary-bar')
  const filterGroup = element('div', undefined, 'progress-filter-group')
  filterGroup.setAttribute('role', 'group')
  filterGroup.setAttribute('aria-label', retired ? '按历史结果筛选' : '按进展状态筛选')
  const labels: Partial<Record<ProgressFilter, string>> = retired ? RETIRED_FILTER_LABELS : CURRENT_FILTER_LABELS
  for (const key of Object.keys(labels) as ProgressFilter[]) {
    const entries = allEntries.filter((entry) => matchesDeliveryFilter(entry, key, retired))
    const pressed = ctx.progressFilter === key
    if (retired && entries.length === 0 && !pressed) continue
    const tone = key === 'pending' && entries.length
      ? (entries.some((entry) => entry.tone === 'danger') ? 'danger' : 'warn')
      : key === 'active' && entries.some((entry) => entry.tone === 'active') ? 'active' : 'neutral'
    const btn = element('button', undefined, 'progress-filter-pill')
    btn.type = 'button'
    btn.dataset.stat = key
    btn.dataset.progressFilter = key
    btn.setAttribute('aria-pressed', String(pressed))
    const numClass = tone === 'neutral'
      ? 'progress-summary-num'
      : `progress-summary-num is-${tone}`
    btn.append(
      element('span', labels[key], 'progress-summary-label'),
      element('strong', String(entries.length), numClass)
    )
    btn.addEventListener('click', () => {
      if (ctx.progressFilter === key) return
      ctx.progressFilter = key
      onRerender()
    })
    filterGroup.append(btn)
  }

  const indicators = element('div', undefined, 'progress-baseline-indicators')
  indicators.append(renderMainIndicator(ctx))

  const extBtn = renderExternalAlertButton(ctx, onRerender)
  if (extBtn) indicators.append(extBtn)

  bar.append(filterGroup, indicators)
  return bar
}

function renderExternalAlertsPanel(ctx: SwarmViewContext, onRerender: () => void): HTMLElement | null {
  const alerts = ctx.snapshot.externalAlerts
  if (!ctx.externalAlertsExpanded || !alerts.length) return null
  const panel = element('section', undefined, 'progress-external-panel')
  panel.setAttribute('aria-label', '外部工作树提醒')

  const head = element('div', undefined, 'progress-external-panel-head')
  head.append(element('strong', `外部工作树提醒（${alerts.length}）`, 'progress-external-panel-title'))
  const closeBtn = element('button', '收起', 'link-btn')
  closeBtn.type = 'button'
  closeBtn.dataset.action = 'close-external-alerts'
  closeBtn.addEventListener('click', () => {
    ctx.externalAlertsExpanded = false
    onRerender()
  })
  head.append(closeBtn)

  const list = element('ul', undefined, 'progress-external-list')
  for (const item of alerts) {
    const li = element('li', undefined, 'progress-external-item')
    const reason = EXTERNAL_ALERT_REASONS[item.reason]
    li.append(
      element('strong', item.label),
      document.createTextNode(` · ${ALERT_LABELS[item.kind]}（${reason}）`)
    )
    list.append(li)
  }

  panel.append(head, list)
  return panel
}

function renderDeliveryQueueRow(
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  latestGroup: DispatchGroup | null,
  roster: readonly RosterMember[],
  relation: DeliveryRelationTag,
  isSelected: boolean,
  onSelect: () => void
): HTMLElement {
  const { slice, progress } = entry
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

  const row = element(
    'div',
    undefined,
    `delivery-queue-row ${tierClass} is-${toneClass}${isSelected ? ' is-selected' : ''}`
  )
  if (slice) row.dataset.sliceKey = slice.key
  if (entry.task) row.dataset.taskId = entry.task.id
  if (entry.unmapped) row.dataset.postId = entry.unmapped.post.id
  row.dataset.focusEntryId = entry.id
  row.dataset.progressTier = entry.lane
  row.dataset.tone = entry.tone
  row.dataset.attention = entry.attention
  if (rowStalled) row.dataset.stalled = 'true'
  if (relation) row.dataset.relationKind = relation.kind

  const mainBtn = element('button', undefined, 'delivery-queue-main')
  mainBtn.type = 'button'
  mainBtn.dataset.action = 'select-progress-slice'
  mainBtn.setAttribute('aria-pressed', String(isSelected))

  const head = element('span', undefined, 'delivery-queue-head')
  const lead = element('span', undefined, 'delivery-queue-lead')
  const glyph = element('span', statusGlyphForPalette(effectiveGlyphPalette), `status-glyph is-${effectiveGlyphPalette}`)
  glyph.setAttribute('aria-hidden', 'true')
  lead.append(glyph)

  if (entry.worktreeLabel && entry.worktreeLabel !== entry.title) {
    lead.append(element('strong', entry.title, 'delivery-queue-title'))
  } else {
    lead.append(element('strong', entry.title, 'progress-row-label'))
  }
  head.append(lead)

  const badgeSpec: { label: string; palette: BadgePalette; tone?: SemanticTone } | null = entry.ended
    ? { label: stageLabel, palette: effectiveStagePalette }
    : entry.lane === 'pending'
      ? {
          label: slice && isSliceCircuitOpen(slice) ? circuitBadgeText(slice) : stageLabel,
          palette: effectiveStagePalette,
          tone: rowStalled ? 'warn' : entry.tone
        }
      : entry.lane === 'passed'
        ? entry.result === 'verified'
          ? { label: '已验审', palette: 'pass', tone: 'pass' }
          : slice && hasBlockingDeliveryGap(slice)
            ? { label: '交付条件未齐', palette: 'warn', tone: 'warn' }
            : entry.result === 'reported'
              ? { label: slice && (slice.tier !== null || slice.verify !== 'unknown') ? '执行者已回报（待确认交付）' : '执行者已回报', palette: 'submitted', tone: 'neutral' }
              : null
        : null
  if (badgeSpec) {
    head.append(renderStatusBadge(badgeSpec))
  }

  const microbar = element('span', undefined, 'queue-stage-microbar')
  microbar.setAttribute('aria-hidden', 'true')
  ruler.stages.forEach((stage, idx) => {
    const seg = element('span', undefined, `queue-stage-seg is-${stage.state}${idx === ruler.currentStageIndex ? ' is-current' : ''}`)
    seg.dataset.stageKey = stage.key
    seg.dataset.stageState = stage.state
    microbar.append(seg)
  })

  const metaParts: string[] = []
  if (entry.worktreeLabel && entry.worktreeLabel !== entry.title) metaParts.push(entry.worktreeLabel)
  if (relation?.kind === 'sequential') {
    metaParts.push(`${relation.parentDone ? '接续' : '依赖'} ${clipPathLine(relation.parentTitle, 28)}`)
  } else if (relation?.kind === 'succession') {
    const alreadyInStage = !entry.task?.detail && entry.lane === 'active'
    if (!alreadyInStage) {
      metaParts.push(`第 ${relation.attemptNumber} 次尝试${relation.priorReason ? ` · 接替${relation.priorReason}` : ''}`)
    }
  }
  if (entry.lane === 'pending') {
    const pr = slice ? formatSlicePr(slice) : null
    if (pr) metaParts.push(pr)
    const hint = entry.task?.detail?.gateQuestion ||
      (entry.intervention ? clipPathLine(entry.intervention.detail, 64) : null) ||
      (slice?.blockingFindings[0] ? clipPathLine(slice.blockingFindings[0], 64) : null) ||
      (cause.kind === 'rework' ? `${cause.rejectedRoundLabel} · ${clipPathLine(cause.summary, 48)}` : null) ||
      (cause.kind === 'circuit' || cause.kind === 'verify-issue' ? clipPathLine(cause.summary, 64) : null) ||
      (slice ? formatPendingAuditHint(slice) : null)
    if (hint) metaParts.push(hint)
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
    const taskTitle = resolveActiveTaskTitle(progress, latestGroup, ctx.snapshot.tasks, roster, ctx.snapshot.slices)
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
    metaParts.push(resolveEffectiveTaskState(entry.task, ctx.snapshot.tasks, roster, ctx.snapshot.slices).label)
  }
  const timeText = formatProgressTime(entry.latestAt, entry.waitingSince)
  if (timeText) metaParts.push(timeText)

  const metaLine = element('span', metaParts.join(' · '), 'delivery-queue-meta muted')
  mainBtn.append(head, microbar)
  if (metaParts.length > 0) mainBtn.append(metaLine)
  mainBtn.addEventListener('click', onSelect)

  const right = element('div', undefined, 'progress-row-right')
  if (entry.jumpMember?.jump) {
    const jumpMember = entry.jumpMember
    const revision = ctx.snapshot.revision
    const jumpBtn = element('button', undefined, 'progress-row-jump-btn')
    jumpBtn.type = 'button'
    jumpBtn.dataset.action = 'progress-row-jump'
    jumpBtn.setAttribute(
      'aria-label',
      jumpMember.jump === 'terminal' ? `定位 ${entry.worktreeLabel ?? entry.title} 终端` : `打开 ${entry.worktreeLabel ?? entry.title} 工作区`
    )
    jumpBtn.title = jumpMember.jump === 'terminal' ? '定位终端' : '打开工作区'
    if (jumpMember.jump === 'terminal') {
      jumpBtn.append(element('span', '>_', 'mono'))
    } else {
      jumpBtn.append(iconSvg('M2.5 4.5 H6.5 L8 6 H13.5 V12 H2.5 Z', 13))
    }
    jumpBtn.addEventListener('click', async (event) => {
      event?.stopPropagation()
      jumpBtn.disabled = true
      try {
        const res = await orca.plugin.request('swarm.focus', { revision, key: jumpMember.key })
        ctx.setStatus(res.result === 'unavailable' ? '终端或工作区已不可用。' : '')
      } catch {
        ctx.setStatus('定位失败。终端或工作区不可用。')
      } finally {
        jumpBtn.disabled = false
      }
    })
    right.append(jumpBtn)
  }

  row.append(mainBtn)
  if (right.childNodes.length > 0) row.append(right)
  return row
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

function focusQueueItem(host: HTMLElement, entryId: string) {
  if (typeof host.querySelectorAll !== 'function') return
  for (const el of Array.from(host.querySelectorAll<HTMLElement>('[data-focus-entry-id]'))) {
    if (el.dataset.focusEntryId !== entryId) continue
    const btn = el.querySelector<HTMLElement>('[data-action="select-progress-slice"], [data-action="expand-task-detail"]')
    if (btn && typeof btn.focus === 'function') {
      btn.focus()
      return
    }
  }
}

export function targetWorktree(ctx: SwarmViewContext, key: string) {
  if (ctx.ui.tab !== 'progress') {
    ctx.inspectorSliceKey = key
    return
  }
  const entries = ctx.progressMount?.entries ?? buildDeliveryEntries(ctx.snapshot, buildProgressLedger(ctx.snapshot), 'all').all
  const entry = entries.find((item) => item.slice?.key === key)
  if (!entry) return
  if (!matchesDeliveryFilter(entry, ctx.progressFilter, isRetiredDeliveryRun(ctx.snapshot))) ctx.progressFilter = 'all'
  if (entry.lane === 'archived') ctx.archivedProgressExpanded = true
  ctx.taskSelection = { scope: progressScope(ctx.snapshot), choice: 'manual', target: entry.id }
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
  const activeCount = roster.filter((member) => !member.retired).length
  const attachedMains = attachedMainMembers(ctx.snapshot)
  const mainLabel = attachedMains.length
    ? 'main 主控在线'
    : foldModel.mainWorktrees.length
      ? 'main 只读协调'
      : '主控会话未附着'

  const summaryLeft = element('span', undefined, 'worktrees-fold-title-group')
  const mainDot = element('span', undefined, `main-status-dot${attachedMains.length ? ' is-online' : ' is-unattached'}`)
  mainDot.setAttribute('aria-hidden', 'true')
  summaryLeft.append(
    mainDot,
    element('strong', '工作树与成员', 'worktrees-fold-title'),
    element('span', mainLabel, 'worktrees-fold-main muted')
  )

  const metaParts = [
    `空闲工作树 ${foldModel.idleWorktrees.length}`,
    `活跃成员 ${activeCount}`,
    foldModel.retiredMemberCount > 0 ? `已退出 ${foldModel.retiredMemberCount}` : null,
    foldModel.externalAlerts.length > 0 ? `外部提醒 ${foldModel.externalAlerts.length}` : null
  ].filter((part): part is string => Boolean(part))
  const summaryRight = element('span', undefined, 'worktrees-fold-right')
  summaryRight.append(
    element('span', metaParts.join(' · '), 'worktrees-fold-meta muted'),
    element('span', undefined, 'worktrees-fold-chevron')
  )
  summaryRight.lastElementChild!.append(iconSvg('M4.5 6.5 L8 10 L11.5 6.5', 13))

  mount.worktreesSummary.replaceChildren(summaryLeft, summaryRight)

  const shouldOpen = ctx.worktreesFoldOpen ?? (allEntries.length === 0)
  mount.worktreesFold.dataset.syncing = 'true'
  mount.worktreesFold.open = shouldOpen
  delete mount.worktreesFold.dataset.syncing
  if (shouldOpen) {
    renderMembersInto(ctx, mount.worktreesBody)
  }
}

function renderProgressList(ctx: SwarmViewContext, mount: ProgressMount) {
  mount.rulerLens?.disconnect()
  mount.rulerLens = null
  const host = mount.listHost
  host.classList.remove('has-multi-layout')
  host.replaceChildren()
  const ledger = buildProgressLedger(ctx.snapshot)
  const allDelivery = buildDeliveryEntries(ctx.snapshot, ledger, 'all')
  const filteredDelivery = filterDeliveryEntries(allDelivery, ctx.progressFilter)
  const rerender = () => ctx.renderActiveTab()
  const scope = progressScope(ctx.snapshot)
  const selectable = ctx.archivedProgressExpanded && ctx.progressFilter === 'all' ? allDelivery.all : filteredDelivery.primary
  const { selection, selected: focusEntry, collapsedTarget } = resolveDeliverySelection(ctx.taskSelection, scope, selectable)
  ctx.taskSelection = selection
  mount.entries = allDelivery.all
  mount.active = focusEntry ?? collapsedTarget
  renderWorktreesFold(ctx, mount, allDelivery.all)

  if (allDelivery.all.length === 0) {
    const extBtn = renderExternalAlertButton(ctx, rerender)
    if (extBtn) {
      const extBar = element('div', undefined, 'progress-empty-external-bar')
      extBar.append(extBtn)
      host.append(extBar)
      const extPanel = renderExternalAlertsPanel(ctx, rerender)
      if (extPanel) host.append(extPanel)
    }
    if (ledger.readOnlyMain) {
      host.append(renderReadOnlyMainCard(ctx, ledger.readOnlyMain))
      return
    }
    const empty = element('div', undefined, 'surface-card board-empty-guide')
    empty.append(
      element('h3', '当前运行暂无交付线程', 'empty-guide-title'),
      element('p', '尚未发现子工作树或交付任务。可在下方工作树与成员折叠区或交接与审计页签查看全局状态。', 'empty-guide-body')
    )
    host.append(empty)
    return
  }

  const isSingleOverall = allDelivery.all.length === 1 && ctx.progressFilter === 'all'
  host.append(
    isSingleOverall
      ? renderSingleContextBar(ctx, allDelivery.all[0]!, rerender)
      : renderProgressSummaryBar(ctx, allDelivery.all, allDelivery.retired, rerender)
  )
  const extPanel = renderExternalAlertsPanel(ctx, rerender)
  if (extPanel) host.append(extPanel)

  if (filteredDelivery.primary.length === 0 && filteredDelivery.archived.length === 0) {
    const emptyLabels: Partial<Record<ProgressFilter, string>> = allDelivery.retired ? RETIRED_FILTER_LABELS : CURRENT_FILTER_LABELS
    const emptyBox = element('div', undefined, 'progress-filter-empty muted')
    emptyBox.append(element('span', `当前筛选下暂无${emptyLabels[ctx.progressFilter] ?? ''}项。`))
    const resetBtn = element('button', '查看全部', 'link-btn')
    resetBtn.type = 'button'
    resetBtn.dataset.action = 'reset-progress-filter'
    resetBtn.addEventListener('click', () => {
      ctx.progressFilter = 'all'
      rerender()
    })
    emptyBox.append(resetBtn)
    host.append(emptyBox)
    return
  }

  const dispatchGroups = buildDispatchGroups(ctx.snapshot)
  const roster = normalizedRoster(ctx.snapshot)
  const relationships = analyzeDeliveryRelationships(ctx.snapshot, allDelivery.all, dispatchGroups)
  const isMultiItem = filteredDelivery.primary.length > 1 || (ctx.archivedProgressExpanded && filteredDelivery.archived.length > 0)
  const hasArchivedBlock = ctx.progressFilter === 'all' && filteredDelivery.archived.length > 0
  if (isMultiItem) host.classList.add('has-multi-layout')

  const selectEntry = (entry: DeliveryEntry, focusRow = true) => {
    ctx.popover.close(false)
    if (entry.lane === 'archived') ctx.archivedProgressExpanded = true
    ctx.taskSelection = { scope, choice: 'manual', target: entry.id }
    rerender()
    if (focusRow) focusQueueItem(host, entry.id)
  }

  const queueCol = isMultiItem ? element('div', undefined, 'progress-queue-column') : host
  const detailCol = isMultiItem ? element('div', undefined, 'progress-detail-column') : host

  const buildArchivedSection = () => {
    const section = element('section', undefined, 'progress-tier progress-tier-archived')
    section.dataset.tier = 'archived'
    const toggle = element('button', undefined, 'retired-toggle progress-archived-toggle')
    toggle.type = 'button'
    toggle.dataset.action = 'toggle-archived-progress'
    toggle.setAttribute('aria-expanded', String(ctx.archivedProgressExpanded))
    const label = element('span', undefined, 'retired-label')
    label.append(element('span', '已归档 / 历史'), element('span', String(filteredDelivery.archived.length), 'muted'))
    const chevron = element('span', undefined, `chevron${ctx.archivedProgressExpanded ? ' is-open' : ''}`)
    chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
    toggle.append(label, chevron)
    toggle.addEventListener('click', () => {
      ctx.archivedProgressExpanded = !ctx.archivedProgressExpanded
      rerender()
    })
    section.append(toggle)

    if (ctx.archivedProgressExpanded) {
      const stack = element('div', undefined, 'progress-card-stack progress-archived-list')
      for (const entry of filteredDelivery.archived) {
        const latestGroup = entry.slice
          ? resolveSliceLatestGroup(entry.slice, dispatchGroups, ctx.snapshot.tasks, roster, ctx.snapshot.slices)
          : null
        const rel = relationships.byEntryId.get(entry.id) ?? null
        stack.append(renderDeliveryQueueRow(ctx, entry, latestGroup, roster, rel, mount.active === entry, () => selectEntry(entry)))
      }
      section.append(stack)
    }
    return section
  }

  const humanPending = allDelivery.all.filter((e) => e.attention === 'human')
  const exceptionPending = allDelivery.all.filter((e) => e.attention === 'exception')
  if (isMultiItem && ctx.progressFilter !== 'all' && ctx.progressFilter !== 'pending' && humanPending.length > 0) {
    const jumpPending = element('button', `有 ${humanPending.length} 项等你决定 ›`, 'link-btn queue-pending-alert')
    jumpPending.type = 'button'
    jumpPending.dataset.action = 'jump-pending-filter'
    jumpPending.addEventListener('click', () => {
      ctx.progressFilter = 'pending'
      selectEntry(humanPending[0]!, false)
    })
    queueCol.append(jumpPending)
  }

  if (isMultiItem) {
    ctx.queueCollapsed ??= ctx.surface === 'panel' && ctx.isDrawerViewport() && allDelivery.primary.length > 6
    const queueWrap = element('div', undefined, `delivery-queue${ctx.queueCollapsed ? ' is-collapsed' : ''}`)
    queueWrap.setAttribute('aria-label', '任务列表')

    const activeIdx = mount.active ? selectable.findIndex((e) => e.id === mount.active?.id) : 0
    const compactBar = element('div', undefined, 'delivery-queue-compact-bar')
    const compactInfo = element('div', undefined, 'delivery-queue-compact-info')
    const compactTitle = element(
      'span',
      ctx.queueCollapsed
        ? `${mount.active?.title ?? '任务列表'}（${Math.max(1, activeIdx + 1)}/${selectable.length}）`
        : `任务队列 · ${selectable.length} 项`,
      'delivery-queue-compact-title'
    )
    compactInfo.append(compactTitle)
    const urgentTarget = humanPending[0] ?? exceptionPending[0] ?? null
    if (ctx.queueCollapsed && urgentTarget) {
      const urgentLabel = humanPending.length > 0 ? `等你决定 ${humanPending.length}` : `有异常 ${exceptionPending.length}`
      const urgentBtn = element('button', urgentLabel, `queue-urgent-pill is-${humanPending.length > 0 ? 'human' : 'exception'}`)
      urgentBtn.type = 'button'
      urgentBtn.dataset.action = 'queue-jump-urgent'
      urgentBtn.addEventListener('click', () => {
        if (ctx.progressFilter !== 'all' && ctx.progressFilter !== urgentTarget.lane) ctx.progressFilter = 'all'
        selectEntry(urgentTarget, false)
      })
      compactInfo.append(urgentBtn)
    }

    const compactControls = element('div', undefined, 'delivery-queue-compact-controls')
    if (ctx.queueCollapsed && selectable.length > 1) {
      const prevBtn = element('button', '‹', 'queue-nav-btn')
      prevBtn.type = 'button'
      prevBtn.dataset.action = 'queue-prev'
      prevBtn.setAttribute('aria-label', '上一项任务')
      prevBtn.title = '上一项任务'
      prevBtn.addEventListener('click', () => {
        const nextIdx = (activeIdx - 1 + selectable.length) % selectable.length
        selectEntry(selectable[nextIdx]!, false)
      })
      const nextBtn = element('button', '›', 'queue-nav-btn')
      nextBtn.type = 'button'
      nextBtn.dataset.action = 'queue-next'
      nextBtn.setAttribute('aria-label', '下一项任务')
      nextBtn.title = '下一项任务'
      nextBtn.addEventListener('click', () => {
        const nextIdx = (activeIdx + 1) % selectable.length
        selectEntry(selectable[nextIdx]!, false)
      })
      compactControls.append(prevBtn, nextBtn)
    }
    const collapseQueueBtn = element('button', ctx.queueCollapsed ? '展开队列' : '收起队列', 'link-btn queue-collapse-toggle')
    collapseQueueBtn.type = 'button'
    collapseQueueBtn.dataset.action = 'toggle-queue-collapse'
    collapseQueueBtn.setAttribute('aria-expanded', String(!ctx.queueCollapsed))
    collapseQueueBtn.addEventListener('click', () => {
      ctx.queueCollapsed = !ctx.queueCollapsed
      rerender()
    })
    compactControls.append(collapseQueueBtn)
    compactBar.append(compactInfo, compactControls)
    queueWrap.append(compactBar)

    const queueBody = element('div', undefined, 'delivery-queue-body')
    queueBody.hidden = ctx.queueCollapsed
    const pendingItems = filteredDelivery.primary.filter((e) => e.lane === 'pending')
    const activeItems = filteredDelivery.primary.filter((e) => e.lane === 'active')
    const passedItems = filteredDelivery.primary.filter((e) => e.lane === 'passed')
    const archivedPrimaryItems = filteredDelivery.primary.filter((e) => e.lane === 'archived')

    const forkById = new Map<string, DeliveryParallelGroup>(relationships.parallelGroups.map((g) => [g.id, g]))

    const renderTierItems = (stack: HTMLElement, items: readonly DeliveryEntry[]) => {
      const renderedForks = new Set<string>()
      for (const entry of items) {
        const rel = relationships.byEntryId.get(entry.id) ?? null
        if (rel?.kind === 'parallel') {
          const group = forkById.get(rel.groupId)
          const siblingsInTier = group ? items.filter((item) => group.entryIds.includes(item.id)) : []
          if (group && siblingsInTier.length >= 2) {
            if (renderedForks.has(group.id)) continue
            renderedForks.add(group.id)
            const forkWrap = element('div', undefined, 'queue-fork-group')
            forkWrap.dataset.forkGroupId = group.id
            const forkHead = element('div', undefined, 'queue-fork-head muted')
            forkHead.append(
              treeIcon('branch', 13, 'queue-fork-icon'),
              element('span', `${group.parentTitle} · ${siblingsInTier.length} 项并行`, 'queue-fork-label')
            )
            const forkList = element('div', undefined, 'queue-fork-branches')
            for (const sib of siblingsInTier) {
              const branch = element('div', undefined, 'queue-fork-branch')
              const latestGroup = sib.slice
                ? resolveSliceLatestGroup(sib.slice, dispatchGroups, ctx.snapshot.tasks, roster, ctx.snapshot.slices)
                : null
              branch.append(renderDeliveryQueueRow(ctx, sib, latestGroup, roster, rel, mount.active === sib, () => selectEntry(sib)))
              forkList.append(branch)
            }
            forkWrap.append(forkHead, forkList)
            stack.append(forkWrap)
            continue
          }
        }
        const latestGroup = entry.slice
          ? resolveSliceLatestGroup(entry.slice, dispatchGroups, ctx.snapshot.tasks, roster, ctx.snapshot.slices)
          : null
        stack.append(renderDeliveryQueueRow(ctx, entry, latestGroup, roster, rel, mount.active === entry, () => selectEntry(entry)))
      }
    }

    const appendTier = (tier: ProgressTier, title: string, items: readonly DeliveryEntry[]) => {
      if (!items.length) return
      const section = element('section', undefined, `progress-tier progress-tier-${tier}`)
      section.dataset.tier = tier
      const head = element('div', undefined, 'progress-tier-head')
      head.append(element('h2', title, 'progress-tier-title'))
      const stack = element('div', undefined, 'progress-card-stack delivery-queue-stack')
      renderTierItems(stack, items)
      section.append(head, stack)
      queueBody.append(section)
    }

    appendTier('pending', '待处理', pendingItems)
    appendTier('active', '进行中', activeItems)
    appendTier('passed', '已通过 / 执行者已回报', passedItems)
    appendTier('archived', '已归档 / 历史', archivedPrimaryItems)
    if (hasArchivedBlock) queueBody.append(buildArchivedSection())
    queueWrap.append(queueBody)
    queueCol.append(queueWrap)
  }

  if (focusEntry) {
    const focusSection = element('section', undefined, `progress-tier progress-tier-${focusEntry.lane} is-focus-section`)
    focusSection.dataset.tier = focusEntry.lane
    focusSection.append(renderFocusDeliveryCard(ctx, focusEntry, {
      isMultiItem,
      isSelected: false,
      formatTime: formatProgressTime,
      renderCausalChain,
      interventionActionLabel,
      openIntervention: openInterventionInBoard,
      onCollapse: isMultiItem
        ? () => {
            ctx.taskSelection = { scope, choice: 'closed', target: focusEntry.id }
            rerender()
            focusQueueItem(host, focusEntry.id)
          }
        : undefined,
      onRerender: rerender,
      onRegisterRulerLens: (lens) => {
        mount.rulerLens?.disconnect()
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
    }))
    detailCol.append(focusSection)
  } else if (collapsedTarget) {
    const bar = element('div', undefined, 'surface-card focus-collapsed-bar')
    bar.dataset.focusEntryId = collapsedTarget.id
    bar.append(element('span', `已收起任务详情 · ${collapsedTarget.title}`, 'focus-collapsed-text muted'))
    const expandBtn = element('button', '展开详情', 'link-btn')
    expandBtn.type = 'button'
    expandBtn.dataset.action = 'expand-task-detail'
    expandBtn.addEventListener('click', () => {
      ctx.taskSelection = { scope, choice: 'manual', target: collapsedTarget.id }
      rerender()
    })
    bar.append(expandBtn)
    detailCol.append(bar)
  }

  if (hasArchivedBlock && !isMultiItem) {
    host.append(buildArchivedSection())
  }

  if (isMultiItem) {
    host.append(queueCol, detailCol)
  }
}

export function renderProgress(ctx: SwarmViewContext) {
  if (!ctx.progressMount || !ctx.contentEl.contains(ctx.progressMount.root)) {
    const root = element('div', undefined, 'progress-view')
    const listHost = element('div', undefined, 'progress-ledger')
    const worktreesFold = element('details', undefined, 'surface-card worktrees-fold')
    worktreesFold.id = 'overview-worktrees-fold'
    const worktreesSummary = element('summary', undefined, 'worktrees-fold-summary')
    const worktreesBody = element('div', undefined, 'worktrees-fold-body')
    worktreesFold.append(worktreesSummary, worktreesBody)
    worktreesFold.addEventListener('toggle', () => {
      if (worktreesFold.dataset.syncing === 'true') return
      ctx.worktreesFoldOpen = worktreesFold.open
      if (worktreesFold.open) renderMembersInto(ctx, worktreesBody)
    })
    root.append(listHost, worktreesFold)
    const mount: ProgressMount = {
      root,
      listHost,
      worktreesFold,
      worktreesSummary,
      worktreesBody,
      rulerLens: null,
      entries: [],
      active: undefined,
      motion: { entryId: null, calloutSig: '', stages: new Map() },
      cleanup() {
        this.rulerLens?.disconnect()
        this.rulerLens = null
      }
    }
    ctx.progressMount = mount
    ctx.contentEl.replaceChildren(root)
  }
  const { listHost } = ctx.progressMount
  const prevMotion = captureMotionState(listHost)
  const focused = document.activeElement && listHost.contains(document.activeElement) ? document.activeElement as HTMLElement : null
  const entryId = focused?.closest?.<HTMLElement>('[data-focus-entry-id]')?.dataset.focusEntryId
  const { action, progressFilter, postId, stageId, stageKey, role } = focused?.dataset ?? {}
  const scope = ctx.taskSelection.scope
  const scrollHost = listHost.closest?.('.canvas-inner') ?? document.scrollingElement
  const scrollTop = scrollHost?.scrollTop
  renderProgressList(ctx, ctx.progressMount)
  const nextMotion = captureMotionState(listHost)
  applyDeliveryTransitions(listHost, prevMotion, nextMotion)
  ctx.progressMount.motion = nextMotion
  if (scope !== ctx.taskSelection.scope) return
  if (scrollHost && scrollTop !== undefined && scrollHost.scrollTop !== scrollTop) scrollHost.scrollTop = scrollTop
  if (focused && (action || progressFilter || stageKey || role)) {
    const replacement = Array.from(listHost.querySelectorAll<HTMLButtonElement>('button')).find((control) =>
      control.dataset.action === action &&
      control.dataset.progressFilter === progressFilter &&
      control.dataset.postId === postId &&
      control.dataset.stageId === stageId &&
      control.dataset.stageKey === stageKey &&
      control.dataset.role === role &&
      control.closest?.<HTMLElement>('[data-focus-entry-id]')?.dataset.focusEntryId === entryId)
    replacement?.focus({ preventScroll: true })
  }
}
