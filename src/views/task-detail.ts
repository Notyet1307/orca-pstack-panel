import { element } from '../frame.ts'
import { normalizedRoster } from '../graph-state.ts'
import { sameEmbeddedModel } from '../protocol.ts'
import type { BoardPost, ModelEvidence, ModelSettings, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'
import type { ProgressFilter, SwarmViewContext } from './context.ts'
import {
  clipPathLine,
  EVENT_LABELS,
  formatClock,
  formatEngineModel,
  formatSlicePr,
  formatSliceStageSummary,
  hasBlockingDeliveryGap,
  isRunningVerification,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  nextStepSuggestion,
  openInterventions,
  paletteToSemanticTone,
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveRoleChipVariant,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  statusGlyphForPalette,
  verifyBadgeLabel
} from './format.ts'
import type { BadgePalette, OpenIntervention, SemanticTone } from './format.ts'
import { createGlassButtonGroup } from './glass.ts'
import type { GlassButtonGroupItem } from './glass.ts'
import type { ProgressItem, ProgressLedger, ProgressTier, UnmappedProgressItem } from './progress.ts'

export type TaskSelection = { scope: string; choice: 'auto' } |
  { scope: string; choice: 'manual' | 'closed'; target: string }

type TaskOption = { task: SwarmTask; progress?: ProgressItem; intervention?: OpenIntervention; priority: number }
type TaskDetail = NonNullable<SwarmTask['detail']>

export type DeliveryEntry = {
  id: string
  lane: ProgressTier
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
  label: string
  state: 'ok' | 'current' | 'ask' | 'fail' | 'pending'
}

export type CheckSummaryItem = {
  label: string
  statusText: string
  tone: 'pass' | 'fail' | 'running' | 'warn' | 'muted'
}

export function resolveTaskSelection(previous: TaskSelection, scope: string, options: readonly TaskOption[]) {
  if (previous.scope === scope && previous.choice !== 'auto') {
    const match = options.find((item) => item.task.id === previous.target)
    if (match) return { selection: previous, selected: previous.choice === 'closed' ? undefined : match }
  }
  return { selection: { scope, choice: 'auto' } as const, selected: options.find(({ priority }) => priority < 2) }
}

export function taskOptions(snapshot: Snapshot, ledger: ProgressLedger, filter: ProgressFilter): TaskOption[] {
  const rows = [...ledger.pending, ...ledger.active, ...ledger.passed, ...ledger.archived]
  const progress = new Map(rows.flatMap((row) => row.slice ? [[row.slice.key, row] as const] : []))
  const interventions = openInterventions(snapshot)
  const roster = normalizedRoster(snapshot)
  const archived = snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)
  return snapshot.tasks.flatMap((task): TaskOption[] => {
    if (!task.detail) return []
    const item = task.detail.sliceKey ? progress.get(task.detail.sliceKey) : undefined
    const intervention = interventions.find((entry) => entry.task ? entry.task.id === task.id :
      item !== undefined && entry.slice?.key === item.slice.key)
    const state = resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices).kind
    const ongoing = state === 'active' || state === 'waiting' || state === 'pending'
    const lane = archived ? 'archived' : intervention || task.detail.gateQuestion || state === 'blocked'
      ? 'pending' : item?.tier ?? (state === 'reported' ? 'passed' : ongoing ? 'active' : 'archived')
    if (filter !== 'all' && filter !== lane) return []
    return [{ task, progress: item, intervention, priority: lane === 'pending' ? 0 : lane === 'active' ? 1 : 2 }]
  }).sort((a, b) => a.priority - b.priority || Number(Boolean(b.progress)) - Number(Boolean(a.progress)) ||
    (b.progress?.latestAt ?? b.task.at ?? -1) - (a.progress?.latestAt ?? a.task.at ?? -1))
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
  const bound = snapshot.tasks.filter((task) => task.detail?.sliceKey === item.slice.key)
  const legacy = item.tasks.filter((task) => !task.detail)
  const candidates = bound.length ? bound : legacy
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

