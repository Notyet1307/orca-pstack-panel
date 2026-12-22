import { element } from '../frame.ts'
import { attachedMainMembers, displayHandle, normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT } from '../protocol.ts'
import type { BoardPost, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'
import type { SwarmViewContext } from './context.ts'
import {
  ALERT_LABELS,
  buildDispatchGroups,
  buildPendingCandidates,
  clipPathLine,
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
  hasBlockingDeliveryGap,
  iconSvg,
  isReadOnlyMainSlice,
  isRunningVerification,
  circuitBadgeText,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  newestBoard,
  nextStepSuggestion,
  openInterventions,
  paletteToSemanticTone,
  postReference,
  renderStatusBadge,
  resolveEffectiveInspectorMode,
  resolveEffectiveTaskState,
  resolveFocusedSlice,
  resolveReviewBadgePalette,
  resolveRoleChipVariant,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  reviewBadgeTone,
  selectPrimaryProofSlot,
  statusGlyphForPalette,
  StatusBadgeKind,
  statusGlyphForTone,
  verifyBadgeLabel,
  verifyBadgeTone,
  partialProjectAttention,
  visibleSlices
} from './format.ts'
import type { BadgePalette, DispatchGroup, OpenIntervention, SemanticTone } from './format.ts'
import { createGlassButtonGroup } from './glass.ts'
import type { GlassButtonGroupItem } from './glass.ts'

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

type UnmappedProgressItem = {
  slice: null
  title: string
  label: string
  detail: string
  tone: 'danger' | 'warn'
  post: BoardPost | null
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

export type ProgressMount = {
  root: HTMLElement
  listHost: HTMLElement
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
  const sliceTasks = snapshot.tasks.filter((task) =>
    task.members.some((id) => nonMainMemberKeys.has(id))
  )
  const sliceTaskIds = new Set(sliceTasks.map((t) => t.id))
  const raw: CausalChainItem[] = []

  for (const task of sliceTasks) {
    const badge = resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices)
    raw.push({
      id: `task:${task.id}`,
      kind: 'task',
      at: task.completedAt ?? task.at,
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
  const coveredReviews = new Set<string>()
  const latestReviewPostId = posts.find((p) => p.kind === 'review' && p.sliceKey === slice.key)?.id ?? null

  for (const post of posts) {
    if (post.kind === 'review' || post.kind === 'unlock') {
      if (post.sliceKey !== slice.key) continue
      const desc = describeBoardReviewPost(snapshot, post)!
      if (post.kind === 'review' && post.round !== null) {
        coveredReviews.add(`${post.round}:${desc.code}`)
        coveredReviews.add(`${post.round}`)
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
        detail: clipPathLine(desc.detail, 110),
        blockingExcerpt,
        head: post.head,
        post,
        commitCount: 0
      })
      continue
    }

    const belongsToSlice = post.sliceKey === slice.key ||
      (post.taskId !== null && sliceTaskIds.has(post.taskId)) ||
      (post.member !== null && nonMainMemberKeys.has(post.member)) ||
      (post.recipient !== null && nonMainMemberKeys.has(post.recipient))
    if (!belongsToSlice) continue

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
      const matchesHead = (head: string | null) => !ev.head || !head || head === ev.head ||
        (ev.head === slice.head && head === slice.verifyReusedFrom)
      const status = ev.kind === 'verify-fail' ? 'FAIL' : 'PASS'
      const checks = slice.verifyChecks.filter((check) => check.status === status && matchesHead(check.head))
      const summary = slice.verifySummary
      const matchingSummary = summary && matchesHead(summary.head) && summary.exitCode !== null &&
        (summary.exitCode === 0) === (status === 'PASS')
      const summaries = checks.length ? checks : matchingSummary ? [summary] : []
      const summaryParts = summaries.map(({ name, exitCode, durationMs }) => [
        name, exitCode !== null ? `退出码 ${exitCode}` : null, durationMs !== null ? `${durationMs}ms` : null
      ].filter(Boolean).join(' · ')).filter(Boolean).join(' / ')
      const detail = summaryParts || (status === 'FAIL' && ev.head === slice.head ? slice.deliveryGaps[0] : null)
      const isCurrentPass = ev.kind === 'verify-pass' && bothPass && (!ev.head || ev.head === slice.head)
      raw.push({
        id: `ev:${ev.kind}:${ev.head ?? idx}:${ev.at ?? idx}`,
        kind: 'verify',
        at: ev.at,
        tone: ev.kind === 'verify-fail' ? 'danger' : isCurrentPass ? 'pass' : 'neutral',
        title: EVENT_LABELS[ev.kind],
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
      if (ev.round !== null && coveredReviews.has(`${ev.round}`)) return
      const isFail = ev.kind === 'review-fail'
      const isCurrentPass = ev.kind === 'review-pass' && bothPass && (!ev.head || ev.head === slice.head)
      const isLatestFail = isFail && !latestReviewPostId &&
        (slice.lastRound?.round === null || slice.lastRound?.round === undefined || ev.round === slice.lastRound.round)
      raw.push({
        id: `ev:${ev.kind}:${ev.round ?? idx}:${ev.at ?? idx}`,
        kind: 'review',
        at: ev.at,
        tone: isFail ? 'danger' : isCurrentPass ? 'pass' : ev.kind === 'review-start' ? 'active' : 'neutral',
        title: ev.round !== null ? `终审 R${ev.round} · ${EVENT_LABELS[ev.kind]}` : EVENT_LABELS[ev.kind],
        meta: ev.head,
        detail: null,
        blockingExcerpt: isFail ? boundBlockingExcerpt(slice, ev.round, ev.head, isLatestFail) : null,
        head: ev.head,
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

  if (slice.lastRound && (slice.lastRound.round === null || !coveredReviews.has(`${slice.lastRound.round}`))) {
    const desc = describeReviewState({
      status: slice.lastRound.status,
      verdict: slice.lastRound.verdict,
      reasonCode: slice.lastRound.reasonCode,
      attribution: slice.lastRound.attribution,
      round: slice.lastRound.round,
      head: slice.lastRound.head,
      currentHead: slice.head,
      currentAssessment: slice.crossReview,
      reusedFrom: slice.reviewReusedFrom,
      unlockLimit: slice.unlockLimit
    })
    const isFail = desc.countsForBreaker || slice.lastRound.verdict?.toUpperCase() === 'FAIL'
    const roundTone: SemanticTone = desc.tone === 'pass' && !bothPass ? 'neutral' : desc.tone
    raw.push({
      id: `round:${slice.key}:${slice.lastRound.round ?? 'x'}:${slice.lastRound.status}`,
      kind: slice.lastRound.status.toUpperCase().startsWith('CIRCUIT_') ? 'unlock' : 'review',
      at: slice.lastRound.at,
      tone: roundTone,
      title: slice.lastRound.round !== null ? `终审 R${slice.lastRound.round} · ${desc.label}` : desc.label,
      meta: slice.lastRound.head,
      detail: clipPathLine(desc.detail, 110),
      blockingExcerpt: isFail ? boundBlockingExcerpt(slice, slice.lastRound.round, slice.lastRound.head, true) : null,
      head: slice.lastRound.head,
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

function stageWaitingSince(slice: Slice, events: Snapshot['timeline']): number | null {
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
  if (slice.ci?.status === 'waiting' && slice.ci.armedAt !== null) {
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
  const matching = groups.filter((group) => group.sliceKey === slice.key)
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
  if (stage === '终审中' && judgment.round !== null) {
    stage = `终审中 R${judgment.round}`
  }

  const activeMembers = item.members.filter((m) => !m.retired)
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

function formatActiveMicroEvent(item: ProgressItem): string | null {
  const { slice } = item
  const runningChecks = slice.verifyChecks
    .filter((check) => check.status === 'RUNNING' && (!slice.head || !check.head || check.head === slice.head))
    .map((check) => check.name?.trim() || '验证')
  if (runningChecks.length) {
    return `运行中 ${[...new Set(runningChecks)].slice(0, 2).join('/')}`
  }

  const passedChecks = slice.verifyChecks
    .filter((check) =>
      check.status === 'PASS' &&
      (!slice.head || !check.head || check.head === slice.head || check.head === slice.verifyReusedFrom)
    )
    .map((check) => check.name?.trim())
    .filter((name): name is string => Boolean(name))
  if (passedChecks.length) {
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
  tasks: readonly SwarmTask[]
): string {
  if (slice.mergeRestriction || slice.ci?.status === 'unconfirmed') return nextStepSuggestion(slice)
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
  if (slice.verify === 'fail') {
    const failedCheck = chain.find((item) => item.kind === 'verify' && item.tone === 'danger' && item.head === slice.head)
    if (failedCheck?.detail) return clipPathLine(failedCheck.detail, 240)
    if (slice.deliveryGaps[0]) return clipPathLine(slice.deliveryGaps[0], 240)
    return clipPathLine(nextStepSuggestion(slice), 240)
  }
  if (hasBlockingDeliveryGap(slice) && slice.deliveryGaps[0]) {
    return clipPathLine(`交付缺口：${slice.deliveryGaps[0]}`, 240)
  }
  if ((slice.tier === 'L3' && slice.stage === 0) || slice.stage === 5) {
    return clipPathLine(nextStepSuggestion(slice), 240)
  }
  const latestWithDetail = chain.find((item) => item.kind !== 'commit' && (item.detail || item.blockingExcerpt))
  if (latestWithDetail) {
    return clipPathLine(latestWithDetail.blockingExcerpt || latestWithDetail.detail || latestWithDetail.title, 240)
  }
  if (tasks[0]?.summary) return clipPathLine(tasks[0].summary, 240)
  return clipPathLine(nextStepSuggestion(slice), 240)
}

export function buildProgressLedger(snapshot: Snapshot): ProgressLedger {
  const slices = visibleSlices(snapshot)
  const roster = normalizedRoster(snapshot)
  const slicePending = new Map(buildPendingCandidates(snapshot).map((item) => [item.slice.key, item]))
  const interventions = openInterventions(snapshot)
  const selectedRunObj = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const isRetiredRun = selectedRunObj?.retired === true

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
  const mappedTasks = new Set(interventions.map(({ task }) => task?.id))
  const passed: ProgressItem[] = []
  const archived: ProgressItem[] = []

  for (const slice of nonReadOnlySlices) {
    const judgment = resolveSliceReviewJudgment(slice)
    const intervention = interventions.find((item) => item.slice?.key === slice.key)
    const candidate = slicePending.get(slice.key)
    const members = roster.filter((m) => m.slice === slice.key)
    const nonMainKeys = new Set(members.filter((m) => m.role !== 'main').map((m) => m.key))
    const tasks = snapshot.tasks.filter((t) => t.members.some((id) => nonMainKeys.has(id)))
    const taskKinds = tasks.map((t) => resolveEffectiveTaskState(t, snapshot.tasks, roster, snapshot.slices).kind)
    const hasActiveMember = members.some((m) => !m.retired && (m.state === 'working' || m.state === 'waiting'))
    const hasActiveTask = taskKinds.some((k) => k === 'active' || k === 'waiting' || k === 'pending')
    const hasReportedTask = tasks.length > 0 && taskKinds.some((k) => k === 'reported')
    const allTasksReported = tasks.length > 0 && taskKinds.every((k) => k === 'reported' || k === 'superseded' || k === 'cancelled')
    const allMembersRetired = members.length > 0 && members.every((m) => m.retired)
    const sliceTaskIds = new Set(tasks.map((t) => t.id))
    for (const id of sliceTaskIds) mappedTasks.add(id)
    const hasWorkerDonePost = snapshot.board.some((p) =>
      p.kind === 'inbox' &&
      p.type.toLowerCase() === 'worker_done' &&
      (p.sliceKey === slice.key ||
        (p.taskId !== null && sliceTaskIds.has(p.taskId)) ||
        (p.member !== null && nonMainKeys.has(p.member)))
    )
    const hasReportedEvidence = hasReportedTask || hasWorkerDonePost
    const chain = buildCausalChain(snapshot, slice, roster)
    const sliceEvents = snapshot.timeline.filter((ev) => ev.slice === slice.key)
    const hasPr = Boolean(formatSlicePr(slice)) || sliceEvents.some((ev) => ev.kind === 'pr')
    const hasCiReady = sliceEvents.some((ev) => ev.kind === 'ci-ready')

    const blocked = taskKinds.includes('blocked') || members.some((member) => !member.retired && member.state === 'blocked')
    const needsIntervention = Boolean(candidate || intervention || blocked)
    const verifiedPass = isSliceVerifiedPass(slice)
    const ongoing = judgment.kind === 'in-progress' || slice.verify === 'pending' || slice.ci?.status === 'waiting' ||
      hasActiveMember || hasActiveTask

    let tier: ProgressTier
    if (needsIntervention) {
      tier = 'pending'
    } else if (isRetiredRun) {
      tier = 'archived'
    } else if (ongoing) {
      tier = 'active'
    } else if (verifiedPass) {
      tier = 'passed'
    } else if (allTasksReported) {
      tier = 'passed'
    } else if (allMembersRetired && !hasActiveTask) {
      tier = 'archived'
    } else if (slice.stage !== null) {
      tier = 'active'
    } else {
      tier = 'archived'
    }

    const reportedOnly = tier === 'passed' && !verifiedPass
    const itemTone: SemanticTone = tier === 'pending' ?
      blocked || intervention?.tone === 'danger' || (candidate?.priority ?? Infinity) <= 3 ? 'danger' : 'warn'
      : tier === 'active' ? paletteToSemanticTone(resolveSliceStagePalette(slice, snapshot)) : verifiedPass ? 'pass' : 'neutral'

    const activeJumpMember = members.find((m) => !m.retired && m.jump === 'terminal') ??
      members.find((m) => !m.retired && m.jump === 'workspace') ??
      null
    const latestAt = Math.max(chain.find((c) => c.at !== null)?.at ?? -1, slice.lastRound?.at ?? -1, slice.ci?.at ?? -1,
      intervention?.post.at ?? -1)
    const waitingSince = intervention?.tone === 'warn' ? intervention.post.at
      : tier === 'active' ? stageWaitingSince(slice, sliceEvents) : null

    const rawSummary = intervention?.detail
      ? clipPathLine(intervention.detail, 220)
      : buildProgressSummary(slice, chain, tasks)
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

  for (const task of snapshot.tasks) {
    if (mappedTasks.has(task.id) || resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices).kind !== 'blocked') continue
    pending.push({ slice: null, task, post: null, title: task.title, label: '受阻', tone: 'danger',
      detail: task.summary || `派工受阻：${task.title}`, latestAt: task.completedAt ?? task.at, waitingSince: null })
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

function renderProofBar(item: ProgressItem): HTMLElement {
  const { slice, verifiedPass } = item
  const judgment = resolveSliceReviewJudgment(slice)
  const bar = element('div', undefined, 'progress-proof-bar mono')

  const vTone = verifyBadgeTone(slice)
  const checks = slice.verifyChecks.length
    ? slice.verifyChecks.map(({ name, status }) => `${name ?? '验证'} ${status}`).join(' · ')
    : slice.verifySummary?.name
  const verifyLabel = verifyBadgeLabel(slice)
  const verifyParts = [verifyLabel === '未验证' ? verifyLabel : `验证 ${verifyLabel}`, checks,
    slice.verifyReusedFrom ? `同树复用 ${slice.verifyReusedFrom}` : null].filter(Boolean).join(' · ')
  const roundTag = judgment.round !== null ? `R${judgment.round} ` : ''
  const reviewLabel = judgment.badgeLabel === '未终审' ? judgment.badgeLabel : `终审 ${roundTag}${judgment.badgeLabel}`
  const reviewTone = reviewBadgeTone(slice)
  const reviewPalette = resolveReviewBadgePalette(slice)
  const isCircuit = isSliceCircuitOpen(slice)

  type ProofSlot = { id: string; text: string; palette: BadgePalette; tone: SemanticTone }
  const slots: ProofSlot[] = [
    verifiedPass
      ? { id: 'head', text: `✓ 已验审:${slice.head ?? 'HEAD'}`, palette: 'pass', tone: 'pass' }
      : { id: 'head', text: `HEAD ${slice.head ?? '未知'}`, palette: 'neutral', tone: 'neutral' },
    { id: 'verify', text: verifyParts, palette: vTone, tone: vTone },
    { id: 'review', text: `${reviewLabel}${slice.reviewReusedFrom ? ` · 同树复用 ${slice.reviewReusedFrom}` : ''}`, palette: reviewPalette, tone: reviewTone }
  ]

  if (!slice.explore && slice.deliveryGaps.length && (slice.verify === 'fail' || hasBlockingDeliveryGap(slice))) {
    slots.push({ id: 'gaps', text: `交付缺口 ${slice.deliveryGaps.slice(0, 3).map((gap) => clipPathLine(gap, 80)).join(' · ')}`,
      palette: 'warn', tone: 'warn' })
  }

  if (isCircuit) {
    slots.push({
      id: 'breaker',
      text: circuitBadgeText(slice),
      palette: 'circuit',
      tone: 'danger'
    })
  } else if (slice.failures !== null && slice.failures > 0) {
    slots.push({
      id: 'breaker',
      text: `失败 ${slice.failures}/${CIRCUIT_LIMIT}`,
      palette: 'warn',
      tone: 'warn'
    })
  }

  const prLabel = formatSlicePr(slice)
  if (prLabel) {
    slots.push({ id: 'pr', text: prLabel, palette: 'neutral', tone: 'neutral' })
  }

  if (slice.mergeRestriction) {
    slots.push({ id: 'delivery', text: 'CI 通过 · 合并受限', palette: 'warn', tone: 'warn' })
  } else if (slice.ci?.status === 'unconfirmed') {
    slots.push({ id: 'delivery', text: 'CI 曾就绪，待核实', palette: 'warn', tone: 'warn' })
  } else if (slice.ci?.status === 'waiting') {
    slots.push({ id: 'delivery', text: '等待 CI', palette: 'neutral', tone: 'neutral' })
  } else if (slice.ci?.status === 'ready' || (!slice.ci && item.hasCiReady)) {
    const ciPalette: BadgePalette = verifiedPass ? 'pass' : 'warn'
    slots.push({
      id: 'delivery',
      text: verifiedPass ? 'CI 就绪' : 'CI 就绪·未验审',
      palette: ciPalette,
      tone: verifiedPass ? 'pass' : 'warn'
    })
  } else if (!prLabel && item.hasPr) {
    slots.push({ id: 'delivery', text: 'PR 已关联', palette: 'neutral', tone: 'neutral' })
  }

  const primaryId = selectPrimaryProofSlot(slots)
  slots.forEach((slot, idx) => {
    if (idx > 0) {
      const sep = element('span', '·', 'proof-sep')
      sep.setAttribute('aria-hidden', 'true')
      bar.append(sep)
    }
    const label = slot.id === primaryId
      ? renderStatusBadge({
        kind: StatusBadgeKind.proof, label: slot.text, palette: slot.palette, tone: slot.tone
      })
      : element('span', slot.text, 'proof-meta')
    if (slot.id === 'gaps') label.title = slice.deliveryGaps.join('\n')
    bar.append(label)
  })

  return bar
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
      detailBtn.addEventListener('click', () => void ctx.openPostDetail(post))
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

function activeSelectedSliceKey(ctx: SwarmViewContext): string | null {
  if (ctx.isDrawerViewport() || resolveEffectiveInspectorMode(ctx) !== 'evidence') return null
  return resolveFocusedSlice(ctx.snapshot, ctx.inspectorSliceKey)?.key ?? null
}

function renderExpandedCard(
  ctx: SwarmViewContext,
  item: ProgressItem,
  onCollapse: (() => void) | null,
  onRerender: () => void,
  selectedKey: string | null
): HTMLElement {
  const { slice } = item
  const isSelected = selectedKey === slice.key
  const card = element('article', undefined, `surface-card progress-card is-${item.tone}${isSelected ? ' is-selected' : ''}`)
  card.dataset.sliceKey = slice.key
  card.dataset.progressTier = item.tier
  card.dataset.tone = item.tone

  card.addEventListener('click', (event) => {
    const target = event?.target as HTMLElement | null
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('button, a, input, select, summary, details, .progress-card-actions, .causal-chain')
    ) {
      return
    }
    ctx.selectProgressSlice(slice.key)
  })

  const head = element('div', undefined, 'progress-card-head')
  const titleRow = element('div', undefined, 'progress-title-row')
  const stagePalette = resolveSliceStagePalette(slice, ctx.snapshot)
  const stageTone = paletteToSemanticTone(stagePalette)
  const glyphPalette = item.verifiedPass && (item.tier === 'passed' || item.tier === 'archived')
    ? 'pass'
    : item.reportedOnly
      ? 'submitted'
      : stagePalette
  const glyph = element('span', statusGlyphForPalette(glyphPalette), `status-glyph is-${glyphPalette}`)
  glyph.setAttribute('aria-hidden', 'true')
  const titleTrigger = element('button', undefined, 'progress-title-trigger')
  titleTrigger.type = 'button'
  titleTrigger.dataset.action = 'select-progress-slice'
  titleTrigger.append(element('strong', slice.label, 'progress-title'))
  titleTrigger.addEventListener('click', () => ctx.selectProgressSlice(slice.key))
  titleRow.append(glyph, titleTrigger)
  if (slice.tier) {
    titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))
  }
  const prLabel = formatSlicePr(slice)
  if (prLabel) {
    titleRow.append(element('span', prLabel, 'pr-tag mono'))
  }
  const stageBadge = renderStatusBadge({ label: formatSliceStageSummary(slice, ctx.snapshot), palette: stagePalette, tone: stageTone })
  titleRow.append(stageBadge)

  const headRight = element('div', undefined, 'progress-head-right')
  const time = formatProgressTime(item.latestAt, item.waitingSince)
  if (time) headRight.append(element('span', time, 'progress-time muted'))
  if (onCollapse) {
    const collapseBtn = element('button', '收起', 'link-btn progress-collapse-btn')
    collapseBtn.type = 'button'
    collapseBtn.dataset.action = 'collapse-progress-card'
    collapseBtn.addEventListener('click', onCollapse)
    headRight.append(collapseBtn)
  }
  head.append(titleRow, headRight)
  card.append(head)

  const activeMembers = item.members.filter((m) => !m.retired)
  if (activeMembers.length) {
    const chips = element('div', undefined, 'progress-role-chips')
    for (const member of activeMembers.slice(0, 3)) {
      const roleVariant = resolveRoleChipVariant(member.role, member)
      const chip = element('span', formatRoleEngineChip(member), `role-chip role-${roleVariant}`)
      chip.dataset.roleVariant = roleVariant
      chips.append(chip)
    }
    card.append(chips)
  }

  const isQuote = item.intervention?.tone === 'warn'
  const summary = element('p', item.summaryLine, isQuote ? 'progress-summary is-quote' : 'progress-summary')
  summary.title = item.summaryLine
  card.append(summary)

  if (item.tier === 'pending') {
    const auditHint = formatPendingAuditHint(slice)
    if (auditHint) {
      const hintEl = element('p', auditHint, 'progress-audit-hint muted')
      hintEl.dataset.auditHint = 'true'
      card.append(hintEl)
    }
  }

  card.append(renderProofBar(item))

  const chainOpen = ctx.expandedProgressChains.has(slice.key)
  const actionItems: GlassButtonGroupItem[] = []

  if (item.intervention) {
    const mail = item.intervention
    actionItems.push({
      label: interventionActionLabel(mail.tone),
      iconPath: 'M3 4 H13 V10.5 H7.5 L4.5 13 V10.5 H3 Z',
      iconSize: 13,
      className: 'toolbar-btn',
      dataset: { action: 'open-intervention-board' },
      onClick: () => openInterventionInBoard(ctx, mail.post, mail.task, slice.label)
    })
  }

  if (item.activeJumpMember?.jump) {
    const jumpMember = item.activeJumpMember
    const revision = ctx.snapshot.revision
    actionItems.push({
      label: jumpMember.jump === 'terminal' ? '定位终端' : '打开工作区',
      iconPath: jumpMember.jump === 'terminal'
        ? 'M3.5 5.5 L6.5 8 L3.5 10.5 M8 10.5 H12.5'
        : 'M2.5 4.5 H6.5 L8 6 H13.5 V12 H2.5 Z',
      iconSize: 13,
      className: 'ghost-btn',
      dataset: { action: 'progress-jump' },
      onClick: async (_event, btn) => {
        btn.disabled = true
        try {
          const res = await orca.plugin.request('swarm.focus', { revision, key: jumpMember.key })
          ctx.setStatus(res.result === 'unavailable' ? '终端或工作区已不可用。' : '')
        } catch {
          ctx.setStatus('定位失败。终端或工作区不可用。')
        } finally {
          btn.disabled = false
        }
      }
    })
  }

  actionItems.push({
    label: item.chain.length ? `${item.chain.length} 条推进记录` : '暂无推进记录',
    iconPath: 'M4.5 3.5 V12.5 M4.5 6 H11.5 M4.5 10 H9.5',
    iconSize: 13,
    className: `toolbar-btn progress-chain-toggle${chainOpen ? ' is-open' : ''}`,
    dataset: { action: 'toggle-causal-chain' },
    ariaExpanded: chainOpen,
    disabled: item.chain.length === 0,
    onClick: () => {
      if (ctx.expandedProgressChains.has(slice.key)) ctx.expandedProgressChains.delete(slice.key)
      else ctx.expandedProgressChains.add(slice.key)
      onRerender()
    }
  })

  actionItems.push({
    label: '核对证据',
    iconPath: 'M8 2.5 L12.5 4.5 V8 C12.5 10.8 10.6 12.8 8 13.5 C5.4 12.8 3.5 10.8 3.5 8 V4.5 Z M6 8 L7.4 9.4 L10.2 6.6',
    iconSize: 13,
    className: 'toolbar-btn',
    dataset: { action: 'progress-inspect-evidence' },
    onClick: (_event, btn) => ctx.inspectSliceEvidence(slice.key, btn)
  })

  if (slice.reportRef) {
    actionItems.push({
      label: '打开报告',
      iconPath: 'M4.5 2.5 H9.5 L12 5 V13.5 H4.5 Z M9.5 2.5 V5 H12 M6.5 8 H10 M6.5 10.5 H9',
      iconSize: 13,
      className: 'toolbar-btn',
      dataset: { action: 'progress-open-report' },
      onClick: () => void ctx.openReport(slice.key)
    })
  }

  const actions = createGlassButtonGroup({
    ariaLabel: '工作树操作',
    className: 'progress-card-actions',
    items: actionItems
  })

  card.append(actions)

  if (chainOpen && item.chain.length > 0) {
    card.append(renderCausalChain(ctx, item))
  }

  return card
}

function renderUnmappedPendingCard(ctx: SwarmViewContext, item: UnmappedProgressItem): HTMLElement {
  const card = element('article', undefined, `surface-card progress-card is-${item.tone}`)
  card.dataset.progressTier = 'pending'
  card.dataset.tone = item.tone
  const { post } = item
  if (post) card.dataset.postId = post.id

  const head = element('div', undefined, 'progress-card-head')
  const titleRow = element('div', undefined, 'progress-title-row')
  const glyph = element('span', statusGlyphForPalette(item.tone), `status-glyph is-${item.tone}`)
  glyph.setAttribute('aria-hidden', 'true')
  titleRow.append(
    glyph,
    element('strong', item.title, 'progress-title'),
    renderStatusBadge({ label: item.label, palette: item.tone })
  )
  const headRight = element('div', undefined, 'progress-head-right')
  const time = formatProgressTime(item.latestAt, item.waitingSince)
  if (time) headRight.append(element('span', time, 'progress-time muted'))
  head.append(titleRow, headRight)
  card.append(head)

  const summary = element('p', item.detail, item.tone === 'warn' ? 'progress-summary is-quote' : 'progress-summary')
  summary.title = item.detail
  card.append(summary)
  if (!post) return card

  const actions = createGlassButtonGroup({
    ariaLabel: '待处理操作',
    className: 'progress-card-actions',
    items: [
      {
        label: interventionActionLabel(item.tone),
        iconPath: 'M3 4 H13 V10.5 H7.5 L4.5 13 V10.5 H3 Z',
        iconSize: 13,
        className: 'toolbar-btn',
        dataset: { action: 'open-intervention-board' },
        onClick: () => openInterventionInBoard(ctx, post, item.task, item.title)
      },
      {
        label: '查看交接',
        iconPath: 'M4.5 2.5 H9.5 L12 5 V13.5 H4.5 Z M9.5 2.5 V5 H12 M6.5 8 H10 M6.5 10.5 H9',
        iconSize: 13,
        className: 'toolbar-btn',
        dataset: { action: 'open-intervention-detail' },
        onClick: () => void ctx.openPostDetail(post)
      }
    ]
  })
  card.append(actions)
  return card
}

function renderCompactActiveRow(
  ctx: SwarmViewContext,
  item: ProgressItem,
  latestGroup: DispatchGroup | null,
  roster: readonly RosterMember[],
  selectedKey: string | null,
  onExpand: () => void
): HTMLElement {
  const { slice } = item
  const stagePalette = resolveSliceStagePalette(slice, ctx.snapshot)
  const isSelected = selectedKey === slice.key
  const row = element('div', undefined, `progress-row-active is-${stagePalette}${isSelected ? ' is-selected' : ''}`)
  row.dataset.sliceKey = slice.key
  row.dataset.progressTier = 'active'
  row.dataset.tone = item.tone

  const mainBtn = element('button', undefined, 'progress-row-active-main')
  mainBtn.type = 'button'
  mainBtn.dataset.action = 'select-progress-slice'

  const head = element('span', undefined, 'progress-row-active-head')
  const glyph = element('span', statusGlyphForPalette(stagePalette), `status-glyph is-${stagePalette}`)
  glyph.setAttribute('aria-hidden', 'true')
  const name = element('strong', slice.label, 'progress-row-label')
  head.append(glyph, name)
  const taskTitle = resolveActiveTaskTitle(item, latestGroup, ctx.snapshot.tasks, roster, ctx.snapshot.slices)
  if (taskTitle) {
    const titleEl = element('span', taskTitle, 'progress-row-task-title muted')
    titleEl.title = taskTitle
    head.append(titleEl)
  }

  const stageText = formatActiveStageWithMeta(item, latestGroup, ctx.snapshot)
  const prLabel = formatSlicePr(slice)
  const microEvent = formatActiveMicroEvent(item)
  const timeText = formatProgressTime(item.latestAt, item.waitingSince)
  const metaText = [stageText, prLabel, microEvent, timeText].filter(Boolean).join(' · ')
  const meta = element('span', metaText, 'progress-row-active-meta muted')
  meta.title = metaText
  mainBtn.append(head, meta)
  mainBtn.addEventListener('click', () => {
    if (ctx.isDrawerViewport()) onExpand()
    else ctx.selectProgressSlice(slice.key)
  })

  const right = element('div', undefined, 'progress-row-right')
  if (item.activeJumpMember?.jump) {
    const jumpMember = item.activeJumpMember
    const revision = ctx.snapshot.revision
    const jumpBtn = element('button', undefined, 'progress-row-jump-btn')
    jumpBtn.type = 'button'
    jumpBtn.dataset.action = 'progress-row-jump'
    jumpBtn.setAttribute(
      'aria-label',
      jumpMember.jump === 'terminal' ? `定位 ${slice.label} 终端` : `打开 ${slice.label} 工作区`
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

  const expandBtn = element('button', undefined, 'progress-row-expand-btn')
  expandBtn.type = 'button'
  expandBtn.dataset.action = 'expand-active-slice'
  expandBtn.setAttribute('aria-expanded', 'false')
  expandBtn.setAttribute('aria-label', `展开 ${slice.label} 详情`)
  expandBtn.title = '展开详情'
  const chevron = element('span', undefined, 'chevron')
  chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 13))
  expandBtn.append(chevron)
  expandBtn.addEventListener('click', (event) => {
    event?.stopPropagation()
    onExpand()
  })
  right.append(expandBtn)

  row.append(mainBtn, right)
  return row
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

function renderProgressSummaryBar(
  ctx: SwarmViewContext,
  ledger: ProgressLedger,
  onRerender: () => void
): HTMLElement {
  const bar = element('div', undefined, 'progress-summary-bar')
  const pendingTone = ledger.pending.some((item) => item.tone === 'danger')
    ? 'danger'
    : ledger.pending.length > 0
      ? 'warn'
      : 'neutral'
  const hasLiveActive = ledger.active.some((item) => item.tone === 'active')
  const filters = [
    { key: 'all' as const, label: '全部', count: ledger.totalCount, tone: 'neutral' as const },
    { key: 'pending' as const, label: '待处理', count: ledger.pending.length, tone: pendingTone },
    { key: 'active' as const, label: '进行中', count: ledger.active.length, tone: hasLiveActive ? 'active' as const : 'neutral' as const },
    { key: 'passed' as const, label: '已交卷', count: ledger.passed.length, tone: 'neutral' as const }
  ]

  const filterGroup = element('div', undefined, 'progress-filter-group')
  filterGroup.setAttribute('role', 'group')
  filterGroup.setAttribute('aria-label', '按进展状态筛选')
  for (const stat of filters) {
    const pressed = ctx.progressFilter === stat.key
    const btn = element('button', undefined, 'progress-filter-pill')
    btn.type = 'button'
    btn.dataset.stat = stat.key
    btn.dataset.progressFilter = stat.key
    btn.setAttribute('aria-pressed', String(pressed))
    const numClass = stat.tone === 'neutral'
      ? 'progress-summary-num'
      : `progress-summary-num is-${stat.tone}`
    btn.append(
      element('span', stat.label, 'progress-summary-label'),
      element('strong', stat.key === 'pending' && partialProjectAttention(ctx.snapshot)
        ? (stat.count ? `≥${stat.count}` : '未知') : String(stat.count), numClass)
    )
    btn.addEventListener('click', () => {
      if (ctx.progressFilter === stat.key) return
      ctx.progressFilter = stat.key
      onRerender()
    })
    filterGroup.append(btn)
  }

  const indicators = element('div', undefined, 'progress-baseline-indicators')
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
  indicators.append(mainEl)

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
    const reason = item.reason === 'shared-worktree' ? '归属不唯一' : '不属于本运行'
    li.append(
      element('strong', item.label),
      document.createTextNode(` · ${ALERT_LABELS[item.kind]}（${reason}）`)
    )
    list.append(li)
  }

  panel.append(head, list)
  return panel
}

function focusSliceTarget(host: HTMLElement, sliceKey: string, selector: string) {
  if (typeof host.querySelectorAll !== 'function') return
  for (const el of Array.from(host.querySelectorAll<HTMLElement>('[data-slice-key]'))) {
    if (el.dataset.sliceKey !== sliceKey) continue
    const target = selector ? el.querySelector<HTMLElement>(selector) : el
    if (target && typeof target.focus === 'function') {
      target.focus()
      return
    }
  }
}

function renderCalmPassedRow(
  ctx: SwarmViewContext,
  item: ProgressItem,
  selectedKey: string | null,
  onExpand: () => void
): HTMLElement {
  const { slice, verifiedPass } = item
  const isSelected = selectedKey === slice.key
  const row = element('div', undefined, `progress-row-passed is-${verifiedPass ? 'pass' : 'neutral'}${isSelected ? ' is-selected' : ''}`)
  row.dataset.sliceKey = slice.key
  row.dataset.progressTier = item.tier

  const leftBtn = element('button', undefined, 'progress-row-passed-main')
  leftBtn.type = 'button'
  leftBtn.dataset.action = 'select-progress-slice'
  const isGoverned = slice.tier !== null || slice.verify !== 'unknown'
  const glyphPalette = verifiedPass ? 'pass' : item.hasReportedEvidence ? 'submitted' : 'neutral'
  const glyph = element('span', statusGlyphForPalette(glyphPalette), `status-glyph is-${glyphPalette}`)
  glyph.setAttribute('aria-hidden', 'true')
  const name = element('strong', slice.label, 'progress-row-label')
  const statusText = slice.explore ? `· ${formatSliceStageSummary(slice)}` : verifiedPass
    ? `· 已验审 ${slice.head ?? ''}`.trim()
    : hasBlockingDeliveryGap(slice) ? '· 有交付缺口'
    : item.hasReportedEvidence
      ? (isGoverned ? '· 已交卷（待验审）' : '· 已交卷')
      : item.tier === 'archived'
        ? `· 已归档${slice.head ? ` ${slice.head}` : ''}`
        : `· ${formatSliceStageSummary(slice)}`
  const statusEl = element('span', statusText, verifiedPass ? 'progress-row-status is-pass mono' : 'progress-row-status muted')
  leftBtn.append(glyph, name, statusEl)
  leftBtn.addEventListener('click', () => {
    if (ctx.isDrawerViewport()) onExpand()
    else ctx.selectProgressSlice(slice.key)
  })

  const right = element('div', undefined, 'progress-row-right')
  const time = formatProgressTime(item.latestAt, item.waitingSince)
  if (time) right.append(element('span', time, 'progress-time muted'))
  const prLabel = formatSlicePr(slice)
  if (prLabel) {
    right.append(element('span', prLabel, 'pr-tag mono'))
  }
  const showCiReady = slice.ci?.status === 'ready' || (!slice.ci && item.hasCiReady)
  if (showCiReady) {
    const ciPalette = verifiedPass ? 'pass' : 'warn'
    const ciBadge = renderStatusBadge({ label: verifiedPass ? 'CI 就绪' : 'CI 就绪·未验审', palette: ciPalette })
    right.append(ciBadge)
  } else if (!prLabel && item.hasPr) {
    const prBadge = renderStatusBadge({ label: 'PR', palette: 'neutral' })
    right.append(prBadge)
  }

  const expandBtn = element('button', undefined, 'progress-row-expand-btn')
  expandBtn.type = 'button'
  expandBtn.dataset.action = 'expand-passed-slice'
  expandBtn.setAttribute('aria-expanded', 'false')
  expandBtn.setAttribute('aria-label', `展开 ${slice.label} 详情`)
  expandBtn.title = '展开详情'
  const chevron = element('span', undefined, 'chevron')
  chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 13))
  expandBtn.append(chevron)
  expandBtn.addEventListener('click', (event) => {
    event?.stopPropagation()
    onExpand()
  })
  right.append(expandBtn)

  row.append(leftBtn, right)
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

function renderProgressList(ctx: SwarmViewContext, host: HTMLElement) {
  host.replaceChildren()
  const ledger = buildProgressLedger(ctx.snapshot)
  const rerender = () => renderProgressList(ctx, host)

  if (ledger.totalCount === 0) {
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
      element('p', '尚未发现子工作树或交付任务。可切换到成员与工作树或交接记录查看全局状态。', 'empty-guide-body')
    )
    host.append(empty)
    return
  }

  const selectedKey = activeSelectedSliceKey(ctx)
  const dispatchGroups = buildDispatchGroups(ctx.snapshot)
  const roster = normalizedRoster(ctx.snapshot)

  const renderCollapsibleItem = (
    expanded: Set<string>,
    item: ProgressItem,
    expandAction: 'expand-active-slice' | 'expand-passed-slice',
    renderCollapsed: (onExpand: () => void) => HTMLElement
  ): HTMLElement => {
    const key = item.slice.key
    if (expanded.has(key)) {
      return renderExpandedCard(ctx, item, () => {
        expanded.delete(key)
        rerender()
        focusSliceTarget(host, key, `[data-action="${expandAction}"]`)
      }, rerender, selectedKey)
    }
    return renderCollapsed(() => {
      expanded.add(key)
      rerender()
      focusSliceTarget(host, key, '[data-action="collapse-progress-card"]')
    })
  }

  host.append(renderProgressSummaryBar(ctx, ledger, rerender))
  const extPanel = renderExternalAlertsPanel(ctx, rerender)
  if (extPanel) host.append(extPanel)

  const filter = ctx.progressFilter
  const showPending = filter === 'all' || filter === 'pending'
  const showActive = filter === 'all' || filter === 'active'
  const showPassed = filter === 'all' || filter === 'passed'
  const showArchived = filter === 'all'

  if (showPending && ledger.pending.length > 0) {
    const section = element('section', undefined, 'progress-tier progress-tier-pending')
    section.dataset.tier = 'pending'
    const head = element('div', undefined, 'progress-tier-head')
    head.append(element('h2', '待处理', 'progress-tier-title'))
    const stack = element('div', undefined, 'progress-card-stack')
    for (const item of ledger.pending) {
      stack.append(item.slice ? renderExpandedCard(ctx, item, null, rerender, selectedKey) : renderUnmappedPendingCard(ctx, item))
    }
    section.append(head, stack)
    host.append(section)
  }

  if (showActive && ledger.active.length > 0) {
    const section = element('section', undefined, 'progress-tier progress-tier-active')
    section.dataset.tier = 'active'
    const head = element('div', undefined, 'progress-tier-head')
    head.append(element('h2', '进行中', 'progress-tier-title'))
    const stack = element('div', undefined, 'progress-card-stack progress-active-stack')
    for (const item of ledger.active) {
      const latestGroup = resolveSliceLatestGroup(item.slice, dispatchGroups, ctx.snapshot.tasks, roster, ctx.snapshot.slices)
      stack.append(renderCollapsibleItem(
        ctx.expandedActiveSlices,
        item,
        'expand-active-slice',
        (onExpand) => renderCompactActiveRow(ctx, item, latestGroup, roster, selectedKey, onExpand)
      ))
    }
    section.append(head, stack)
    host.append(section)
  }

  if (showPassed && ledger.passed.length > 0) {
    const section = element('section', undefined, 'progress-tier progress-tier-passed')
    section.dataset.tier = 'passed'
    const head = element('div', undefined, 'progress-tier-head')
    head.append(element('h2', '已通过 / 已交卷', 'progress-tier-title'))
    const stack = element('div', undefined, 'progress-card-stack')
    for (const item of ledger.passed) {
      stack.append(renderCollapsibleItem(
        ctx.expandedPassedSlices,
        item,
        'expand-passed-slice',
        (onExpand) => renderCalmPassedRow(ctx, item, selectedKey, onExpand)
      ))
    }
    section.append(head, stack)
    host.append(section)
  }

  if (filter !== 'all') {
    const emptyCount = filter === 'pending'
      ? ledger.pending.length
      : filter === 'active'
        ? ledger.active.length
        : ledger.passed.length
    if (emptyCount === 0) {
      const emptyLabels = { pending: '待处理', active: '进行中', passed: '已交卷' } as const
      const emptyBox = element('div', undefined, 'progress-filter-empty muted')
      emptyBox.append(element('span', filter === 'pending' && partialProjectAttention(ctx.snapshot)
        ? '已检查范围内暂无待处理项。' : `当前筛选下暂无${emptyLabels[filter]}项。`))
      const resetBtn = element('button', '查看全部', 'link-btn')
      resetBtn.type = 'button'
      resetBtn.dataset.action = 'reset-progress-filter'
      resetBtn.addEventListener('click', () => {
        ctx.progressFilter = 'all'
        rerender()
      })
      emptyBox.append(resetBtn)
      host.append(emptyBox)
    }
  }

  if (showArchived && ledger.archived.length > 0) {
    const section = element('section', undefined, 'progress-tier progress-tier-archived')
    section.dataset.tier = 'archived'
    const toggle = element('button', undefined, 'retired-toggle progress-archived-toggle')
    toggle.type = 'button'
    toggle.dataset.action = 'toggle-archived-progress'
    toggle.setAttribute('aria-expanded', String(ctx.archivedProgressExpanded))
    const label = element('span', undefined, 'retired-label')
    label.append(element('span', '已归档 / 历史'), element('span', String(ledger.archived.length), 'muted'))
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
      for (const item of ledger.archived) {
        stack.append(renderCollapsibleItem(
          ctx.expandedPassedSlices,
          item,
          'expand-passed-slice',
          (onExpand) => renderCalmPassedRow(ctx, item, selectedKey, onExpand)
        ))
      }
      section.append(stack)
    }
    host.append(section)
  }
}

export function createProgressMount(ctx: SwarmViewContext): ProgressMount {
  const root = element('div', undefined, 'progress-view')
  const listHost = element('div', undefined, 'progress-ledger')
  root.append(listHost)
  renderProgressList(ctx, listHost)
  return { root, listHost }
}

export function renderProgress(ctx: SwarmViewContext) {
  if (ctx.progressMount && ctx.contentEl.contains(ctx.progressMount.root)) {
    renderProgressList(ctx, ctx.progressMount.listHost)
    return
  }
  ctx.contentEl.replaceChildren()
  ctx.progressMount = createProgressMount(ctx)
  ctx.contentEl.append(ctx.progressMount.root)
}
