import { element, moveOrInsertBefore } from '../frame.ts'
import { handoffFocus } from './focus.ts'
import { currentAttempt, currentDeliveryReview, currentReception, deliveryIndex, hasTaskActivity, isDeliveryReviewExecuting, isMemberWorking, matchesHistoricalStop, sameVersion } from './delivery-state.ts'
import type { SwarmViewContext } from './context.ts'
import { displayHandle, normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT, CIRCUIT_UNLOCK_LIMIT, CI_UNCONFIRMED_LABEL, CI_WAITING_LABEL, RETRY_PAUSED_LABEL, ACCEPTANCE_INCOMPLETE_LABEL, MERGE_READY_LABEL, STAGES, localAcceptanceGaps, sameEmbeddedModel, taskOutcome } from '../protocol.ts'
import type { AgentState, Assessment, BoardPost, CircuitReset, Decision, EventKind, ExternalAlert, ModelEvidence, ModelSettings, ReviewRound, Role, RosterMember, Slice, Snapshot, SwarmTask, TaskDeliveryEvent } from '../protocol.ts'
import { currentTaskMemberKeys, partitionTaskAttemptChains, resolveTaskChildSliceKey, taskStateKind } from '../task-attempts.ts'
import type { TaskStateKind } from '../task-attempts.ts'

export { currentTaskMemberKeys } from '../task-attempts.ts'
export type { TaskStateKind } from '../task-attempts.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

export type SemanticTone = 'pass' | 'danger' | 'warn' | 'active' | 'neutral'
export type BadgePalette = 'pass' | 'submitted' | 'active' | 'warn' | 'danger' | 'circuit' | 'neutral'
export type RoleChipVariant = 'main' | 'implementer' | 'reviewer' | 'watch' | 'neutral'

export function paletteToSemanticTone(palette: BadgePalette): SemanticTone {
  if (palette === 'circuit') return 'danger'
  if (palette === 'submitted') return 'neutral'
  return palette
}

export function isReadOnlyMainSlice(slice: Pick<Slice, 'main' | 'stage' | 'tier' | 'verify' | 'crossReview'>): boolean {
  return slice.main && slice.stage === null && !slice.tier && slice.verify === 'unknown' && slice.crossReview === 'unknown'
}

export function isUnattachedMainMember(
  member: Pick<RosterMember, 'key' | 'role' | 'engine' | 'model' | 'state' | 'retired' | 'jump'>
): boolean {
  return member.role === 'main' && !member.retired && (
    member.key === 'synthetic:coordinator' ||
    (!member.engine && !member.model && member.state === 'unknown' && member.jump !== 'terminal')
  )
}

export function preferNonMainSlice(slices: readonly Slice[]): Slice | null {
  return slices.find((s) => !isReadOnlyMainSlice(s)) ?? slices[0] ?? null
}

export function formatSlicePr(slice: Pick<Slice, 'pr'>): string | null {
  return typeof slice.pr === 'number' && Number.isSafeInteger(slice.pr) && slice.pr > 0
    ? `PR #${slice.pr}`
    : null
}

export function resolveFocusedSlice(snapshot: Snapshot, inspectorSliceKey: string | null): Slice | null {
  const slices = visibleSlices(snapshot)
  if (!slices.length) return null
  if (inspectorSliceKey) {
    const picked = slices.find((s) => s.key === inspectorSliceKey)
    if (picked) return picked
  }
  const hasChildSlice = slices.some((s) => !isReadOnlyMainSlice(s))
  const situation = pickPrimarySituation(snapshot)
  if (
    situation.slice &&
    slices.some((s) => s.key === situation.slice!.key) &&
    (!hasChildSlice || !isReadOnlyMainSlice(situation.slice))
  ) {
    return situation.slice
  }
  const next = situation.otherPending[0]
  if (next?.kind === 'slice') {
    const nextPending = slices.find((s) => s.key === next.key)
    if (nextPending && (!hasChildSlice || !isReadOnlyMainSlice(nextPending))) {
      return nextPending
    }
  }
  return preferNonMainSlice(slices)
}

export function statusGlyphForTone(tone: SemanticTone | 'blocked' | 'idle'): string {
  if (tone === 'pass') return '✓'
  if (tone === 'danger' || tone === 'blocked' || tone === 'warn') return '!'
  if (tone === 'active') return '●'
  return '○'
}

export function statusGlyphForPalette(palette: BadgePalette): string {
  if (palette === 'pass') return '✓'
  if (palette === 'submitted') return '◎'
  if (palette === 'danger' || palette === 'circuit' || palette === 'warn') return '!'
  if (palette === 'active') return '●'
  return '○'
}

export const StatusBadgeKind = {
  standard: 'sb-badge',
  outcome: 'outcome-pill',
  proof: 'proof-chip',
  member: 'member-state'
} as const

export type StatusBadgeKind = (typeof StatusBadgeKind)[keyof typeof StatusBadgeKind]

export type StatusBadgeOptions = {
  kind?: StatusBadgeKind
  label: string
  palette: BadgePalette
  tone?: SemanticTone
  memberState?: MemberStatusTone
  mono?: boolean
  icon?: SwarmIcon
  target?: HTMLSpanElement
}

export function renderStatusBadge(options: StatusBadgeOptions): HTMLSpanElement {
  const { kind = StatusBadgeKind.standard, label, palette, tone, memberState, mono, icon, target } = options
  const pill = target ?? element('span')
  const stateClass = kind === StatusBadgeKind.member && memberState ? `is-${memberState}` : null
  const paletteClass = `is-${palette}`
  pill.className = [kind, stateClass, stateClass === paletteClass ? null : paletteClass, mono ? 'mono' : null]
    .filter(Boolean).join(' ')
  pill.dataset.palette = palette
  if (tone !== undefined) pill.dataset.tone = tone
  else delete pill.dataset.tone
  if (memberState !== undefined) pill.dataset.memberState = memberState
  else delete pill.dataset.memberState

  if (icon) {
    pill.dataset.icon = icon
    pill.replaceChildren(swarmIcon(icon, 12), element('span', label, 'pill-label'))
    return pill
  }
  delete pill.dataset.icon
  if (palette === 'active') {
    const dot = element('span', undefined, 'live-pulse-dot')
    dot.setAttribute('aria-hidden', 'true')
    pill.replaceChildren(dot, element('span', label, 'pill-label'))
  } else {
    pill.textContent = label
  }
  return pill
}

export function clipPathLine(raw: string, maxLen = 110): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (!oneLine) return ''
  const clipped = oneLine.replace(/(?:[A-Za-z0-9_.-]+\/){3,}([A-Za-z0-9_.-]+\/[A-Za-z0-9_.*-]+(?:\.[A-Za-z0-9_-]+)*)/g, '…/$1')
  return clipped.length > maxLen ? `${clipped.slice(0, maxLen - 1)}…` : clipped
}

export const STAGE_LABELS = [
  'Gate 1 / 规划',
  '实现 / 修复',
  '提交与验证',
  '跨家族终审',
  'PR 与 CI 监听',
  'Gate 2 / 放行'
] as const

export const ASSESSMENT_LABELS: Record<Assessment, string> = {
  pass: '已通过',
  fail: '未通过',
  pending: '待核验',
  unknown: '未知',
  stale: '旧 HEAD',
  invalid: '证据不一致'
}

export const HEALTH_LABELS = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' } as const
export const SOURCE_LABELS = { available: '完整', partial: '部分可见', unknown: '未知' } as const

const DECISION_PHASES = new Map([
  ['start', '启动'], ['frame', '界定问题'], ['boundary', '边界'], ['scope', '范围'],
  ['design', '设计'], ['architecture', '架构'], ['harness', '验证夹具'], ['implementation', '实现'],
  ['test', '测试'], ['verify', '本地验证'], ['verification', '本地验证'], ['review', '终审'],
  ['delivery', '交付'], ['release', '发版'], ['fix', '修复'], ['gate1', 'Gate 1 规划'], ['gate2', 'Gate 2 放行']
])

export function formatDecision(row: Decision): string {
  return [formatDateTime(row.at), DECISION_PHASES.get(row.phase) ?? '记录', row.decision, row.why, row.result]
    .filter(Boolean).join(' · ')
}

export type VerificationCheckView = {
  name: string
  check: Slice['verifyChecks'][number] | NonNullable<Slice['verifySummary']> | null
  status: 'PASS' | 'FAIL' | 'RUNNING' | null
  applicability: 'current' | 'reused' | 'edited' | 'previous' | 'unconfirmed' | 'pending' | 'invalid' | 'base-behind' | 'baseline-stale' | 'stale' | 'missing'
  label: string
  tone: 'pass' | 'fail' | 'running' | 'warn' | 'muted'
}

export function verificationCheckViews(slice: Slice, snapshot: Snapshot): VerificationCheckView[] {
  const editing = isDirtyWorktreeInProgress(slice, snapshot)
  const gaps = slice.deliveryGaps.flatMap((gap) => {
    const match = /^(缺失检查|过期检查)\s*·\s*(.+)$/.exec(gap.trim())
    if (!match) return []
    const stale = match[1] === '过期检查'
    return match[2].split('、').map((name) => name.trim()).filter(Boolean).map((name) => ({ name, stale }))
  })
  const checks: NonNullable<VerificationCheckView['check']>[] = slice.verifyChecks.length
    ? slice.verifyChecks : slice.verifySummary ? [slice.verifySummary] : []
  const receiptPending = slice.verify === 'pending' && slice.verifyHead &&
    (!isRunningVerification(slice) || slice.deliveryGaps.includes('本机验审适用性待复核'))
  const rows = checks.map((check): VerificationCheckView => {
    const name = check.name?.trim() || '本地验证'
    const status = 'status' in check ? check.status
      : check.exitCode === null ? null : check.exitCode === 0 ? 'PASS' : 'FAIL'
    const head = check.head
    const reused = status === 'PASS' && slice.verify === 'pass' && head !== slice.head &&
      head !== null && head === slice.verifyReusedFrom
    const row = { name, check, status }
    if (slice.verify === 'invalid' && !editing) {
      const label = status === 'FAIL' ? '检查报错' : status === 'RUNNING' ? '运行中 · 检查记录异常' : '检查记录异常'
      return { ...row, applicability: 'invalid', label, tone: status === 'FAIL' ? 'fail' : 'warn' }
    }
    if (slice.baselineStatus === 'base_behind') return { ...row, applicability: 'base-behind', label: '待同步目标分支', tone: 'warn' }
    if (slice.baselineStatus === 'baseline_stale') return { ...row, applicability: 'baseline-stale', label: '目标分支有更新', tone: 'warn' }
    if (slice.head && head && head !== slice.head && !reused) {
      return { ...row, applicability: 'previous', label: `旧 HEAD ${head}`, tone: 'warn' }
    }
    if (!slice.head || !head || !status) return { ...row, applicability: 'unconfirmed',
      label: !slice.head || !head ? 'HEAD 未确认' : '结果未确认', tone: 'warn' }
    if (slice.verify === 'stale' || gaps.some((gap) => gap.stale && gap.name.toLowerCase() === name.toLowerCase())) {
      return { ...row, applicability: 'stale', label: '已过期', tone: 'warn' }
    }
    if (editing) {
      const label = status === 'RUNNING' ? '原提交运行中'
        : status === 'PASS' && 'status' in check ? '上版检查通过' : '结果未确认'
      return { ...row, applicability: 'edited', label, tone: 'muted' }
    }
    if (receiptPending && status !== 'RUNNING') {
      return { ...row, applicability: 'pending', label: '检查结果待确认', tone: 'warn' }
    }
    if (reused) return { ...row, applicability: 'reused', label: `检查通过（沿用 ${head}）`, tone: 'pass' }
    if (status === 'RUNNING') return { ...row, applicability: 'current', label: '运行中', tone: 'running' }
    if (status === 'FAIL') {
      const code = check.exitCode === null ? '' : `（退出码 ${check.exitCode}）`
      return { ...row, applicability: 'current', label: `失败${code}`, tone: 'fail' }
    }
    return { ...row, applicability: 'current', label: '已通过', tone: 'pass' }
  })
  for (const { name, stale } of gaps) {
    if (rows.some((row) => row.name.toLowerCase() === name.toLowerCase() &&
      (stale || row.applicability === 'current' || row.applicability === 'reused' || !row.check))) continue
    rows.push({ name, check: null, status: null, applicability: stale ? 'stale' : 'missing',
      label: stale ? '已过期' : '检查未齐', tone: 'warn' })
  }
  return rows
}

export function verificationBaselineNote(slice: Slice, snapshot: Snapshot): string | null {
  if (!slice.baselineStatus) return null
  if (slice.baselineStatus === 'remote_unverified') return '本地基线已核对（远端待联网确认）'
  if (isCurrentDeliveryMerged(slice, snapshot)) return '目标基线已变化，原记录仅供回溯'
  return slice.baselineStatus === 'base_behind'
    ? '候选提交待同步目标分支，需更新后重新验审'
    : '回执冻结基线已过期，需重新验审'
}

export function renderVerifySummary(container: HTMLElement, slice: Slice, snapshot: Snapshot) {
  const rows = verificationCheckViews(slice, snapshot)
  for (const { check, applicability, label } of rows) {
    if (!check) continue // Delivery gaps have their own evidence section.
    const { name, exitCode, durationMs, head } = check
    const match = applicability === 'current' ? `匹配 HEAD ${head}`
      : applicability === 'edited' ? `${label}（有未提交改动）` : applicability === 'reused' ? null : label
    const line = [name, 'status' in check ? check.status : null, exitCode === null ? null : `退出码 ${exitCode}`,
      durationMs === null ? null : `耗时 ${durationMs} ms`, match].filter(Boolean).join(' · ')
    if (line) container.append(element('p', line, 'evidence-note'))
  }
  if (slice.verifyReusedFrom) container.append(element('p', `同树复用验证 · ${slice.verifyReusedFrom}`, 'evidence-note'))
  if (!rows.some((row) => row.check) && slice.verify === 'stale' && slice.verifyHead && slice.verifyHead !== slice.head) {
    container.append(element('p', `旧 HEAD ${slice.verifyHead}`, 'evidence-note'))
  }
  const baseline = verificationBaselineNote(slice, snapshot)
  if (baseline) container.append(element('p', baseline, 'evidence-note'))
}

function reviewerExcerpt(snapshot: Snapshot, slice: Slice): string | null {
  const post = snapshot.board.find((entry) => entry.id === slice.reviewMessageId && entry.kind === 'inbox' &&
    entry.from === '@reviewer' && entry.sequence !== null)
  const first = post?.body.trim().match(/^[^\r\n]+?([。！？]|[.!?](?=\s|$)|$)/m)?.[0]?.trim()
  return post && first ? `#${post.sequence} · ${first}` : null
}

export function unlockFailureSummary(snapshot: Snapshot, slice: Slice): string {
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  const reasonCode = slice.lastRound?.reasonCode
  const knownReason = judgment.kind === 'settled-fail' && reasonCode && reasonCode !== 'FAIL' ? judgment.detail : null
  return slice.blockingFindings[0] || reviewerExcerpt(snapshot, slice) || knownReason ||
    '未提取到阻塞项摘要，请先打开终审报告核对'
}

export function formatUnlockQuota(slice: Slice): string {
  return slice.unlocksUsed === null ? `解锁额度未知（上限 ${slice.unlockLimit} 次）`
    : `已用 ${slice.unlocksUsed} / ${slice.unlockLimit} 次，剩余 ${Math.max(0, slice.unlockLimit - slice.unlocksUsed)} 次`
}

export function renderReviewExcerpts(container: HTMLElement, snapshot: Snapshot, slice: Slice) {
  const list = (title: string, entries: string[]) => {
    container.append(element('p', title, 'evidence-note'))
    const ul = element('ul', undefined, 'evidence-excerpts')
    for (const entry of entries) ul.append(element('li', entry))
    container.append(ul)
  }
  if (slice.reviewReusedFrom) container.append(element('p', `同树复用终审 · ${slice.reviewReusedFrom}`, 'evidence-note'))
  if (!slice.explore && slice.deliveryGaps.length) {
    list(hasBlockingDeliveryGap(slice) || slice.verify === 'fail' ? '交付缺口' : '交付检查', slice.deliveryGaps)
  }
  if (slice.crossReview === 'pass' && (slice.tier === 'L2' || slice.tier === 'L3')) {
    if (slice.implicitDecisions.length) list('隐含决策', slice.implicitDecisions)
    if (slice.notCovered.length) list('未覆盖项', slice.notCovered)
    const independent = slice.independentVerification
    if (independent) {
      const execution = independent.execution ? {
        EXECUTED: '已执行', ENV_BLOCKED: '环境受阻', STATIC_ONLY: '仅静态检查', UNREPORTED: '未报告执行'
      }[independent.execution] : { executed: '已执行', 'env-blocked': '环境受阻', unknown: '执行状态未知' }[independent.kind]
      container.append(element('p', ['独立验证', execution, independent.result, independent.summary].filter(Boolean).join(' · '), 'evidence-note'))
    }
    if (slice.diffScope) {
      container.append(element('p', `生产改动 · 新增 ${slice.diffScope.added} 行 · ${slice.diffScope.files} 个文件`, 'evidence-note'))
    }
  }
  if (slice.crossReview === 'fail' || slice.report?.verdict === 'fail' ||
      resolveSliceReviewJudgment(slice, snapshot).kind === 'settled-fail') {
    if (slice.blockingFindings.length) list('阻塞项', slice.blockingFindings)
    else {
      const known = slice.report?.verdict === 'fail' ? '已知：报告结论为 FAIL' : '已知：终审轮次失败'
      container.append(element('p', reviewerExcerpt(snapshot, slice) ?? `${known}；缺：阻塞项摘要`, 'evidence-note'))
    }
  }
}

export function postDetailControl(ctx: SwarmViewContext, post: BoardPost) {
  if (post.kind !== 'inbox') return element('span', '仅载入已缓存片段', 'evidence-note')
  const button = element('button', '已截断 · 查看完整内容', 'link-btn')
  button.type = 'button'
  button.dataset.action = 'open-post-detail'
  button.dataset.postId = post.id
  button.addEventListener('click', () => {
    const current = ctx.snapshot.board.find((item) => item.id === button.dataset.postId)
    if (current) void ctx.openPostDetail(current, null, button)
  })
  return button
}

export const EVENT_LABELS: Record<EventKind, string> = {
  commit: '提交',
  'verify-pass': '验证通过',
  'verify-fail': '验证失败',
  'review-start': '终审派发',
  'review-pass': '终审通过',
  'review-fail': '审查未通过',
  pr: '工作树已关联 PR',
  'ci-ready': 'PR 监听记录 CI 就绪'
}

export function formatTaskDeliveryEvent(event: TaskDeliveryEvent): string {
  switch (event.kind) {
    case 'dispatch': return '已派工'
    case 'report': return event.outcome === 'failed' ? '执行者已回报失败' : '执行者已回报'
    case 'verify-start': return '检查中'
    case 'verify-pass': return '检查通过'
    case 'verify-fail': return '检查未通过'
    case 'review-pass': return event.round != null && event.round > 1 ? `第 ${event.round} 轮复审通过` : '独立审查通过'
    case 'review-fail': return '审查未通过'
    case 'merged': return '已合并'
    case 'commit': return event.head ? `提交 ${event.head.slice(0, 8)}` : EVENT_LABELS.commit
    default: return EVENT_LABELS[event.kind]
  }
}

export const ALERT_LABELS = {
  gate1: 'L3 待 Gate 1 确认',
  circuit: RETRY_PAUSED_LABEL,
  gate2: 'CI 已通过，交付条件待核对'
} as const

export const EXTERNAL_ALERT_REASONS: Record<ExternalAlert['reason'], string> = {
  'other-run': '不属于本运行',
  'shared-worktree': '归属不唯一',
  'unassigned-worktree': '未关联运行',
  'unavailable-worktree': '工作树定位不可用'
}

export const ROLE_LABELS: Record<Role, string> = {
  main: '主管',
  implementer: '执行方',
  reviewer: '终审方',
  'watch-pr': 'PR 监听',
  member: '成员'
}

export const ROLE_CHIP_LABELS: Record<Role, string> = {
  main: '主管',
  implementer: '执行',
  reviewer: '终审',
  'watch-pr': 'PR 监听',
  member: '成员'
}

export function formatRoleEngineChip(member: Pick<RosterMember, 'role' | 'engine' | 'model'>): string {
  const roleLabel = ROLE_CHIP_LABELS[member.role]
  const rawEngine = member.engine?.trim() ?? ''
  const engine = rawEngine && rawEngine.toLowerCase() !== 'local' ? rawEngine : ''
  const model = member.model?.trim() ?? ''
  const provider = engine || model
  return provider ? `${roleLabel} · ${provider}` : roleLabel
}

export const MEMBER_STATE_LABELS: Record<AgentState, string> = {
  working: '工作中',
  waiting: '等待中',
  blocked: '阻塞',
  done: '执行者已回报',
  unknown: '未知'
}

export type MemberStatusTone = AgentState | 'retired'

export function memberStatusBadge(
  member: Pick<RosterMember, 'state' | 'retired'> & Partial<Pick<RosterMember, 'key' | 'role' | 'engine' | 'model' | 'jump'>>
): {
  label: string
  tone: MemberStatusTone
} {
  if (member.retired) return { label: '已退出', tone: 'retired' }
  if (
    member.role === 'main' &&
    (member.key === 'synthetic:coordinator' ||
      (!member.engine && !member.model && member.state === 'unknown' && member.jump !== 'terminal'))
  ) {
    return { label: '主控会话未附着', tone: 'unknown' }
  }
  return { label: MEMBER_STATE_LABELS[member.state], tone: member.state }
}

export function resolveMemberStatePalette(tone: MemberStatusTone): BadgePalette {
  if (tone === 'working') return 'active'
  if (tone === 'waiting') return 'warn'
  if (tone === 'blocked') return 'danger'
  if (tone === 'done') return 'submitted'
  return 'neutral'
}

