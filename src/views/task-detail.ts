import { element } from '../frame.ts'
import { normalizedRoster } from '../graph-state.ts'
import { sameEmbeddedModel, taskOutcome } from '../protocol.ts'
import type { BoardPost, ModelEvidence, ModelSettings, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'
import type { ProgressFilter, SwarmViewContext } from './context.ts'
import {
  clipPathLine,
  currentTaskDispatch,
  currentTaskMemberKeys,
  formatClock,
  formatEngineModel,
  formatSlicePr,
  formatSliceStageSummary,
  hasBlockingDeliveryGap,
  isLiveOpenStartedReview,
  isRunningVerification,
  isSuccessfulWorkReport,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  nextStepSuggestion,
  openInterventions,
  paletteToSemanticTone,
  postConflictsWithTaskAttempt,
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveRoleChipVariant,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  sliceReviewHistory,
  statusGlyphForPalette,
  verifyBadgeLabel,
  verificationCheckViews
} from './format.ts'
import type { BadgePalette, OpenIntervention, SemanticTone } from './format.ts'
import { createGlassButtonGroup } from './glass.ts'
import type { GlassButtonGroupItem } from './glass.ts'
import type { ProgressItem, ProgressLedger, ProgressTier, UnmappedProgressItem } from './progress.ts'

export const NO_WORKTREE_EVIDENCE = '暂无可归属到本次派工的工作树与检查记录。'

export type TaskSelection = { scope: string; choice: 'auto'; target?: string } |
  { scope: string; choice: 'manual' | 'closed'; target: string }

export type DeliveryAttention = 'human' | 'exception' | 'normal'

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
  intervention: OpenIntervention | null
  latestAt: number | null
  waitingSince: number | null
  ended: boolean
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

export type StageStep = {
  phase: 'planning' | 'implementation' | 'verification' | 'review' | 'ci' | 'release'
  label: string
  state: 'ok' | 'current' | 'ask' | 'fail' | 'pending'
}

export type CheckSummaryItem = {
  label: string
  statusText: string
  tone: 'pass' | 'fail' | 'running' | 'warn' | 'muted'
}

export function progressScope(snapshot: Snapshot, filter: ProgressFilter) {
  return JSON.stringify([snapshot.stream, snapshot.project, snapshot.selectedRun, filter])
}

function lanePriority(lane: ProgressTier): number {
  if (lane === 'pending') return 0
  if (lane === 'active') return 1
  if (lane === 'passed') return 2
  return 3
}

function bestTaskForProgressItem(
  snapshot: Snapshot,
  item: ProgressItem,
  roster: readonly RosterMember[]
): SwarmTask | null {
  const bound = item.tasks.filter((task) => task.detail)
  const candidates = bound.length ? bound : item.tasks
  if (!candidates.length) return null
  const rank = (task: SwarmTask) => {
    const state = resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices).kind
    if (task.detail?.gateQuestion || state === 'blocked') return 0
    if (state === 'active' || state === 'waiting' || state === 'pending') return 1
    if (state === 'reported') return 2
    return 3
  }
  return [...candidates].sort((a, b) =>
    rank(a) - rank(b) ||
    Number(Boolean(b.detail)) - Number(Boolean(a.detail)) ||
    (b.at ?? b.completedAt ?? -1) - (a.at ?? a.completedAt ?? -1) ||
    (b.completedAt ?? -1) - (a.completedAt ?? -1)
  )[0] ?? null
}

function taskHeading(text: string | undefined): string {
  const line = text?.trim() || ''
  return /^(?:kickoff bar(?:\s*\([^)]*\))?|orca delivery contract|\[?task\]?|任务目标|工作约定)$/i.test(line) ? '' : line
}

type DeliveryTarget = Omit<DeliveryEntry, 'attention' | 'guidance' | 'participants' | 'jumpMember'>
type DeliveryEntries = { primary: DeliveryEntry[]; archived: DeliveryEntry[]; all: DeliveryEntry[] }

export function filterDeliveryEntries(entries: DeliveryEntries, filter: ProgressFilter): DeliveryEntries {
  if (filter === 'all') return entries
  const primary = entries.all.filter((entry) => entry.lane === filter)
  return { primary, archived: [], all: primary }
}