export function buildDeliveryEntries(
  snapshot: Snapshot,
  ledger: ProgressLedger,
  filter: ProgressFilter
): { primary: DeliveryEntry[]; archived: DeliveryEntry[]; all: DeliveryEntry[]; totalLiveCount: number } {
  const roster = normalizedRoster(snapshot)
  const interventions = openInterventions(snapshot)
  const isRetiredRun = snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)
  const usedTaskIds = new Set<string>()

  const makeFromProgress = (item: ProgressItem): DeliveryEntry => {
    const task = bestTaskForProgressItem(snapshot, item, roster)
    if (task) usedTaskIds.add(task.id)
    const intervention = item.intervention ??
      (task ? interventions.find((entry) => entry.task?.id === task.id) ?? null : null)
    const promotedPending = Boolean(task?.detail?.gateQuestion) && !isRetiredRun && item.tier !== 'pending'
    const lane: ProgressTier = promotedPending ? 'pending' : item.tier
    const tone: SemanticTone = promotedPending && item.tone !== 'danger' ? 'warn' : item.tone
    const ended = isRetiredRun || lane === 'archived' || Boolean(item.slice.ci?.merged)
    const title = task?.title.trim() || item.slice.label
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

  const makeFromUnmapped = (item: UnmappedProgressItem): DeliveryEntry => {
    if (item.task) usedTaskIds.add(item.task.id)
    return {
      id: item.task?.detail ? item.task.id : `post:${item.post.id}`,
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

  const raw: DeliveryEntry[] = []
  for (const row of ledger.pending) {
    raw.push(row.slice ? makeFromProgress(row) : makeFromUnmapped(row))
  }
  for (const row of ledger.active) raw.push(makeFromProgress(row))
  for (const row of ledger.passed) raw.push(makeFromProgress(row))
  for (const row of ledger.archived) raw.push(makeFromProgress(row))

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
    raw.push({
      id: task.id,
      lane,
      tone,
      title: task.title.trim() || '任务',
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
  raw.sort((a, b) =>
    a.priority - b.priority ||
    (a.lane === 'pending' ? severityRank(a.tone) - severityRank(b.tone) : 0) ||
    Number(Boolean(b.progress)) - Number(Boolean(a.progress)) ||
    (b.latestAt ?? -1) - (a.latestAt ?? -1)
  )

  const liveEntries = raw.filter((entry) => entry.lane !== 'archived')
  const archivedEntries = raw.filter((entry) => entry.lane === 'archived')

  if (filter !== 'all') {
    const filtered = raw.filter((entry) => entry.lane === filter)
    return { primary: filtered, archived: [], all: filtered, totalLiveCount: liveEntries.length }
  }

  // If the entire run only has archived/retired entries, promote them into primary view so
  // ended/retired runs immediately display their final outcome and historical assignment.
  if (liveEntries.length === 0 && archivedEntries.length > 0) {
    return { primary: archivedEntries, archived: [], all: archivedEntries, totalLiveCount: 0 }
  }
  return { primary: liveEntries, archived: archivedEntries, all: raw, totalLiveCount: liveEntries.length }
}

export function resolveDeliverySelection(
  previous: TaskSelection,
  scope: string,
  entries: readonly DeliveryEntry[],
  preferredSliceKey?: string | null
): { selection: TaskSelection; selected: DeliveryEntry | undefined; collapsedTarget: DeliveryEntry | undefined } {
  if (previous.scope === scope && previous.choice !== 'auto') {
    const match = entries.find((item) => item.id === previous.target)
    if (match) {
      return previous.choice === 'closed'
        ? { selection: previous, selected: undefined, collapsedTarget: match }
        : { selection: previous, selected: match, collapsedTarget: undefined }
    }
  }
  if (preferredSliceKey) {
    const bySlice = entries.find((item) => item.slice?.key === preferredSliceKey)
    if (bySlice && previous.scope === scope && previous.choice === 'auto') {
      return { selection: { scope, choice: 'auto' }, selected: bySlice, collapsedTarget: undefined }
    }
  }
  const fallback = entries.find((item) => item.priority < 2) ?? entries[0]
  return { selection: { scope, choice: 'auto' }, selected: fallback, collapsedTarget: undefined }
}

export function resolveDeliveryNextStep(snapshot: Snapshot, entry: DeliveryEntry): DeliveryGuidance {
  const { slice, task, intervention } = entry
  const detail = task?.detail
  const gateQuestion = detail?.gateQuestion?.trim() || null
  const isCiBlocked = Boolean(intervention && intervention.label === 'CI 受阻')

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
      isWaitingOnHuman: true,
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
    if (slice.ci?.merged) {
      return {
        owner: '已完成',
        action: 'PR 已合并，保留本次验证与终审记录供回溯。',
        isWaitingOnHuman: false,
        decisionHeadline: null,
        decisionKind: null
      }
    }
    if (entry.ended && !isSliceCircuitOpen(slice)) {
      const doneText = isSliceVerifiedPass(slice)
        ? '本轮验审均已通过，暂无进一步操作。'
        : entry.progress?.hasReportedEvidence
          ? '执行者已提交任务回报，尚无合并记录。'
          : '该运行已结束并保留历史记录。'
      return {
        owner: '历史记录',
        action: doneText,
        isWaitingOnHuman: false,
        decisionHeadline: null,
        decisionKind: null
      }
    }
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
    if (slice.stage === 0 || slice.stage === 5 || slice.mergeRestriction || slice.ci?.status === 'unconfirmed') {
      const headline = slice.mergeRestriction
        ? `合并条件受限：${slice.mergeRestriction}`
        : slice.ci?.status === 'unconfirmed'
          ? 'CI 曾就绪但当前 HEAD 尚未确认，需重新核对监听回执。'
          : slice.stage === 0
            ? '等待 Gate 1 规划与范围边界确认。'
            : isSliceVerifiedPass(slice)
              ? slice.pr ? `PR #${slice.pr} 证据已齐备，等待确认放行与合并。` : '证据已齐备，等待确认放行与收口。'
              : '进入放行前需先补齐当前 HEAD 的验证与终审回执。'
      return {
        owner: '负责人',
        action: nextStepSuggestion(slice, snapshot),
        isWaitingOnHuman: true,
        decisionHeadline: headline,
        decisionKind: 'gate'
      }
    }
    if (hasBlockingDeliveryGap(slice)) {
      return {
        owner: '负责人 / 执行者',
        action: nextStepSuggestion(slice, snapshot),
        isWaitingOnHuman: true,
        decisionHeadline: slice.deliveryGaps[0] ?? '存在未闭环的交付缺口。',
        decisionKind: 'blocker'
      }
    }
    const owner = judgment.kind === 'in-progress'
      ? '终审成员'
      : slice.ci?.status === 'waiting'
        ? 'PR 监听'
        : slice.stage === 1 || slice.verify === 'fail' || slice.verify === 'pending' || judgment.kind === 'settled-fail' || judgment.kind === 'unsettled-fail'
          ? '工作树执行者'
          : '主控'
    const blocker = (judgment.kind === 'settled-fail' || judgment.kind === 'unsettled-fail') && slice.blockingFindings[0]
      ? slice.blockingFindings[0]
      : null
    return {
      owner,
      action: nextStepSuggestion(slice, snapshot),
      isWaitingOnHuman: false,
      decisionHeadline: blocker,
      decisionKind: blocker ? 'blocker' : null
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
  if (entry.ended) {
    return {
      owner: '历史记录',
      action: detail?.report ? '保留历史任务回报与当时的分工记录。' : '历史运行已结束。',
      isWaitingOnHuman: false,
      decisionHeadline: null,
      decisionKind: null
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
  const isAsk = Boolean(entry.task?.detail?.gateQuestion || (entry.intervention && entry.intervention.tone === 'warn'))
  const showGate1 = slice.stage === 0 || slice.tier === 'L3'

  const verifyDone = slice.verify === 'pass'
  const verifyFail = slice.verify === 'fail' || slice.verify === 'invalid' || slice.verify === 'stale'
  const verifyRunning = isRunningVerification(slice) || slice.verify === 'pending'

  const reviewDone = slice.crossReview === 'pass'
  const reviewFail = isSliceCircuitOpen(slice) || slice.crossReview === 'fail' ||
    judgment.kind === 'settled-fail' || judgment.kind === 'unsettled-fail' ||
    judgment.kind === 'invalid-receipt' || judgment.kind === 'invalid-report' || slice.crossReview === 'stale'
  const reviewRunning = judgment.kind === 'in-progress'

  const ciDone = Boolean(slice.ci?.merged || slice.ci?.status === 'ready' || (!slice.ci && entry.progress?.hasCiReady))
  const ciFail = isCiBlocked || Boolean(slice.mergeRestriction)
  const ciAsk = slice.ci?.status === 'unconfirmed'
  const ciRunning = slice.ci?.status === 'waiting' || (slice.stage === 4 && !ciDone && !ciFail && !ciAsk)

  const confirmDone = Boolean(slice.ci?.merged)
  const confirmAsk = !confirmDone && (slice.stage === 5 || (verifyDone && reviewDone && ciDone))

  const implDone = verifyDone || verifyRunning || verifyFail || reviewDone || reviewRunning || reviewFail || (slice.stage >= 2 && Boolean(slice.head))
  const implState: StageStep['state'] = implDone
    ? 'ok'
    : slice.stage === 1
      ? (isAsk ? 'ask' : 'current')
      : 'pending'

  const steps: StageStep[] = []
  if (showGate1) {
    steps.push({
      label: '规划',
      state: slice.stage === 0 ? 'ask' : 'ok'
    })
  }
  steps.push(
    { label: '实现', state: implState },
    {
      label: '验证',
      state: verifyFail ? 'fail' : verifyRunning ? 'current' : verifyDone ? 'ok' : slice.stage === 2 ? 'current' : 'pending'
    },
    {
      label: '终审',
      state: reviewFail ? 'fail' : reviewRunning ? 'current' : reviewDone ? 'ok' : slice.stage === 3 ? (hasBlockingDeliveryGap(slice) ? 'ask' : 'current') : 'pending'
    },
    {
      label: 'PR/CI',
      state: ciFail ? 'fail' : ciAsk ? 'ask' : ciDone ? 'ok' : ciRunning ? 'current' : 'pending'
    },
    {
      label: '确认',
      state: confirmDone ? 'ok' : confirmAsk ? 'ask' : 'pending'
    }
  )
  return steps
}

export function buildKeyChecks(slice: Slice, entry: DeliveryEntry): CheckSummaryItem[] {
  if (slice.explore) return []
  const items: CheckSummaryItem[] = []
  const seenCheckNames = new Set<string>()
  const staleGapNames = new Set<string>()

  for (const gap of slice.deliveryGaps) {
    const staleMatch = /^过期检查\s*·\s*(.+)$/.exec(gap.trim())
    if (staleMatch) staleGapNames.add(staleMatch[1].trim().toLowerCase())
  }

  const baselineStale = slice.baselineStatus === 'base_behind' || slice.baselineStatus === 'baseline_stale'

  if (slice.verifyChecks.length > 0) {
    for (const check of slice.verifyChecks) {
      const name = check.name?.trim() || '本地验证'
      const normalized = name.toLowerCase()
      seenCheckNames.add(normalized)
      const reusedMatch = Boolean(check.head && slice.verifyReusedFrom && check.head === slice.verifyReusedFrom)
      const headMismatch = Boolean(slice.head && check.head && check.head !== slice.head && !reusedMatch)
      const missingHead = Boolean(slice.head && !check.head)
      const isStale = headMismatch || slice.verify === 'stale' || baselineStale || staleGapNames.has(normalized)
      const isInvalid = slice.verify === 'invalid'

      if (check.status === 'PASS') {
        if (headMismatch) {
          items.push({ label: name, statusText: `旧 HEAD ${check.head}`, tone: 'warn' })
        } else if (isInvalid) {
          items.push({ label: name, statusText: '回执无效', tone: 'warn' })
        } else if (isStale) {
          items.push({ label: name, statusText: '已过期', tone: 'warn' })
        } else if (missingHead) {
          items.push({ label: name, statusText: 'HEAD 未确认', tone: 'warn' })
        } else {
          items.push({
            label: name,
            statusText: reusedMatch ? `已通过（复用 ${slice.verifyReusedFrom}）` : '已通过',
            tone: 'pass'
          })
        }
      } else if (check.status === 'RUNNING') {
        if (headMismatch) {
          items.push({ label: name, statusText: `旧 HEAD ${check.head}`, tone: 'warn' })
        } else if (isInvalid) {
          items.push({ label: name, statusText: '回执无效', tone: 'warn' })
        } else if (isStale) {
          items.push({ label: name, statusText: '已过期', tone: 'warn' })
        } else {
          items.push({ label: name, statusText: '运行中', tone: 'running' })
        }
      } else {
        const code = check.exitCode !== null ? `（退出码 ${check.exitCode}）` : ''
        if (headMismatch) {
          items.push({ label: name, statusText: `旧 HEAD 失败${code}`, tone: 'warn' })
        } else if (isStale) {
          items.push({ label: name, statusText: `已过期（失败${code}）`, tone: 'warn' })
        } else {
          items.push({ label: name, statusText: `失败${code}`, tone: 'fail' })
        }
      }
    }
  } else if (slice.verify !== 'unknown' || slice.verifySummary) {
    const label = slice.verifySummary?.name?.trim() || '本地验证'
    const vText = verifyBadgeLabel(slice)
    const tone: CheckSummaryItem['tone'] = slice.verify === 'pass'
      ? 'pass'
      : slice.verify === 'fail' || slice.verify === 'invalid'
        ? 'fail'
        : slice.verify === 'pending'
          ? 'running'
          : 'warn'
    items.push({ label, statusText: vText, tone })
  } else if (slice.stage !== null && slice.stage >= 1) {
    items.push({ label: '本地验证', statusText: '缺结果 / 未验证', tone: 'muted' })
  }

  for (const gap of slice.deliveryGaps) {
    const missingMatch = /^缺失检查\s*·\s*(.+)$/.exec(gap.trim())
    if (missingMatch) {
      const name = missingMatch[1].trim()
      if (!seenCheckNames.has(name.toLowerCase())) {
        items.push({ label: name, statusText: '缺结果', tone: 'warn' })
      }
      continue
    }
    const staleMatch = /^过期检查\s*·\s*(.+)$/.exec(gap.trim())
    if (staleMatch) {
      const name = staleMatch[1].trim()
      if (!seenCheckNames.has(name.toLowerCase())) {
        items.push({ label: name, statusText: '已过期', tone: 'warn' })
      }
    }
  }

  const judgment = resolveSliceReviewJudgment(slice)
  if (judgment.kind !== 'not-started' || slice.verify === 'pass') {
    const reviewLabel = judgment.round !== null ? `终审 R${judgment.round}` : '独立终审'
    const rTone: CheckSummaryItem['tone'] = judgment.kind === 'pass'
      ? 'pass'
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

function buildDeliveryConclusion(entry: DeliveryEntry): string | null {
  const { slice, progress, task, ended } = entry
  if (slice?.explore) return null
  if (!ended && entry.lane !== 'passed') return null
  if (slice?.ci?.merged) return '已合并 · PR 已合并入目标分支'
  if (slice && isSliceVerifiedPass(slice)) {
    if (slice.ci?.status === 'ready') return '已通过 · 本地验证、跨家族终审与 CI 均通过，尚无合并记录'
    return '已通过 · 本地验证与跨家族终审均通过，尚无合并记录'
  }
  if (progress?.hasReportedEvidence || task?.detail?.report) {
    return ended
      ? '任务回报 · 执行者已交卷，运行已结束且未见合并记录'
      : '任务回报 · 执行者已交卷，尚无双验或合并记录'
  }
  if (ended) return '已结束 · 工作树已回收，仅保留当时记录'
  return null
}

function resolveParticipants(snapshot: Snapshot, entry: DeliveryEntry): {
  implementer: RosterMember | null
  reviewer: RosterMember | null
  watchPr: RosterMember | null
} {
  const roster = normalizedRoster(snapshot)
  const slice = entry.slice
  const detail: TaskDetail | undefined = entry.task?.detail

  const attemptMember = detail?.attemptMember
    ? roster.find((person) => person.key === detail.attemptMember) ?? null
    : null
  const sliceMembers = slice ? roster.filter((person) => person.slice === slice.key) : []
  const taskMembers = entry.task
    ? entry.task.members.map((id) => roster.find((person) => person.key === id)).filter((p): p is RosterMember => Boolean(p))
    : []

  const pickRole = (role: RosterMember['role']) => {
    const live = (list: RosterMember[]) => list.find((m) => m.role === role && !m.retired)
    const any = (list: RosterMember[]) => list.find((m) => m.role === role)
    return live(taskMembers) ?? live(sliceMembers) ?? any(taskMembers) ?? any(sliceMembers) ?? null
  }

  const implementer = attemptMember && attemptMember.role !== 'reviewer'
    ? attemptMember
    : pickRole('implementer') ?? attemptMember ?? taskMembers[0] ?? sliceMembers.find((m) => m.role !== 'reviewer' && m.role !== 'main') ?? null

  const reviewPost = slice?.reviewMessageId
    ? snapshot.board.find((post) => post.id === slice.reviewMessageId) ?? null
    : null
  const reviewPostMember = reviewPost?.member
    ? roster.find((person) => person.key === reviewPost.member) ?? null
    : null
  const reviewer = detail?.canPreviewReview ? null : (reviewPostMember ?? pickRole('reviewer'))
  const watchPr = pickRole('watch-pr')

  return { implementer, reviewer, watchPr }
}

type RecentProgressEvent = {
  id: string
  at: number | null
  label: string
  detail: string | null
  tone: SemanticTone
  post: BoardPost | null
}

function buildRecentProgressEvents(snapshot: Snapshot, entry: DeliveryEntry): {
  items: RecentProgressEvent[]
  totalCount: number
} {
  const seen = new Set<string>()
  const events: RecentProgressEvent[] = []
  const detail = entry.task?.detail
  const slice = entry.slice

  if (entry.progress && entry.progress.chain.length > 0) {
    for (const node of entry.progress.chain) {
      const sig = `${node.kind}:${node.at ?? ''}:${node.title}`
      if (seen.has(sig)) continue
      seen.add(sig)
      events.push({
        id: node.id,
        at: node.at,
        label: node.title,
        detail: node.blockingExcerpt ?? node.detail,
        tone: node.tone,
        post: node.post
      })
    }
  } else {
    if (detail?.recentPosts.length) {
      for (const postId of detail.recentPosts) {
        const post = snapshot.board.find((row) => row.id === postId)
        if (!post) continue
        events.push({
          id: `post:${post.id}`,
          at: post.at,
          label: post.subject,
          detail: post.body && post.body !== post.subject ? clipPathLine(post.body, 110) : null,
          tone: 'neutral',
          post
        })
      }
    }
    if (slice) {
      for (const ev of snapshot.timeline) {
        if (ev.slice !== slice.key) continue
        if (entry.task?.at !== null && entry.task?.at !== undefined && ev.at !== null && ev.at < entry.task.at) continue
        events.push({
          id: `ev:${ev.kind}:${ev.at ?? ''}:${ev.head ?? ''}`,
          at: ev.at,
          label: ev.head ? `${EVENT_LABELS[ev.kind]} ${ev.head}` : EVENT_LABELS[ev.kind],
          detail: null,
          tone: ev.kind === 'verify-fail' || ev.kind === 'review-fail' ? 'danger' : 'neutral',
          post: null
        })
      }
    }
    events.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
  }

  return { items: events.slice(0, 3), totalCount: events.length }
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

export function renderFocusDeliveryCard(
  ctx: SwarmViewContext,
  entry: DeliveryEntry,
  cb: FocusCardCallbacks
): HTMLElement {
  const { slice, progress, task, intervention } = entry
  const detail = task?.detail
  const guidance = resolveDeliveryNextStep(ctx.snapshot, entry)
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

  const hero = element('div', undefined, `focus-section focus-hero${entry.lane === 'pending' ? ' is-decide' : ''}`)

  const head = element('div', undefined, 'progress-card-head focus-card-head')
  const titleRow = element('div', undefined, 'progress-title-row')
  const rawStagePalette: BadgePalette = slice
    ? (slice.ci?.merged
      ? 'pass'
      : entry.ended && !isSliceCircuitOpen(slice)
        ? (isSliceVerifiedPass(slice) ? 'pass' : 'neutral')
        : resolveSliceStagePalette(slice, ctx.snapshot))
    : entry.tone === 'danger'
      ? 'danger'
      : entry.tone === 'warn'
        ? 'warn'
        : entry.tone === 'active'
          ? 'active'
          : entry.lane === 'passed'
            ? 'submitted'
            : 'neutral'
  const stagePalette: BadgePalette = entry.lane === 'pending' && (rawStagePalette === 'neutral' || rawStagePalette === 'active')
    ? (entry.tone === 'danger' ? 'danger' : 'warn')
    : rawStagePalette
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
  const rawStageLabel = slice ? formatSliceStageSummary(slice, ctx.snapshot) : null
  const badgeLabel = detail?.gateQuestion
    ? '待决定'
    : slice
      ? (slice.ci?.merged
        ? 'PR 已合并'
        : entry.ended && !isSliceCircuitOpen(slice)
          ? (isSliceVerifiedPass(slice) ? '已通过' : '已结束')
          : rawStageLabel === '实现 / 修复' ? '实现中' : rawStageLabel!)
      : intervention?.label ?? (task ? resolveEffectiveTaskState(task, ctx.snapshot.tasks, normalizedRoster(ctx.snapshot), ctx.snapshot.slices).label : '已结束')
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

    if (slice) {
      if (slice.implicitDecisions.length > 0) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(element('strong', '主要取舍 · '), document.createTextNode(slice.implicitDecisions.join('；')))
        callout.append(p)
      }
      if (slice.notCovered.length > 0) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(element('strong', '未查证 · '), document.createTextNode(slice.notCovered.join('；')))
        callout.append(p)
      }
      if (slice.independentVerification && (slice.independentVerification.execution === 'ENV_BLOCKED' ||
          slice.independentVerification.result === 'NOT_RUN' || slice.independentVerification.kind === 'env-blocked')) {
        const p = element('p', undefined, 'focus-audit-line')
        p.append(
          element('strong', '独立验证 · '),
          document.createTextNode([slice.independentVerification.execution, slice.independentVerification.result, slice.independentVerification.summary].filter(Boolean).join(' · '))
        )
        callout.append(p)
      }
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

    hero.append(callout)
  }

  const rawGoal = detail?.goal?.trim() || task?.summary?.trim() || (!entry.ended ? progress?.summaryLine?.trim() : '') || ''
  if (rawGoal && rawGoal !== entry.title && rawGoal !== guidance.decisionHeadline && rawGoal !== guidance.action) {
    const goalP = element('p', undefined, 'focus-goal')
    goalP.append(element('span', '目标 · ', 'focus-meta-key muted'), document.createTextNode(rawGoal))
    hero.append(goalP)
  }
  if (slice?.diffScope) {
    hero.append(element('p', `改动 · ${slice.diffScope.files} 个文件 · 新增 ${slice.diffScope.added} 行`, 'focus-meta-line muted'))
  }

  if (detail?.report && detail.report.trim() !== rawGoal) {
    const repP = element('p', undefined, 'focus-goal')
    repP.append(element('span', '任务回报 · ', 'focus-meta-key muted'), document.createTextNode(detail.report.trim()))
    hero.append(repP)
  }
  const conclusion = buildDeliveryConclusion(entry)
  if (conclusion) {
    hero.append(element('p', conclusion, 'focus-conclusion'))
  }

  if (guidance.action && guidance.action !== guidance.decisionHeadline && !(entry.ended && conclusion)) {
    const nextRow = element('p', undefined, `focus-next${guidance.isWaitingOnHuman ? ' is-human' : ''}`)
    nextRow.append(
      element('strong', `下一步 · ${guidance.owner}`, 'focus-next-owner'),
      document.createTextNode(` · ${guidance.action}`)
    )
    hero.append(nextRow)
  }

  card.append(hero)

  if (slice) {
    const railSteps = buildStageRail(slice, entry)
    const checks = buildKeyChecks(slice, entry)
    const hasNamedChecks = slice.verifyChecks.length > 0 ||
      slice.deliveryGaps.some((gap) => /^(?:缺失检查|过期检查)\s*·/.test(gap.trim()))
    if (railSteps || checks.length > 0 || progress) {
      const stageSection = element('div', undefined, 'focus-section focus-stage')
      if (railSteps) {
        const rail = element('ol', undefined, 'stage-rail')
        rail.setAttribute('aria-label', '交付阶段')
        for (const step of railSteps) {
          const li = element('li', undefined, `stage-step is-${step.state}`)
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
    noTreeNote.append(element('p', '暂无可归属到本次派工的工作树与检查记录。', 'focus-meta-line muted'))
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

  const { implementer, reviewer, watchPr } = resolveParticipants(ctx.snapshot, entry)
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

  if (watchPr) {
    list.append(renderProvenanceRows('PR 监听', watchPr))
  }
  assignmentSection.append(list)

  if (entry.ended) {
    assignmentSection.append(element('p', '仅展示当时留存的模型记录，切换路由预览不会改写历史。', 'focus-boundary-note muted'))
  }
  card.append(assignmentSection)

  const recent = buildRecentProgressEvents(ctx.snapshot, entry)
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

  if (progress?.activeJumpMember?.jump && !entry.ended) {
    const jumpMember = progress.activeJumpMember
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

  card.append(footer)

  if (progress && ctx.expandedProgressChains.has(progress.slice.key) && progress.chain.length > 0) {
    const chainWrap = element('div', undefined, 'focus-section focus-chain-wrap')
    chainWrap.append(cb.renderCausalChain(ctx, progress))
    card.append(chainWrap)
  }

  return card
}