export function resolveRoleChipVariant(
  roleOrFrom: Role | string,
  member?: Pick<RosterMember, 'role'> | null
): RoleChipVariant {
  if (member?.role) {
    if (member.role === 'main') return 'main'
    if (member.role === 'reviewer') return 'reviewer'
    if (member.role === 'watch-pr') return 'watch'
    if (member.role === 'implementer') return 'implementer'
    return 'neutral'
  }
  const clean = String(roleOrFrom).replace(/^@+/, '').trim().toLowerCase()
  if (clean === 'main' || clean === 'coordinator') return 'main'
  if (clean === 'reviewer' || clean.includes('review')) return 'reviewer'
  if (clean === 'watch-pr' || clean.includes('watch')) return 'watch'
  if (clean === 'implementer' || clean.includes('implement')) return 'implementer'
  return 'neutral'
}

export function assessmentTone(assessment: Assessment): SemanticTone {
  if (assessment === 'pass') return 'pass'
  if (assessment === 'fail' || assessment === 'invalid') return 'danger'
  if (assessment === 'stale' || assessment === 'pending') return 'warn'
  return 'neutral'
}

export type TaskStateBadge = { label: string; tone: SemanticTone; kind: TaskStateKind }

const taskBadges = {
  pending: { label: '待开始', tone: 'neutral' },
  waiting: { label: '等待中', tone: 'neutral' },
  active: { label: '进行中', tone: 'active' },
  reported: { label: '执行者已回报', tone: 'neutral' },
  blocked: { label: '受阻', tone: 'danger' },
  cancelled: { label: '已放弃', tone: 'neutral' },
  unknown: { label: '状态未知', tone: 'neutral' }
} as const

export function taskStateBadge(task: Pick<SwarmTask, 'state' | 'completedAt'>): TaskStateBadge {
  const kind = taskStateKind(task)
  return { ...taskBadges[kind], kind }
}

export function resolveTaskBadgePalette(badge: TaskStateBadge): BadgePalette {
  if (badge.kind === 'reported') return 'submitted'
  if (badge.kind === 'active') return 'active'
  if (badge.kind === 'blocked') return 'danger'
  return 'neutral'
}

export function currentTaskDispatch(snapshot: Snapshot, task: SwarmTask): string | null {
  if (task.detail?.attempt) return task.detail.attempt.dispatchId
  const recent = task.detail?.recentPosts
  if (!recent?.length) return null
  const known = new Set(snapshot.board.flatMap((row) =>
    row.taskId === task.id && recent.includes(row.id) && row.dispatchId ? [row.dispatchId] : []))
  return known.size === 1 ? known.values().next().value ?? null : null
}

export function postConflictsWithTaskAttempt(snapshot: Snapshot, post: BoardPost, task: SwarmTask): boolean {
  if (post.taskOmitted) return true
  const detail = task.detail
  if (!detail) return false
  if (post.taskId !== null && post.taskId !== task.id) return true
  if (post.sliceKey !== null && post.sliceKey !== (detail.attempt?.worktreeKey ?? detail.sliceKey)) return true
  const currentDispatch = currentTaskDispatch(snapshot, task)
  const at = post.dispatchId && post.dispatchId === currentDispatch ? post.atLatest ?? post.at : post.at
  if (detail.attempt && at < (detail.attempt.dispatchedAt ?? -Infinity)) return true
  if (task.at !== null && at < task.at) return true
  const oldMembers = task.members.filter((member) => member !== detail.attemptMember)
  if (oldMembers.some((member) => member === post.member || member === post.recipient)) return true
  if (!post.dispatchId) return !!detail.attempt && post.member !== detail.attemptMember && post.recipient !== detail.attemptMember
  return Boolean(currentDispatch && post.dispatchId !== currentDispatch)
}

function taskIsRunning(snapshot: Snapshot, task: SwarmTask, roster: ReadonlyMap<string, RosterMember>) {
  if (snapshot.deliveryCatalog) return hasTaskActivity(snapshot, task)
  return !areAllTaskMembersWaiting(task, roster)
}

function areAllTaskMembersWaiting(
  task: SwarmTask,
  rosterByKey: ReadonlyMap<string, RosterMember>
): boolean {
  const members = currentTaskMemberKeys(task)
    .map((id) => rosterByKey.get(id))
    .filter((m): m is RosterMember => Boolean(m))
  return members.length > 0 && members.every((m) => !m.retired && m.state === 'waiting')
}

export function resolveEffectiveTaskState(
  task: SwarmTask,
  tasks: readonly SwarmTask[],
  roster: readonly RosterMember[],
  slices?: readonly Slice[]
): TaskStateBadge {
  const base = taskStateBadge(task)
  if (task.detail?.history === 'archived' && taskOutcome(task) !== 'passed' && base.kind !== 'cancelled') {
    return { label: '已归档·未完成', tone: 'neutral', kind: 'archived-failed' }
  }
  if (base.kind !== 'blocked') return base
  if (task.detail?.history === 'superseded') return { label: '前序失败', tone: 'neutral', kind: 'superseded' }

  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const memberKeys = currentTaskMemberKeys(task)
  const taskMembers = memberKeys
    .map((id) => rosterByKey.get(id))
    .filter((m): m is RosterMember => Boolean(m))
  if (task.detail?.history !== 'unlinked' && partitionTaskAttemptChains(tasks, roster, slices).priorTaskIds.has(task.id)) {
    return { label: '前序失败', tone: 'neutral', kind: 'superseded' }
  }

  if (taskMembers.length > 0 && taskMembers.length === memberKeys.length && taskMembers.every((m) => m.retired)) {
    return { label: '已归档·未完成', tone: 'neutral', kind: 'archived-failed' }
  }

  return base
}

export function isSuccessfulWorkReport(post: BoardPost): boolean {
  return post.kind === 'inbox' && post.type.toLowerCase() === 'worker_done' &&
    post.outcome?.trim().toLowerCase() === 'succeeded'
}

export function formatOutcome(outcome: string | null, post?: Pick<BoardPost, 'kind' | 'type'>): { label: string; tone: SemanticTone } | null {
  if (!outcome) return null
  const normalized = outcome.trim().toLowerCase()
  if (!normalized) return null
  if (normalized === 'succeeded') return { label: '执行者已回报', tone: 'neutral' }
  if (normalized === 'failed') return { label: '失败', tone: 'danger' }
  if (normalized === 'fail') return { label: '未通过', tone: 'danger' }
  if (normalized === 'blocked') return { label: '受阻', tone: 'danger' }
  if (normalized === 'pass') {
    const verified = post?.kind === 'review' && post.type.trim().toUpperCase() === 'VERIFIED'
    return verified ? { label: '已通过', tone: 'pass' } : { label: '待核验', tone: 'warn' }
  }
  if (normalized === 'pending') return { label: '待核验', tone: 'warn' }
  if (normalized === 'cancelled' || normalized === 'canceled' || normalized === 'abandoned') return { label: '已放弃', tone: 'neutral' }
  return null
}

export function resolveOutcomePalette(
  outcome: string | null,
  post?: Pick<BoardPost, 'kind' | 'type'>
): { label: string; tone: SemanticTone; palette: BadgePalette } | null {
  const formatted = formatOutcome(outcome, post)
  if (!formatted) return null
  const normalized = outcome?.trim().toLowerCase() ?? ''
  if (normalized === 'succeeded') return { ...formatted, label: '◎ 执行者已回报', palette: 'submitted' }
  if (normalized === 'pass') return { ...formatted, palette: formatted.tone === 'pass' ? 'pass' : 'warn' }
  if (normalized === 'failed' || normalized === 'fail' || normalized === 'blocked') {
    return { ...formatted, palette: 'danger' }
  }
  if (normalized === 'pending') return { ...formatted, palette: 'warn' }
  if (normalized === 'cancelled' || normalized === 'canceled' || normalized === 'abandoned') {
    return { ...formatted, palette: 'neutral' }
  }
  return { ...formatted, palette: formatted.tone }
}

export type PostActionContext = {
  openQuestionIds?: ReadonlySet<string>
  activeBlockedTaskIds?: ReadonlySet<string>
  knownTaskIds?: ReadonlySet<string>
}

export function isHandoffWithPrefix(post: Pick<BoardPost, 'body' | 'subject'>, pattern: RegExp): boolean {
  return pattern.test(post.body.trim()) || pattern.test(post.subject.trim())
}

export function resolvePostActionPill(
  post: BoardPost,
  context?: PostActionContext
): { label: string; palette: BadgePalette } | null {
  if (post.kind !== 'inbox') return null
  if (/^(dispatch|assignment|worker_start)/i.test(post.type)) return { label: '派发', palette: 'neutral' }
  if (/^(reply)$/i.test(post.type)) return { label: '回复', palette: 'neutral' }
  if (/^(handoff)$/i.test(post.type)) {
    if (post.ciState === 'unconfirmed') return { label: 'CI 归属待核实', palette: 'warn' }
    if (post.ciState === 'historical') return { label: '历史 CI', palette: 'neutral' }
    if (isHandoffWithPrefix(post, /^\[ready\]/i)) return { label: 'CI 就绪', palette: 'pass' }
    if (isHandoffWithPrefix(post, /^\[ci-blocked\]/i)) return { label: 'CI 受阻', palette: 'danger' }
    return { label: '交棒', palette: 'neutral' }
  }
  if (/^(question|ask)$/i.test(post.type)) {
    if (post.questionState === 'historical') return { label: '历史提问', palette: 'neutral' }
    if (post.questionState === 'answered') return { label: '提问·已答', palette: 'neutral' }
    const isOpen = context?.openQuestionIds?.has(post.id) ?? true
    if (isOpen) return { label: '待回复', palette: 'warn' }
    return { label: post.questionState === 'open' ? '历史提问' : '提问·已答', palette: 'neutral' }
  }
  if (/^(escalation)$/i.test(post.type)) {
    if (post.questionState === 'historical') return { label: '受阻记录', palette: 'neutral' }
    if (post.questionState === 'answered') return { label: '受阻上报·已回复', palette: 'neutral' }
    if (!context) return { label: '受阻上报', palette: 'danger' }
    const openInThread = context.openQuestionIds ? context.openQuestionIds.has(post.id) : false
    const taskActivelyBlocked = Boolean(post.taskId && context.activeBlockedTaskIds?.has(post.taskId))
    const hasSignal = Boolean(context.openQuestionIds || context.activeBlockedTaskIds)
    const isActivelyBlocked = hasSignal ? (openInThread || taskActivelyBlocked) : true
    return isActivelyBlocked
      ? { label: '受阻上报', palette: 'danger' }
      : { label: '受阻上报·已处理', palette: 'neutral' }
  }
  const to = post.to.trim().toLowerCase()
  if (to === '@all' || to === '@project' || to === '@broadcast') return { label: '同步', palette: 'neutral' }
  return { label: '消息', palette: 'neutral' }
}

export function resolveReviewDescPalette(desc: ReviewStateDescription, isCircuit = false): BadgePalette {
  if (isCircuit) return 'circuit'
  if (desc.code === 'CIRCUIT_UNLOCK' || desc.code === 'CIRCUIT_ACK') return 'neutral'
  if (desc.code === 'STARTED') return desc.tone === 'active' ? 'active' : 'neutral'
  if (desc.tone === 'pass') return 'pass'
  if (desc.tone === 'danger') return 'danger'
  if (desc.tone === 'warn') return 'warn'
  if (desc.tone === 'active') return 'active'
  return 'neutral'
}

export type ReviewStateInput = {
  status: string
  verdict?: string | null
  reasonCode?: string | null
  round?: number | null
  head?: string | null
  currentHead?: string | null
  currentAssessment?: Assessment | null
  reusedFrom?: string | null
  receiptHead?: string | null
  stale?: boolean
  tamperKind?: string | null
  unlock?: CircuitReset | null
  attribution?: ReviewRound['attribution']
  unlockLimit?: number | null
  isLiveOpenRound?: boolean
  processViolation?: string
  rejectionReason?: string
  historical?: boolean
}

export type ReviewStateDescription = {
  code: string
  label: string
  detail: string
  tone: SemanticTone
  countsForBreaker: boolean
  isVoid: boolean
  opinion?: 'pass' | 'fail'
  processViolation?: string
}

const TAMPER_KIND_LABELS: Record<string, string> = {
  tree_changed: '工作树文件变动',
  head_changed: 'HEAD 发生变更',
  verify_changed: '验证回执变动',
  report_changed: '终审报告变动'
}

type ReviewRuleEntry = {
  code: string
  label: string
  detail: (input: ReviewStateInput) => string
  tone: SemanticTone
  countsForBreaker: boolean
  isVoid: boolean
}

function formatUnlockDetail(input: ReviewStateInput, fallback: string): string {
  const unlock = input.unlock
  if (!unlock) return fallback
  const limit = input.unlockLimit ?? CIRCUIT_UNLOCK_LIMIT
  const quota = unlock.forceHuman
    ? '人工强制解锁'
    : unlock.unlockNumber !== null
      ? `已用额度 ${unlock.unlockNumber} / ${limit}`
      : null
  const action = unlock.action ? (UNLOCK_ACTION_LABELS.get(unlock.action) ?? unlock.action) : null
  const parts = [action ? `动作：${action}` : null, quota, unlock.reason ? `理由：${unlock.reason}` : null].filter(Boolean)
  return parts.length ? parts.join(' · ') : fallback
}

const UNLOCK_ACTION_LABELS = new Map([
  ['premise-reset', '重置前提'], ['continue', '继续当前方案'], ['split', '拆分范围'],
  ['escalate-model', '升级模型'], ['human-override', '人工覆盖']
])

function reviewDetail(detail: string, attribution: ReviewStateInput['attribution']): string {
  if (!attribution) return detail
  const { newFindingsCount, priorBlockingResolved, premiseSuspect } = attribution
  const resolved = typeof priorBlockingResolved === 'number' ? `此前阻塞项已解决 ${priorBlockingResolved} 项`
    : priorBlockingResolved === true ? '此前阻塞项已解决' : priorBlockingResolved === false ? '此前阻塞项未解决' : null
  return [detail, newFindingsCount !== null ? `新增发现 ${newFindingsCount}` : null,
    resolved, premiseSuspect ? `前提冲突：${premiseSuspect}` : null].filter(Boolean).join(' · ')
}