export function buildDeliveryEntries(snapshot: Snapshot, ledger: ProgressLedger, filter: ProgressFilter): DeliveryEntries {
  const roster = normalizedRoster(snapshot)
  const interventions = openInterventions(snapshot)
  const isRetiredRun = snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)
  const usedTaskIds = new Set<string>()

  const makeFromProgress = (item: ProgressItem): DeliveryTarget => {
    const task = bestTaskForProgressItem(snapshot, item, roster)
    if (task) usedTaskIds.add(task.id)
    const intervention = item.intervention ??
      (task ? interventions.find((entry) => entry.task?.id === task.id) ?? null : null)
    const promotedPending = Boolean(task?.detail?.gateQuestion) && !isRetiredRun && item.tier !== 'pending'
    const lane: ProgressTier = promotedPending ? 'pending' : item.tier
    const tone: SemanticTone = promotedPending && item.tone !== 'danger' ? 'warn' : item.tone
    const ended = isRetiredRun || lane === 'archived' || Boolean(item.slice.ci?.merged)
    const title = taskHeading(task?.title) || item.slice.label
    return {
      id: task?.detail ? task.id : `slice:${item.slice.key}`,
      lane,
      tone,
      title,
      worktreeLabel: item.slice.label,
      slice: item.slice,
      progress: item,
      unmapped: null,
      task,
      intervention,
      latestAt: item.latestAt ?? task?.completedAt ?? task?.at ?? null,
      waitingSince: item.waitingSince,
      ended,
      priority: lanePriority(lane)
    }
  }

  const makeFromUnmapped = (item: UnmappedProgressItem): DeliveryTarget => {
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

  const targets: DeliveryTarget[] = []
  for (const row of ledger.pending) {
    targets.push(row.slice ? makeFromProgress(row) : makeFromUnmapped(row))
  }
  for (const row of ledger.active) targets.push(makeFromProgress(row))
  for (const row of ledger.passed) targets.push(makeFromProgress(row))
  for (const row of ledger.archived) targets.push(makeFromProgress(row))

  for (const task of snapshot.tasks) {
    if (!task.detail || usedTaskIds.has(task.id)) continue
    const intervention = interventions.find((entry) => entry.task?.id === task.id) ?? null
    const state = resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices).kind
    const ongoing = state === 'active' || state === 'waiting' || state === 'pending'
    const lane: ProgressTier = isRetiredRun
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
      id: task.id,
      lane,
      tone,
      title: taskHeading(task.title) || '任务',
      worktreeLabel: null,
      slice: null,
      progress: null,
      unmapped: null,
      task,
      intervention,
      latestAt: task.completedAt ?? task.at ?? null,
      waitingSince: intervention?.tone === 'warn' ? intervention.post.at : null,
      ended: isRetiredRun || lane === 'archived',
      priority: lanePriority(lane)
    })
  }

  const severityRank = (tone: SemanticTone) =>
    tone === 'danger' ? 0 : tone === 'warn' ? 1 : tone === 'active' ? 2 : tone === 'pass' ? 3 : 4
  const raw = targets.map((entry): DeliveryEntry => {
    const participants = resolveParticipants(snapshot, entry)
    const guidance = resolveDeliveryNextStep(snapshot, entry)
    const attention = entry.ended ? 'normal' : guidance.isWaitingOnHuman ? 'human'
      : entry.lane === 'pending' || guidance.decisionHeadline !== null ? 'exception' : 'normal'
    const primary = guidance.owner === '终审成员' ? participants.reviewer
      : guidance.owner === 'PR 监听' ? participants.watchPr : participants.implementer
    const assignedJump = primary?.jump && !primary.retired ? primary : null
    const jumpMember = entry.ended ? null : entry.task?.detail ? assignedJump : entry.progress?.activeJumpMember ?? null
    return { ...entry, attention, participants, guidance, jumpMember }
  })
  raw.sort((a, b) =>
    a.priority - b.priority ||
    (a.lane === 'pending' ? severityRank(a.tone) - severityRank(b.tone) : 0) ||
    Number(Boolean(b.progress)) - Number(Boolean(a.progress)) ||
    (b.latestAt ?? -1) - (a.latestAt ?? -1)
  )

  const liveEntries = raw.filter((entry) => entry.lane !== 'archived')
  const archivedEntries = raw.filter((entry) => entry.lane === 'archived')

  return filterDeliveryEntries({
    primary: liveEntries.length ? liveEntries : archivedEntries,
    archived: liveEntries.length ? archivedEntries : [],
    all: raw
  }, filter)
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

function repairAcknowledgment(snapshot: Snapshot, entry: DeliveryTarget, judgment: ReturnType<typeof resolveSliceReviewJudgment>) {
  const { task, slice } = entry
  if (entry.ended || !task?.detail?.attemptMember || taskOutcome(task) !== 'active' ||
      !slice?.head || slice.lastRound?.head !== slice.head || judgment.kind !== 'settled-fail' || judgment.at === null) return null
  const { attemptMember, recentPosts } = task.detail
  const rejectedAt = judgment.at
  const currentDispatch = currentTaskDispatch(snapshot, task)
  return snapshot.board.find((post) => post.kind === 'inbox' && post.taskId === task.id &&
    (recentPosts.includes(post.id) || (currentDispatch !== null && post.dispatchId === currentDispatch)) &&
    post.member === attemptMember && post.at > rejectedAt &&
    (!post.sliceKey || post.sliceKey === slice.key) && (!post.head || post.head === slice.head) &&
    /^(?:message|status|handoff|reply)$/i.test(post.type) &&
    /^(?:我)?(?:已接手(?:本轮)?返工|已开始(?:本轮)?修复)(?:[。！：，\s]|$)/.test(post.body.trim())) ?? null
}

