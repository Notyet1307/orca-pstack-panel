import { element } from '../frame.ts'
import { normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT, sameEmbeddedModel, taskOutcome } from '../protocol.ts'
import type { BoardPost, ModelEvidence, ModelSettings, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'
import type { ProgressFilter, SwarmViewContext } from './context.ts'
import {
  circuitBadgeText,
  clipPathLine,
  currentTaskDispatch,
  currentTaskMemberKeys,
  formatClock,
  formatEngineModel,
  formatSlicePr,
  formatSliceStageSummary,
  hasBlockingDeliveryGap,
  hasSliceLiveRunEvidence,
  iconSvg,
  isDirtyWorktreeInProgress,
  isLiveOpenStartedReview,
  isRunningVerification,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  isSuccessfulWorkReport,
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
  StatusBadgeKind,
  statusGlyphForPalette,
  verificationCheckViews,
  verifyBadgeLabel
} from './format.ts'
import type { BadgePalette, DispatchGroup, OpenIntervention, SemanticTone } from './format.ts'
import { createGlassButtonGroup } from './glass.ts'
import type { GlassButtonGroupItem } from './glass.ts'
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
    const attention: DeliveryAttention = entry.ended
      ? 'normal'
      : guidance.isWaitingOnHuman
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
      tone = entry.slice?.ci?.merged || (entry.slice && isSliceVerifiedPass(entry.slice)) ? 'pass' : 'neutral'
    } else if (attention === 'normal' && tone === 'warn') {
      tone = paletteToSemanticTone(deliveryStage(snapshot, provisional).palette)
    }
    return tone === provisional.tone ? provisional : { ...provisional, tone }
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