const REVIEW_STATE_TABLE = new Map<string, ReviewRuleEntry>([
  ['STARTED/PENDING', {
    code: 'STARTED',
    label: '独立审查中',
    detail: () => '已送审，等待审查结果。',
    tone: 'active',
    countsForBreaker: false,
    isVoid: false
  }],
  ['STARTED', {
    code: 'STARTED',
    label: '独立审查中',
    detail: () => '已送审，等待审查结果。',
    tone: 'active',
    countsForBreaker: false,
    isVoid: false
  }],
  ['REJECTED/FAIL', {
    code: 'REJECTED/FAIL',
    label: '审查未通过',
    detail: () => '审查未通过，需核对退回原因。处理后重新送审。',
    tone: 'danger',
    countsForBreaker: true,
    isVoid: false
  }],
  ['REJECTED', {
    code: 'REJECTED', label: '审查未通过',
    detail: () => '审查未通过，需核对退回原因。',
    tone: 'danger', countsForBreaker: false, isVoid: false
  }],
  ['REJECTED/MISSING_REPORT', {
    code: 'REJECTED/MISSING_REPORT',
    label: '终审缺少报告',
    detail: () => '终审对账未找到报告文件，计入连续失败次数',
    tone: 'danger',
    countsForBreaker: true,
    isVoid: false
  }],
  ['INCOMPLETE/MISSING_REPORT', {
    code: 'INCOMPLETE/MISSING_REPORT',
    label: '终审未交报告',
    detail: () => '本轮终审未提交报告，已作废（不计入熔断）',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['FORMAT_ERROR/MISSING_VERDICT', {
    code: 'FORMAT_ERROR/MISSING_VERDICT',
    label: '审查未得出结论',
    detail: () => '审查报告没有明确结论，本轮作废（不计入熔断），需重新审查。',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['FORMAT_ERROR/MISSING_L3_AUDIT_LINES', {
    code: 'FORMAT_ERROR/MISSING_L3_AUDIT_LINES',
    label: '缺少 L3 审计项',
    detail: () => '终审报告缺少 L3 必填审计项，本轮作废（不计入熔断）',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['FORMAT_ERROR/MISSING_EXPLICIT_INDEPENDENT_VERIFICATION', {
    code: 'FORMAT_ERROR/MISSING_EXPLICIT_INDEPENDENT_VERIFICATION',
    label: '缺少显式独立验证声明',
    detail: () => '终审报告缺少显式独立验证声明，本轮作废（不计入熔断），需重新发起终审',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['TAMPERED', {
    code: 'TAMPERED',
    label: '审查期间有改动',
    detail: (input) => {
      const raw = input.tamperKind?.trim()
      const kind = raw ? TAMPER_KIND_LABELS[raw.toLowerCase()] ?? '树状态不一致' : null
      return kind
        ? `终审期间检测到${kind}，本轮作废（不计入熔断）`
        : '审查期间有改动，本轮作废（不计入熔断），需审查更新后的内容。'
    },
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['HEAD_MISMATCH', {
    code: 'HEAD_MISMATCH',
    label: '送审版本已变更',
    detail: () => '终审期间 HEAD 发生变化，本轮作废（不计入熔断）',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['SAME_FAMILY', {
    code: 'SAME_FAMILY',
    label: '同家族终审作废',
    detail: () => '作者与终审方属同一模型家族，本轮作废（不计入熔断）',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['UNVERIFIED_PASS', {
    code: 'UNVERIFIED_PASS',
    label: '审查结果待确认',
    detail: () => '审查意见为通过，系统仍在核对本版记录（不计入熔断）。',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['VERIFIED/PASS', {
    code: 'VERIFIED/PASS',
    label: '独立审查通过',
    detail: () => '这次审查覆盖当前版本。',
    tone: 'pass',
    countsForBreaker: false,
    isVoid: false
  }],
  ['CIRCUIT_UNLOCK', {
    code: 'CIRCUIT_UNLOCK',
    label: '可重新送审',
    detail: (input) => formatUnlockDetail(input, '已重置连续失败计数，仍需重新发起终审'),
    tone: 'neutral',
    countsForBreaker: false,
    isVoid: false
  }],
  ['CIRCUIT_ACK', {
    code: 'CIRCUIT_ACK',
    label: '可重新送审',
    detail: (input) => formatUnlockDetail(input, '已记录熔断解除确认，需重新发起终审'),
    tone: 'neutral',
    countsForBreaker: false,
    isVoid: false
  }]
])

export function describeReviewState(input: ReviewStateInput, currentDeliveryMerged = false): ReviewStateDescription {
  const status = input.status.trim().toUpperCase()
  const verdict = input.verdict?.trim().toUpperCase() || null
  const reasonCode = input.reasonCode?.trim().toUpperCase() || null
  const entry = (verdict ? REVIEW_STATE_TABLE.get(`${status}/${verdict}`) : undefined)
    ?? (reasonCode ? REVIEW_STATE_TABLE.get(`${status}/${reasonCode}`) : undefined)
    ?? REVIEW_STATE_TABLE.get(status)
  if (!entry) {
    return {
      code: status || 'UNKNOWN',
      label: '终审状态未知',
      detail: '未识别的终审状态记录',
      tone: 'neutral',
      countsForBreaker: false,
      isVoid: false
    }
  }
  if (input.historical && (status === 'CIRCUIT_UNLOCK' || status === 'CIRCUIT_ACK')) {
    return {
      code: entry.code, label: '历史 · 已解除暂停',
      detail: formatUnlockDetail(input, '当时已解除自动重试暂停。'),
      tone: entry.tone, countsForBreaker: false, isVoid: false
    }
  }
  if (entry.code === 'STARTED') {
    const isLiveStarted = input.isLiveOpenRound !== undefined
      ? input.isLiveOpenRound
      : (input.currentAssessment === undefined || input.currentAssessment === null || input.currentAssessment === 'pending')
    return {
      code: entry.code,
      label: isLiveStarted ? input.round != null && input.round >= 2 ? `第 ${input.round} 轮复审中` : '独立审查中' : '终审派发',
      detail: reviewDetail(entry.detail(input), input.attribution),
      tone: isLiveStarted ? 'active' : 'neutral',
      countsForBreaker: false,
      isVoid: false
    }
  }
  const passed = entry.code === 'VERIFIED/PASS'
  const reused = passed && input.currentAssessment === 'pass' && input.reusedFrom &&
    input.head && (input.head === input.reusedFrom || input.head === input.receiptHead)
  const historical = !reused && (input.historical || input.stale || (currentDeliveryMerged && input.currentAssessment === 'stale') ||
    (!input.currentHead && input.currentAssessment == null && Boolean(input.head)) ||
    Boolean(input.currentHead && input.head && input.head !== input.currentHead))
  if (passed && historical) {
    return {
      code: entry.code, label: '历史 · 审查通过', tone: 'warn',
      detail: input.head ? `版本 ${input.head} 当时通过了独立审查。` : '该版本当时通过了独立审查。',
      countsForBreaker: false, isVoid: false, opinion: 'pass'
    }
  }
  if (historical && (entry.countsForBreaker || status === 'REJECTED')) {
    const reason = input.processViolation || input.rejectionReason
    return {
      code: entry.code, label: `历史 · ${input.round == null ? '审查' : `第 ${input.round} 轮`}退回`,
      detail: reviewDetail(reason || '当轮明确退回，未载入具体原因。', input.attribution),
      tone: 'warn', countsForBreaker: entry.countsForBreaker, isVoid: false,
      ...(entry.code === 'REJECTED/FAIL' && { opinion: 'fail' as const }),
      ...(input.processViolation && { processViolation: input.processViolation })
    }
  }
  if (passed && input.currentAssessment === 'invalid') {
    return {
      code: entry.code, label: '审查记录异常', tone: 'danger',
      detail: '原审查意见通过，记录无法用于本版。请核对记录后重新送审。',
      countsForBreaker: false, isVoid: false, opinion: 'pass'
    }
  }
  const unconfirmed = passed && input.currentAssessment != null && input.currentAssessment !== 'pass'
  const process = entry.code === 'REJECTED/FAIL' ? input.processViolation : undefined
  const label = process ? '审查过程违规'
    : unconfirmed ? input.currentAssessment === 'stale' ? '需重新审查' : '审查结果待确认'
    : status === 'TAMPERED' && input.tamperKind?.trim().toLowerCase() === 'head_changed' ? '送审版本已变更'
    : entry.label
  const detail = process ? `${process}。请核对审查过程与访问限制。`
    : reused ? `已确认内容一致，沿用版本 ${input.reusedFrom} 的审查结果。`
    : unconfirmed ? '审查意见为通过，需核对本版适用性。'
    : (status === 'REJECTED' ? input.rejectionReason : null) || entry.detail(input)
  return {
    code: entry.code, label, detail: reviewDetail(detail, input.attribution),
    tone: unconfirmed ? 'warn' : entry.tone, countsForBreaker: entry.countsForBreaker, isVoid: entry.isVoid,
    ...(passed || entry.code === 'UNVERIFIED_PASS' ? { opinion: 'pass' as const }
      : entry.code === 'REJECTED/FAIL' ? { opinion: 'fail' as const } : {}),
    ...(process && { processViolation: process })
  }
}

export const BOARD_KINDS = [
  { id: 'all', label: '全部' },
  { id: 'dispatch', label: '派发 / 交棒' },
  { id: 'question', label: '提问 / 回复' },
  { id: 'review', label: '终审' },
  { id: 'verify', label: '验证' },
  { id: 'done', label: '执行者已回报' }
] as const

export type BoardKindFilter = typeof BOARD_KINDS[number]['id']
export type BoardMemberFilter = { key: string; label: string; isMain: boolean }

export function linearSvg(size: number, viewBox = '0 0 16 16'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  return svg
}

export function svgCircle(cx: number, cy: number, r: number): SVGCircleElement {
  const circle = document.createElementNS(SVG_NS, 'circle')
  circle.setAttribute('cx', String(cx))
  circle.setAttribute('cy', String(cy))
  circle.setAttribute('r', String(r))
  return circle
}

export function iconSvg(pathD: string, size = 14, viewBox = '0 0 16 16'): SVGSVGElement {
  const svg = linearSvg(size, viewBox)
  appendIconPath(svg, pathD)
  return svg
}

function appendIconPath(svg: SVGSVGElement, pathD: string) {
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', pathD)
  svg.appendChild(path)
}

const SWARM_ICON_PATHS = {
  layers: 'M1.5 5L8 1.8 14.5 5 8 8.2zM1.5 8.2L8 11.4l6.5-3.2M1.5 11.3L8 14.5l6.5-3.2',
  search: 'M11.5 6.8a4.7 4.7 0 1 1-9.4 0 4.7 4.7 0 0 1 9.4 0zM10.2 10.2l3.9 3.9',
  clear: 'M4 4l8 8M12 4l-8 8',
  workspace: 'M9.5 6.5h2.25v2.25M11.5 6.75L7.5 10.75',
  terminal: 'M5.25 6.5L7.25 8l-2 1.5M8.5 9.75h2.5',
  review_passed: 'M5.6 8.1l1.6 1.7 3.3-3.5',
  merged: 'M4.5 4.8v6.4M11.5 4.8c0 3.3-2.7 4.7-7 4.7',
  running: '',
  rework: 'M3 7a5 5 0 1 1 1.4 4.8M3 3.8V7h3.2',
  reported: 'M8 10V2.7m-2.6 2.6L8 2.7l2.6 2.6M3 9.5v3h10v-3',
  pending: '',
  pr: 'M4.5 4.8v6.4M11.5 11.2V7.8a2.8 2.8 0 0 0-2.8-2.8M10 3.5L8.5 5 10 6.5',
  gate: 'M8 2.3l4.8 2v3.3c0 2.6-1.8 4.7-4.8 6.1-3-1.4-4.8-3.5-4.8-6.1V4.3zM8 5.7v2.4M8 10v.1',
  circuit: 'M7.2 3.5a.9.9 0 0 1 1.6 0l4.7 8.2a.9.9 0 0 1-.8 1.3H3.3a.9.9 0 0 1-.8-1.3zM8 6.5v2.4M8 11v.1',
  evidence: 'M8.7 2.5H4A1 1 0 0 0 3 3.5v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6.8zM8.7 2.7v4H13M5.6 9.7l1.5 1.5 2.7-2.7',
  check_solid: 'M4.5 8l2.4 2.5 4.6-5',
  chevron: 'M6.2 3.6L10.5 8l-4.3 4.4'
} as const

export type SwarmIcon = keyof typeof SWARM_ICON_PATHS

export function statusIconForPalette(palette: BadgePalette): SwarmIcon {
  if (palette === 'pass') return 'review_passed'
  if (palette === 'submitted') return 'reported'
  if (palette === 'active') return 'running'
  if (palette === 'warn') return 'gate'
  if (palette === 'danger' || palette === 'circuit') return 'circuit'
  return 'pending'
}

export function withStatusIcon(options: StatusBadgeOptions): StatusBadgeOptions & { icon: SwarmIcon } {
  const label = options.label.replace(/^[✓◎]\s+/, '')
  const icon = options.icon ?? (options.label.startsWith('✓ ') ? 'check_solid' : statusIconForPalette(options.palette))
  return { ...options, label, icon }
}

export function swarmIcon(name: SwarmIcon, size = 14): SVGSVGElement {
  const svg = linearSvg(size)
  svg.setAttribute('data-icon', name)
  if (name === 'workspace' || name === 'terminal') {
    const rect = document.createElementNS(SVG_NS, 'rect')
    rect.setAttribute('x', '2.25')
    rect.setAttribute('y', name === 'workspace' ? '3.25' : '3')
    rect.setAttribute('width', '11.5')
    rect.setAttribute('height', name === 'workspace' ? '9.5' : '10')
    rect.setAttribute('rx', '2')
    svg.append(rect)
  }
  const path = SWARM_ICON_PATHS[name]
  if (path) appendIconPath(svg, path)
  if (name === 'review_passed' || name === 'running' || name === 'pending') {
    const ring = svgCircle(8, 8, 5.25)
    if (name === 'pending') ring.setAttribute('stroke-dasharray', '1.5 2')
    svg.append(ring)
    if (name === 'running') {
      const core = svgCircle(8, 8, 2)
      core.setAttribute('fill', 'currentColor')
      core.setAttribute('stroke', 'none')
      svg.append(core)
    }
  }
  if (name === 'merged' || name === 'pr') {
    svg.append(svgCircle(4.5, 3.4, 1.4), svgCircle(4.5, 12.6, 1.4),
      svgCircle(11.5, name === 'merged' ? 3.4 : 12.6, 1.4))
  }
  return svg
}

export function compactEvidenceText(text: string): string {
  return text.replace(/\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/gi, (head) => head.slice(0, 8))
    .replace(/https?:\/\/github\.com\/[^\s)\]>，。]+/gi, (url) => {
      const pr = url.match(/\/pull\/(\d+)/)
      return pr ? `PR #${pr[1]}` : 'GitHub 链接'
    })
}

export function filledIconSvg(pathD: string, size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', pathD)
  svg.appendChild(path)
  return svg
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function formatClock(at: number, now = Date.now()): string {
  const d = new Date(at)
  const ref = new Date(now)
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const sameDay = d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate()
  return sameDay ? hhmm : `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`
}

export function formatDateTime(at: number | null, now = Date.now()): string {
  if (at === null) return '时间未知'
  return formatClock(at, now)
}

export function classifyPostKind(post: BoardPost): BoardKindFilter {
  if (post.kind === 'review' || post.kind === 'unlock') return 'review'
  const type = post.type.toLowerCase()
  const subj = post.subject.toLowerCase()
  const outcome = (post.outcome ?? '').toLowerCase()
  if (/worker_done|done|complete/.test(type) || outcome === 'succeeded' || /^\[done\]/i.test(post.body)) return 'done'
  if (/started|rejected|verified|circuit_unlock|review/.test(type) || /终审|review/.test(subj)) return 'review'
  if (/verify|test|receipt/.test(type) || /验证|verify/.test(subj)) return 'verify'
  if (/question|ask|reply|escalation/.test(type)) return 'question'
  return 'dispatch'
}

export function isDarkModeActive(): boolean {
  const root = document.documentElement
  if (root.classList.contains('dark')) return true
  if (root.classList.contains('light')) return false
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
}

export type SliceReviewJudgmentKind =
  | 'pass'
  | 'unsettled-fail'
  | 'settled-fail'
  | 'invalid-receipt'
  | 'invalid-report'
  | 'unverified-pass'
  | 'settled-void'
  | 'stale'
  | 'in-progress'
  | 'awaiting-review-evidence'
  | 'not-started'

export type SliceReviewJudgment = {
  kind: SliceReviewJudgmentKind
  tone: SemanticTone
  opinion?: 'pass' | 'fail'
  processViolation?: string
  badgeLabel: string
  label: string
  detail: string
  note: string | null
  round: number | null
  at: number | null
  sourceHead: string | null
  sourceLabel: string
  pendingKind: 'review-fail' | 'stale-head' | null
  cardTitle: string | null
  cardBody: string | null
}

function formatSettledStreak(slice: Pick<Slice, 'failures' | 'failuresLowerBound'>, unsettled: boolean): string {
  const prefix = unsettled ? '已对账连续' : '连续'
  if (slice.failures !== null) return `（${prefix} ${slice.failures} / ${CIRCUIT_LIMIT} 轮）`
  if (slice.failuresLowerBound !== null) return `（${prefix}至少 ${slice.failuresLowerBound} 轮）`
  return ''
}

export function resolveSliceReviewJudgment(slice: Slice, snapshot: Snapshot | undefined): SliceReviewJudgment {
  const head = slice.head ?? 'HEAD 未知'
  const lastRound = slice.lastRound
  if (slice.reviewRestartRequired && slice.crossReview !== 'invalid' && slice.crossReview !== 'fail') {
    const label = '需重新审查'
    return {
      kind: 'not-started', tone: 'warn', badgeLabel: label, label, detail: RESTART_REVIEW_GUIDANCE,
      note: RESTART_REVIEW_GUIDANCE, round: null, at: null, sourceHead: slice.head, sourceLabel: label,
      pendingKind: 'stale-head', cardTitle: `${label} · ${slice.label}`, cardBody: RESTART_REVIEW_GUIDANCE
    }
  }
  const latestBoardReviewAt = snapshot
    ? newestBoard(snapshot).find((post) => post.kind === 'review' && post.sliceKey === slice.key)?.at ?? 0
    : 0
  const latestReviewAt = Math.max(lastRound?.at ?? 0, latestBoardReviewAt)
  const unlockAt = slice.lastUnlockAt ?? (snapshot && newestBoard(snapshot).find((post) =>
    post.kind === 'unlock' && post.sliceKey === slice.key && post.at > latestReviewAt)?.at)
  if (!slice.circuitOpen && unlockAt !== undefined && unlockAt > latestReviewAt &&
      (slice.crossReview === 'fail' || slice.crossReview === 'unknown' || slice.crossReview === 'stale') &&
      slice.report?.verdict !== 'invalid') {
    const canResubmit = slice.verify === 'pass' && !slice.deliveryGaps.length &&
      slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale'
    const label = canResubmit ? '可重新送审' : '本版尚未送审'
    return {
      kind: 'not-started', tone: 'warn', badgeLabel: label, label,
      detail: canResubmit ? '暂停已解除，等待重新发起审查。' : '请先取得适用于本版的检查结果。',
      note: null, round: null, at: unlockAt,
      sourceHead: slice.head, sourceLabel: '熔断解锁', pendingKind: null, cardTitle: null, cardBody: null
    }
  }
  const roundMatchesCurrentHead = lastRound !== null &&
    (slice.crossReview !== 'unknown' || slice.head !== null) &&
    (!slice.head || !lastRound.head || lastRound.head === slice.head)
  const currentRoundEvent = roundMatchesCurrentHead && lastRound
    ? describeReviewState({
        status: lastRound.status,
        verdict: lastRound.verdict,
        reasonCode: lastRound.reasonCode,
        attribution: lastRound.attribution,
        processViolation: lastRound.processViolation,
        rejectionReason: lastRound.rejectionReason,
        round: lastRound.round,
        head: lastRound.head,
        currentHead: slice.head,
        currentAssessment: slice.crossReview,
        unlockLimit: slice.unlockLimit
      })
    : null
  const currentRoundNum = roundMatchesCurrentHead ? (lastRound?.round ?? slice.review) : slice.review
  const currentAt = roundMatchesCurrentHead ? (lastRound?.at ?? null) : null
  const roundPrefix = (round: number | null) => round !== null ? `第 ${round} 轮 · ` : ''
  const roundSource = (round: number | null, fallback = '独立终审') => round !== null ? `终审 R${round}` : fallback
  const unverifiedPass = (targetPending = false): SliceReviewJudgment => {
    const label = '审查结果待确认'
    const detail = targetPending ? '需要复核终审回执的目标基线' : '审查意见为通过，系统仍在核对本版记录（不计入熔断）。'
    return {
      kind: 'unverified-pass', opinion: 'pass',
      tone: 'warn',
      badgeLabel: label,
      label,
      detail,
      note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
      round: currentRoundNum,
      at: currentAt,
      sourceHead: slice.head,
      sourceLabel: label,
      pendingKind: 'stale-head',
      cardTitle: `${label} · ${slice.label}`,
      cardBody: `${detail}。`
    }
  }

  if (slice.crossReview === 'pass') {
    const hasGaps = slice.deliveryGaps.length > 0
    const label = currentRoundNum !== null && currentRoundNum > 1 ? `第 ${currentRoundNum} 轮复审通过` : '独立审查通过'
    const detail = hasGaps ? `交付条件未齐。还缺${slice.deliveryGaps.join('、')}。` : '这次审查覆盖当前版本。'
    return {
      kind: 'pass', opinion: 'pass',
      tone: hasGaps ? 'warn' : 'pass',
      badgeLabel: hasGaps ? '交付条件未齐' : label,
      label,
      detail,
      note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
      round: currentRoundNum,
      at: currentAt,
      sourceHead: slice.head ?? slice.receiptHead,
      sourceLabel: roundSource(currentRoundNum),
      pendingKind: null,
      cardTitle: null,
      cardBody: null
    }
  }

  if (slice.crossReview === 'invalid' && currentRoundEvent?.opinion !== 'fail') {
    const isInvalidReport = slice.report?.verdict === 'invalid' && !slice.receiptHead && currentRoundEvent?.code !== 'VERIFIED/PASS'
    if (isInvalidReport) {
      const settledVoid = currentRoundEvent !== null && currentRoundEvent.isVoid
      const label = settledVoid ? currentRoundEvent.label : '审查未得出结论'
      const detail = settledVoid
        ? currentRoundEvent.detail
        : '终审报告缺少有效结论行，待核验作废后重新发起独立终审（不计入熔断）'
      return {
        kind: 'invalid-report',
        tone: 'danger',
        badgeLabel: label,
        label,
        detail,
        note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
        round: currentRoundNum,
        at: currentAt,
        sourceHead: slice.head,
        sourceLabel: roundSource(currentRoundNum, '终审报告'),
        pendingKind: 'review-fail',
        cardTitle: `${label} · ${slice.label}`,
        cardBody: `当前 HEAD ${head} 的终审报告格式或结论行不一致，需重新发起独立终审。`
      }
    }
    const opinion = currentRoundEvent?.opinion ??
      (slice.report?.verdict === 'pass' || (slice.head && slice.receiptHead === slice.head) ? 'pass' : undefined)
    const label = '审查记录异常'
    const detail = opinion === 'pass' ? '原审查意见通过，记录无法用于本版。请核对记录后重新送审。'
      : '审查记录与本版或检查记录不符，请核对后重新送审。'
    return {
      kind: 'invalid-receipt', opinion,
      tone: 'danger',
      badgeLabel: label,
      label,
      detail,
      note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
      round: currentRoundNum,
      at: currentAt ?? lastRound?.at ?? null,
      sourceHead: slice.receiptHead ?? slice.head,
      sourceLabel: '终审回执',
      pendingKind: 'review-fail',
      cardTitle: `${label} · ${slice.label}`,
      cardBody: detail
    }
  }

  if (slice.crossReview === 'fail' || currentRoundEvent?.opinion === 'fail' && slice.crossReview === 'invalid') {
    const hasSettledCurrentOutcome = currentRoundEvent !== null &&
      (currentRoundEvent.countsForBreaker || currentRoundEvent.isVoid)
    const isUnsettled = !hasSettledCurrentOutcome && (
      currentRoundEvent?.code === 'STARTED' ||
      lastRound?.status.trim().toUpperCase() === 'STARTED' ||
      slice.report?.verdict === 'fail'
    )
    if (isUnsettled) {
      const violation = slice.report?.verdict === 'fail' ? slice.report.processViolation : undefined
      const label = violation ? '审查过程违规' : '审查未通过'
      const detail = violation ? `${violation} 请核对审查过程与访问限制。` : '报告判定未通过，待核验入账'
      return {
        kind: 'unsettled-fail', opinion: 'fail', processViolation: violation,
        tone: 'danger',
        badgeLabel: label,
        label,
        detail,
        note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
        round: currentRoundNum,
        at: currentAt ?? lastRound?.at ?? null,
        sourceHead: slice.head,
        sourceLabel: roundSource(currentRoundNum),
        pendingKind: 'review-fail',
        cardTitle: `${label} · ${slice.label}`,
        cardBody: `${detail}${formatSettledStreak(slice, true)}`
      }
    }
    const label = hasSettledCurrentOutcome ? currentRoundEvent.label : '审查未通过'
    const detail = hasSettledCurrentOutcome && currentRoundEvent.processViolation ? currentRoundEvent.detail
      : slice.blockingFindings[0] ?? (hasSettledCurrentOutcome ? currentRoundEvent.detail : '审查未通过，需核对退回原因。')
    const streak = formatSettledStreak(slice, false)
    const cardBody = hasSettledCurrentOutcome
      ? `${detail}${streak}`
      : `当前 HEAD 审查未通过${streak}，未载入具体失败原因。`
    return {
      kind: 'settled-fail', opinion: currentRoundEvent ? currentRoundEvent.opinion : 'fail',
      processViolation: currentRoundEvent?.processViolation,
      tone: 'danger',
      badgeLabel: label,
      label,
      detail,
      note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
      round: currentRoundNum,
      at: currentAt,
      sourceHead: (roundMatchesCurrentHead ? lastRound?.head : null) ?? slice.head,
      sourceLabel: roundSource(currentRoundNum),
      pendingKind: 'review-fail',
      cardTitle: `${label} · ${slice.label}`,
      cardBody
    }
  }

  const delivery = snapshot && deliveryIndex(snapshot).bySlice.get(slice.key)
  const currentReview = currentDeliveryReview(delivery)
  if (slice.crossReview === 'pending' || (slice.crossReview === 'unknown' &&
      (currentReview?.status === 'unconfirmed' || currentReview?.status === 'pending'))) {
    if (slice.reviewTargetStatus === 'pending') return unverifiedPass(true)
    if (currentRoundEvent?.countsForBreaker) {
      const streak = formatSettledStreak(slice, false)
      return {
        kind: 'settled-fail', opinion: currentRoundEvent.opinion,
        processViolation: currentRoundEvent.processViolation,
        tone: 'danger',
        badgeLabel: currentRoundEvent.label,
        label: currentRoundEvent.label,
        detail: currentRoundEvent.detail,
        note: `${roundPrefix(currentRoundNum)}${currentRoundEvent.label}：${currentRoundEvent.detail}`,
        round: currentRoundNum,
        at: currentAt,
        sourceHead: lastRound?.head ?? slice.head,
        sourceLabel: roundSource(currentRoundNum),
        pendingKind: 'review-fail',
        cardTitle: `${currentRoundEvent.label} · ${slice.label}`,
        cardBody: `${currentRoundEvent.detail}${streak}`
      }
    }
    if (currentRoundEvent?.code === 'UNVERIFIED_PASS' || (slice.report?.verdict === 'pass' && !currentRoundEvent?.isVoid)) {
      return unverifiedPass()
    }
    if (currentRoundEvent?.isVoid) {
      return {
        kind: 'settled-void',
        tone: 'warn',
        badgeLabel: '本轮作废',
        label: currentRoundEvent.label,
        detail: currentRoundEvent.detail,
        note: `${roundPrefix(currentRoundNum)}${currentRoundEvent.label}：${currentRoundEvent.detail}`,
        round: currentRoundNum,
        at: currentAt,
        sourceHead: lastRound?.head ?? slice.head,
        sourceLabel: roundSource(currentRoundNum),
        pendingKind: 'stale-head',
        cardTitle: `终审本轮作废 · ${slice.label}`,
        cardBody: `${currentRoundEvent.detail}，请重新发起独立终审。`
      }
    }
    if (snapshot?.deliveryCatalog && !isDeliveryReviewExecuting(snapshot, currentReview)) {
      const reported = Boolean(currentReview?.postId)
      const waiting = currentReview?.status === 'pending' && !reported
      const round = currentReview?.round ?? currentRoundNum
      const badgeLabel = waiting ? '等待审查' : '待核对'
      const label = reported ? '独审报告已收到，结论待核对' : waiting ? '等待独审推进' : '独审结论待核对'
      const detail = reported ? '核对当轮回报、送审提交和独审结论。'
        : waiting ? '已派发独审，当前未见成员执行。' : '核对当前送审与回报记录。'
      return {
        kind: 'awaiting-review-evidence', tone: 'neutral', badgeLabel, label, detail,
        note: `${roundPrefix(round)}${label}：${detail}`,
        round, at: currentReview?.at ?? currentAt, sourceHead: slice.head, sourceLabel: roundSource(round),
        pendingKind: null, cardTitle: null, cardBody: null
      }
    }
    const round = currentReview?.round ?? currentRoundNum
    const label = round !== null && round >= 2 ? `第 ${round} 轮复审中` : '独立审查中'
    const detail = '已派发独立终审，等待终审结论'
    return {
      kind: 'in-progress',
      tone: 'active',
      badgeLabel: label,
      label,
      detail,
      note: `${roundPrefix(round)}${label}：${detail}`,
      round,
      at: currentReview?.at ?? currentAt,
      sourceHead: slice.head,
      sourceLabel: roundSource(round),
      pendingKind: null,
      cardTitle: null,
      cardBody: null
    }
  }

  if (currentRoundEvent?.code === 'UNVERIFIED_PASS') return unverifiedPass()

  if (slice.crossReview === 'stale') {
    const oldHead = slice.receiptHead ?? (lastRound?.head && lastRound.head !== slice.head ? lastRound.head : null)
    const hadPassReceipt = Boolean(slice.receiptHead) ||
      (lastRound?.status.trim().toUpperCase() === 'VERIFIED' && lastRound?.verdict?.trim().toUpperCase() === 'PASS')
    const staleRound = lastRound && (!slice.head || !lastRound.head || lastRound.head !== slice.head) ? lastRound.round : null
    const outdatedBase = slice.reviewTargetStatus === 'stale' || slice.baselineStatus === 'base_behind' || slice.baselineStatus === 'baseline_stale'
    const merged = snapshot && isCurrentDeliveryMerged(slice, snapshot)
    const label = merged ? '历史审查记录' : outdatedBase ? '需重新审查' : hadPassReceipt && slice.verify === 'pass' ? '新版待审查' : '本版尚未送审'
    const detail = merged ? '原审查记录仅供回溯。'
      : outdatedBase ? '原记录与本版目标分支不符，需重新送审。'
      : slice.verify === 'pass' ? '本版检查已通过，还需独立审查。'
      : `最近一次审查针对旧版${oldHead ? ` ${oldHead}` : ''}。先取得本版检查结果。`
    const cardBody = detail
    return {
      kind: 'stale',
      tone: 'warn',
      badgeLabel: label,
      label,
      detail,
      note: `${roundPrefix(staleRound)}${label}：${detail}`,
      round: staleRound,
      at: lastRound?.at ?? null,
      sourceHead: slice.head,
      sourceLabel: label,
      pendingKind: 'stale-head',
      cardTitle: `${label} · ${slice.label}`,
      cardBody
    }
  }

  const histNote = lastRound
    ? `仅见历史指标${lastRound.round !== null ? `第 ${lastRound.round} 轮` : '记录'}${lastRound.head ? `（提交 ${lastRound.head}）` : ''}，当前未载入有效终审文件`
    : null
  return {
    kind: 'not-started',
    tone: 'neutral',
    badgeLabel: slice.head === null || isReadOnlyMainSlice(slice) ? ASSESSMENT_LABELS.unknown : '本版尚未送审',
    label: slice.verify === 'pass' ? '新版待审查' : '本版尚未送审',
    detail: slice.verify === 'pass' ? '本版检查已通过，还需独立审查。' : '先取得本版检查结果，再送审。',
    note: histNote,
    round: null,
    at: lastRound?.at ?? null,
    sourceHead: slice.head,
    sourceLabel: '独立终审',
    pendingKind: null,
    cardTitle: null,
    cardBody: null
  }
}

export function isSliceVerifiedPass(slice: Slice): boolean {
  return !slice.explore && slice.ci?.status !== 'unconfirmed' && !slice.mergeRestriction && !slice.circuitOpen && !slice.deliveryGaps.length &&
    slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale' &&
    slice.verify === 'pass' && slice.crossReview === 'pass' && !slice.reviewRestartRequired
}

export function hasBlockingDeliveryGap(slice: Slice): boolean {
  return !slice.explore && !slice.reviewRestartRequired && slice.crossReview === 'pass' && slice.deliveryGaps.length > 0
}

const DIRTY_WORKTREE_GAP = '工作树有未提交的产品改动'

function hasUncommittedProductChanges(slice: Slice): boolean {
  return slice.deliveryGaps.some((gap) => gap.includes(DIRTY_WORKTREE_GAP))
}

export function isDirtyWorktreeInProgress(slice: Slice, snapshot?: Snapshot): boolean {
  if (slice.explore || isSliceCircuitOpen(slice)) return false
  if (slice.verify !== 'invalid') return false
  if (!slice.head || slice.verifyHead !== slice.head) return false
  if (!slice.deliveryGaps.length || !slice.deliveryGaps.every((gap) => gap.includes(DIRTY_WORKTREE_GAP))) return false
  if (resolveSliceReviewJudgment(slice, snapshot).pendingKind === 'review-fail') return false
  if (slice.failures !== null && slice.failures > 0) return false
  if (slice.verifyChecks.some((check) => check.status === 'FAIL')) return false
  if (slice.verifySummary?.exitCode != null && slice.verifySummary.exitCode !== 0) return false
  if (slice.baselineStatus === 'base_behind' || slice.baselineStatus === 'baseline_stale') return false
  return slice.reviewRestartRequired || (snapshot ? hasSliceLiveRunEvidence(snapshot, slice) : false)
}

export function isRunningVerification(slice: Slice): boolean {
  return slice.verify === 'pending' && slice.head !== null &&
    slice.verifyChecks.some((check) => check.status === 'RUNNING' && check.head === slice.head)
}

export function verifyBadgeTone(slice: Slice, snapshot?: Snapshot): SemanticTone {
  if (isDirtyWorktreeInProgress(slice, snapshot)) return 'neutral'
  const raw = assessmentTone(slice.verify)
  return raw === 'pass' && !isSliceVerifiedPass(slice) ? 'neutral' : raw
}

export function verificationStatus(slice: Slice, snapshot?: Snapshot): { label: string; detail: string } {
  const failed = slice.verifyChecks.filter((check) =>
    slice.head && check.head === slice.head && check.status === 'FAIL')
  const summary = slice.verifySummary
  const names = failed.map((check) => check.name).filter(Boolean).join('、')
    || (summary && summary.head === slice.head && summary.exitCode ? summary.name : null)
    || '本地检查'
  const gaps = slice.deliveryGaps.flatMap((gap) => {
    const names = /^(?:缺失检查|过期检查)\s*·\s*(.+)$/.exec(gap)?.[1]
    return names ? [names] : []
  })
  if (isDirtyWorktreeInProgress(slice, snapshot)) {
    return { label: '有未提交改动', detail: '改动提交后需要重新检查。' }
  }
  if (slice.verify === 'invalid') {
    const hasFailure = failed.length > 0 || !!(slice.head && summary?.head === slice.head && summary.exitCode)
    return hasFailure
      ? { label: '检查报错', detail: `${names}报错，记录也有异常，需要重新检查。` }
      : { label: '检查记录异常', detail: '无法确认本版结果。先核对记录，必要时重新检查。' }
  }
  if (slice.baselineStatus === 'base_behind') {
    return { label: '待同步目标分支', detail: '同步最新改动后再检查和审查。' }
  }
  if (slice.baselineStatus === 'baseline_stale') {
    return { label: '目标分支有更新', detail: '需按最新目标分支重新检查和审查。' }
  }
  if (isRunningVerification(slice)) {
    const running = slice.verifyChecks.filter((check) => check.head === slice.head && check.status === 'RUNNING')
    return { label: '检查中', detail: `正在运行${running.map((check) => check.name).filter(Boolean).join('、') || '本地检查'}。` }
  }
  const beforeChecks = slice.verify === 'unknown' && (slice.stage ?? 0) < 2
  if (gaps.length && !failed.length && !summary?.exitCode && !beforeChecks) {
    return { label: '检查未齐', detail: `还缺 ${gaps.join('、')} 的本版检查结果。` }
  }
  switch (slice.verify) {
    case 'fail':
      return { label: '检查未通过', detail: `${names}未通过，处理后重新检查。` }
    case 'stale':
      return { label: '新版待检查', detail: '上次检查只覆盖旧版。请重新检查本版。' }
    case 'pending':
      return { label: '检查结果待确认', detail: '需确认这份结果是否覆盖本版。' }
    case 'pass':
      return { label: '检查通过', detail: slice.verifyReusedFrom
        ? '已确认两版内容一致，沿用上次结果。' : '本地检查结果覆盖当前版本。' }
    default:
      return slice.stage !== null && slice.stage >= 2
        ? { label: '检查未齐', detail: '还缺本版的本地检查结果。' }
        : { label: '提交后检查', detail: '改动提交后运行本地检查。' }
  }
}

export function verifyBadgeLabel(slice: Slice, snapshot?: Snapshot): string {
  return (isReadOnlyMainSlice(slice) || !slice.head) && slice.verify === 'unknown'
    ? ASSESSMENT_LABELS.unknown : verificationStatus(slice, snapshot).label
}

export function reviewBadgeTone(slice: Slice, snapshot?: Snapshot): SemanticTone {
  if (isDirtyWorktreeInProgress(slice, snapshot) && slice.reviewRestartRequired) return 'neutral'
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  return judgment.tone === 'pass' && !isSliceVerifiedPass(slice) ? 'neutral' : judgment.tone
}

export function resolveReviewBadgePalette(slice: Slice, snapshot?: Snapshot): BadgePalette {
  if (isDirtyWorktreeInProgress(slice, snapshot) && slice.reviewRestartRequired) return 'neutral'
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  if (judgment.kind === 'in-progress') return 'active'
  return reviewBadgeTone(slice, snapshot)
}

export function isSliceCircuitOpen(slice: Pick<Slice, 'circuitOpen'>): boolean {
  return slice.circuitOpen
}

export function sliceBlockingKind(slice: Slice, snapshot?: Snapshot): 'circuit' | 'review-fail' | 'verify-fail' | null {
  if (slice.explore || isReadOnlyMainSlice(slice)) return null
  if (isSliceCircuitOpen(slice)) return 'circuit'
  if (resolveSliceReviewJudgment(slice, snapshot).pendingKind === 'review-fail') return 'review-fail'
  if ((slice.verify === 'fail' || slice.verify === 'invalid') && !isDirtyWorktreeInProgress(slice, snapshot)) return 'verify-fail'
  return null
}

export function earlyCircuitReason(slice: Slice): string | null {
  if (!isSliceCircuitOpen(slice) || (slice.failures ?? slice.failuresLowerBound) !== 2) return null
  const rounds = slice.failures === null ? '至少 2' : '2'
  return `连续 ${rounds} 轮审查未通过且存在共享前提冲突，已提前熔断`
}

export function circuitBadgeText(_slice: Slice): string {
  return RETRY_PAUSED_LABEL
}

export function hasSliceLiveRunEvidence(
  snapshot: Snapshot,
  slice: Slice,
  roster: readonly RosterMember[] = normalizedRoster(snapshot)
): boolean {
  if (isReadOnlyMainSlice(slice)) return false
  if (isRunningVerification(slice) || resolveSliceReviewJudgment(slice, snapshot).kind === 'in-progress') return true
  if (roster.some((m) => m.slice === slice.key && isMemberWorking(snapshot, m))) return true
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const sliceByKey = new Map(snapshot.slices.map((s) => [s.key, s]))
  return snapshot.tasks.some((t) => {
    if (resolveTaskChildSliceKey(t, rosterByKey, sliceByKey) !== slice.key) return false
    const eff = resolveEffectiveTaskState(t, snapshot.tasks, roster, snapshot.slices)
    return eff.kind === 'active' && taskIsRunning(snapshot, t, rosterByKey)
  })
}

export function resolveSliceStagePalette(slice: Slice, snapshot?: Snapshot): BadgePalette {
  const status = sliceStatus(slice, snapshot)
  if (status.tone === 'blocked') return isSliceCircuitOpen(slice) ? 'circuit' : 'danger'
  const mail = snapshot && openInterventions(snapshot).find((item) => item.slice?.key === slice.key)
  if (isDirtyWorktreeInProgress(slice, snapshot)) {
    if (mail) return mail.tone
    return snapshot && !hasSliceLiveRunEvidence(snapshot, slice) ? 'neutral' : 'active'
  }
  if (mail) return mail.tone
  if (status.tone === 'idle') return 'neutral'
  if (status.tone === 'pass') return 'pass'
  if (status.tone === 'warn') {
    const judgment = resolveSliceReviewJudgment(slice, snapshot)
    const staleOnly = (slice.verify === 'stale' || judgment.kind === 'stale') &&
      slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale' &&
      slice.reviewTargetStatus !== 'stale' &&
      !slice.mergeRestriction && slice.ci?.status !== 'unconfirmed' &&
      !hasBlockingDeliveryGap(slice) && !slice.reviewRestartRequired &&
      judgment.kind !== 'unverified-pass' && judgment.kind !== 'settled-void' &&
      slice.stage !== 0 && slice.stage !== 5
    if (staleOnly && snapshot && hasSliceLiveRunEvidence(snapshot, slice)) {
      return 'active'
    }
    return 'warn'
  }
  if (snapshot && !hasSliceLiveRunEvidence(snapshot, slice)) return 'neutral'
  return 'active'
}

export function isLiveOpenStartedReview(snapshot: Snapshot, slice: Slice | null, post: BoardPost): boolean {
  if (post.kind !== 'review' || post.type.trim().toUpperCase() !== 'STARTED') return false
  if (!slice) return false
  if (resolveSliceReviewJudgment(slice, snapshot).kind !== 'in-progress') return false
  const delivery = deliveryIndex(snapshot).bySlice.get(slice.key)
  if (delivery && (post.deliveryId !== delivery.id || post.reviewId !== currentDeliveryReview(delivery)?.id)) return false
  if (slice.head && post.head && post.head !== slice.head) return false
  const sliceReviewPosts = snapshot.board.filter(
    (entry) => (entry.kind === 'review' || entry.kind === 'unlock') && entry.sliceKey === post.sliceKey
  )
  for (const other of sliceReviewPosts) {
    if (other.id === post.id) continue
    const otherStatus = other.type.trim().toUpperCase()
    if (other.kind === 'review' && otherStatus !== 'STARTED') {
      if (post.round !== null && other.round !== null && other.round >= post.round) return false
      if (other.at >= post.at) return false
    } else if (other.at > post.at || (other.at === post.at && (other.round ?? -1) > (post.round ?? -1))) {
      return false
    }
  }
  return true
}

function reviewPostIsHistorical(snapshot: Snapshot, slice: Slice | null, post: BoardPost): boolean {
  if (post.kind === 'unlock') {
    return snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired) ||
      (slice?.lastRound?.at ?? 0) > post.at ||
      snapshot.board.some((next) => next.kind === 'review' && next.sliceKey === post.sliceKey && next.at > post.at)
  }
  return slice?.lastRound?.round != null && post.round != null && post.round < slice.lastRound.round
}

export function describeBoardReviewPost(snapshot: Snapshot, post: BoardPost): ReviewStateDescription | null {
  if (post.kind !== 'review' && post.kind !== 'unlock') return null
  const slice = post.sliceKey ? visibleSlices(snapshot).find((s) => s.key === post.sliceKey) ?? null : null
  const isLiveOpenRound = post.kind === 'review' && post.type.trim().toUpperCase() === 'STARTED'
    ? isLiveOpenStartedReview(snapshot, slice, post)
    : undefined
  const desc = describeReviewState({
    status: post.type,
    verdict: post.outcome,
    reasonCode: post.reasonCode,
    round: post.round,
    head: post.head,
    currentHead: slice?.head ?? null,
    currentAssessment: slice?.crossReview ?? null,
    reusedFrom: slice?.reviewReusedFrom ?? null,
    receiptHead: slice?.receiptHead ?? null,
    tamperKind: post.tamperKind,
    unlock: post.unlock,
    attribution: post.attribution,
    processViolation: post.processViolation,
    rejectionReason: post.rejectionReason,
    historical: reviewPostIsHistorical(snapshot, slice, post),
    unlockLimit: slice?.unlockLimit ?? null,
    isLiveOpenRound
  }, !!slice && isCurrentDeliveryMerged(slice, snapshot))
  const bothPass = slice ? isSliceVerifiedPass(slice) : false
  const tone: SemanticTone = !slice && desc.opinion === 'pass' || desc.tone === 'pass' && !bothPass ? 'neutral' : desc.tone
  return tone === desc.tone ? desc : { ...desc, tone }
}

export function sliceStatus(slice: Slice, snapshot?: Snapshot): { label: string; tone: 'pass' | 'active' | 'warn' | 'blocked' | 'idle'; done: number; total: number } {
  const total = STAGES.length
  if (slice.explore) return { label: EXPLORE_LABEL, tone: 'idle', done: slice.stage ?? 0, total }
  if (isReadOnlyMainSlice(slice)) {
    return { label: '只读协调', tone: 'idle', done: 0, total }
  }
  const blocker = sliceBlockingKind(slice, snapshot)
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  if (blocker) {
    const label = blocker === 'circuit' ? RETRY_PAUSED_LABEL
      : blocker === 'review-fail' ? judgment.label : verifyBadgeLabel(slice, snapshot)
    return { label, tone: 'blocked', done: Math.min(total - 1, Math.max(0, slice.stage ?? 0)), total }
  }
  if (isDirtyWorktreeInProgress(slice, snapshot)) {
    return { label: verifyBadgeLabel(slice, snapshot), tone: 'active', done: 1, total }
  }
  if (isCurrentDeliveryMerged(slice, snapshot)) return { label: PR_MERGED_LABEL, tone: 'pass', done: total, total }
  if (slice.ci?.status === 'unconfirmed') return { label: CI_UNCONFIRMED_LABEL, tone: 'warn', done: 4, total }
  if (isRunningVerification(slice) && slice.baselineStatus !== 'base_behind' && slice.baselineStatus !== 'baseline_stale') {
    return { label: '检查中', tone: 'active', done: 2, total }
  }
  if (slice.verify === 'stale' || judgment.kind === 'stale') {
    const label = slice.baselineStatus === 'baseline_stale' || slice.baselineStatus === 'base_behind' ||
      slice.reviewTargetStatus === 'stale' ? verifyBadgeLabel(slice, snapshot)
      : slice.verify === 'stale' ? verifyBadgeLabel(slice, snapshot) : judgment.label
    return { label, tone: 'warn', done: Math.min(total - 1, Math.max(0, slice.stage ?? 2)), total }
  }
  if (judgment.kind === 'unverified-pass') {
    return { label: judgment.label, tone: 'warn', done: Math.min(total - 1, Math.max(3, slice.stage ?? 3)), total }
  }
  if (judgment.kind === 'awaiting-review-evidence') return { label: judgment.label, tone: 'idle', done: 3, total }
  if (judgment.kind === 'settled-void') {
    return { label: judgment.label, tone: 'warn', done: Math.min(total - 1, Math.max(0, slice.stage ?? 3)), total }
  }
  if (slice.reviewRestartRequired) return { label: judgment.label, tone: 'warn', done: Math.min(3, slice.stage ?? 3), total }
  if (slice.mergeRestriction) return { label: MERGE_RESTRICTION_LABEL, tone: 'warn', done: 4, total }
  if (hasBlockingDeliveryGap(slice)) {
    return { label: '交付条件未齐', tone: 'warn', done: Math.max(3, slice.stage ?? 3), total }
  }
  if ((slice.stage === 3 || slice.ci?.merged) && judgment.kind === 'in-progress') {
    return { label: judgment.label, tone: 'active', done: 3, total }
  }
  if (slice.ci?.merged) return { label: '合并范围待确认', tone: 'warn', done: 4, total }
  if (mergeDecisionApplies(slice)) return {
    label: canConfirmMerge(slice, snapshot) ? MERGE_READY_LABEL : ACCEPTANCE_INCOMPLETE_LABEL,
    tone: 'warn', done: canConfirmMerge(slice, snapshot) ? 5 : 4, total
  }
  if (slice.stage === 4) return { label: slice.ci?.status === 'closed' ? 'PR 已关闭或合并' : CI_WAITING_LABEL, tone: 'idle', done: 4, total }
  if (judgment.label === '可重新送审') return { label: judgment.label, tone: 'warn', done: 3, total }
  if (slice.stage === 3) {
    if (judgment.kind === 'pass') {
      return { label: '独立审查通过', tone: isSliceVerifiedPass(slice) ? 'pass' : 'idle', done: 4, total }
    }
    return { label: judgment.label, tone: 'idle', done: 3, total }
  }
  if (slice.stage === 2) return isRunningVerification(slice)
    ? { label: '检查中', tone: 'active', done: 2, total } : { label: verifyBadgeLabel(slice, snapshot), tone: 'idle', done: 2, total }
  if (slice.stage === 1) return { label: '进行中', tone: 'active', done: 1, total }
  if (slice.stage === 0) return { label: '待 Gate 1', tone: 'warn', done: 0, total }
  return { label: '空闲', tone: 'idle', done: 0, total }
}

export function visibleSlices(snapshot: Snapshot) {
  const slices = snapshot.selectedRun ? snapshot.slices.filter((slice) => slice.runScope === 'current') : snapshot.slices
  if (!snapshot.deliveryCatalog) return slices
  const index = deliveryIndex(snapshot)
  return slices.map((slice) => index.slices.get(slice.key) ?? slice)
}

export type SituationKind =
  | 'circuit'
  | 'review-fail'
  | 'verify-fail'
  | 'stale-head'
  | 'gate1'
  | 'gate2'
  | 'merge-restricted'
  | 'ci-unconfirmed'
  | 'delivery-gap'
  | 'question'
  | 'waiting'
  | 'blocked'
  | 'active'
  | 'idle'
  | 'retired'

export type PrimarySituation = {
  kind: SituationKind
  tone: SemanticTone
  title: string
  body: string
  sourceLine: string | null
  slice: Slice | null
  target: PendingTarget | null
  otherPending: PendingTarget[]
  postId: string | null
  externalAlertCount: number
}

export type PendingTarget = { kind: 'slice' | 'post' | 'task' | 'member'; key: string }

type PendingCandidate = {
  priority: number
  kind: 'circuit' | 'review-fail' | 'verify-fail' | 'stale-head' | 'gate1' | 'gate2' | 'merge-restricted' | 'ci-unconfirmed' | 'delivery-gap'
  slice: Slice
}

export function newestBoard(snapshot: Snapshot): BoardPost[] {
  return [...snapshot.board].sort((a, b) =>
    b.at - a.at || (b.sequence ?? -1) - (a.sequence ?? -1) || a.id.localeCompare(b.id)
  )
}

function findLatestSlicePost(posts: BoardPost[], sliceKey: string, preferReview: boolean): BoardPost | null {
  if (preferReview) {
    const rev = posts.find((p) => p.sliceKey === sliceKey && (p.kind === 'review' || p.kind === 'unlock'))
    if (rev) return rev
  }
  return posts.find((p) => p.sliceKey === sliceKey) ?? null
}

export function buildPendingCandidates(snapshot: Snapshot): PendingCandidate[] {
  if (snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)) return []
  const slices = visibleSlices(snapshot)
  const gate1Alerts = new Set(snapshot.alerts.filter((a) => a.kind === 'gate1').map((a) => a.slice))
  const gate2Alerts = new Set(snapshot.alerts.filter((a) => a.kind === 'gate2').map((a) => a.slice))
  const out: PendingCandidate[] = []

  for (const slice of slices) {
    if (slice.explore) continue
    const gate1 = gate1Alerts.has(slice.key) || (slice.tier === 'L3' && slice.stage === 0)
    if (matchesHistoricalStop(slice, deliveryIndex(snapshot).historicalTrees.get(slice.key))) {
      if (gate1) out.push({ priority: 5, kind: 'gate1', slice })
      continue
    }
    const merged = isCurrentDeliveryMerged(slice, snapshot)
    const blocker = sliceBlockingKind(slice, snapshot)
    if (merged) {
      if (gate1) out.push({ priority: 5, kind: 'gate1', slice })
    } else if (blocker) {
      out.push({ priority: { circuit: 1, 'review-fail': 2, 'verify-fail': 3 }[blocker], kind: blocker, slice })
    } else if (slice.ci?.status === 'unconfirmed') {
      out.push({ priority: 4, kind: 'ci-unconfirmed', slice })
    } else if (slice.mergeRestriction) {
      out.push({ priority: 4, kind: 'merge-restricted', slice })
    } else if ((slice.verify === 'stale' || resolveSliceReviewJudgment(slice, snapshot).pendingKind === 'stale-head') &&
        !isDirtyWorktreeInProgress(slice, snapshot) &&
        !hasSliceLiveRunEvidence(snapshot, slice)) {
      out.push({ priority: 4, kind: 'stale-head', slice })
    } else if (gate1) {
      out.push({ priority: 5, kind: 'gate1', slice })
    } else if (gate2Alerts.has(slice.key) && canConfirmMerge(slice, snapshot)) {
      out.push({ priority: 7, kind: 'gate2', slice })
    } else if (mergeDecisionApplies(slice) && (slice.ci?.status === 'ready' || gate2Alerts.has(slice.key)) &&
        !canConfirmMerge(slice, snapshot)) {
      out.push({ priority: 8, kind: 'delivery-gap', slice })
    } else if (hasBlockingDeliveryGap(slice)) {
      out.push({ priority: 8, kind: 'delivery-gap', slice })
    }
  }

  out.sort((a, b) => a.priority - b.priority)
  return out
}

export function resolveSituationTargetSlice(snapshot: Snapshot, situation: PrimarySituation): Slice | null {
  const slices = visibleSlices(snapshot)
  const owned = situation.slice && slices.some((s) => s.key === situation.slice!.key)
    ? situation.slice
    : null
  if (owned) return owned
  const strictOwnership = situation.kind !== 'idle' && situation.kind !== 'retired'
  return strictOwnership ? null : preferNonMainSlice(slices)
}

type SituationPresentation = Omit<PrimarySituation, 'target' | 'otherPending' | 'externalAlertCount'>

type SituationAction = { priority: number; target: PendingTarget } &
  ({ candidate: PendingCandidate } | { presentation: SituationPresentation })

function buildSituationQueue(
  snapshot: Snapshot, posts: BoardPost[], roster: RosterMember[], blockedTasks: SwarmTask[], now: number
): SituationAction[] {
  const sliceCandidates = buildPendingCandidates(snapshot)
  const mail = openInterventions(snapshot)
  const queue: SituationAction[] = sliceCandidates.map((candidate) => ({
    priority: candidate.priority,
    target: { kind: 'slice', key: candidate.slice.key },
    candidate
  }))
  const sourceLine = (post: BoardPost) =>
    [postReference(post), formatClock(post.at, now)].filter(Boolean).join(' · ')
  for (const message of mail) {
    queue.push({
      priority: message.tone === 'danger' ? 1.5 : 3.75,
      target: { kind: 'post', key: message.post.id },
      presentation: {
        kind: message.tone === 'danger' ? 'blocked' : 'question',
        tone: message.tone,
        title: `${message.label} · ${message.slice?.label ?? message.task?.title ?? '当前运行'}`,
        body: message.detail,
        sourceLine: sourceLine(message.post),
        slice: message.slice,
        postId: message.post.id
      }
    })
  }

  const rosterByKey = new Map(roster.map((member) => [member.key, member]))
  const allSlices = new Map(snapshot.slices.map((slice) => [slice.key, slice]))
  const ownedSlices = new Map(visibleSlices(snapshot).map((slice) => [slice.key, slice]))
  const isOutsideRun = (key: string) => {
    const slice = allSlices.get(key)
    return slice && !slice.main && !ownedSlices.has(key)
  }
  const blockingSlices = new Set(sliceCandidates.filter((candidate) => candidate.priority <= 3).map((candidate) => candidate.slice.key))
  const coveredTasks = new Set(mail.flatMap((message) => message.task ? [message.task.id] : []))
  const coveredMembers = new Set(mail.flatMap(({ post, task }) => {
    if (post.member) return [post.member]
    const taskMembers = task ? currentTaskMemberKeys(task) : []
    return taskMembers.length === 1 ? taskMembers : []
  }))
  const blockedOwners = blockedTasks.map((task) => {
    const memberKeys = currentTaskMemberKeys(task)
    const member = memberKeys.map((key) => rosterByKey.get(key)).find(Boolean)
    const sliceKey = task.detail ? task.detail.sliceKey : member?.slice ?? null
    return { task, memberKeys, member, sliceKey }
  })
  const blockedTaskCountBySlice = new Map<string, number>()
  for (const { sliceKey } of blockedOwners) {
    if (sliceKey) blockedTaskCountBySlice.set(sliceKey, (blockedTaskCountBySlice.get(sliceKey) ?? 0) + 1)
  }
  for (const { task, memberKeys, member, sliceKey } of blockedOwners) {
    if (sliceKey && isOutsideRun(sliceKey)) continue
    for (const key of memberKeys) coveredMembers.add(key)
    if (coveredTasks.has(task.id) ||
        (sliceKey && blockingSlices.has(sliceKey) && blockedTaskCountBySlice.get(sliceKey) === 1)) continue
    const slice = sliceKey ? ownedSlices.get(sliceKey) ?? null : null
    const post = posts.find((post) => post.taskId === task.id && !postConflictsWithTaskAttempt(snapshot, post, task))
    queue.push({
      priority: 3.5,
      target: { kind: 'task', key: task.id },
      presentation: {
        kind: 'blocked', tone: 'danger',
        title: `运行受阻 · ${slice?.label ?? member?.label ?? task.title}`,
        body: `派工受阻：${task.title}${task.summary && task.summary !== task.title ? `（${task.summary}）` : ''}`,
        sourceLine: post ? sourceLine(post) : slice?.head ?? null,
        slice, postId: post?.id ?? null
      }
    })
  }

  const tasks = deliveryIndex(snapshot).taskList
  const { priorTaskIds } = partitionTaskAttemptChains(tasks, roster, snapshot.slices)
  const currentMembers = new Set(tasks.filter((task) => !priorTaskIds.has(task.id)).flatMap(currentTaskMemberKeys))
  const attemptedMembers = new Set(tasks.flatMap((task) => task.members))
  for (const member of roster) {
    if (member.retired || member.state !== 'blocked' || coveredMembers.has(member.key) || isOutsideRun(member.slice)) continue
    if (attemptedMembers.has(member.key) && !currentMembers.has(member.key)) continue
    const slice = ownedSlices.get(member.slice) ?? null
    queue.push({
      priority: 3.5,
      target: { kind: 'member', key: member.key },
      presentation: {
        kind: 'blocked', tone: 'danger',
        title: `运行受阻 · ${slice?.label ?? member.label}`,
        body: `${displayHandle(member)} 处于受阻状态，请查看交接或核对证据。`,
        sourceLine: slice?.head ?? null,
        slice, postId: null
      }
    })
  }
  return queue.sort((a, b) => a.priority - b.priority)
}

export function pickPrimarySituation(snapshot: Snapshot, now = Date.now()): PrimarySituation {
  const posts = newestBoard(snapshot)
  const externalAlertCount = snapshot.externalAlerts.length
  const roster = normalizedRoster(snapshot)
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const currentSlices = visibleSlices(snapshot)
  const sliceByKey = new Map(currentSlices.map((s) => [s.key, s]))
  const resolveSliceForMember = (member: RosterMember | null | undefined): Slice | null => {
    if (!member?.slice) return null
    const inVisible = sliceByKey.get(member.slice)
    if (inVisible) return inVisible
    return snapshot.selectedRun ? null : (snapshot.slices.find((s) => s.key === member.slice) ?? null)
  }
  const resolveOwnerForTask = (task: SwarmTask | null | undefined): { member: RosterMember | null; slice: Slice | null } => {
    if (!task) return { member: null, slice: null }
    for (const memberId of currentTaskMemberKeys(task)) {
      const member = rosterByKey.get(memberId)
      if (member) return { member, slice: resolveSliceForMember(member) }
    }
    return { member: null, slice: null }
  }

  const workingMembers = roster.filter((m) => isMemberWorking(snapshot, m))
  const waitingMembers = roster.filter((m) => !m.retired && m.state === 'waiting')
  const blockedMembers = roster.filter((m) => !m.retired && m.state === 'blocked')
  const effectiveTaskKinds = new Map(
    snapshot.tasks.map((t) => [t.id, resolveEffectiveTaskState(t, snapshot.tasks, roster, snapshot.slices).kind])
  )
  const activeTasks = snapshot.tasks.filter((t) => effectiveTaskKinds.get(t.id) === 'active')
  const waitingTasks = snapshot.tasks.filter((t) => effectiveTaskKinds.get(t.id) === 'waiting')
  const runningTasks = activeTasks.filter((t) => taskIsRunning(snapshot, t, rosterByKey))
  const pendingTasks = snapshot.tasks.filter((t) => effectiveTaskKinds.get(t.id) === 'pending')
  const catalog = deliveryIndex(snapshot)
  const blockedTasks = snapshot.tasks.filter((task) => effectiveTaskKinds.get(task.id) === 'blocked' &&
    !catalog.byTask.get(task.id)?.attempts.some((attempt) => attempt.taskId === task.id && attempt.circuitStop?.resumedBy))
  const pending = buildSituationQueue(snapshot, posts, roster, blockedTasks, now)
  const openChildSlices = currentSlices.filter((s) => !s.main && s.stage !== null)
  const reviews = currentSlices.filter((s) => !s.main).map((slice) => ({
    slice, judgment: resolveSliceReviewJudgment(slice, snapshot)
  }))
  const liveStage = reviews.find(({ slice, judgment }) => judgment.kind === 'in-progress' || isRunningVerification(slice))
  const awaiting = reviews.find(({ judgment }) => judgment.kind === 'awaiting-review-evidence')
  const waitingCi = currentSlices.find((s) => !s.main && s.ci?.status === 'waiting' && !isCurrentDeliveryMerged(s, snapshot))

  const selectedRun = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const hasRunContext = selectedRun !== null || snapshot.runs.length > 0
  const runConcluded = hasRunContext &&
    workingMembers.length === 0 &&
    waitingMembers.length === 0 &&
    blockedMembers.length === 0 &&
    activeTasks.length === 0 &&
    waitingTasks.length === 0 &&
    pendingTasks.length === 0 &&
    blockedTasks.length === 0 &&
    pending.length === 0 &&
    snapshot.alerts.length === 0 &&
    openChildSlices.length === 0
  const isRetiredRun = selectedRun?.retired === true && !pending.length ||
    (snapshot.runs.length > 0 && snapshot.runs.every((r) => r.retired) && pending.length === 0 &&
      workingMembers.length === 0 && blockedMembers.length === 0 && activeTasks.length === 0) ||
    runConcluded

  const first = pending[0]
  if (first && !isRetiredRun) {
    const pendingMeta = {
      target: first.target,
      otherPending: pending.slice(1).map(({ target }) => target),
      externalAlertCount
    }
    if ('presentation' in first) return { ...first.presentation, ...pendingMeta }
    const top = first.candidate
    const slice = top.slice
    const head = slice.head ?? 'HEAD 未知'
    const refPost = findLatestSlicePost(posts, slice.key, top.kind === 'circuit' || top.kind === 'review-fail' || top.kind === 'stale-head')

    if (top.kind === 'circuit') {
      const failText = earlyCircuitReason(slice) ?? (slice.failures !== null
        ? `连续 ${slice.failures} 轮审查未通过`
        : slice.failuresLowerBound !== null
          ? `连续至少 ${slice.failuresLowerBound} 轮审查未通过`
          : '连续终审失败已达熔断阈值')
      const roundDesc = slice.lastRound
        ? describeReviewState({ ...slice.lastRound, currentHead: slice.head, currentAssessment: slice.crossReview })
        : null
      const body = roundDesc && (roundDesc.countsForBreaker || roundDesc.isVoid)
        ? roundDesc.label === '审查未通过'
          ? `${failText}，请核对证据后决定下一步。`
          : `${failText}（${roundDesc.label}），请核对证据后决定下一步。`
        : `${failText}，未载入本轮具体原因明细，请核对证据。`
      const roundNum = slice.lastRound?.round ?? refPost?.round ?? slice.review
      const at = slice.lastRound?.at ?? refPost?.at ?? null
      const sourceLine = [
        roundNum !== null ? `终审 R${roundNum}` : '终审熔断',
        slice.lastRound?.head ?? head,
        at !== null ? formatClock(at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'circuit',
        tone: 'danger',
        title: `${RETRY_PAUSED_LABEL} · ${slice.label}`,
        body,
        sourceLine,
        slice,
        postId: refPost?.id ?? null,
        ...pendingMeta
      }
    }

    if (top.kind === 'review-fail') {
      const judgment = resolveSliceReviewJudgment(slice, snapshot)
      const roundNum = judgment.round ?? refPost?.round ?? slice.review
      const at = judgment.at ?? refPost?.at ?? null
      const sourceLabel = judgment.kind === 'invalid-receipt'
        ? judgment.sourceLabel
        : roundNum !== null
          ? `终审 R${roundNum}`
          : judgment.sourceLabel
      const sourceLine = [
        sourceLabel,
        judgment.sourceHead ?? head,
        at !== null ? formatClock(at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'review-fail',
        tone: 'danger',
        title: judgment.cardTitle ?? `审查未通过 · ${slice.label}`,
        body: judgment.cardBody ?? '当前 HEAD 审查未通过。',
        sourceLine,
        slice,
        postId: refPost?.id ?? null,
        ...pendingMeta
      }
    }

    if (top.kind === 'verify-fail') {
      const verifyEvent = [...snapshot.timeline].reverse().find((e) => e.slice === slice.key && e.kind === 'verify-fail')
      const sourceLine = [
        '本地验证',
        slice.verifyHead ?? head,
        verifyEvent?.at !== null && verifyEvent?.at !== undefined ? formatClock(verifyEvent.at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'verify-fail',
        tone: 'danger',
        title: `${verifyBadgeLabel(slice, snapshot)} · ${slice.label}`,
        body: verificationStatus(slice, snapshot).detail,
        sourceLine,
        slice,
        postId: refPost?.id ?? null,
        ...pendingMeta
      }
    }

    if (top.kind === 'stale-head') {
      const judgment = resolveSliceReviewJudgment(slice, snapshot)
      const outdatedBase = slice.baselineStatus === 'baseline_stale' || slice.baselineStatus === 'base_behind'
      const useJudgment = judgment.pendingKind === 'stale-head' &&
        (judgment.kind === 'settled-void' || slice.verify !== 'stale' || outdatedBase)
      const reason = verifyBadgeLabel(slice, snapshot)
      const title = useJudgment && judgment.cardTitle ? judgment.cardTitle : `${reason} · ${slice.label}`
      const body = useJudgment && judgment.cardBody ? judgment.cardBody
        : outdatedBase ? '请基于当前目标重新运行验证。'
        : `当前 HEAD ${head}，验单指向旧 HEAD ${slice.verifyHead ?? '未知'}，需重新验证。`
      const at = judgment.at ?? slice.lastRound?.at ?? refPost?.at ?? null
      const sourceLine = [
        useJudgment ? judgment.sourceLabel : reason,
        judgment.sourceHead ?? head,
        at !== null ? formatClock(at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'stale-head',
        tone: 'warn',
        title,
        body,
        sourceLine,
        slice,
        postId: refPost?.id ?? null,
        ...pendingMeta
      }
    }

    if (top.kind === 'gate1') {
      return {
        kind: 'gate1',
        tone: 'warn',
        title: `待 Gate 1 · ${slice.label}`,
        body: 'L3 变更尚未确认三行边界与方案，请确认后再推进实现。',
        sourceLine: `L3 · ${head}`,
        slice,
        postId: refPost?.id ?? null,
        ...pendingMeta
      }
    }

    if (top.kind === 'merge-restricted' || top.kind === 'ci-unconfirmed' || top.kind === 'delivery-gap') {
      return {
        kind: top.kind, tone: 'warn', title: `${formatSliceStageSummary(slice, snapshot)} · ${slice.label}`,
        body: nextStepSuggestion(slice, snapshot), sourceLine: head, slice,
        postId: refPost?.id ?? null, ...pendingMeta
      }
    }

    const ciEvent = snapshot.timeline.find((e) => e.slice === slice.key && e.kind === 'ci-ready')
    const bothPass = isSliceVerifiedPass(slice)
    return {
      kind: 'gate2',
      tone: 'warn',
      title: `${MERGE_READY_LABEL} · ${slice.label}`,
      body: slice.deliveryGaps.length ? '请核对证据中的交付缺口并完成复核。'
        : bothPass && slice.baselineStatus === 'remote_unverified' ? '本地基线已核对，放行前需联网确认远端基线。'
        : bothPass ? '验证与独立终审均已通过当前 HEAD，等待人工确认放行。'
        : '已进入 Gate 2 阶段，请核对当前 HEAD 的验证与终审回执。',
      sourceLine: [
        'Gate 2',
        head,
        ciEvent?.at !== null && ciEvent?.at !== undefined ? formatClock(ciEvent.at, now) : null
      ].filter(Boolean).join(' · '),
      slice,
      postId: refPost?.id ?? null,
      ...pendingMeta
    }
  }

  if (!isRetiredRun && (workingMembers.length > 0 || runningTasks.length > 0 || liveStage)) {
    const activeTask = runningTasks[0] ?? null
    const activeOwner = resolveOwnerForTask(activeTask)
    const workingChildSlice = workingMembers
      .map((m) => resolveSliceForMember(m))
      .find((s): s is Slice => Boolean(s && !isReadOnlyMainSlice(s))) ?? null
    const legacyChild = snapshot.deliveryCatalog ? null : currentSlices.find((s) => !isReadOnlyMainSlice(s))
    const primarySlice = activeTask
      ? activeOwner.slice
      : workingChildSlice ?? liveStage?.slice ?? legacyChild ?? resolveSliceForMember(workingMembers[0])
    const latestPost = posts.find((post) => activeTask ? post.taskId === activeTask.id
      : primarySlice && (post.sliceKey === primarySlice.key ||
        (!post.taskOmitted && post.member && rosterByKey.get(post.member)?.slice === primarySlice.key))) ?? null
    const countLabel = workingMembers.length > 0
      ? `${workingMembers.length} 人工作中`
      : runningTasks.length > 0
        ? `${runningTasks.length} 项派工进行中`
        : primarySlice?.label ?? '推进中'
    const body = primarySlice?.explore ? EXPLORE_LABEL : activeTask
      ? `正在推进：${activeTask.title}`
      : primarySlice && !isReadOnlyMainSlice(primarySlice)
        ? `${primarySlice.label} · ${formatSliceStageSummary(primarySlice, snapshot)}`
        : primarySlice && isReadOnlyMainSlice(primarySlice)
          ? '主控会话正在协调推进，暂无子工作树在运行。'
          : '成员正在处理当前运行任务。'
    const sourceLine = latestPost
      ? [postReference(latestPost), formatClock(latestPost.at, now)].filter(Boolean).join(' · ')
      : activeTask?.at != null ? formatClock(activeTask.at, now) : null
    return {
      kind: 'active',
      tone: 'active',
      title: `进行中 · ${countLabel}`,
      body,
      sourceLine,
      slice: primarySlice,
      target: null, otherPending: [],
      postId: latestPost?.id ?? null,
      externalAlertCount
    }
  }

  if (isRetiredRun) {
    const primarySlice = preferNonMainSlice(visibleSlices(snapshot))
    const latestPost = posts[0] ?? null
    return {
      kind: 'retired',
      tone: 'neutral',
      title: '已结束',
      body: primarySlice?.explore ? EXPLORE_LABEL : selectedRun?.retired === true
        ? '当前运行关联的工作树均已退出，可回看历史交接与证据。'
        : '当前运行派工均已结束，无活跃子工作树，可回看历史交接与证据。',
      sourceLine: selectedRun?.at !== null && selectedRun?.at !== undefined
        ? `运行时间 ${formatClock(selectedRun.at, now)}`
        : null,
      slice: primarySlice,
      target: null, otherPending: [],
      postId: latestPost?.id ?? null,
      externalAlertCount
    }
  }

  if (awaiting) {
    const { slice, judgment } = awaiting
    return {
      kind: 'waiting', tone: 'neutral', title: `${judgment.badgeLabel} · ${slice.label}`,
      body: judgment.label, sourceLine: judgment.sourceLabel, slice, target: null, otherPending: [],
      postId: currentDeliveryReview(deliveryIndex(snapshot).bySlice.get(slice.key))?.postId ?? null, externalAlertCount
    }
  }
  const groups = buildDispatchGroups(snapshot)
  const allClosed = groups.length > 0 && groups.every((g) => g.closed)
  const waiting = waitingTasks[0] ?? activeTasks.find((t) => areAllTaskMembersWaiting(t, rosterByKey))
  if (waiting || waitingCi) {
    const slice = waiting ? resolveOwnerForTask(waiting).slice : waitingCi ?? null
    const at = waiting?.at ?? slice?.ci?.at ?? null
    const label = waiting ? '等待中' : CI_WAITING_LABEL
    return {
      kind: 'waiting', tone: 'neutral', title: `${label} · ${waiting?.title ?? slice?.label}`,
      body: waiting ? waiting.summary || label : nextStepSuggestion(waitingCi!, snapshot),
      sourceLine: at === null ? null : formatClock(at, now), slice, target: null, otherPending: [],
      postId: null, externalAlertCount
    }
  }
  const pendingVerification = groups.filter((g) => g.pendingVerify)
  const pendingVerifyCount = pendingVerification.length
  const allSubmittedOrClosed = groups.length > 0 &&
    groups.every((g) => g.closed || g.executionBadge.palette === 'submitted')
  const primarySlice = pendingVerification[0]?.ownedSlice ?? preferNonMainSlice(visibleSlices(snapshot))
  const explore = primarySlice?.explore
  const idleTitle = explore ? '探索模式' : allClosed
    ? '全部完成'
    : allSubmittedOrClosed && pendingVerifyCount > 0
      ? `执行者已回报 · ${pendingVerifyCount} 项待验审`
      : allSubmittedOrClosed
        ? '全部完成'
        : '当前空闲'
  const idleBody = explore ? EXPLORE_LABEL : allClosed
    ? `本次 ${groups.length} 项派工均已完成，可核对证据或发起下一步。`
    : allSubmittedOrClosed && pendingVerifyCount > 0
      ? `本次 ${groups.length} 项派工的执行者均已回报，其中 ${pendingVerifyCount} 项尚待本地检查或独立审查。`
      : allSubmittedOrClosed
        ? `本次 ${groups.length} 项派工的执行者均已回报，可核对交付结果。`
        : '当前没有活跃派工或待处理提醒。'
  return {
    kind: 'idle',
    tone: 'neutral',
    title: idleTitle,
    body: idleBody,
    sourceLine: null,
    slice: primarySlice,
    target: null, otherPending: [],
    postId: posts[0]?.id ?? null,
    externalAlertCount
  }
}

export type BoardThreadDepth = 0 | 1 | 2

export type BoardThreadNode = {
  post: BoardPost
  depth: BoardThreadDepth
  parentId: string | null
  attachedPosts?: BoardPost[]
}

export type BoardThread = {
  key: string
  sliceKey: string | null
  sliceLabel: string | null
  slice: Slice | null
  taskId: string | null
  taskTitle: string | null
  hasSyntheticTrunk: boolean
  latestAt: number
  latestSequence: number
  openQuestionIds: string[]
  foldedPriorAttempts: number
  nodes: BoardThreadNode[]
}

export function isMainHandle(raw: string): boolean {
  const lower = raw.trim().toLowerCase()
  return lower === '@main' || lower === '@coordinator'
}

export function isBroadcastHandle(raw: string): boolean {
  const lower = raw.trim().toLowerCase()
  return lower === '@all' || lower === '@project' || lower === '@broadcast'
}

function resolveChildSliceKey(
  post: BoardPost,
  sliceByKey: Map<string, Slice>,
  rosterByKey: Map<string, RosterMember>,
  taskById: Map<string, SwarmTask>
): string | null {
  if (post.sliceKey) {
    const slice = sliceByKey.get(post.sliceKey)
    if (!slice || !isReadOnlyMainSlice(slice)) return post.sliceKey
  }
  if (post.taskOmitted) return null
  const isChildSlice = (key: string | null | undefined): key is string => {
    if (!key) return false
    const slice = sliceByKey.get(key)
    return !slice || !slice.main
  }
  if (post.member) {
    const sender = rosterByKey.get(post.member)
    if (sender && isChildSlice(sender.slice)) return sender.slice
  }
  if (post.recipient) {
    const target = rosterByKey.get(post.recipient)
    if (target && isChildSlice(target.slice)) return target.slice
  }
  if (post.taskId) {
    const task = taskById.get(post.taskId)
    if (task) {
      for (const memberKey of currentTaskMemberKeys(task)) {
        const member = rosterByKey.get(memberKey)
        if (member && isChildSlice(member.slice)) return member.slice
      }
    }
  }
  return null
}

type ThreadBranch = {
  parent: BoardPost
  kind: 'question' | 'failed-review' | 'other'
  sourceThreadId: string | null
  askerMember: string | null
  askerHandle: string
  children: BoardPost[]
}

function ciBlockedPost(post: BoardPost) {
  return post.kind === 'inbox' && /^handoff$/i.test(post.type) && isHandoffWithPrefix(post, /^\[ci-blocked\]/i)
}

function interventionPost(post: BoardPost) {
  return post.kind === 'inbox' && (/^(question|ask|escalation)$/i.test(post.type) || ciBlockedPost(post))
}

function isCompatibleQuestionBranch(
  post: BoardPost,
  postThreadId: string | null,
  branch: ThreadBranch
): boolean {
  const targetHandle = post.to.trim().toLowerCase()
  if (isBroadcastHandle(targetHandle)) return false
  if (postThreadId !== null && branch.sourceThreadId !== null && postThreadId !== branch.sourceThreadId) {
    return false
  }
  if (post.recipient !== null && branch.askerMember !== null && post.recipient !== branch.askerMember) {
    return false
  }
  if ((post.recipient === null || branch.askerMember === null) && targetHandle && branch.askerHandle && targetHandle !== branch.askerHandle) {
    return false
  }
  return true
}

function matchReplyQuestionBranch(
  post: BoardPost,
  postThreadId: string | null,
  branches: readonly ThreadBranch[],
  openQuestions: readonly ThreadBranch[]
): ThreadBranch | null {
  if (!/^(reply)$/i.test(post.type)) return null
  const targetHandle = post.to.trim().toLowerCase()
  if (isBroadcastHandle(targetHandle)) return null

  const matchesRecipient = (branch: ThreadBranch): boolean =>
    Boolean(post.recipient && branch.askerMember && post.recipient === branch.askerMember)
  const matchesHandle = (branch: ThreadBranch): boolean =>
    Boolean(targetHandle) && targetHandle === branch.askerHandle
  const canReply = (branch: ThreadBranch) => !ciBlockedPost(branch.parent) && isCompatibleQuestionBranch(post, postThreadId, branch)
  const pickBest = (candidates: readonly ThreadBranch[]): ThreadBranch | null =>
    candidates.find(matchesRecipient) ?? candidates.find(matchesHandle) ?? candidates[0] ?? null

  if (postThreadId !== null) {
    const openInThread = openQuestions.filter(
      (b) => b.sourceThreadId === postThreadId && canReply(b)
    )
    if (openInThread.length > 0) return pickBest(openInThread)

    const repliedInThread = branches.filter(
      (b) => b.kind === 'question' && b.sourceThreadId === postThreadId && canReply(b)
    )
    if (repliedInThread.length > 0) return pickBest(repliedInThread)
  }

  const compatibleOpen = openQuestions.filter(canReply)
  return compatibleOpen.find(matchesRecipient) ?? compatibleOpen.find(matchesHandle) ?? null
}

function resolveGroupInfo(
  post: BoardPost,
  sliceByKey: Map<string, Slice>,
  rosterByKey: Map<string, RosterMember>,
  taskById: Map<string, SwarmTask>,
  sourceThreadId: string | undefined
): { key: string; sliceKey: string | null } {
  const childSliceKey = resolveChildSliceKey(post, sliceByKey, rosterByKey, taskById)
  const key = childSliceKey
    ? `slice:${childSliceKey}`
    : post.taskId
      ? `task:${post.taskId}`
      : post.dispatchId
        ? `dispatch:${post.dispatchId}`
        : sourceThreadId
          ? `thread:${sourceThreadId}`
          : `singleton:${post.id}`
  return { key, sliceKey: childSliceKey }
}

export function buildBoardThreads(
  snapshot: Snapshot,
  posts: readonly BoardPost[],
  roster: readonly RosterMember[]
): BoardThread[] {
  if (!posts.length) return []
  const allSliceByKey = new Map(snapshot.slices.map((s) => [s.key, s]))
  const ownedSliceByKey = new Map(visibleSlices(snapshot).map((s) => [s.key, s]))
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const catalog = deliveryIndex(snapshot)
  const { tasks: taskById, taskList } = catalog
  const { priorTaskIds } = partitionTaskAttemptChains(taskList, roster, snapshot.slices)
  const effectiveTaskKind = new Map(
    taskList.map((t) => [t.id, resolveEffectiveTaskState(t, taskList, roster, snapshot.slices).kind])
  )
  const isCurrentQuestion = (post: BoardPost) => {
    if (post.ciState) {
      const record = post.deliveryId && catalog.byId.get(post.deliveryId)
      if (post.ciState !== 'blocked') return false
      if (!record) return !post.taskId && !!post.sliceKey && ownedSliceByKey.has(post.sliceKey)
      return !currentReception(record) && (!post.head || sameVersion(post.head, record.currentHead))
    }
    const task = post.taskId ? taskById.get(post.taskId) : undefined
    if (!task) return true
    const kind = effectiveTaskKind.get(task.id)
    return !priorTaskIds.has(task.id) && taskOutcome(task) !== 'passed' &&
      kind !== 'superseded' && kind !== 'archived-failed' && kind !== 'cancelled' &&
      (post.questionState !== undefined || !postConflictsWithTaskAttempt(snapshot, post, task))
  }
  const postSourceThreadId = new Map<string, string>()
  for (const thread of snapshot.threads) {
    for (const postId of thread.posts) {
      if (!postSourceThreadId.has(postId)) postSourceThreadId.set(postId, thread.id)
    }
  }

  const visibleIds = new Set(posts.map((p) => p.id))
  const fullPostsById = new Map<string, BoardPost>()
  for (const post of snapshot.board) fullPostsById.set(post.id, post)
  for (const post of posts) fullPostsById.set(post.id, post)

  const groups = new Map<string, { sliceKey: string | null; fullPosts: BoardPost[]; visiblePosts: BoardPost[] }>()
  for (const post of fullPostsById.values()) {
    const { key, sliceKey } = resolveGroupInfo(post, allSliceByKey, rosterByKey, taskById, postSourceThreadId.get(post.id))
    let group = groups.get(key)
    if (!group) {
      group = { sliceKey, fullPosts: [], visiblePosts: [] }
      groups.set(key, group)
    }
    group.fullPosts.push(post)
    if (visibleIds.has(post.id)) group.visiblePosts.push(post)
  }

  const threads: BoardThread[] = []
  for (const [groupKey, group] of groups) {
    if (!group.visiblePosts.length) continue
    const key = groupKey.startsWith('thread:') && group.fullPosts.length === 1
      ? `singleton:${group.fullPosts[0]!.id}`
      : groupKey
    const fullSorted = [...group.fullPosts].sort(
      (a, b) =>
        a.at - b.at ||
        (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id)
    )
    const latestAt = group.visiblePosts.reduce((max, post) => Math.max(max, post.at), -Infinity)
    const latestSequence = group.visiblePosts.reduce((max, post) => Math.max(max, post.sequence ?? -1), -1)
    const sliceLabel = group.sliceKey ? allSliceByKey.get(group.sliceKey)?.label ?? null : null
    const slice = group.sliceKey ? ownedSliceByKey.get(group.sliceKey) ?? null : null
    const visibleNonPriorTaskId = group.visiblePosts.find(
      (p) => p.taskId && !priorTaskIds.has(p.taskId) && effectiveTaskKind.get(p.taskId) !== 'superseded'
    )?.taskId
    const taskId = visibleNonPriorTaskId ?? group.visiblePosts.find((p) => p.taskId)?.taskId ?? fullSorted.find((p) => p.taskId)?.taskId ?? null
    const taskTitle = taskId ? taskById.get(taskId)?.title ?? null : null

    const nodes: BoardThreadNode[] = []
    if (key.startsWith('singleton:')) {
      const single = group.visiblePosts[0]!
      const openQuestionIds = isCurrentQuestion(single) &&
        (single.questionState === 'open' || (single.questionState === undefined && interventionPost(single)))
        ? [single.id]
        : []
      nodes.push({ post: single, depth: 0, parentId: null })
      threads.push({
        key,
        sliceKey: group.sliceKey,
        sliceLabel,
        slice,
        taskId,
        taskTitle,
        hasSyntheticTrunk: false,
        latestAt,
        latestSequence,
        openQuestionIds,
        foldedPriorAttempts: 0,
        nodes
      })
      continue
    }

    const first = fullSorted[0]!
    const isRootInitiator = isMainHandle(first.from) &&
      first.kind === 'inbox' &&
      /^(dispatch|assignment|worker_start|handoff|message)/i.test(first.type)
    const canonicalRoot = isRootInitiator ? first : null
    const canonicalBody = isRootInitiator ? fullSorted.slice(1) : fullSorted

    const branches: ThreadBranch[] = []
    const openQuestions: ThreadBranch[] = []
    let activeFailedReview: ThreadBranch | null = null

    const pushBranch = (post: BoardPost, kind: ThreadBranch['kind']): ThreadBranch => {
      const branch: ThreadBranch = {
        parent: post,
        kind,
        sourceThreadId: postSourceThreadId.get(post.id) ?? null,
        askerMember: post.member,
        askerHandle: post.from.trim().toLowerCase(),
        children: []
      }
      branches.push(branch)
      return branch
    }

    const isWorkerResolutionPost = (post: BoardPost): boolean => {
      if (post.kind !== 'inbox') return false
      if (/^worker_done$/i.test(post.type)) {
        return !/^(fail|failed|blocked|rejected)$/i.test(post.outcome?.trim() ?? '')
      }
      if (/^handoff$/i.test(post.type)) {
        return !isHandoffWithPrefix(post, /^\[ci-blocked\]/i)
      }
      return false
    }

    const closeSameWorkerQuestions = (post: BoardPost) => {
      if (!isWorkerResolutionPost(post)) return
      const fromLower = post.from.trim().toLowerCase()
      for (let idx = openQuestions.length - 1; idx >= 0; idx -= 1) {
        const q = openQuestions[idx]!
        if (post.taskId && q.parent.taskId && post.taskId !== q.parent.taskId) continue
        if (post.dispatchId && q.parent.dispatchId && post.dispatchId !== q.parent.dispatchId) continue
        if (/^handoff$/i.test(post.type) && /^(question|ask)$/i.test(q.parent.type)) continue
        const sameWorker = post.member
          ? q.askerMember === post.member
          : !q.askerMember && q.askerHandle === fromLower
        if (sameWorker) openQuestions.splice(idx, 1)
      }
    }

    for (const post of canonicalBody) {
      if (post.kind === 'review') {
        const desc = describeBoardReviewPost(snapshot, post)
        const failedOrVoid = Boolean(
          desc?.countsForBreaker ||
          desc?.isVoid ||
          post.outcome?.trim().toUpperCase() === 'FAIL'
        )
        const branch = pushBranch(post, failedOrVoid ? 'failed-review' : 'other')
        activeFailedReview = failedOrVoid ? branch : null
      } else if (post.kind === 'unlock') {
        if (activeFailedReview) activeFailedReview.children.push(post)
        else pushBranch(post, 'other')
      } else if (interventionPost(post)) {
        const branch = pushBranch(post, 'question')
        openQuestions.push(branch)
      } else if (isMainHandle(post.from) || /^reply$/i.test(post.type)) {
        const matchedQuestion = matchReplyQuestionBranch(
          post,
          postSourceThreadId.get(post.id) ?? null,
          branches,
          openQuestions
        )
        if (matchedQuestion) {
          matchedQuestion.children.push(post)
          const idx = openQuestions.indexOf(matchedQuestion)
          if (idx >= 0) openQuestions.splice(idx, 1)
        } else {
          if (isMainHandle(post.from) && /^(dispatch|assignment|worker_start)/i.test(post.type)) {
            for (let idx = openQuestions.length - 1; idx >= 0; idx -= 1) {
              const q = openQuestions[idx]!
              const differentAttempt = (post.taskId && q.parent.taskId && post.taskId !== q.parent.taskId) ||
                (post.dispatchId && q.parent.dispatchId && post.dispatchId !== q.parent.dispatchId)
              const qSuperseded = !q.parent.taskId || effectiveTaskKind.get(q.parent.taskId) === 'superseded'
              if (differentAttempt && qSuperseded && /^escalation$/i.test(q.parent.type)) {
                openQuestions.splice(idx, 1)
              }
            }
          }
          if (activeFailedReview) activeFailedReview.children.push(post)
          else pushBranch(post, 'other')
        }
      } else if (activeFailedReview) {
        activeFailedReview.children.push(post)
        closeSameWorkerQuestions(post)
      } else {
        pushBranch(post, 'other')
        closeSameWorkerQuestions(post)
      }
    }

    const inferredOpenIds = openQuestions.flatMap(({ parent }) => {
      if (parent.ciState || parent.questionState !== undefined || !isCurrentQuestion(parent)) return []
      if (/^escalation$/i.test(parent.type) && fullSorted.some((post) =>
        isSuccessfulWorkReport(post) && post.at > parent.at &&
        (parent.taskId ? post.taskId === parent.taskId :
          parent.dispatchId ? post.dispatchId === parent.dispatchId : parent.member !== null && post.member === parent.member)
      )) return []
      return [parent.id]
    })
    const openQuestionIds = [...inferredOpenIds,
      ...fullSorted.filter((post) => (post.questionState === 'open' || post.ciState === 'blocked') && isCurrentQuestion(post)).map((post) => post.id)]

    const isSupersededPost = (post: BoardPost): boolean =>
      Boolean(post.taskId && (priorTaskIds.has(post.taskId) || effectiveTaskKind.get(post.taskId) === 'superseded'))

    let promotedBranch: ThreadBranch | null = null
    const hasVisibleRoot = Boolean(canonicalRoot && visibleIds.has(canonicalRoot.id))
    if (!hasVisibleRoot) {
      const firstVisibleBranch = branches.find(
        (b) => visibleIds.has(b.parent.id) || b.children.some((c) => visibleIds.has(c.id))
      )
      if (
        firstVisibleBranch &&
        visibleIds.has(firstVisibleBranch.parent.id) &&
        firstVisibleBranch.children.length === 0 &&
        isMainHandle(firstVisibleBranch.parent.from) &&
        firstVisibleBranch.parent.kind === 'inbox' &&
        /^(dispatch|assignment|worker_start)/i.test(firstVisibleBranch.parent.type)
      ) {
        const earlierPosts = fullSorted.slice(0, fullSorted.indexOf(firstVisibleBranch.parent))
        if (earlierPosts.length > 0 && earlierPosts.every((p) => !visibleIds.has(p.id) && isSupersededPost(p))) {
          promotedBranch = firstVisibleBranch
        }
      }
    }

    const hasSyntheticTrunk = !hasVisibleRoot && !promotedBranch
    const visibleRootId = hasVisibleRoot && canonicalRoot
      ? canonicalRoot.id
      : promotedBranch
        ? promotedBranch.parent.id
        : canonicalRoot?.id ?? null

    if (hasVisibleRoot && canonicalRoot) {
      nodes.push({ post: canonicalRoot, depth: 0, parentId: null })
    } else if (promotedBranch) {
      nodes.push({ post: promotedBranch.parent, depth: 0, parentId: null })
    }

    for (const branch of branches) {
      if (branch === promotedBranch) continue
      const parentVisible = visibleIds.has(branch.parent.id)
      const visibleChildren = branch.children.filter((child) => visibleIds.has(child.id))
      if (parentVisible) {
        nodes.push({ post: branch.parent, depth: 1, parentId: visibleRootId })
        for (const child of visibleChildren) {
          nodes.push({ post: child, depth: 2, parentId: branch.parent.id })
        }
      } else {
        for (const child of visibleChildren) {
          nodes.push({ post: child, depth: 1, parentId: branch.parent.id })
        }
      }
    }

    threads.push({
      key,
      sliceKey: group.sliceKey,
      sliceLabel,
      slice,
      taskId,
      taskTitle,
      hasSyntheticTrunk,
      latestAt,
      latestSequence,
      openQuestionIds,
      foldedPriorAttempts: 0,
      nodes
    })
  }

  threads.sort(
    (a, b) =>
      b.latestAt - a.latestAt ||
      b.latestSequence - a.latestSequence ||
      a.key.localeCompare(b.key)
  )
  return threads
}

export type OpenIntervention = {
  post: BoardPost
  task: SwarmTask | null
  slice: Slice | null
  label: string
  detail: string
  tone: 'danger' | 'warn'
}

const interventionsBySnapshot = new WeakMap<Snapshot, OpenIntervention[]>()

export function openInterventions(snapshot: Snapshot): readonly OpenIntervention[] {
  const cached = interventionsBySnapshot.get(snapshot)
  if (cached) return cached
  if (!snapshot.board.some(interventionPost)) return []
  const retired = snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)
  const roster = normalizedRoster(snapshot)
  const { tasks, byTask } = deliveryIndex(snapshot)
  const members = new Map(roster.map((member) => [member.key, member]))
  const posts = new Map(snapshot.board.map((post) => [post.id, post]))
  const ownedSlices = new Map(visibleSlices(snapshot).map((slice) => [slice.key, slice]))
  const interventions = buildBoardThreads(snapshot, snapshot.board, roster).flatMap((thread) => {
    return thread.openQuestionIds.flatMap((id) => {
      const post = posts.get(id)!
      const task = post.taskId ? tasks.get(post.taskId) ?? null : null
      const record = task && byTask.get(task.id)
      if (record && currentReception(record)) return []
      if (retired && post.ciState !== 'blocked') return []
      const owner = record ? tasks.get(record.taskId) : task
      const sliceKey = owner?.detail ? owner.detail.sliceKey : thread.sliceKey
      const slice = sliceKey ? ownedSlices.get(sliceKey) ?? null : null
      if (sliceKey && !slice && snapshot.slices.some((other) => other.key === sliceKey)) return []
      const sender = post.member ? members.get(post.member) : null
      if (!task && sender?.retired && post.questionState !== 'open') return []
      const ciBlocked = ciBlockedPost(post)
      if (ciBlocked && (slice?.ci?.status === 'ready' || (slice && isCurrentDeliveryMerged(slice, snapshot)))) return []
      const blockedTask = task && taskStateBadge(task).kind === 'blocked' ? task : null
      const blocked = ciBlocked || /^escalation$/i.test(post.type) || blockedTask !== null
      return [{ post, task, slice, label: ciBlocked ? 'CI 受阻' : blocked ? '受阻' : '待回复',
        detail: blockedTask && /^(question|ask)$/i.test(post.type) ? `派工受阻：${blockedTask.title}` : post.body || post.subject,
        tone: blocked ? 'danger' as const : 'warn' as const }]
    })
  }).sort((a, b) => Number(b.tone === 'danger') - Number(a.tone === 'danger') ||
    b.post.at - a.post.at || (b.post.sequence ?? -1) - (a.post.sequence ?? -1))
  interventionsBySnapshot.set(snapshot, interventions)
  return interventions
}

export type DispatchBadge = {
  label: string
  palette: BadgePalette
  tone: SemanticTone
  source: 'authoritative' | 'execution'
}

export type DispatchPriorAttempt = {
  task: SwarmTask
  attemptNumber: number
  badge: TaskStateBadge
  palette: BadgePalette
  reasonLabel: string
}

export type DispatchGroup = {
  key: string
  sliceKey: string | null
  sliceLabel: string | null
  ownedSlice: Slice | null
  governed: boolean
  latest: SwarmTask
  latestAttemptNumber: number
  totalAttempts: number
  tasks: SwarmTask[]
  taskIds: string[]
  priorAttempts: DispatchPriorAttempt[]
  executionBadge: DispatchBadge
  authoritativeBadge: DispatchBadge | null
  badge: DispatchBadge
  running: boolean
  closed: boolean
  pendingVerify: boolean
  needsAttention: boolean
  worktreeRemoved: boolean
}

const PALETTE_PRIORITY: Record<BadgePalette, number> = {
  circuit: 6,
  danger: 5,
  warn: 4,
  active: 3,
  pass: 2,
  submitted: 1,
  neutral: 0
}

export function selectPrimaryProofSlot<T extends { id: string; palette: BadgePalette }>(
  slots: readonly T[]
): string | null {
  let winnerId: string | null = null
  let winnerPriority = PALETTE_PRIORITY.submitted
  for (const slot of slots) {
    const p = PALETTE_PRIORITY[slot.palette]
    if (p > winnerPriority) {
      winnerPriority = p
      winnerId = slot.id
    }
  }
  return winnerId
}

function resolveAuthoritativeTrack(
  snapshot: Snapshot,
  ownedSlice: Slice | null,
  worktreeRemoved: boolean,
  latestKind: TaskStateKind
): (DispatchBadge & { stage?: 'review' | 'verification' }) | null {
  if (ownedSlice) {
    if (ownedSlice.explore) {
      return { label: EXPLORE_LABEL, palette: latestKind === 'reported' ? 'submitted' : 'neutral',
        tone: 'neutral', source: 'authoritative' }
    }
    const blocker = sliceBlockingKind(ownedSlice, snapshot)
    if (blocker === 'circuit') {
      return { label: circuitBadgeText(ownedSlice), palette: 'circuit', tone: 'danger', source: 'authoritative' }
    }
    const judgment = resolveSliceReviewJudgment(ownedSlice, snapshot)
    if (blocker === 'review-fail') {
      const label = judgment.processViolation || judgment.kind === 'invalid-receipt' || judgment.kind === 'invalid-report'
        ? judgment.label
        : judgment.round !== null ? `终审打回 R${judgment.round}` : '终审打回'
      return { label, palette: 'danger', tone: 'danger', source: 'authoritative' }
    }
    if (blocker === 'verify-fail') {
      return { label: verifyBadgeLabel(ownedSlice, snapshot), palette: 'danger', tone: 'danger', source: 'authoritative' }
    }
    if (isDirtyWorktreeInProgress(ownedSlice, snapshot)) {
      const live = hasSliceLiveRunEvidence(snapshot, ownedSlice)
      return { label: verifyBadgeLabel(ownedSlice, snapshot), palette: live ? 'active' : 'neutral', tone: live ? 'active' : 'neutral', source: 'authoritative' }
    }
    if (ownedSlice.ci?.status === 'unconfirmed') {
      return { label: CI_UNCONFIRMED_LABEL, palette: 'warn', tone: 'warn', source: 'authoritative' }
    }
    const merged = isCurrentDeliveryMerged(ownedSlice, snapshot)
    const live = hasSliceLiveRunEvidence(snapshot, ownedSlice)
    if (!merged && !live && (ownedSlice.verify === 'stale' || judgment.kind === 'stale')) {
      return { label: sliceStatus(ownedSlice, snapshot).label, palette: 'warn', tone: 'warn', source: 'authoritative' }
    }
    if ((!live && ownedSlice.reviewRestartRequired) || ownedSlice.mergeRestriction) {
      return { label: ownedSlice.reviewRestartRequired ? judgment.label : MERGE_RESTRICTION_LABEL,
        palette: 'warn', tone: 'warn', source: 'authoritative' }
    }
    if (!live && (judgment.kind === 'settled-void' || judgment.kind === 'unverified-pass')) {
      return { label: '待复核', palette: 'warn', tone: 'warn', source: 'authoritative' }
    }
    if (judgment.kind === 'in-progress' || judgment.kind === 'awaiting-review-evidence') {
      const status = judgment.kind === 'in-progress' ? '独立审查中' : judgment.badgeLabel
      const label = judgment.round !== null ? `${status} R${judgment.round}` : status
      return { label, palette: judgment.tone, tone: judgment.tone, source: 'authoritative', stage: 'review' }
    }
    if (isRunningVerification(ownedSlice)) {
      return { label: verifyBadgeLabel(ownedSlice, snapshot), palette: 'active', tone: 'active', source: 'authoritative', stage: 'verification' }
    }
    if (hasBlockingDeliveryGap(ownedSlice)) {
      return { label: '交付条件未齐', palette: 'warn', tone: 'warn', source: 'authoritative' }
    }
    if (snapshot.alerts.some((alert) => alert.slice === ownedSlice.key &&
        (alert.kind === 'gate1' || (alert.kind === 'gate2' && !merged)))) {
      return { label: merged ? '待 Gate 1' : formatSliceStageSummary(ownedSlice, snapshot),
        palette: 'warn', tone: 'warn', source: 'authoritative' }
    }
    if (merged) {
      if (latestKind !== 'reported') return null
      return { label: PR_MERGED_LABEL, palette: 'pass', tone: 'pass', source: 'authoritative' }
    }
    if (ownedSlice.ci?.status === 'waiting') {
      return { label: CI_WAITING_LABEL, palette: 'active', tone: 'active', source: 'authoritative' }
    }
    if (isSliceVerifiedPass(ownedSlice)) {
      return { label: '✓ 已验审', palette: 'pass', tone: 'pass', source: 'authoritative' }
    }
    return null
  }
  if (worktreeRemoved && latestKind === 'reported') {
    return { label: '✓ 已收尾', palette: 'neutral', tone: 'neutral', source: 'authoritative' }
  }
  return null
}

function buildPriorAttemptRecord(task: SwarmTask, attemptNumber: number): DispatchPriorAttempt {
  const raw = taskStateBadge(task)
  if (raw.kind === 'blocked') {
    return {
      task,
      attemptNumber,
      badge: { label: '前序失败', tone: 'neutral', kind: 'superseded' },
      palette: 'neutral',
      reasonLabel: '前序失败'
    }
  }
  if (raw.kind === 'reported') {
    return {
      task,
      attemptNumber,
      badge: { label: '◎ 执行者已回报', tone: 'neutral', kind: 'reported' },
      palette: 'submitted',
      reasonLabel: '执行者已回报'
    }
  }
  if (raw.kind === 'cancelled') {
    return {
      task,
      attemptNumber,
      badge: { label: '已放弃', tone: 'neutral', kind: 'cancelled' },
      palette: 'neutral',
      reasonLabel: '已放弃'
    }
  }
  return {
    task,
    attemptNumber,
    badge: { label: raw.label, tone: 'neutral', kind: raw.kind },
    palette: 'neutral',
    reasonLabel: raw.label
  }
}

export function buildDispatchGroups(snapshot: Snapshot): DispatchGroup[] {
  const tasks = snapshot.tasks
  if (!tasks.length) return []
  const roster = normalizedRoster(snapshot)
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const allSliceByKey = new Map(snapshot.slices.map((s) => [s.key, s]))
  const ownedSliceByKey = new Map(visibleSlices(snapshot).map((s) => [s.key, s]))

  const interventions = openInterventions(snapshot)

  const { chains: rawGroups } = partitionTaskAttemptChains(tasks, roster, snapshot.slices)

  return rawGroups.map((raw) => {
    const latest = raw.tasks.at(-1)!
    const priorAttempts: DispatchPriorAttempt[] = []
    for (let i = 0; i < raw.tasks.length - 1; i += 1) {
      const attempt = raw.tasks[i]!
      if (taskOutcome(attempt) !== 'active') {
        priorAttempts.push(buildPriorAttemptRecord(attempt, i + 1))
      }
    }

    const sliceKey = raw.sliceKey
    const latestMembers = currentTaskMemberKeys(latest)
    const inventorySlice = sliceKey ? ownedSliceByKey.get(sliceKey) ?? null : null
    const ownedSlice = latest.detail?.attempt && latest.detail.sliceKey !== sliceKey ? null : inventorySlice
    const sliceLabel = sliceKey
      ? ownedSlice?.label ?? allSliceByKey.get(sliceKey)?.label ??
        latestMembers.map((id) => rosterByKey.get(id)).find((m) => m && m.role !== 'main')?.label ?? null
      : null
    const governed = Boolean(inventorySlice && !inventorySlice.explore &&
      (inventorySlice.tier !== null || inventorySlice.verify !== 'unknown'))
    const worktreeRemoved = Boolean(sliceKey !== null && snapshot.slices.every((s) => s.key !== sliceKey))

    const latestRaw = taskStateBadge(latest)
    const latestEffective = resolveEffectiveTaskState(latest, tasks, roster, snapshot.slices)
    const intervention = interventions.find(({ post, slice }) => post.taskId === latest.id ||
      (post.taskId === null && (post.member !== null ? latestMembers.includes(post.member) : slice?.key === sliceKey)))
    const running = latestEffective.kind === 'active' && taskIsRunning(snapshot, latest, rosterByKey)
    let executionBadge: DispatchBadge
    if (intervention && !['reported', 'cancelled', 'archived-failed'].includes(latestEffective.kind)) {
      executionBadge = { label: intervention.label, palette: intervention.tone, tone: intervention.tone, source: 'execution' }
    } else if (running) {
      executionBadge = { label: '执行中', palette: 'active', tone: 'active', source: 'execution' }
    } else if (latestEffective.kind === 'waiting' || latestEffective.kind === 'active') {
      executionBadge = { label: '等待中', palette: 'neutral', tone: 'neutral', source: 'execution' }
    } else if (latestEffective.kind === 'blocked') {
      executionBadge = { label: '受阻', palette: 'danger', tone: 'danger', source: 'execution' }
    } else if (latestEffective.kind === 'reported') {
      executionBadge = { label: '◎ 执行者已回报', palette: 'submitted', tone: 'neutral', source: 'execution' }
    } else if (latestEffective.kind === 'pending') {
      executionBadge = { label: '待开始', palette: 'neutral', tone: 'neutral', source: 'execution' }
    } else if (latestEffective.kind === 'cancelled') {
      executionBadge = { label: '已放弃', palette: 'neutral', tone: 'neutral', source: 'execution' }
    } else if (latestEffective.kind === 'archived-failed') {
      executionBadge = { label: '已归档·未完成', palette: 'neutral', tone: 'neutral', source: 'execution' }
    } else {
      executionBadge = { label: latestRaw.label, palette: 'neutral', tone: 'neutral', source: 'execution' }
    }

    const authoritativeBadge = resolveAuthoritativeTrack(snapshot, ownedSlice, worktreeRemoved, latestEffective.kind)
    let badge: DispatchBadge
    if (!authoritativeBadge) {
      badge = executionBadge
    } else if (worktreeRemoved && authoritativeBadge.label === '✓ 已收尾') {
      badge = authoritativeBadge
    } else if ((!intervention && authoritativeBadge.stage) ||
        PALETTE_PRIORITY[authoritativeBadge.palette] > PALETTE_PRIORITY[executionBadge.palette] ||
        (!intervention && PALETTE_PRIORITY[authoritativeBadge.palette] === PALETTE_PRIORITY[executionBadge.palette])) {
      badge = authoritativeBadge
    } else {
      badge = executionBadge
    }

    const isInFlightExecution =
      latestEffective.kind === 'active' ||
      latestEffective.kind === 'waiting' ||
      latestEffective.kind === 'pending'
    const needsAttention = badge.palette === 'circuit' || badge.palette === 'danger' || badge.palette === 'warn'
    const closed = latestEffective.kind === 'cancelled' || !needsAttention && Boolean(
      (!isInFlightExecution &&
        authoritativeBadge &&
        (authoritativeBadge.palette === 'pass' || authoritativeBadge.label === '✓ 已收尾')) ||
      (!governed && executionBadge.palette === 'submitted')
    )
    const pendingVerify = !closed && !needsAttention && governed && executionBadge.palette === 'submitted'

    return {
      key: raw.key,
      sliceKey,
      sliceLabel,
      ownedSlice,
      governed,
      latest,
      latestAttemptNumber: raw.tasks.length,
      totalAttempts: raw.tasks.length,
      tasks: raw.tasks,
      taskIds: raw.tasks.map((t) => t.id),
      priorAttempts,
      executionBadge,
      authoritativeBadge,
      badge,
      running,
      closed,
      pendingVerify,
      needsAttention,
      worktreeRemoved
    }
  })
}

export function formatDispatchHeaderCounter(groups: readonly DispatchGroup[]): string {
  if (!groups.length) return '暂无派工'
  const closedCount = groups.filter((g) => g.closed).length
  const pendingVerifyCount = groups.filter((g) => g.pendingVerify).length
  const attentionCount = groups.filter((g) => g.needsAttention).length
  const priorTotal = groups.reduce((sum, g) => sum + g.priorAttempts.length, 0)
  const parts = [`${closedCount} / ${groups.length} 完成`]
  if (pendingVerifyCount > 0) parts.push(`${pendingVerifyCount} 待验审`)
  if (attentionCount > 0) parts.push(`${attentionCount} 需处理`)
  if (priorTotal > 0) parts.push(`含 ${priorTotal} 次接替`)
  return parts.join(' · ')
}

export {
  BLOCKED_THREAD_NODE_CAP,
  HEALTHY_THREAD_NODE_CAP,
  KEY_THREAD_LIMIT,
  buildKeyHandoffPlan,
  pickKeyHandoffs
} from './key-handoffs.ts'
export type { KeyHandoffPlan } from './key-handoffs.ts'

const EXPLORE_LABEL = '探索模式 · 不参与正式交付'
const PR_MERGED_LABEL = '已合并'
const MERGE_RESTRICTION_LABEL = '暂不能合并'
const RESTART_REVIEW_GUIDANCE = '原终审轮次已失效，请按当前授权重新发起独立终审。'

export function isCiBoundToHead(slice: Slice, snapshot?: Snapshot): boolean {
  // Only at is scoped to HEAD. For a merge it records when Kit checked the PR.
  const at = slice.ci?.at
  return !!slice.head && at != null && !snapshot?.timeline.some((event) =>
    event.slice === slice.key && event.kind === 'commit' && event.at !== null && event.at > at)
}

export function isCurrentDeliveryMerged(slice: Slice, snapshot?: Snapshot): boolean {
  const index = snapshot?.deliveryCatalog && deliveryIndex(snapshot)
  const record = index?.bySlice.get(slice.key)
  slice = index?.slices.get(slice.key) ?? slice
  if (currentReception(record) && !hasUncommittedProductChanges(slice) && !isSliceCircuitOpen(slice)) return true
  return slice.ci?.merged === true && isCiBoundToHead(slice, snapshot) &&
    !hasUncommittedProductChanges(slice) && !isSliceCircuitOpen(slice) && !slice.reviewRestartRequired &&
    !hasBlockingDeliveryGap(slice) &&
    ![slice.verify, slice.crossReview].some((status) => status === 'fail' || status === 'invalid' || status === 'pending')
}

export function mergeDecisionApplies(slice: Slice): boolean {
  return !slice.explore && (slice.ci?.status === 'ready' || slice.stage === 5)
}

export function isCurrentCiReady(slice: Slice, snapshot?: Snapshot): boolean {
  if (slice.ci) return slice.ci.status === 'ready' && isCiBoundToHead(slice, snapshot)
  return !!slice.head && !!snapshot?.timeline.some((event) =>
    event.slice === slice.key && event.kind === 'ci-ready' && event.head === slice.head && event.at !== null &&
    !snapshot.timeline.some((later) => later.slice === slice.key && later.kind === 'commit' &&
      later.at !== null && later.at > event.at!))
}

export function acceptanceGaps(slice: Slice, snapshot?: Snapshot): string[] {
  const gaps = localAcceptanceGaps(slice)
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  if (slice.crossReview === 'pass' && judgment.kind !== 'pass' && !gaps.includes('待独立审查')) gaps.push('待独立审查')
  if ((slice.ci || slice.pr != null) && !isCurrentCiReady(slice, snapshot)) {
    gaps.push(slice.ci?.status === 'waiting' ? CI_WAITING_LABEL : CI_UNCONFIRMED_LABEL)
  }
  return gaps
}

export function canConfirmMerge(slice: Slice, snapshot?: Snapshot): boolean {
  const current = snapshot?.deliveryCatalog ? deliveryIndex(snapshot).slices.get(slice.key) ?? slice : slice
  return mergeDecisionApplies(current) && !isCurrentDeliveryMerged(current, snapshot) &&
    isSliceVerifiedPass(current) && !acceptanceGaps(current, snapshot).length
}

export function acceptanceDetail(slice: Slice, snapshot?: Snapshot): string {
  const gaps = acceptanceGaps(slice, snapshot)
  if (gaps.length === 1 && gaps[0] === '待独立审查') return '待独立审查'
  return gaps.length ? `还缺${gaps.join('、')}。` : '请核对本版的交付记录。'
}

export function historicalPrMerge(slice: Slice, snapshot?: Snapshot): string | null {
  if (!slice.ci?.merged || isCurrentDeliveryMerged(slice, snapshot)) return null
  if (!isCiBoundToHead(slice, snapshot)) return '合并范围待确认。之前的 PR 已合并，还需核对是否包含本版。'
  return hasUncommittedProductChanges(slice)
    ? 'PR 已合并，工作树仍有未提交改动。'
    : 'PR 已合并，当前交付仍有事项待处理。'
}

export function nextStepSuggestion(slice: Slice, snapshot?: Snapshot): string {
  if (isCurrentDeliveryMerged(slice, snapshot)) return 'PR 已合并，保留本次验证与终审记录供回溯。'
  const mail = snapshot && openInterventions(snapshot).find((item) => item.slice?.key === slice.key)
  if (mail && sliceStatus(slice, snapshot).tone !== 'blocked') return mail.detail
  if (slice.explore) return `${EXPLORE_LABEL}。请记录探索结果与验证发现。`
  if (slice.ci?.status === 'unconfirmed') return `${CI_UNCONFIRMED_LABEL}。请核对当前仓库、PR 与提交的监听回执。`
  if (slice.mergeRestriction) return `CI 检查已通过，但合并前置条件受限（${slice.mergeRestriction}）。请复核 PR 的合并条件。`
  if (isReadOnlyMainSlice(slice)) {
    return '主工作树 main 仅用于只读协调与派发，不在 main 上直接提交或验审。'
  }
  const circuit = isSliceCircuitOpen(slice)
  if (circuit) {
    const reason = earlyCircuitReason(slice)
    const next = slice.unlockable
      ? '先核对未通过原因与方案方向。确认必要后可申请解除熔断并重新发起终审。'
      : '请在主工作区核对原因与解锁额度后再决定是否重置。'
    return `${reason ?? '连续失败已熔断'}。${next}`
  }
  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  if (judgment.kind === 'invalid-receipt') {
    return slice.verify === 'fail' || slice.verify === 'invalid'
      ? `${verificationStatus(slice, snapshot).detail}核对后重新送审。`
      : judgment.detail
  }
  if (judgment.kind === 'invalid-report') {
    return '当前终审报告缺少有效结论，请核对报告并基于当前 HEAD 重新发起独立终审。'
  }
  if (judgment.processViolation) return judgment.detail
  if (judgment.kind === 'unsettled-fail') {
    return '先核验入账或根据终审意见修复代码并提交新 HEAD，重新运行验证后再发起独立终审。'
  }
  if (judgment.kind === 'settled-fail') {
    return `${slice.blockingFindings[0] ?? '审查未通过，需核对退回原因。'} 处理后重新检查和送审。`
  }
  if (isDirtyWorktreeInProgress(slice, snapshot)) {
    return slice.reviewRestartRequired
      ? '工作树有未提交改动，提交后需重新验证并发起独立终审。'
      : '工作树有未提交改动，提交后需重新运行本地验证。'
  }
  if (slice.verify === 'fail' || slice.verify === 'invalid') {
    return verificationStatus(slice, snapshot).detail
  }
  if (judgment.kind === 'settled-void') {
    const detail = slice.lastRound?.verdict === 'MISSING_EXPLICIT_INDEPENDENT_VERIFICATION'
      ? '终审报告缺少显式独立验证声明，本轮作废（不计入熔断）' : '当前终审轮次已作废（不计入熔断）'
    return `${detail}，请核对作废原因并基于当前 HEAD 重新发起独立终审。`
  }
  if (slice.baselineStatus === 'base_behind') return '更新到目标基线后重新验证并发起独立终审。'
  if (slice.baselineStatus === 'baseline_stale') return '目标基线已变化，请重新运行验证和独立终审。'
  if (slice.verify === 'stale') return '请在当前 HEAD 重新运行本地验证更新验单。'
  if (slice.verify === 'pending') return verificationStatus(slice, snapshot).detail
  if (judgment.label === '可重新送审') return judgment.detail
  if (slice.reviewRestartRequired) return RESTART_REVIEW_GUIDANCE
  if (judgment.kind === 'unverified-pass') {
    if (slice.reviewTargetStatus === 'pending') return '请核对目标基线与终审回执。'
    return '运行终审核验命令签发当前 HEAD 的独立终审回执。'
  }
  if (judgment.kind === 'stale') {
    return slice.verify === 'pass'
      ? '当前 HEAD 本地验证已通过，请基于当前 HEAD 重新发起独立终审。'
      : '当前 HEAD 晚于终审回执，请重新验证并再次发起独立终审。'
  }
  if (judgment.kind === 'in-progress') {
    return '收到报告后核验本轮终审结论。'
  }
  if (judgment.kind === 'awaiting-review-evidence') return judgment.detail
  if (slice.tier === 'L3' && slice.stage === 0) {
    return '与负责人对齐 L3 三行边界并完成 Gate 1 确认后再开始实现。'
  }
  if (hasBlockingDeliveryGap(slice)) {
    return '请补齐交付缺口后复核放行条件。'
  }
  if (slice.ci?.status === 'waiting') return isCiBoundToHead(slice, snapshot)
    ? '等待当前提交的 CI 检查完成。'
    : '请核对 PR 监听回执是否对应当前提交。'
  if (slice.ci?.merged) return '请核对当前提交关联的 PR 与交付证据。'
  if (mergeDecisionApplies(slice)) {
    return canConfirmMerge(slice, snapshot)
      ? '本版检查、审查和交付条件均已满足。请在原会话确认是否合并。'
      : acceptanceDetail(slice, snapshot)
  }
  if (slice.ci?.status === 'closed') return '关联的 PR 已关闭或合并。'
  if (slice.stage === 4) return slice.baselineStatus === 'remote_unverified'
    ? 'PR 已关联。远端基线待联网核验，请复核当前提交的 CI 和评审状态。'
    : 'PR 已关联，请复核当前提交的 CI 和评审状态。'
  if (isSliceVerifiedPass(slice)) {
    return slice.baselineStatus === 'remote_unverified'
      ? '当前 HEAD 验审均已通过。远端基线待联网核验，确认后可推送并创建 PR 或等待 CI 就绪。'
      : '当前 HEAD 验审均已通过，请按交付目标复核后续步骤。'
  }
  if (slice.verify === 'pass' && judgment.kind === 'not-started') return judgment.detail
  if (slice.verify === 'unknown') return verificationStatus(slice, snapshot).detail
  return '继续当前阶段推进，提交后依次完成本地验证与独立终审。'
}

export function headerStatus(snapshot: Snapshot): { text: string; tone: SemanticTone } {
  if (snapshot.availability === 'loading') return { text: '载入中', tone: 'neutral' }
  if (snapshot.availability === 'unavailable') return { text: '来源不可用', tone: 'warn' }
  if (snapshot.availability === 'non-pstack') return { text: '非工作流项目', tone: 'neutral' }
  if (snapshot.availability === 'no-project') return { text: '空闲', tone: 'neutral' }

  const situation = pickPrimarySituation(snapshot)
  switch (situation.kind) {
    case 'circuit':
      return { text: RETRY_PAUSED_LABEL, tone: 'danger' }
    case 'review-fail':
    case 'verify-fail':
      return { text: situation.slice ? sliceStatus(situation.slice, snapshot).label : '受阻', tone: 'danger' }
    case 'blocked':
      return { text: '受阻', tone: 'danger' }
    case 'gate2':
      return { text: MERGE_READY_LABEL, tone: 'warn' }
    case 'stale-head':
    case 'delivery-gap':
      return { text: situation.slice ? sliceStatus(situation.slice, snapshot).label : '待处理', tone: 'warn' }
    case 'gate1':
      return { text: '待确认', tone: 'warn' }
    case 'question':
      return { text: '待回复', tone: 'warn' }
    case 'waiting':
      return { text: situation.slice?.ci?.status === 'waiting' ? CI_WAITING_LABEL : '等待中', tone: 'neutral' }
    case 'ci-unconfirmed':
      return { text: CI_UNCONFIRMED_LABEL, tone: 'warn' }
    case 'merge-restricted':
      return { text: MERGE_RESTRICTION_LABEL, tone: 'warn' }
    case 'active':
      return { text: '进行中', tone: 'active' }
    case 'retired':
      return { text: '已结束', tone: 'neutral' }
    case 'idle':
      return { text: '空闲', tone: 'neutral' }
  }
}

export function postReference(post: Pick<BoardPost, 'sequence' | 'round' | 'kind'>): string | null {
  if (post.kind === 'inbox' && post.sequence !== null) return `#${post.sequence}`
  if (post.kind === 'unlock') return '熔断解锁'
  if (post.round !== null) return `终审 R${post.round}`
  if (post.sequence !== null) return `#${post.sequence}`
  return null
}

export function postMatchesMemberFilter(post: BoardPost, filter: BoardMemberFilter): boolean {
  if (post.member === filter.key || post.recipient === filter.key) return true
  if (filter.isMain) {
    const isMainFrom = !post.member && (post.from === '@main' || post.from === '@coordinator')
    const isMainTo = !post.recipient && (post.to === '@main' || post.to === '@coordinator')
    return isMainFrom || isMainTo
  }
  return false
}

export function sliceName(snapshot: Snapshot, key: string): string {
  return snapshot.slices.find((s) => s.key === key)?.label ?? '工作树'
}

const RAW_HANDLE_LABELS: Record<string, string> = {
  main: '主管',
  coordinator: '主管',
  implementer: '执行方',
  reviewer: '终审方',
  'watch-pr': 'PR 监听',
  member: '成员',
  project: '全部成员',
  all: '全部成员',
  broadcast: '全部成员'
}

export function formatHandleLabel(raw: string, memberKey: string | null, roster: RosterMember[]): string {
  if (memberKey) {
    const match = roster.find((m) => m.key === memberKey)
    if (match) return displayHandle(match)
  }
  const clean = raw.replace(/^@+/, '').trim()
  const mapped = RAW_HANDLE_LABELS[clean.toLowerCase()]
  if (mapped) return mapped
  return clean || '成员'
}

export function renderSourceNotice(snapshot: Snapshot, compact = false): HTMLElement | null {
  if (
    snapshot.availability === 'loading' ||
    snapshot.availability === 'non-pstack' ||
    snapshot.availability === 'no-project'
  ) {
    return null
  }
  const incomplete = snapshot.availability === 'unavailable' ||
    snapshot.orchestration !== 'available' ||
    snapshot.metrics !== 'available' ||
    !snapshot.runCoverage && (snapshot.inboxScope.truncated || snapshot.inboxScope.postsLimited) ||
    snapshot.inboxScope.failedRuns ||
    snapshot.inboxScope.limitedRuns ||
    snapshot.taskScope?.readFailures ||
    snapshot.workerDetailFailures ||
    snapshot.inventoryTruncated
  if (!incomplete) return null

  const details = [
    snapshot.inventoryTruncated ? '工作树清单不完整' : null,
    snapshot.orchestration !== 'available' ? `编排${SOURCE_LABELS[snapshot.orchestration]}` : null,
    snapshot.metricsReason === 'size-limit'
      ? '指标超出上限'
      : snapshot.metricsReason === 'malformed'
        ? '指标含无效行'
        : snapshot.metrics !== 'available'
          ? `指标${SOURCE_LABELS[snapshot.metrics]}`
          : null,
    snapshot.taskScope?.readFailures ? `${snapshot.taskScope.readFailures} 次运行任务读取不全` : null,
    !snapshot.runCoverage && snapshot.inboxScope.truncated
      ? snapshot.inboxScope.totalKnown === false
        ? `已载入 ${snapshot.inboxScope.loadedRuns} 次运行消息，覆盖范围未确认`
        : `仅载入 ${snapshot.inboxScope.loadedRuns} / ${snapshot.inboxScope.totalRuns} 次运行消息`
      : null,
    snapshot.inboxScope.failedRuns ? `${snapshot.inboxScope.failedRuns} 次运行消息读取失败` : null,
    snapshot.inboxScope.limitedRuns ? `${snapshot.inboxScope.limitedRuns} 次运行消息触及读取上限` : null,
    !snapshot.runCoverage && snapshot.inboxScope.postsLimited ? '部分消息超出展示上限' : null,
    snapshot.workerDetailFailures ? `${snapshot.workerDetailFailures} 个成员详情读取失败` : null
  ].filter(Boolean)

  if (compact) {
    const line = element('div', undefined, `source-line-compact${snapshot.availability === 'unavailable' ? ' is-error' : ''}`)
    line.setAttribute('role', 'status')
    const summary = snapshot.availability === 'unavailable'
      ? '项目来源不可用'
      : `数据不完整：${details.join(' · ') || '部分来源未就绪'}`
    line.textContent = summary
    return line
  }

  const notice = element('div', undefined, `data-notice${snapshot.availability === 'unavailable' ? ' is-error' : ''}`)
  notice.setAttribute('role', 'status')
  const lead = snapshot.availability === 'unavailable' ? '项目来源不可用' : '部分数据源不完整'
  const fullDetails = [...details, `本机健康 ${HEALTH_LABELS[snapshot.health]}`]
  notice.append(element('strong', lead), element('span', fullDetails.join(' · '), 'muted'))
  return notice
}

export function formatSliceStageSummary(slice: Slice, snapshot?: Snapshot): string {
  if (isSliceCircuitOpen(slice)) return RETRY_PAUSED_LABEL
  const mail = snapshot && openInterventions(snapshot).find((item) => item.slice?.key === slice.key)
  const status = sliceStatus(slice, snapshot)
  if (status.tone === 'blocked') return status.label
  if (slice.ci?.merged || isCurrentDeliveryMerged(slice, snapshot)) {
    return mail && status.tone !== 'pass' ? mail.label : status.label
  }
  if (mail) return mail.label
  if (slice.explore) return EXPLORE_LABEL
  if (isReadOnlyMainSlice(slice)) return '只读协调'
  if (slice.ci?.status === 'unconfirmed') return CI_UNCONFIRMED_LABEL
  if (slice.mergeRestriction) return MERGE_RESTRICTION_LABEL
  if (isDirtyWorktreeInProgress(slice, snapshot)) return verifyBadgeLabel(slice, snapshot)
  if (slice.reviewRestartRequired) return '需重新审查'
  const isLightweight = slice.tier === 'L1' || slice.tier === 'L2'
  if (hasBlockingDeliveryGap(slice)) return '交付条件未齐'
  if (slice.ci?.status === 'waiting') return CI_WAITING_LABEL
  if (slice.ci?.status === 'closed') return 'PR 已关闭或合并'
  const review = resolveSliceReviewJudgment(slice, snapshot)
  if (mergeDecisionApplies(slice)) return canConfirmMerge(slice, snapshot) ? MERGE_READY_LABEL : ACCEPTANCE_INCOMPLETE_LABEL
  if (review.kind === 'in-progress' || review.kind === 'awaiting-review-evidence' ||
      review.kind === 'unverified-pass' || review.kind === 'settled-void') return review.label
  if (slice.verify === 'stale' || slice.verify === 'pending' || slice.verify === 'fail' || slice.stage === 2) {
    return verifyBadgeLabel(slice, snapshot)
  }
  if (review.kind === 'stale' || review.label === '可重新送审' || (slice.stage === 3 && slice.verify === 'pass' && review.kind === 'not-started')) {
    return review.label
  }
  if (isSliceVerifiedPass(slice)) {
    if (slice.stage === 4) return 'PR 与 CI 监听'
    return '验审已通过'
  }
  if (slice.stage === null) {
    const unstarted = !slice.main && slice.head !== null && !slice.implementation &&
      slice.verify === 'unknown' && slice.crossReview === 'unknown' && !isSliceCircuitOpen(slice) &&
      !slice.failures && !slice.failuresLowerBound && !slice.lastRound && !slice.report && !slice.reportRef && slice.review === null &&
      !slice.verifyHead && !slice.verifySummary && !slice.verifyChecks.length && !slice.receiptHead && !slice.baselineStatus &&
      !slice.deliveryGaps.length
    if (unstarted) return slice.tier || slice.decisions ? '准备开始' : '空闲'
    return '阶段未知'
  }
  if (isLightweight) {
    if (slice.stage === 0) return '准备开始'
  }
  return STAGE_LABELS[slice.stage] ?? '阶段未知'
}

export function formatEngineModel(member: Pick<RosterMember, 'engine' | 'model'> & { role?: Role }): string {
  const rawEngine = member.engine?.trim() ?? ''
  const engine = rawEngine && rawEngine.toLowerCase() !== 'local' ? rawEngine : ''
  const model = member.model?.trim() ?? ''
  if (engine && model) return `${engine} / ${model}`
  if (engine) return engine
  if (model) return model
  if (member.role === 'main') return '主控会话未附着'
  return '引擎未知'
}

export function formatModelEvidence(evidence: ModelEvidence): string[] {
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
  const line = (label: string, setting: ModelSettings) =>
    [label, [setting.engine, setting.model].filter(Boolean).join(' / '), setting.effort].filter(Boolean).join(' · ')
  const rows: string[] = []
  if (runtime) rows.push(line(runtime.reported ? '运行回报' : '运行记录', runtime))
  const configuration = runtime && configured ? compare(runtime, configured) : null
  if (configured && !configuration?.covered) {
    rows.push(line(configuration?.different ? '启动配置有差异' : '已配置', configured))
  }
  const confirmed = [runtime, configured].filter((record) => record !== undefined)
  if (requested && !confirmed.some((record) => compare(record, requested).covered)) {
    const requestOnlyEngine = requested.engine && confirmed.every((record) => !record.engine) &&
      confirmed.some((record) => compare(record, requested).settingsCovered)
    rows.push(requestOnlyEngine ? `请求 CLI · ${requested.engine}` : line('仅请求', requested))
  }
  if (!confirmed.length && requested && observed && !compare(requested, observed).covered) rows.push(line('未确认', observed))
  if (!rows.length) rows.push(observed ? line('未确认', observed) : '模型未确认')
  return rows
}

export function memberSortRank(member: Pick<RosterMember, 'state' | 'retired'>): number {
  if (member.retired) return 5
  switch (member.state) {
    case 'working': return 0
    case 'blocked': return 1
    case 'waiting': return 2
    case 'done': return 3
    case 'unknown': return 4
  }
}

export function disambiguateMemberLabels(roster: readonly RosterMember[]): Map<string, string> {
  const groups = new Map<string, RosterMember[]>()
  for (const member of roster) {
    const base = displayHandle(member)
    const groupKey = `${member.slice}::${base}`
    const list = groups.get(groupKey)
    if (list) list.push(member)
    else groups.set(groupKey, [member])
  }
  const labels = new Map<string, string>()
  for (const list of groups.values()) {
    if (list.length === 1) {
      labels.set(list[0].key, displayHandle(list[0]))
      continue
    }
    const ordered = [...list].sort((a, b) =>
      (a.since ?? Number.MAX_SAFE_INTEGER) - (b.since ?? Number.MAX_SAFE_INTEGER) || a.key.localeCompare(b.key)
    )
    ordered.forEach((member, idx) => {
      labels.set(member.key, `${displayHandle(member)} #${idx + 1}`)
    })
  }
  return labels
}

export type SliceReviewEntry = {
  id: string
  kind: 'review' | 'unlock'
  round: number | null
  head: string | null
  at: number | null
  desc: ReviewStateDescription
}

export function sliceReviewHistory(snapshot: Snapshot, slice: Slice): SliceReviewEntry[] {
  const merged = isCurrentDeliveryMerged(slice, snapshot)
  const record = deliveryIndex(snapshot).bySlice.get(slice.key)
  const start = currentAttempt(record)?.startedAt
  const posts = newestBoard(snapshot).filter((post) =>
    (post.kind === 'review' || post.kind === 'unlock') && post.sliceKey === slice.key &&
    (!record || (post.deliveryId ? post.deliveryId === record.id : post.at >= (start ?? Infinity)))
  )
  if (posts.length > 0) {
    return posts.map((post) => ({
      id: post.id,
      kind: post.kind === 'unlock' ? 'unlock' : 'review',
      round: post.round,
      head: post.head,
      at: post.at,
      desc: describeReviewState({
        status: post.kind === 'unlock' && post.type === 'RESET' ? 'CIRCUIT_UNLOCK' : post.type,
        verdict: post.outcome,
        reasonCode: post.reasonCode,
        round: post.round,
        head: post.head,
        currentHead: slice.head,
        currentAssessment: slice.crossReview,
        reusedFrom: slice.reviewReusedFrom,
        receiptHead: slice.receiptHead,
        tamperKind: post.tamperKind,
        unlock: post.unlock,
        attribution: post.attribution,
        processViolation: post.processViolation,
        rejectionReason: post.rejectionReason,
        historical: reviewPostIsHistorical(snapshot, slice, post),
        unlockLimit: slice.unlockLimit,
        isLiveOpenRound: post.kind === 'review' && post.type.trim().toUpperCase() === 'STARTED'
          ? isLiveOpenStartedReview(snapshot, slice, post)
          : undefined
      }, merged)
    }))
  }
  const lastMatchesHead = slice.lastRound !== null &&
    (!slice.head || !slice.lastRound.head || slice.lastRound.head === slice.head)
  if (slice.crossReview === 'pass' && !lastMatchesHead) {
    return [{
      id: `verified-pass:${slice.key}:${slice.head ?? 'unknown'}`,
      kind: 'review',
      round: slice.review,
      head: slice.head ?? slice.receiptHead,
      at: null,
      desc: describeReviewState({
        status: 'VERIFIED',
        verdict: 'PASS',
        round: slice.review,
        head: slice.head ?? slice.receiptHead,
        currentHead: slice.head,
        currentAssessment: slice.crossReview,
        unlockLimit: slice.unlockLimit
      })
    }]
  }
  if (slice.lastRound) {
    return [{
      id: `last-round:${slice.key}:${slice.lastRound.round ?? 'x'}:${slice.lastRound.status}`,
      kind: slice.lastRound.status.toUpperCase().startsWith('CIRCUIT_') ? 'unlock' : 'review',
      round: slice.lastRound.round,
      head: slice.lastRound.head,
      at: slice.lastRound.at,
      desc: describeReviewState({
        ...slice.lastRound,
        isLiveOpenRound: resolveSliceReviewJudgment(slice, snapshot).kind === 'in-progress',
        currentHead: slice.head,
        currentAssessment: slice.crossReview,
        unlockLimit: slice.unlockLimit
      }, merged)
    }]
  }
  return []
}

export function appendSourceTokens(container: HTMLElement, line: string) {
  const parts = line.split(' · ')
  parts.forEach((part, idx) => {
    if (idx > 0) container.append(document.createTextNode(' · '))
    if (/^(?:[a-f0-9]{7,40}|#\d+|\d{2}:\d{2}|R\d+)$/i.test(part)) {
      container.append(element('span', part, 'mono'))
    } else if (/^终审\s+(R\d+)$/.test(part)) {
      const match = part.match(/^终审\s+(R\d+)$/)!
      container.append(document.createTextNode('终审 '), element('span', match[1], 'mono'))
    } else if (/^(\d+月\d+日)\s+(\d{2}:\d{2})$/.test(part)) {
      const match = part.match(/^(\d+月\d+日)\s+(\d{2}:\d{2})$/)!
      container.append(document.createTextNode(`${match[1]} `), element('span', match[2], 'mono'))
    } else if (/^(?:快照|运行时间)\s+(.+)$/.test(part)) {
      const match = part.match(/^(快照|运行时间)\s+(.+)$/)!
      container.append(document.createTextNode(`${match[1]} `), element('span', match[2], 'mono'))
    } else {
      container.append(document.createTextNode(part))
    }
  })
}

export function reconcileKeyedChildren(parent: HTMLElement, desired: readonly HTMLElement[]) {
  const desiredSet = new Set<ChildNode>(desired)
  for (let child = parent.firstChild; child;) {
    const next = child.nextSibling
    if (!desiredSet.has(child)) {
      handoffFocus(child)
      child.remove()
    }
    child = next
  }
  let cursor = parent.firstChild
  for (const node of desired) {
    if (node === cursor) {
      cursor = cursor.nextSibling
    } else {
      moveOrInsertBefore(parent, node, cursor)
    }
  }
}