function resolveDeliveryNextStep(snapshot: Snapshot, entry: DeliveryTarget): DeliveryGuidance {
  const { slice, task, intervention } = entry
  const detail = task?.detail
  const gateQuestion = detail?.gateQuestion?.trim() || null
  const isCiBlocked = intervention?.label === 'CI 受阻'

  if (slice?.ci?.merged || entry.ended) {
    return {
      owner: slice?.ci?.merged ? '已完成' : '历史记录',
      action: slice?.ci?.merged ? nextStepSuggestion(slice, snapshot) : buildDeliveryConclusion(entry)?.replace(/^.+? · /, '') || '历史运行已结束。',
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
      owner: slice?.stage === 4 ? '工作树执行者 / 负责人' : '负责人',
      action: '按阻塞原因修复并推送后重新触发 CI 检查，或在交接原文中复核。',
      isWaitingOnHuman: false,
      decisionHeadline: intervention.detail,
      decisionKind: 'ci-blocked'
    }
  }

  if (intervention) {
    const isAsk = intervention.tone === 'warn'
    return {
      owner: '负责人',
      action: isAsk ? '在原会话中答复成员提问。' : '查看受阻上报并协调排障。',
      isWaitingOnHuman: true,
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
    const judgment = resolveSliceReviewJudgment(slice)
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
    const gate1 = slice.stage === 0 && slice.tier === 'L3'
    const readyAlert = snapshot.alerts.some((alert) => alert.kind === 'gate2' && alert.slice === slice.key)
    const gate2 = slice.stage === 5 && isSliceVerifiedPass(slice) &&
      (slice.ci ? slice.ci.status === 'ready' : slice.pr == null || readyAlert || entry.progress?.hasCiReady)
    if (gate1 || gate2) {
      return {
        owner: '负责人',
        action: nextStepSuggestion(slice, snapshot),
        isWaitingOnHuman: true,
        decisionHeadline: gate1 ? '等待 Gate 1 规划与范围边界确认。'
          : slice.baselineStatus === 'remote_unverified' ? '放行前，请确认远端基线及交付门禁。'
            : slice.pr ? `是否放行并合并 PR #${slice.pr}？` : '是否确认放行与收口？',
        decisionKind: 'gate'
      }
    }
    if (isFailedReview(judgment)) {
      const acknowledgment = repairAcknowledgment(snapshot, entry, judgment)
      return {
        owner: acknowledgment ? '工作树执行者' : '主控 / 工作树执行者',
        action: acknowledgment ? '工作树执行者已接手返工，提交后重新验证并发起复审。'
          : `接手未确认。${nextStepSuggestion(slice, snapshot)}`,
        isWaitingOnHuman: false,
        decisionHeadline: slice.blockingFindings[0] ?? judgment.label,
        decisionKind: 'blocker'
      }
    }
    const owner = judgment.kind === 'in-progress'
      ? '终审成员'
      : slice.ci?.status === 'waiting'
        ? 'PR 监听'
        : slice.stage === 1 || slice.stage === 2 || slice.verify === 'fail' || slice.verify === 'pending' || slice.verify === 'stale' || slice.verify === 'invalid'
          ? '工作树执行者'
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
  const state = task ? resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices) : null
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
      owner: '负责人',
      action: '排查受阻原因后决定是否重试或调整方案。',
      isWaitingOnHuman: true,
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

export function buildStageRail(slice: Slice, entry: DeliveryEntry): StageStep[] | null {
  if (slice.explore || slice.stage === null) return null
  if (entry.ended && !slice.ci?.merged && !isSliceVerifiedPass(slice) && slice.verify === 'unknown' && slice.crossReview === 'unknown') {
    return null
  }
  const judgment = resolveSliceReviewJudgment(slice)
  const isCiBlocked = Boolean(entry.intervention && entry.intervention.label === 'CI 受阻')
  const isAsk = entry.guidance.decisionKind === 'question'
  const showGate1 = slice.tier === 'L3'

  const verifyDone = slice.verify === 'pass'
  const verifyFail = slice.verify === 'fail' || slice.verify === 'invalid'
  const verifyRunning = isRunningVerification(slice) || slice.verify === 'pending'

  const reviewDone = judgment.kind === 'pass'
  const reviewFail = isSliceCircuitOpen(slice) || slice.crossReview === 'fail' ||
    judgment.kind === 'settled-fail' || judgment.kind === 'unsettled-fail' ||
    judgment.kind === 'invalid-receipt' || judgment.kind === 'invalid-report'
  const reviewRunning = judgment.kind === 'in-progress'

  const ciDone = Boolean(slice.ci?.merged || slice.ci?.status === 'ready' || (!slice.ci && entry.progress?.hasCiReady))
  const ciFail = isCiBlocked || Boolean(slice.mergeRestriction)
  const ciAsk = slice.ci?.status === 'unconfirmed'
  const ciRunning = slice.ci?.status === 'waiting' || (slice.stage === 4 && !ciDone && !ciFail && !ciAsk)

  const confirmDone = Boolean(slice.ci?.merged)
  const confirmAsk = entry.guidance.decisionKind === 'gate' && slice.stage === 5

  const implDone = verifyDone || verifyRunning || verifyFail || reviewDone || reviewRunning || reviewFail || (slice.stage >= 2 && Boolean(slice.head))
  const implState: StageStep['state'] = implDone
    ? 'ok'
    : slice.stage === 1
      ? (isAsk ? 'ask' : 'current')
      : 'pending'

  const steps: StageStep[] = []
  if (showGate1) {
    steps.push({
      phase: 'planning', label: '规划',
      state: slice.stage === 0 ? 'ask' : 'ok'
    })
  }
  steps.push(
    { phase: 'implementation', label: '实现', state: implState },
    {
      phase: 'verification', label: '验证',
      state: verifyFail ? 'fail' : verifyRunning ? 'current' : verifyDone ? 'ok' : slice.stage === 2 ? 'current' : 'pending'
    },
    {
      phase: 'review', label: '终审',
      state: reviewFail ? 'fail' : reviewRunning ? 'current' : reviewDone ? 'ok' : slice.stage === 3 ? (hasBlockingDeliveryGap(slice) ? 'ask' : 'current') : 'pending'
    },
    {
      phase: 'ci', label: 'PR/CI',
      state: ciFail ? 'fail' : ciAsk ? 'ask' : ciDone ? 'ok' : ciRunning ? 'current' : 'pending'
    },
    {
      phase: 'release', label: '确认',
      state: confirmDone ? 'ok' : confirmAsk ? 'ask' : 'pending'
    }
  )
  return steps
}

export function buildKeyChecks(slice: Slice, entry: DeliveryEntry): CheckSummaryItem[] {
  if (slice.explore) return []
  const items: CheckSummaryItem[] = verificationCheckViews(slice).map(({ name, label, tone }) =>
    ({ label: name, statusText: label, tone }))
  if (!items.length && slice.verify !== 'unknown') {
    const tone = slice.verify === 'pass' ? 'pass' : slice.verify === 'fail' || slice.verify === 'invalid' ? 'fail'
      : slice.verify === 'pending' ? 'running' : 'warn'
    items.push({ label: '本地验证', statusText: verifyBadgeLabel(slice), tone })
  } else if (!items.length && slice.stage !== null && slice.stage >= 1) {
    items.push({ label: '本地验证', statusText: '缺结果 / 未验证', tone: 'muted' })
  }

  const judgment = resolveSliceReviewJudgment(slice)
  if (judgment.kind !== 'not-started' || slice.verify === 'pass') {
    const reviewLabel = judgment.round !== null ? `终审 R${judgment.round}` : '独立终审'
    const rTone: CheckSummaryItem['tone'] = judgment.kind === 'pass'
      ? judgment.tone === 'warn' ? 'warn' : 'pass'
      : judgment.kind === 'in-progress'
        ? 'running'
        : judgment.kind === 'settled-fail' || judgment.kind === 'unsettled-fail' || judgment.kind === 'invalid-receipt' || judgment.kind === 'invalid-report' || isSliceCircuitOpen(slice)
          ? 'fail'
          : judgment.kind === 'not-started'
            ? 'muted'
            : 'warn'
    items.push({ label: reviewLabel, statusText: judgment.badgeLabel, tone: rTone })
  }

  const isCiBlocked = Boolean(entry.intervention && entry.intervention.label === 'CI 受阻')
  if (slice.ci?.merged) {
    items.push({ label: 'PR / CI', statusText: 'PR 已合并', tone: 'pass' })
  } else if (isCiBlocked) {
    items.push({ label: 'CI', statusText: '受阻', tone: 'fail' })
  } else if (slice.mergeRestriction) {
    items.push({ label: 'CI', statusText: '通过 · 合并受限', tone: 'warn' })
  } else if (slice.ci?.status === 'unconfirmed') {
    items.push({ label: 'CI', statusText: '曾就绪，待核实', tone: 'warn' })
  } else if (slice.ci?.status === 'waiting') {
    items.push({ label: 'CI', statusText: '运行中 / 等待结果', tone: 'running' })
  } else if (slice.ci?.status === 'ready') {
    items.push({ label: 'CI', statusText: isSliceVerifiedPass(slice) ? '已通过' : '已就绪 · 待验审', tone: isSliceVerifiedPass(slice) ? 'pass' : 'warn' })
  } else if (slice.ci?.status === 'closed') {
    items.push({ label: 'PR', statusText: '已关闭或合并', tone: 'muted' })
  }

  return items
}

function buildDeliveryConclusion(entry: DeliveryTarget): string | null {
  const { slice, progress, task, ended } = entry
  if (slice?.explore) return null
  if (!ended && entry.lane !== 'passed') return null
  if (slice?.ci?.merged) return '已合并 · PR 已合并入目标分支'
  if (slice && isSliceVerifiedPass(slice)) {
    if (slice.ci?.status === 'ready') return '已通过 · 本地验证、跨家族终审与 CI 均通过，尚无合并记录'
    return '已通过 · 本地验证与跨家族终审均通过，尚无合并记录'
  }
  const reported = task ? taskOutcome({ state: task.state, completedAt: null }) === 'passed' ||
    (taskOutcome(task) !== 'failed' && progress?.chain.some(({ post }) => post?.taskId === task.id &&
      isSuccessfulWorkReport(post)))
    : progress?.hasReportedEvidence
  if (reported) {
    return ended
      ? '任务回报 · 执行者已交卷，运行已结束且未见合并记录'
      : '任务回报 · 执行者已交卷，尚无双验或合并记录'
  }
  if (ended) return '已结束 · 已归档，未见交付完成记录'
  return null
}

function resolveParticipants(snapshot: Snapshot, entry: DeliveryTarget) {
  const { task, slice } = entry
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
  const implementer = pick('implementer', assigned) ??
    (task?.detail?.attemptMember === undefined ? pick('implementer', team) : undefined)
  const reviewTeam = team.filter((person) => person.role === 'reviewer')
  const reviewer = task?.detail?.canPreviewReview ? undefined
    : pick('reviewer', assigned) ?? (slice ? reviewParticipant(snapshot, slice, reviewTeam, task) : undefined)
      ?? (task?.detail ? undefined : pick('reviewer', reviewTeam))
  const watchTeam = !task?.detail || entry.ended ? team : slice?.ci ? team.filter((person) => !person.retired) : []
  const watchPr = pick('watch-pr', assigned) ?? pick('watch-pr', watchTeam)
  return { implementer, reviewer, watchPr, coordinator: pick('main', assigned), member: pick('member', assigned) }
}

function reviewParticipant(snapshot: Snapshot, slice: Slice, reviewers: readonly RosterMember[], task: SwarmTask | null) {
  const judgment = resolveSliceReviewJudgment(slice)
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

type RecentProgressEvent = {
  id: string
  at: number | null
  label: string
  detail: string | null
  tone: SemanticTone
  post: BoardPost | null
}

function buildRecentProgressEvents(snapshot: Snapshot, entry: DeliveryEntry) {
  const { task, progress, intervention } = entry
  const posts = new Map(snapshot.board.map((post) => [post.id, post]))
  const sourcePosts = (task?.detail?.recentPosts ?? []).flatMap((id) => {
    const post = posts.get(id)
    return post && task && post.taskId === task.id && !postConflictsWithTaskAttempt(snapshot, post, task) ? [post] : []
  })
  if (intervention && !sourcePosts.some((post) => post.id === intervention.post.id)) sourcePosts.push(intervention.post)

  const events: RecentProgressEvent[] = progress?.chain.flatMap((node) => {
    if (task && node.kind === 'task' && node.id !== `task:${task.id}`) return []
    if (task && task.at !== null && node.at !== null && node.at < task.at) return []
    if (task && node.post?.kind === 'inbox' && node.post.taskId !== null && node.post.taskId !== task.id) return []
    return [{
      id: node.id, at: node.at, label: node.title,
      detail: node.kind === 'task' && task?.detail ? null : node.blockingExcerpt ?? node.detail ?? node.meta,
      tone: node.tone, post: node.post
    }]
  }) ?? []
  for (const post of sourcePosts) {
    if (events.some((event) => event.post?.id === post.id)) continue
    events.push({
      id: `post:${post.id}`, at: post.at, label: post.subject,
      detail: post.body && post.body !== post.subject ? clipPathLine(post.body, 110) : null,
      tone: 'neutral', post
    })
  }
  events.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
  const seen = new Set<string>()
  const report = task?.detail?.report
  const repair = entry.slice && repairAcknowledgment(snapshot, entry, resolveSliceReviewJudgment(entry.slice))
  const items = events.filter((event) => {
    const { post, label, detail } = event
    if (repair && post?.id === repair.id) return false
    if (entry.guidance.decisionHeadline && detail === entry.guidance.decisionHeadline) return false
    const key = reportMatchesPost(report, post) ? `report:${report}` : event.id
    if (seen.has(key)) return false
    seen.add(key)
    return Boolean(label || detail)
  }).slice(0, 3)
  return { items }
}

export function buildDeliveryDetail(snapshot: Snapshot, entry: DeliveryEntry) {
  const { slice, guidance } = entry
  const review = slice ? resolveSliceReviewJudgment(slice) : null
  const currentRound = review && review.kind !== 'stale' && review.kind !== 'not-started' ? review.round : null
  const stageScope = [snapshot.stream, snapshot.project, snapshot.selectedRun, entry.id]
  const stages = slice ? buildStageRail(slice, entry)?.map((step) => ({
    ...step,
    id: JSON.stringify([...stageScope, step.phase,
      step.phase === 'verification' || step.phase === 'review' ? slice.head : null,
      step.phase === 'review' ? currentRound : null]),
    defaultOpen: step.state === 'current' || step.state === 'fail' || step.state === 'ask',
    result: step.phase === 'verification' ? verifyBadgeLabel(slice)
      : step.phase === 'review' ? review?.badgeLabel ?? null : null
  })) ?? null : null
  const resolvedPriorBlocking = review?.kind === 'pass' && slice?.head && slice.lastRound?.head === slice.head &&
    slice.lastRound.status === 'VERIFIED' && slice.lastRound.verdict === 'PASS'
    ? slice.lastRound.attribution?.priorBlockingResolved ?? null : null
  return {
    attention: entry.attention,
    guidance,
    stages,
    checks: slice ? buildKeyChecks(slice, entry) : [],
    verification: slice ? verificationCheckViews(slice) : [],
    review,
    reviewReusedFrom: review?.kind === 'pass' ? slice?.reviewReusedFrom ?? null : null,
    rounds: slice ? sliceReviewHistory(snapshot, slice).map((item) => ({
      ...item,
      roundKey: item.head !== null && item.round !== null ? JSON.stringify([...stageScope, item.head, item.round]) : null
    })) : [],
    resolvedPriorBlocking,
    repair: slice && review && isFailedReview(review) ? {
      acknowledgment: repairAcknowledgment(snapshot, entry, review),
      reason: slice.blockingFindings[0] ?? null
    } : null,
    participants: entry.participants,
    recent: buildRecentProgressEvents(snapshot, entry),
    conclusion: buildDeliveryConclusion(entry)
  }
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

export type FocusCardCallbacks = {
  isMultiItem: boolean
  isSelected: boolean
  formatTime: (latestAt: number | null, waitingSince: number | null) => string | null
  renderProofBar: (item: ProgressItem) => HTMLElement
  renderCausalChain: (ctx: SwarmViewContext, item: ProgressItem) => HTMLElement
  interventionActionLabel: (tone: 'danger' | 'warn') => string
  openIntervention: (ctx: SwarmViewContext, post: BoardPost, task: SwarmTask | null, fallbackLabel: string) => void
  onCollapse?: () => void
  onRerender: () => void
}

export function deliveryStage(snapshot: Snapshot, entry: DeliveryEntry): { label: string; palette: BadgePalette } {
  const { slice, task } = entry
  if (entry.guidance.decisionKind === 'question') return { label: '待决定', palette: 'warn' }
  if (slice?.ci?.merged) return { label: 'PR 已合并', palette: 'pass' }
  if (slice && entry.ended && !isSliceCircuitOpen(slice)) {
    return isSliceVerifiedPass(slice) ? { label: '已通过', palette: 'pass' } : { label: '已结束', palette: 'neutral' }
  }
  if (slice) {
    const judgment = resolveSliceReviewJudgment(slice)
    if (isFailedReview(judgment) && !isSliceCircuitOpen(slice) && !entry.ended) {
      return repairAcknowledgment(snapshot, entry, judgment)
        ? { label: '返工中', palette: 'active' }
        : { label: judgment.round === null ? '终审退回' : `R${judgment.round} 退回`, palette: 'danger' }
    }
  }
  const label = slice ? formatSliceStageSummary(slice, snapshot) : entry.intervention?.label ??
    (task ? resolveEffectiveTaskState(task, snapshot.tasks, normalizedRoster(snapshot), snapshot.slices).label : '已结束')
  const raw: BadgePalette = slice ? resolveSliceStagePalette(slice, snapshot)
    : entry.lane === 'passed' ? 'submitted' : entry.tone
  const palette: BadgePalette = entry.lane === 'pending' && (raw === 'neutral' || raw === 'active')
    ? (entry.tone === 'danger' ? 'danger' : 'warn') : raw
  return { label: label === '实现 / 修复' ? '实现中' : label, palette }
}

export function renderFocusDeliveryCard(
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  cb: FocusCardCallbacks
): HTMLElement {
  const { slice, progress, task, intervention } = entry
  const detail = task?.detail
  const { attention, guidance, recent, stages, checks, participants, conclusion } = buildDeliveryDetail(ctx.snapshot, entry)
  const needsDecision = attention === 'human'
  const showCardSelected = cb.isSelected && !cb.isMultiItem

  const card = element(
    'article',
    undefined,
    `surface-card progress-card focus-task-card is-${entry.tone}${showCardSelected ? ' is-selected' : ''}`
  )
  card.setAttribute('aria-label', '任务详情')
  if (slice) card.dataset.sliceKey = slice.key
  if (task) card.dataset.taskId = task.id
  if (entry.unmapped) card.dataset.postId = entry.unmapped.post.id
  card.dataset.progressTier = entry.lane
  card.dataset.tone = entry.tone
  card.dataset.focusEntryId = entry.id

  card.dataset.attention = attention
  const hero = element('div', undefined, `focus-section focus-hero${needsDecision ? ' is-decide' : ''}`)

  const head = element('div', undefined, 'progress-card-head focus-card-head')
  const titleRow = element('div', undefined, 'progress-title-row')
  const { label: badgeLabel, palette: stagePalette } = deliveryStage(ctx.snapshot, entry)
  const stageTone = paletteToSemanticTone(stagePalette)
  const glyphPalette: BadgePalette = progress?.verifiedPass && (entry.lane === 'passed' || entry.lane === 'archived')
    ? 'pass'
    : progress?.reportedOnly
      ? 'submitted'
      : stagePalette
  const glyph = element('span', statusGlyphForPalette(glyphPalette), `status-glyph is-${glyphPalette}`)
  glyph.setAttribute('aria-hidden', 'true')
  titleRow.append(glyph)

  if (entry.worktreeLabel) {
    titleRow.append(element('span', entry.worktreeLabel, 'focus-worktree mono'))
  }
  if (slice?.tier) {
    titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))
  }
  const prLabel = slice ? formatSlicePr(slice) : null
  if (prLabel) {
    titleRow.append(element('span', prLabel, 'pr-tag mono'))
  }
  titleRow.append(renderStatusBadge({ label: badgeLabel, palette: stagePalette, tone: stageTone }))

  const headRight = element('div', undefined, 'progress-head-right')
  const timeText = cb.formatTime(entry.latestAt, entry.waitingSince)
  if (timeText) headRight.append(element('span', timeText, 'progress-time muted'))
  if (cb.isMultiItem && cb.onCollapse) {
    const collapseBtn = element('button', '收起详情', 'link-btn progress-collapse-btn')
    collapseBtn.type = 'button'
    collapseBtn.dataset.action = 'collapse-task-detail'
    collapseBtn.addEventListener('click', cb.onCollapse)
    headRight.append(collapseBtn)
  }
  head.append(titleRow, headRight)
  hero.append(head)

  const titleEl = element('h2', entry.title, 'focus-title')
  hero.append(titleEl)

  if (guidance.decisionHeadline) {
    const callout = element('div', undefined, `focus-decision is-${entry.tone === 'danger' ? 'danger' : 'warn'}`)
    const decisionTag = guidance.decisionKind === 'question'
      ? '待决定'
      : guidance.decisionKind === 'ci-blocked'
        ? 'CI 阻塞原因'
        : guidance.decisionKind === 'circuit'
          ? '熔断阻塞项'
          : guidance.decisionKind === 'gate'
            ? '待确认事项'
            : '阻塞项'
    const blockerSuffix = slice && slice.blockingFindings.length > 1 && guidance.decisionKind !== 'question'
      ? `（共 ${slice.blockingFindings.length} 项阻塞）`
      : ''
    const headlineP = element('p', undefined, `focus-decision-text${guidance.decisionKind === 'question' ? ' progress-summary is-quote' : ''}`)
    headlineP.append(
      element('strong', `${decisionTag} · `, 'focus-decision-label'),
      document.createTextNode(`${guidance.decisionHeadline}${blockerSuffix}`)
    )
    callout.append(headlineP)
    hero.append(callout)

    if (slice) {
      const audit = needsDecision ? callout : element('div', undefined, 'muted')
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
      if (slice.independentVerification && (slice.independentVerification.execution === 'ENV_BLOCKED' ||
          slice.independentVerification.result === 'NOT_RUN' || slice.independentVerification.kind === 'env-blocked')) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(
          element('strong', '独立验证 · '),
          document.createTextNode([slice.independentVerification.execution, slice.independentVerification.result, slice.independentVerification.summary].filter(Boolean).join(' · '))
        )
        audit.append(p)
      }
      if (audit !== callout && audit.childNodes.length) hero.append(audit)
    }

    if (intervention?.post) {
      const srcBtn = element('button', '查看交接原文 ›', 'link-btn focus-source-link')
      srcBtn.type = 'button'
      srcBtn.dataset.action = 'focus-open-post-detail'
      srcBtn.addEventListener('click', () => void ctx.openPostDetail(intervention.post))
      callout.append(srcBtn)
    }

    if (guidance.decisionKind === 'question' || guidance.decisionKind === 'gate') {
      callout.append(element('p', '请在原会话确认决策，面板仅核对证据。', 'focus-boundary-note muted'))
    } else if (guidance.decisionKind === 'circuit') {
      callout.append(element('p', '核对完整证据后，可在检查栏按确认流程申请解锁。', 'focus-boundary-note muted'))
    }
  }

  const rawGoal = taskHeading(detail?.goal)
  if (rawGoal && rawGoal !== entry.title && rawGoal !== guidance.decisionHeadline && rawGoal !== guidance.action) {
    const goalP = element('p', undefined, 'focus-goal')
    goalP.append(element('span', '目标 · ', 'focus-meta-key muted'), document.createTextNode(rawGoal))
    hero.append(goalP)
  }
  if (slice?.diffScope) {
    hero.append(element('p', `改动 · ${slice.diffScope.files} 个文件 · 新增 ${slice.diffScope.added} 行`, 'focus-meta-line muted'))
  }

  if (detail?.report && detail.report.trim() !== rawGoal && !recent.items.some((item) => reportMatchesPost(detail.report, item.post))) {
    const repP = element('p', undefined, 'focus-goal')
    repP.append(element('span', '任务回报 · ', 'focus-meta-key muted'), document.createTextNode(detail.report.trim()))
    hero.append(repP)
  }
  if (conclusion) {
    hero.append(element('p', conclusion, 'focus-conclusion'))
  }

  if (guidance.action && guidance.action !== guidance.decisionHeadline && !(entry.ended && conclusion)) {
    const nextRow = element('p', undefined, `focus-next${needsDecision ? ' is-human' : ''}`)
    nextRow.append(
      element('strong', `下一步 · ${guidance.owner}`, 'focus-next-owner'),
      document.createTextNode(` · ${guidance.action}`)
    )
    hero.append(nextRow)
  }

  card.append(hero)

  if (slice) {
    const railSteps = stages
    const hasNamedChecks = slice.verifyChecks.length > 0 ||
      slice.deliveryGaps.some((gap) => /^(?:缺失检查|过期检查)\s*·/.test(gap.trim()))
    if (railSteps || checks.length > 0 || progress) {
      const stageSection = element('div', undefined, 'focus-section focus-stage')
      if (railSteps) {
        const rail = element('ol', undefined, 'stage-rail')
        rail.setAttribute('aria-label', '交付阶段')
        for (const step of railSteps) {
          const li = element('li', undefined, `stage-step is-${step.state}`)
          li.dataset.stageId = step.id
          const markerText = step.state === 'ok' ? '✓' : step.state === 'ask' ? '?' : step.state === 'fail' ? '!' : ''
          const marker = element('span', markerText, 'stage-step-dot')
          marker.setAttribute('aria-hidden', 'true')
          li.append(marker, element('span', step.label, 'stage-step-label'))
          if (step.state === 'current' || step.state === 'ask' || step.state === 'fail') {
            li.setAttribute('aria-current', 'step')
          }
          rail.append(li)
        }
        stageSection.append(rail)
      }

      if (hasNamedChecks && checks.length > 0) {
        const namedOnly = progress && !slice.explore
          ? checks.filter((item) => !item.label.startsWith('终审') && item.label !== '独立终审' && item.label !== 'CI' && item.label !== 'PR' && item.label !== 'PR / CI')
          : checks
        if (namedOnly.length > 0) {
          const checkList = element('div', undefined, 'focus-checks')
          checkList.setAttribute('aria-label', '关键检查状态')
          for (const item of namedOnly) {
            const chip = element('span', undefined, `focus-check-item is-${item.tone}`)
            const icon = item.tone === 'pass' ? '✓' : item.tone === 'fail' ? '✕' : item.tone === 'running' ? '●' : item.tone === 'warn' ? '!' : '○'
            chip.append(
              element('span', icon, 'focus-check-glyph'),
              element('span', `${item.label} ${item.statusText}`)
            )
            checkList.append(chip)
          }
          stageSection.append(checkList)
        }
      }

      if (progress && !slice.explore) {
        stageSection.append(cb.renderProofBar(progress))
      }

      if (stageSection.childNodes.length > 0) card.append(stageSection)
    }
  } else {
    const noTreeNote = element('div', undefined, 'focus-section focus-converged')
    noTreeNote.append(element('p', NO_WORKTREE_EVIDENCE, 'focus-meta-line muted'))
    card.append(noTreeNote)
  }

  const assignmentSection = element('div', undefined, 'focus-section focus-assignment')
  const assignmentHead = element('div', undefined, 'focus-section-head')
  assignmentHead.append(element('h3', entry.ended ? '当时分工' : '本次分工', 'focus-section-title'))
  if (ctx.snapshot.availability === 'ready') {
    const routeLink = element('button', '查看路由依据 ›', 'link-btn focus-route-link')
    routeLink.type = 'button'
    routeLink.dataset.action = 'focus-open-routes'
    routeLink.addEventListener('click', () => ctx.openRoutes(undefined, routeLink))
    assignmentHead.append(routeLink)
  }
  assignmentSection.append(assignmentHead)

  const { implementer, reviewer, watchPr, coordinator, member } = participants
  const list = element('div', undefined, 'assignment-list')
  if (implementer) {
    list.append(renderProvenanceRows('执行', implementer))
  } else {
    const unknownRow = element('div', undefined, 'assignment-row')
    const roleEl = element('span', '执行', 'assignment-role role-chip role-implementer')
    roleEl.dataset.roleVariant = 'implementer'
    unknownRow.append(
      roleEl,
      element('div', '归属未确认', 'assignment-body muted')
    )
    list.append(unknownRow)
  }

  if (reviewer) {
    list.append(renderProvenanceRows('终审', reviewer))
  } else if (slice?.explore) {
    const expRow = element('div', undefined, 'assignment-row')
    const roleEl = element('span', '终审', 'assignment-role role-chip role-reviewer')
    roleEl.dataset.roleVariant = 'reviewer'
    expRow.append(
      roleEl,
      element('div', '探索模式不适用', 'assignment-body muted')
    )
    list.append(expRow)
  } else if (detail?.canPreviewReview && task) {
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
    previewBtn.addEventListener('click', () => ctx.openRoutes(task.id, previewBtn))
    body.append(headRow, previewBtn)
    planRow.append(body)
    list.append(planRow)
  }

  if (watchPr) list.append(renderProvenanceRows('PR 监听', watchPr))
  if (coordinator) list.append(renderProvenanceRows('主控', coordinator))
  if (member) list.append(renderProvenanceRows('成员', member))
  assignmentSection.append(list)

  if (entry.ended) {
    assignmentSection.append(element('p', '仅展示当时留存的模型记录，切换路由预览不会改写历史。', 'focus-boundary-note muted'))
  }
  card.append(assignmentSection)

  if (recent.items.length > 0) {
    const eventsSection = element('div', undefined, 'focus-section focus-events')
    const eventsHead = element('div', undefined, 'focus-section-head')
    eventsHead.append(element('h3', entry.ended ? '最后三条记录' : '最近推进', 'focus-section-title'))
    if (progress && progress.chain.length > 3) {
      const chainOpen = ctx.expandedProgressChains.has(progress.slice.key)
      const moreBtn = element('button', chainOpen ? '收起完整推进' : `全部 ${progress.chain.length} 条 ›`, 'link-btn')
      moreBtn.type = 'button'
      moreBtn.dataset.action = 'focus-toggle-all-events'
      moreBtn.setAttribute('aria-expanded', String(chainOpen))
      moreBtn.addEventListener('click', () => {
        if (ctx.expandedProgressChains.has(progress.slice.key)) ctx.expandedProgressChains.delete(progress.slice.key)
        else ctx.expandedProgressChains.add(progress.slice.key)
        cb.onRerender()
      })
      eventsHead.append(moreBtn)
    }
    eventsSection.append(eventsHead)

    const ol = element('ol', undefined, 'focus-event-list')
    recent.items.forEach((ev, idx) => {
      const li = element('li', undefined, `focus-event-item is-${ev.tone}${idx === 0 ? ' is-latest' : ''}`)
      const timeEl = element('span', ev.at !== null ? formatClock(ev.at) : '--:--', 'focus-event-time mono muted')
      const dot = element('span', undefined, `focus-event-dot is-${ev.tone}`)
      dot.setAttribute('aria-hidden', 'true')
      const textWrap = element('div', undefined, 'focus-event-text')
      textWrap.append(element('span', ev.label, 'focus-event-label'))
      if (ev.detail && ev.detail !== ev.label) {
        textWrap.append(element('p', ev.detail, 'focus-event-detail muted'))
      }
      if (ev.post && ev.post.kind === 'inbox') {
        const post = ev.post
        const openBtn = element('button', '查看原文', 'link-btn focus-event-open')
        openBtn.type = 'button'
        openBtn.dataset.action = 'focus-event-open'
        openBtn.dataset.postId = post.id
        openBtn.addEventListener('click', () => void ctx.openPostDetail(post))
        textWrap.append(openBtn)
      }
      li.append(timeEl, dot, textWrap)
      ol.append(li)
    })
    eventsSection.append(ol)
    card.append(eventsSection)
  }

  const footer = element('div', undefined, 'focus-section focus-footer')
  if (slice?.head) {
    footer.append(element('span', `HEAD ${slice.head}`, 'focus-head-tag mono muted'))
  }

  const actionItems: GlassButtonGroupItem[] = []
  if (intervention) {
    actionItems.push({
      label: cb.interventionActionLabel(intervention.tone),
      iconPath: 'M3 4 H13 V10.5 H7.5 L4.5 13 V10.5 H3 Z',
      iconSize: 13,
      className: 'toolbar-btn',
      dataset: { action: 'open-intervention-board' },
      onClick: () => cb.openIntervention(ctx, intervention.post, intervention.task, slice?.label ?? entry.title)
    })
  }

  if (entry.jumpMember?.jump) {
    const jumpMember = entry.jumpMember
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

  if (progress) {
    const chainOpen = ctx.expandedProgressChains.has(progress.slice.key)
    actionItems.push({
      label: progress.chain.length ? `${progress.chain.length} 条推进记录` : '暂无推进记录',
      iconPath: 'M4.5 3.5 V12.5 M4.5 6 H11.5 M4.5 10 H9.5',
      iconSize: 13,
      className: `toolbar-btn progress-chain-toggle${chainOpen ? ' is-open' : ''}`,
      dataset: { action: 'toggle-causal-chain' },
      ariaExpanded: chainOpen,
      disabled: progress.chain.length === 0,
      onClick: () => {
        if (ctx.expandedProgressChains.has(progress.slice.key)) ctx.expandedProgressChains.delete(progress.slice.key)
        else ctx.expandedProgressChains.add(progress.slice.key)
        cb.onRerender()
      }
    })
  }

  if (slice) {
    actionItems.push({
      label: '核对证据',
      iconPath: 'M8 2.5 L12.5 4.5 V8 C12.5 10.8 10.6 12.8 8 13.5 C5.4 12.8 3.5 10.8 3.5 8 V4.5 Z M6 8 L7.4 9.4 L10.2 6.6',
      iconSize: 13,
      className: 'toolbar-btn',
      dataset: { action: 'progress-inspect-evidence' },
      onClick: (_event, btn) => ctx.inspectSliceEvidence(slice.key, btn)
    })
  }

  if (slice?.reportRef) {
    actionItems.push({
      label: '打开报告',
      iconPath: 'M4.5 2.5 H9.5 L12 5 V13.5 H4.5 Z M9.5 2.5 V5 H12 M6.5 8 H10 M6.5 10.5 H9',
      iconSize: 13,
      className: 'toolbar-btn',
      dataset: { action: 'progress-open-report' },
      onClick: () => void ctx.openReport(slice.key)
    })
  }

  if (actionItems.length > 0) {
    footer.append(createGlassButtonGroup({
      ariaLabel: '工作树操作',
      className: 'progress-card-actions',
      items: actionItems
    }))
  }

  if (footer.childNodes.length) card.append(footer)

  if (progress && ctx.expandedProgressChains.has(progress.slice.key) && progress.chain.length > 0) {
    const chainWrap = element('div', undefined, 'focus-section focus-chain-wrap')
    chainWrap.append(cb.renderCausalChain(ctx, progress))
    card.append(chainWrap)
  }

  return card
}