function findReworkAckForRound(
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

function repairAcknowledgment(snapshot: Snapshot, entry: DeliveryTarget, judgment: ReturnType<typeof resolveSliceReviewJudgment>) {
  const { task, slice } = entry
  if (entry.ended || !task?.detail?.attemptMember || taskOutcome(task) !== 'active' ||
      !slice?.head || slice.lastRound?.head !== slice.head || judgment.kind !== 'settled-fail' || judgment.at === null) return null
  return findReworkAckForRound(snapshot, entry, slice.head, judgment.at)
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
        action: acknowledgment
          ? '已接手返工，提交修复后重新验证并发起复审。'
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

export function buildKeyChecks(slice: Slice, entry: DeliveryEntry, snapshot?: Snapshot): CheckSummaryItem[] {
  if (slice.explore) return []
  const items: CheckSummaryItem[] = verificationCheckViews(slice, snapshot).map(({ name, label, tone }) =>
    ({ label: name, statusText: label, tone }))
  if (!items.length && slice.verify !== 'unknown') {
    const tone = isDirtyWorktreeInProgress(slice, snapshot) ? 'muted'
      : slice.verify === 'pass' ? 'pass' : slice.verify === 'fail' || slice.verify === 'invalid' ? 'fail'
        : slice.verify === 'pending' ? 'running' : 'warn'
    items.push({ label: '本地验证', statusText: verifyBadgeLabel(slice, snapshot), tone })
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

function findHeroReportPost(snapshot: Snapshot, entry: DeliveryEntry): BoardPost | null {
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
  at: number | null
  label: string
  detail: string | null
  tone: SemanticTone
  post: BoardPost | null
}

function buildRecentProgressEvents(
  snapshot: Snapshot,
  entry: DeliveryEntry,
  options: { suppressHeroReport?: boolean; suppressGenericVerifyHistory?: boolean } = {}
) {
  const { suppressHeroReport = false, suppressGenericVerifyHistory = false } = options
  const { task, progress, intervention } = entry
  const posts = new Map(snapshot.board.map((post) => [post.id, post]))
  const sourcePosts = (task?.detail?.recentPosts ?? []).flatMap((id) => {
    const post = posts.get(id)
    return post && task && post.taskId === task.id && !postConflictsWithTaskAttempt(snapshot, post, task) ? [post] : []
  })
  if (intervention && !sourcePosts.some((post) => post.id === intervention.post.id)) sourcePosts.push(intervention.post)

  const decisionHeadline = entry.guidance.decisionHeadline
  const events: RecentProgressEvent[] = progress?.chain.flatMap((node) => {
    if (task && node.kind === 'task' && node.id !== `task:${task.id}`) return []
    if (task && task.at !== null && node.at !== null && node.at < task.at) return []
    if (task && node.post?.kind === 'inbox' && node.post.taskId !== null && node.post.taskId !== task.id) return []
    let detail = node.kind === 'task' && task?.detail ? null : node.blockingExcerpt ?? node.detail ?? node.meta
    if (node.kind === 'review' && decisionHeadline && detail === decisionHeadline) {
      detail = node.detail && node.detail !== decisionHeadline ? node.detail : null
    }
    return [{
      id: node.id, kind: node.kind, head: node.head, round: node.round ?? null, at: node.at,
      label: node.title, detail, tone: node.tone, post: node.post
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

  const newerVerifyHeads = new Set<string>()
  const settledReviewKeys = new Set<string>()
  for (const ev of events) {
    if (ev.kind === 'verify' && ev.head && ev.label !== '历史验证记录') {
      newerVerifyHeads.add(ev.head)
    }
    if (ev.kind === 'review' && ev.round != null && !/终审派发|终审中/.test(ev.label)) {
      settledReviewKeys.add(`${ev.round}:${ev.head ?? ''}`)
    }
  }

  const seen = new Set<string>()
  const report = task?.detail?.report
  const repair = entry.slice && repairAcknowledgment(snapshot, entry, resolveSliceReviewJudgment(entry.slice))
  const items = events.filter((event) => {
    const { post, label, detail, kind, head, round } = event
    if (repair && post?.id === repair.id) return false
    if (kind === 'verify' && label === '历史验证记录' && (
      (head && newerVerifyHeads.has(head)) ||
      (suppressGenericVerifyHistory && (!detail || detail === head))
    )) {
      return false
    }
    if (kind === 'review' && round != null && /终审派发/.test(label) && settledReviewKeys.has(`${round}:${head ?? ''}`)) return false
    if (decisionHeadline && kind !== 'review' && (detail === decisionHeadline || post?.body.trim() === decisionHeadline)) return false
    if (suppressHeroReport && (reportMatchesPost(report, post) || (entry.ended && kind === 'task' && !detail))) return false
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
  const taskById = new Map(snapshot.tasks.map((task) => [task.id, task]))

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
  for (const group of dispatchGroups) {
    if (group.sliceKey && !groupBySlice.has(group.sliceKey)) groupBySlice.set(group.sliceKey, group)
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
    const impl = entry.participants.implementer
    if (impl && !impl.retired && impl.state === 'working') return true
    const rev = entry.participants.reviewer
    if (rev && !rev.retired && rev.state === 'working') return true
    if (entry.slice && (isRunningVerification(entry.slice) || resolveSliceReviewJudgment(entry.slice).kind === 'in-progress')) return true
    const attemptKey = entry.task.detail?.attemptMember
    const attemptMember = attemptKey ? rosterByKey.get(attemptKey) : undefined
    return Boolean(attemptMember && !attemptMember.retired && attemptMember.state === 'working')
  }

  // Derive credible execution interval from actual execution records (NEVER from task.at / created_at alone)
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
    // Exclude downstream tasks that depend (directly or transitively) on another candidate under the same parent
    const directCandidates = candidates.filter((candidate) =>
      candidate.task && !candidates.some((other) => other !== candidate && other.task && dependsOnTask(candidate.task!.id, other.task.id))
    )
    if (directCandidates.length < 2) continue
    // Deduplicate by sliceKey (two attempts on the same slice are succession, never parallel)
    // and ensure no direct/transitive serial dependency between siblings, plus provable concurrency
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
    const group = entry.slice ? groupBySlice.get(entry.slice.key) ?? null : null
    if (group && group.totalAttempts > 1 && group.priorAttempts.length > 0) {
      const prev = group.priorAttempts.at(-1)!
      byEntryId.set(entry.id, {
        kind: 'succession',
        attemptNumber: group.totalAttempts,
        priorReason: prev.reasonLabel
      })
      continue
    }
    if (entry.slice && resolveSliceReviewJudgment(entry.slice).kind === 'in-progress') {
      const judgment = resolveSliceReviewJudgment(entry.slice)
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

  const priorHead = detail.rounds.find((r) => r.head && slice.head && r.head !== slice.head)?.head ??
    (slice.verify === 'stale' && slice.verifyHead && slice.head && slice.verifyHead !== slice.head ? slice.verifyHead : null) ??
    detail.verification.find((v) => v.applicability === 'previous' && v.check?.head && (!slice.head || v.check.head !== slice.head))?.check?.head ??
    null
  let hasPriorRejection = false
  if (priorHead) {
    const priorRounds = detail.rounds.filter((r) => r.head === priorHead)
    const priorFailed = priorRounds.find((r) => r.desc.countsForBreaker || r.desc.tone === 'danger')
    const priorPassed = !priorFailed ? priorRounds.find((r) => r.desc.tone === 'pass' || r.desc.code === 'VERIFIED/PASS') : undefined
    hasPriorRejection = Boolean(priorFailed)
    const priorVerify = snapshot.timeline.some((ev) => ev.slice === slice.key && ev.head === priorHead && ev.kind === 'verify-pass')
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
    const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]))
    const priorReasonCandidates = priorFailed && priorFailed.at !== null
      ? snapshot.board.filter((post) => {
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
          // Bound review dispatch owns its own review task (separate from the implementer's task) and reports worker_done before review verify settles REJECTED.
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
    const priorReasonPost = priorReasonCandidates[0] ?? null
    const priorReworkPost = priorFailed && priorFailed.at !== null
      ? findReworkAckForRound(snapshot, entry, priorHead, priorFailed.at, nextCommitAt)
      : null
    const twigs: ExecutionTwig[] = [
      { id: `prev-head:${priorHead}`, mark: 'past', label: priorHead, status: '历史提交', tone: 'muted' }
    ]
    if (priorVerify) {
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
      ? `${priorFailed.round !== null ? `R${priorFailed.round}` : '终审'} 曾退回`
      : priorPassed
        ? `${priorPassed.round !== null ? `R${priorPassed.round}` : '终审'} 曾通过`
        : `旧提交 ${priorHead}`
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
    const twigs: ExecutionTwig[] = vRows.map((row) => ({
      id: `chk:${row.name}:${row.applicability}:${row.status ?? 'none'}`,
      mark: checkToneToMark(row.tone),
      label: row.name,
      status: dirtyDev && row.applicability === 'previous' ? '原提交已通过' : row.label,
      tone: row.tone,
      isCheck: true
    }))
    if (!twigs.length) {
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
    if (dirtyDev) {
      verifyResult = '有改动待重验'
    } else if (slice.verify === 'pass' && !baselineBad) {
      if (slice.verifyReusedFrom) verifyResult = `复用 · ${slice.verifyReusedFrom}`
      else if (vRows.length > 1) verifyResult = `${passCount} 项通过`
      else if (vRows.length === 1) verifyResult = `${vRows[0]!.name} 已通过`
      else if (slice.verifySummary?.name?.trim()) verifyResult = `${slice.verifySummary.name.trim()} 已通过`
      else verifyResult = '已通过'
    } else if (isRunningVerification(slice)) {
      const tally = [
        passCount ? `${passCount} 通过` : null,
        runCount ? `${runCount} 运行` : null,
        missCount ? `${missCount} 缺结果` : null
      ].filter(Boolean).join(' · ')
      verifyResult = tally || '验证中'
    } else if (slice.verify === 'fail') {
      verifyResult = '未通过'
    } else if (slice.verify === 'invalid') {
      verifyResult = '回执无效'
    } else if (slice.verify === 'stale') {
      verifyResult = slice.baselineStatus === 'base_behind'
        ? '基线落后'
        : slice.baselineStatus === 'baseline_stale'
          ? '基线已过期'
          : entry.attention === 'normal'
            ? '待重验'
            : '旧 HEAD'
    } else if (slice.verify === 'pending') {
      verifyResult = '待核验'
    } else {
      verifyResult = '未验证'
    }
    const baselineNotes: Record<NonNullable<Slice['baselineStatus']>, string> = {
      remote_unverified: '本地基线已核对（远端待联网确认）。',
      base_behind: '候选提交落后于目标基线，需同步后重新验审。',
      baseline_stale: '回执冻结基线已变化，需重新验审。'
    }
    const verifyNoteParts = dirtyDev
      ? [`原 ${slice.head} 的通过记录仅属历史，工作树有未提交的产品改动，提交后需重新本地验证。`]
      : [
          slice.verifyReusedFrom ? `同树复用 · 来自 ${slice.verifyReusedFrom}` : null,
          slice.verify === 'pass' && slice.head && !slice.verifyReusedFrom ? `结果适用于 ${slice.head}` : null,
          slice.verify === 'stale' && slice.verifyHead && slice.verifyHead !== slice.head
            ? `旧验单仅适用于 ${slice.verifyHead}，当前提交 ${slice.head ?? '未知'} 尚未重新验证。`
            : null,
          slice.baselineStatus ? baselineNotes[slice.baselineStatus] : null,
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
            : review.kind === 'unverified-pass' || review.kind === 'settled-void' || review.kind === 'stale' || hasBlockingDeliveryGap(slice)
              ? 'wait'
              : 'dim'
    const currentRound = review.kind !== 'stale' && review.kind !== 'not-started' ? review.round : null
    const reviewLabel = circuit
      ? '终审熔断'
      : currentRound !== null && currentRound >= 2
        ? `R${currentRound} 复审`
        : '独立终审'
    let reviewResult: string
    if (dirtyReviewRestart) {
      reviewResult = '提交验证后需重新终审'
    } else if (circuit) {
      reviewResult = circuitBadgeText(slice)
    } else if (review.kind === 'in-progress') {
      reviewResult = currentRound !== null ? `R${currentRound} · 终审中` : '终审中'
    } else if (isFailedReview(review)) {
      const count = slice.blockingFindings.length
      reviewResult = currentRound !== null
        ? `R${currentRound} · ${count > 0 ? `${count} 项阻塞` : '未通过'}`
        : count > 0 ? `${count} 项阻塞` : '未通过'
    } else if (review.kind === 'pass') {
      if (hasBlockingDeliveryGap(slice)) reviewResult = '有交付缺口'
      else if (detail.resolvedPriorBlocking) reviewResult = `R${currentRound ?? 2} 通过 · 解决 ${detail.resolvedPriorBlocking} 项`
      else if (detail.reviewReusedFrom) reviewResult = `同树复用 ${detail.reviewReusedFrom}`
      else reviewResult = currentRound !== null ? `R${currentRound} 已通过` : '已通过'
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
        : review.kind === 'pass'
          ? '通过'
          : reviewFail
            ? '未通过'
            : review.badgeLabel
      twigs.push({
        id: `rev:actor:${currentRound ?? 'x'}:${review.kind}`,
        mark: review.kind === 'in-progress' ? 'run' : review.kind === 'pass' ? 'pass' : reviewFail ? 'fail' : 'wait',
        label: reviewerName ?? '终审成员',
        status: reviewerName ? reviewerStatus : `归属未确认 · ${reviewerStatus}`,
        tone: review.kind === 'in-progress' ? 'running' : review.kind === 'pass' ? 'pass' : reviewFail ? 'fail' : 'warn'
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
      if (detail.repair.reason) {
        twigs.push({
          id: `rev:blocking:${detail.repair.reason.slice(0, 24)}`,
          mark: 'fail',
          label: slice.blockingFindings.length > 1 ? `阻塞项（共 ${slice.blockingFindings.length} 项）` : '阻塞项',
          status: clipPathLine(detail.repair.reason, 56),
          tone: 'fail'
        })
      }
      if (detail.repair.acknowledgment) {
        const implName = entry.participants.implementer?.engine?.trim() || '执行者'
        twigs.push({
          id: `rev:rework:ack:${detail.repair.acknowledgment.id}`,
          mark: 'run',
          label: implName,
          status: '返工中',
          tone: 'running'
        })
      } else {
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
          review.kind === 'in-progress' && slice.head ? `针对 ${slice.head} 进行独立跨家族终审。` : null,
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
    const latestCommitAt = slice.head
      ? snapshot.timeline
          .filter((ev) => ev.slice === slice.key && ev.kind === 'commit' && ev.at !== null)
          .reduce<number | null>((latest, ev) => latest === null || ev.at! > latest ? ev.at! : latest, null)
      : null
    const ciBoundToHead = Boolean(
      slice.head &&
      slice.ci?.at != null &&
      (latestCommitAt === null || latestCommitAt <= slice.ci.at)
    )
    let ciMark: TreeMarkKind = 'dim'
    let ciResult = 'PR 已关联'
    let ciNote: string | null = null
    if (slice.ci?.merged) {
      ciMark = 'pass'
      ciResult = '已合并'
      ciNote = `${prLabel} 已合入目标分支。`
    } else if (dirtyDev) {
      ciMark = 'dim'
      ciResult = '待新提交后更新'
      ciNote = '当前工作树有未提交改动，待提交验证并推送后同步更新 PR 检查。'
    } else if (isCiBlocked) {
      ciMark = 'fail'
      ciResult = 'CI 受阻'
      ciNote = entry.intervention?.detail ?? null
    } else if (slice.mergeRestriction) {
      ciMark = 'wait'
      ciResult = 'CI 通过 · 合并受限'
      ciNote = `合并条件受限：${slice.mergeRestriction}`
    } else if (slice.ci?.status === 'unconfirmed') {
      ciMark = 'wait'
      ciResult = 'CI 曾就绪，待核实'
      ciNote = '当前提交尚未确认新的 CI 监听回执，请复核后再放行。'
    } else if (slice.ci?.status === 'waiting') {
      ciMark = 'run'
      ciResult = '等待 CI'
      ciNote = ciBoundToHead
        ? `正在监听 ${slice.head} 的 CI 检查结果。`
        : `正在等待 ${prLabel} 的 CI 检查结果（当前本地提交尚未确认绑定到监听回执）。`
    } else if (slice.ci?.status === 'ready' || (!slice.ci && progress?.hasCiReady)) {
      if (verifiedPass) {
        ciMark = 'pass'
        ciResult = 'CI 已就绪'
        ciNote = ciBoundToHead || (!slice.ci && progress?.hasCiReady && slice.head)
          ? `CI 就绪，对应提交 ${slice.head}。`
          : `${prLabel} 的 CI 检查已就绪。`
      } else {
        ciMark = 'wait'
        ciResult = 'CI 就绪·未验审'
        ciNote = 'CI 已就绪，但当前提交尚未完成本地验证与独立终审。'
      }
    } else if (slice.ci?.status === 'closed') {
      ciMark = 'dim'
      ciResult = progress?.hasPr ? 'PR 已关联' : 'PR 已关闭或合并'
      ciNote = '关联 PR 已关闭，尚无合并入主分支的记录。'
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
      note: ciNote,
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
      result: '待你放行',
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
    result: step.phase === 'verification' ? verifyBadgeLabel(slice, snapshot)
      : step.phase === 'review' ? review?.badgeLabel ?? null : null
  })) ?? null : null
  const resolvedPriorBlocking = review?.kind === 'pass' && slice?.head && slice.lastRound?.head === slice.head &&
    slice.lastRound.status === 'VERIFIED' && slice.lastRound.verdict === 'PASS'
    ? slice.lastRound.attribution?.priorBlockingResolved ?? null : null
  const heroReportPost = entry.ended ? findHeroReportPost(snapshot, entry) : null
  const baseDetail = {
    attention: entry.attention,
    guidance,
    stages,
    checks: slice ? buildKeyChecks(slice, entry, snapshot) : [],
    verification: slice ? verificationCheckViews(slice, snapshot) : [],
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
    heroReportPost,
    recent: buildRecentProgressEvents(snapshot, entry),
    conclusion: buildDeliveryConclusion(entry)
  }
  return baseDetail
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

function renderTreeMark(kind: TreeMarkKind, size: 'stage' | 'twig'): HTMLElement {
  const mark = element('span', undefined, `tree-mark is-${kind}`)
  mark.setAttribute('aria-hidden', 'true')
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
  const { slice, task } = entry
  if (entry.guidance.decisionKind === 'question') return { label: '待决定', palette: 'warn' }
  if (slice?.ci?.merged) return { label: 'PR 已合并', palette: 'pass' }
  if (entry.ended) {
    if (slice && !isSliceCircuitOpen(slice)) {
      if (isSliceVerifiedPass(slice)) return { label: '验审通过', palette: 'pass' }
      if (entry.progress?.hasReportedEvidence) return { label: '已交卷', palette: 'submitted' }
    }
    if (task) {
      const eff = resolveEffectiveTaskState(task, snapshot.tasks, normalizedRoster(snapshot), snapshot.slices)
      if (eff.kind === 'archived-failed') return { label: '已归档·未完成', palette: 'neutral' }
      if (eff.kind === 'reported') return { label: '已交卷', palette: 'submitted' }
    }
    return { label: '已归档', palette: 'neutral' }
  }
  if (slice) {
    if (isDirtyWorktreeInProgress(slice, snapshot)) {
      return { label: '开发中', palette: hasSliceLiveRunEvidence(snapshot, slice) ? 'active' : 'neutral' }
    }
    const judgment = resolveSliceReviewJudgment(slice)
    if (isFailedReview(judgment) && !isSliceCircuitOpen(slice)) {
      return repairAcknowledgment(snapshot, entry, judgment)
        ? { label: '返工中', palette: 'active' }
        : { label: judgment.round === null ? '终审退回' : `R${judgment.round} 退回`, palette: 'danger' }
    }
    if (entry.attention === 'normal') {
      if (isRunningVerification(slice)) return { label: '验证中', palette: 'active' }
      if (slice.stage === 2 && slice.verify === 'stale' &&
          slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale') {
        return { label: '待重验', palette: 'neutral' }
      }
    }
  }
  const label = slice ? formatSliceStageSummary(slice, snapshot) : entry.intervention?.label ??
    (task ? resolveEffectiveTaskState(task, snapshot.tasks, normalizedRoster(snapshot), snapshot.slices).label : '已归档')
  const raw: BadgePalette = slice ? resolveSliceStagePalette(slice, snapshot)
    : entry.lane === 'passed' ? 'submitted' : entry.tone
  const palette: BadgePalette = entry.lane === 'pending' && (raw === 'neutral' || raw === 'active')
    ? (entry.tone === 'danger' ? 'danger' : 'warn') : raw
  return { label: label === '实现 / 修复' ? '实现中' : label, palette }
}

function nextStageHint(snapshot: Snapshot, slice: Slice | null, entry: DeliveryEntry, detail: ReturnType<typeof buildDeliveryDetail>): string | null {
  if (!slice || slice.explore || entry.ended || entry.attention === 'human' || isSliceCircuitOpen(slice)) return null
  if (isDirtyWorktreeInProgress(slice, snapshot)) return slice.reviewRestartRequired ? '提交改动后重新验证并发起独立终审' : '提交改动后重新运行本地验证'
  const review = detail.review
  if (slice.stage === 1 && slice.verify === 'unknown' && review?.kind === 'not-started') return '提交后运行本地验证'
  if (slice.stage === 2 && (isRunningVerification(slice) || slice.verify === 'stale' || slice.verify === 'pending')) {
    return '验证齐备后发起独立终审'
  }
  if (review?.kind === 'in-progress') return '主控核对终审报告'
  if (slice.ci?.status === 'waiting') return 'CI 就绪后核对放行条件'
  return null
}

function buildNormalCallout(
  snapshot: Snapshot,
  entry: DeliveryEntry,
  detail: ReturnType<typeof buildDeliveryDetail>
): { tone: 'run' | 'pass' | 'neutral'; headline: string; body: string | null; sub: string | null; reportPost: BoardPost | null } | null {
  const { slice, guidance, task } = entry
  const rawReport = task?.detail?.report?.trim() || null
  const rawGoal = taskHeading(task?.detail?.goal)
  const reportPost = detail.heroReportPost

  if (entry.ended) {
    if (slice?.ci?.merged) {
      const pr = formatSlicePr(slice)
      return {
        tone: 'pass',
        headline: pr ? `${pr} 已合并入目标分支` : 'PR 已合并入目标分支',
        body: rawReport && rawReport !== entry.title ? rawReport : null,
        sub: null,
        reportPost
      }
    }
    if (slice && isSliceVerifiedPass(slice)) {
      return {
        tone: 'pass',
        headline: slice.ci?.status === 'ready'
          ? '本地验证、跨家族终审与 CI 均通过，尚无合并记录'
          : '本地验证与跨家族终审均通过，尚无合并记录',
        body: rawReport && rawReport !== entry.title ? rawReport : null,
        sub: null,
        reportPost
      }
    }
    const isReported = entry.lane === 'passed' || (detail.conclusion?.startsWith('任务回报') ?? false)
    if (isReported) {
      return {
        tone: 'neutral',
        headline: '执行者已交卷，尚无适用的验审或合并记录',
        body: rawReport && rawReport !== entry.title ? rawReport : null,
        sub: null,
        reportPost
      }
    }
    const stopTitle = reportPost?.subject?.trim() || '已归档，未见交付完成记录'
    const stopBody = rawReport || (reportPost?.body?.trim() || '仅保留任务记录，无法判断是否完成。')
    const stopSub = reportPost?.subject?.trim() ? '已归档，未见交付完成记录。' : null
    return {
      tone: 'neutral',
      headline: stopTitle,
      body: stopBody !== stopTitle ? stopBody : null,
      sub: stopSub,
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
  if (slice) {
    if (isDirtyWorktreeInProgress(slice, snapshot)) {
      const impl = entry.participants.implementer?.engine?.trim() || null
      return {
        tone: entry.tone === 'active' ? 'run' : 'neutral',
        headline: `${impl ? `${impl} ` : ''}开发中 · 工作树有未提交改动`,
        body: slice.reviewRestartRequired
          ? `原提交 ${slice.head ?? ''} 的验审结果仅属历史；提交改动后需重新本地验证并发起独立终审。`.trim()
          : `原提交 ${slice.head ?? ''} 的验证结果仅属历史；提交改动后需重新本地验证。`.trim(),
        sub: '暂不需要你答复。',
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
        sub: '暂不需要你答复。',
        reportPost: null
      }
    }
    if (review.kind === 'in-progress') {
      const roundTag = review.round !== null ? ` R${review.round}` : ''
      return {
        tone: 'run',
        headline: `${revName ? `${revName} 正在进行` : '正在进行'}独立终审${roundTag}`,
        body: guidance.action,
        sub: '等待终审报告，暂不需要你答复。',
        reportPost: null
      }
    }
    if (slice.ci?.status === 'waiting') {
      const pr = formatSlicePr(slice)
      return {
        tone: 'neutral',
        headline: pr ? `${pr} 正在等待 CI 检查` : '正在等待 CI 检查',
        body: detail.resolvedPriorBlocking
          ? `复审已确认解决 ${detail.resolvedPriorBlocking} 项原阻塞，等待 CI 结论。`
          : guidance.action,
        sub: 'CI 就绪后由主控核对放行条件。',
        reportPost: null
      }
    }
    if (slice.stage === 2 && slice.verify === 'stale') {
      return {
        tone: 'neutral',
        headline: slice.head ? `已提交 ${slice.head}，等待重新验证` : '已提交新改动，等待重新验证',
        body: guidance.action,
        sub: slice.verifyHead && slice.verifyHead !== slice.head ? `上次验证仅适用于 ${slice.verifyHead}。` : null,
        reportPost: null
      }
    }
    if (entry.lane === 'passed' && detail.conclusion) {
      return {
        tone: isSliceVerifiedPass(slice) ? 'pass' : 'neutral',
        headline: detail.conclusion,
        body: rawReport && rawReport !== rawGoal ? rawReport : null,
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

export function renderFocusDeliveryCard(
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  cb: FocusCardCallbacks
): HTMLElement {
  const { slice, progress, task, intervention } = entry
  const detail = task?.detail
  const delivery = buildDeliveryDetail(ctx.snapshot, entry)
  const { attention, guidance, participants, repair } = delivery
  const treeNodes = buildExecutionTree(ctx.snapshot, entry, delivery)
  const needsDecision = attention === 'human'
  const showCardSelected = cb.isSelected && !cb.isMultiItem

  const card = element(
    'article',
    undefined,
    `surface-card progress-card focus-task-card is-${entry.tone}${!cb.isMultiItem ? ' is-wide-single' : ''}${showCardSelected ? ' is-selected' : ''}`
  )
  card.setAttribute('aria-label', '任务详情')
  if (slice) card.dataset.sliceKey = slice.key
  if (task) card.dataset.taskId = task.id
  if (entry.unmapped) card.dataset.postId = entry.unmapped.post.id
  card.dataset.progressTier = entry.lane
  card.dataset.tone = entry.tone
  card.dataset.focusEntryId = entry.id
  card.dataset.attention = attention

  const cardBody = element('div', undefined, 'focus-card-body')
  const pathway = element('div', undefined, 'focus-pathway')
  const support = element('div', undefined, 'focus-support')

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

  hero.append(element('h2', entry.title, 'focus-title'))

  const rawGoal = taskHeading(detail?.goal)
  if (slice?.head || slice?.diffScope) {
    const metaRow = element('div', undefined, 'focus-meta-row muted')
    if (slice.head) {
      const commitTag = element('span', undefined, 'focus-commit-inline mono')
      commitTag.append(treeIcon('commit', 12), document.createTextNode(slice.head))
      metaRow.append(commitTag)
    }
    if (slice.diffScope) {
      metaRow.append(element('span', `改动 · ${slice.diffScope.files} 个文件 · 新增 ${slice.diffScope.added} 行`, 'focus-diff-inline'))
    }
    hero.append(metaRow)
  }
  if (rawGoal && rawGoal !== entry.title && rawGoal !== guidance.decisionHeadline && rawGoal !== guidance.action && !entry.ended) {
    const goalP = element('p', undefined, 'focus-goal')
    goalP.append(element('span', '目标 · ', 'focus-meta-key muted'), document.createTextNode(rawGoal))
    hero.append(goalP)
  }

  let calloutSig = ''
  if (guidance.decisionHeadline) {
    const calloutTone = guidance.decisionKind === 'question' || guidance.decisionKind === 'gate'
      ? 'warn'
      : entry.tone === 'danger' || guidance.decisionKind === 'ci-blocked' || guidance.decisionKind === 'circuit'
        ? 'danger'
        : 'warn'
    const callout = element('div', undefined, `focus-callout focus-decision is-${calloutTone}`)
    const decisionTag = guidance.decisionKind === 'question'
      ? '待决定'
      : guidance.decisionKind === 'ci-blocked'
        ? 'CI 阻塞原因'
        : guidance.decisionKind === 'circuit'
          ? '熔断阻塞项'
          : guidance.decisionKind === 'gate'
            ? '待确认事项'
            : repair?.acknowledgment
              ? '返工中 · 原阻塞项'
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

    if (slice) {
      const audit = needsDecision ? callout : element('div', undefined, 'focus-audit-extra muted')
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
      if (audit !== callout && audit.childNodes.length) callout.append(audit)
    }

    if (guidance.action && guidance.action !== guidance.decisionHeadline) {
      const nextP = element('p', undefined, `focus-next${needsDecision ? ' is-human' : ''}`)
      nextP.append(
        element('strong', `下一步 · ${guidance.owner}`, 'focus-next-owner'),
        document.createTextNode(` · ${guidance.action}`)
      )
      callout.append(nextP)
    }

    if (repair?.acknowledgment) {
      const ackLine = element('p', undefined, 'focus-callout-inline muted')
      ackLine.append(
        treeIcon('clock', 12),
        document.createTextNode(`${formatClock(repair.acknowledgment.at)} · 执行者已在本轮交接中确认接手`)
      )
      callout.append(ackLine)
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

    calloutSig = JSON.stringify([calloutTone, decisionTag, guidance.decisionHeadline, guidance.owner, guidance.action])
    callout.dataset.calloutSig = calloutSig
    hero.append(callout)
  } else {
    const summary = buildNormalCallout(ctx.snapshot, entry, delivery)
    if (summary) {
      const callout = element('div', undefined, `focus-callout is-${summary.tone}`)
      callout.append(element('strong', summary.headline, 'focus-callout-title'))
      if (summary.body) callout.append(element('p', summary.body, 'focus-callout-body'))
      if (summary.sub) callout.append(element('p', summary.sub, 'focus-callout-sub muted'))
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
        const openBtn = element('button', '查看原文 ›', 'link-btn focus-source-link')
        openBtn.type = 'button'
        openBtn.dataset.action = 'focus-open-report-post'
        openBtn.dataset.postId = post.id
        openBtn.addEventListener('click', () => void ctx.openPostDetail(post))
        inline.append(openBtn)
        callout.append(inline)
      }
      calloutSig = JSON.stringify([summary.tone, summary.headline, summary.body, summary.sub])
      callout.dataset.calloutSig = calloutSig
      hero.append(callout)
    }
  }

  pathway.append(hero)

  if (treeNodes && treeNodes.length > 0) {
    const treeSection = element('div', undefined, 'focus-section focus-tree-section')
    const tree = element('div', undefined, 'delivery-tree')
    tree.setAttribute('role', 'list')
    tree.setAttribute('aria-label', '执行进展树')

    for (const node of treeNodes) {
      const open = ctx.stageToggleOverrides.get(node.id) ?? node.defaultOpen
      const hasDetails = node.twigs.length > 0 || Boolean(node.note) || node.reportAction || Boolean(node.postAction)
      const rail = element('div', undefined, `tree-rail is-${node.mark}`)
      rail.setAttribute('role', 'listitem')
      rail.dataset.stageId = node.id
      rail.dataset.stagePhase = node.phase
      rail.dataset.stageSig = JSON.stringify([node.mark, node.label, node.result, node.verifiedChip])
      rail.dataset.stageOpen = String(open)

      const bar = element('button', undefined, 'tree-rail-bar')
      bar.type = 'button'
      bar.dataset.action = 'toggle-tree-stage'
      bar.dataset.stageId = node.id
      bar.setAttribute('aria-expanded', String(open && hasDetails))
      if (!hasDetails) bar.disabled = true

      const twigboxId = `twigbox-${node.phase}-${entry.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      bar.setAttribute('aria-controls', twigboxId)

      bar.append(renderTreeMark(node.mark, 'stage'))
      bar.append(element('span', node.label, 'tree-rail-label'), document.createTextNode(' '))

      const resultWrap = element('span', undefined, 'tree-rail-result-wrap')
      if (node.verifiedChip) {
        resultWrap.append(renderStatusBadge({
          kind: StatusBadgeKind.proof,
          label: node.verifiedChip,
          palette: 'pass',
          tone: 'pass'
        }))
      } else {
        resultWrap.append(element('span', node.result, 'tree-rail-result'))
      }
      bar.append(resultWrap)
      if (hasDetails) {
        bar.append(treeIcon('chevron', 12, 'tree-chevron'))
      }

      const twigbox = element('div', undefined, 'tree-twigbox')
      twigbox.id = twigboxId
      twigbox.hidden = !open || !hasDetails

      if (node.twigs.length > 0) {
        const twigList = element('div', undefined, 'tree-twig-list')
        for (const twig of node.twigs) {
          const row = element('div', undefined, `tree-twig is-${twig.mark}${twig.isCheck ? ' is-check' : ''}`)
          row.dataset.twigId = twig.id
          row.dataset.twigSig = JSON.stringify([twig.mark, twig.label, twig.status])
          row.dataset.checkTone = twig.tone
          row.append(
            renderTreeMark(twig.mark, 'twig'),
            element('span', twig.label, 'tree-twig-label'),
            document.createTextNode(' '),
            element('span', twig.status, 'tree-twig-status')
          )
          twigList.append(row)
        }
        twigbox.append(twigList)
      }

      if (node.note || node.reportAction || node.postAction || (node.verifiedChip && node.result)) {
        const explain = element('div', undefined, 'tree-explain')
        const explainText = [node.verifiedChip ? node.result : null, node.note].filter(Boolean).join(' · ')
        if (explainText) explain.append(element('p', explainText, 'tree-explain-text'))
        if (node.reportAction && slice) {
          const rptBtn = element('button', '查看终审报告 ›', 'link-btn tree-explain-link')
          rptBtn.type = 'button'
          rptBtn.dataset.action = 'tree-open-report'
          rptBtn.addEventListener('click', () => void ctx.openReport(slice.key))
          explain.append(rptBtn)
        }
        if (node.postAction) {
          const post = node.postAction
          const postBtn = element('button', '查看原消息 ›', 'link-btn tree-explain-link')
          postBtn.type = 'button'
          postBtn.dataset.action = 'tree-open-post'
          postBtn.dataset.postId = post.id
          postBtn.addEventListener('click', () => void ctx.openPostDetail(post))
          explain.append(postBtn)
        }
        twigbox.append(explain)
      }

      if (hasDetails) {
        bar.addEventListener('click', () => {
          const prevOpen = rail.dataset.stageOpen === 'true'
          const nextOpen = !prevOpen
          ctx.stageToggleOverrides.set(node.id, nextOpen)
          bar.setAttribute('aria-expanded', String(nextOpen))
          rail.dataset.stageOpen = String(nextOpen)
          if (cb.onStageToggle) cb.onStageToggle(node.id, nextOpen, twigbox)
          else animateTwigboxToggle(twigbox, nextOpen)
        })
      }

      rail.append(bar, twigbox)
      tree.append(rail)
    }

    treeSection.append(tree)
    const hint = nextStageHint(ctx.snapshot, slice, entry, delivery)
    if (hint) {
      const hintRow = element('p', undefined, 'tree-next-hint muted')
      hintRow.append(element('span', '接下来 · ', 'tree-next-key'), document.createTextNode(hint))
      treeSection.append(hintRow)
    }
    pathway.append(treeSection)
  } else if (!slice) {
    const noTreeNote = element('div', undefined, 'focus-section focus-converged')
    noTreeNote.append(element('p', NO_WORKTREE_EVIDENCE, 'focus-meta-line muted'))
    pathway.append(noTreeNote)
  }

  const { implementer, reviewer, watchPr, coordinator, member } = participants
  const hasAnyParticipant = Boolean(implementer || reviewer || watchPr || coordinator || member || detail?.canPreviewReview || slice?.explore)
  const sparseEnded = entry.ended && !slice && !hasAnyParticipant
  if (!sparseEnded) {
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
    support.append(assignmentSection)
  }

  const visibleRecent = buildRecentProgressEvents(ctx.snapshot, entry, {
    suppressHeroReport: Boolean(delivery.heroReportPost),
    suppressGenericVerifyHistory: Boolean(treeNodes && treeNodes.length > 0)
  }).items
  if (visibleRecent.length > 0) {
    const eventsSection = element('div', undefined, 'focus-section focus-events')
    const eventsHead = element('div', undefined, 'focus-section-head')
    eventsHead.append(element('h3', entry.ended ? '最后记录' : '最近推进', 'focus-section-title'))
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
    visibleRecent.forEach((ev, idx) => {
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
    support.append(eventsSection)
  }

  cardBody.append(pathway)
  if (support.childNodes.length > 0) cardBody.append(support)
  card.append(cardBody)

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
