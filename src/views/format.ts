import { element } from '../frame.ts'
import { displayHandle, normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT, CIRCUIT_UNLOCK_LIMIT, STAGES } from '../protocol.ts'
import type { AgentState, Assessment, BoardPost, CircuitReset, Decision, EventKind, Role, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

export type SemanticTone = 'pass' | 'danger' | 'warn' | 'active' | 'neutral'
export type BadgePalette = 'pass' | 'reported' | 'review' | 'active' | 'warn' | 'danger' | 'circuit' | 'neutral'
export type RoleChipVariant = 'main' | 'implementer' | 'reviewer' | 'watch' | 'neutral'

export function paletteToSemanticTone(palette: BadgePalette): SemanticTone {
  if (palette === 'circuit') return 'danger'
  if (palette === 'review') return 'active'
  if (palette === 'reported') return 'neutral'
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

export function statusGlyphForTone(tone: SemanticTone | 'blocked' | 'idle'): string {
  if (tone === 'pass') return '✓'
  if (tone === 'danger' || tone === 'blocked' || tone === 'warn') return '!'
  if (tone === 'active') return '●'
  return '○'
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

export function renderVerifySummary(container: HTMLElement, slice: Slice) {
  const summary = slice.verifySummary
  if (summary) {
    const { name, exitCode, durationMs, head } = summary
    const match = !head || !slice.head ? null : head === slice.head ? `匹配 HEAD ${head}` : `旧 HEAD ${head}`
    const line = [name, exitCode === null ? null : `退出码 ${exitCode}`,
      durationMs === null ? null : `耗时 ${durationMs} ms`, match].filter(Boolean).join(' · ')
    if (line) container.append(element('p', line, 'evidence-note'))
  } else if (slice.verify === 'stale' && slice.verifyHead) {
    container.append(element('p', `旧 HEAD ${slice.verifyHead}`, 'evidence-note'))
  }
}

function reviewerExcerpt(snapshot: Snapshot, slice: Slice): string | null {
  const post = snapshot.board.find((entry) => entry.id === slice.reviewMessageId && entry.kind === 'inbox' &&
    entry.from === '@reviewer' && entry.sequence !== null)
  const first = post?.body.trim().match(/^[^\r\n]+?([。！？]|[.!?](?=\s|$)|$)/m)?.[0]?.trim()
  return post && first ? `#${post.sequence} · ${first}` : null
}

export function unlockFailureSummary(snapshot: Snapshot, slice: Slice): string {
  const judgment = resolveSliceReviewJudgment(slice)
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
  if (slice.crossReview === 'pass' && slice.tier === 'L3') {
    if (slice.implicitDecisions.length) list('隐含决策', slice.implicitDecisions)
    if (slice.notCovered.length) list('未覆盖项', slice.notCovered)
    const independent = slice.independentVerification
    if (independent) {
      const kind = { executed: '已执行', 'env-blocked': '环境受阻', unknown: '执行状态未知' }[independent.kind]
      container.append(element('p', ['独立验证', kind, independent.summary].filter(Boolean).join(' · '), 'evidence-note'))
    }
    if (slice.diffScope) {
      container.append(element('p', `生产改动 · 新增 ${slice.diffScope.added} 行 · ${slice.diffScope.files} 个文件`, 'evidence-note'))
    }
  }
  if (slice.crossReview === 'fail' || slice.report?.verdict === 'fail' ||
      resolveSliceReviewJudgment(slice).kind === 'settled-fail') {
    if (slice.blockingFindings.length) list('阻塞项', slice.blockingFindings)
    else {
      const known = slice.report?.verdict === 'fail' ? '已知：报告结论为 FAIL' : '已知：终审轮次失败'
      container.append(element('p', reviewerExcerpt(snapshot, slice) ?? `${known}；缺：阻塞项摘要`, 'evidence-note'))
    }
  }
}

export function postDetailControl(post: BoardPost, show: (post: BoardPost) => Promise<void>) {
  if (post.kind !== 'inbox') return element('span', '仅载入已缓存片段', 'evidence-note')
  const button = element('button', '已截断 · 查看完整内容', 'link-btn')
  button.type = 'button'
  button.addEventListener('click', () => void show(post))
  return button
}

export const EVENT_LABELS: Record<EventKind, string> = {
  commit: '提交',
  'verify-pass': '验证通过',
  'verify-fail': '验证失败',
  'review-start': '终审派发',
  'review-pass': '终审通过',
  'review-fail': '终审未通过',
  pr: '工作树已关联 PR',
  'ci-ready': 'PR 监听记录 CI 就绪'
}

export const ALERT_LABELS = {
  gate1: 'L3 待 Gate 1 确认',
  circuit: '连续三轮或以上终审未通过已熔断',
  gate2: 'CI 已就绪，待 Gate 2 放行'
} as const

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
  done: '已回报',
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
  if (tone === 'done') return 'reported'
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

export type TaskStateKind =
  | 'pending'
  | 'active'
  | 'reported'
  | 'blocked'
  | 'superseded'
  | 'archived-failed'
  | 'cancelled'
  | 'unknown'
export type TaskStateBadge = { label: string; tone: SemanticTone; kind: TaskStateKind }

export function taskStateBadge(task: Pick<SwarmTask, 'state' | 'completedAt'>): TaskStateBadge {
  const state = task.state.trim().toLowerCase()
  if (/^(pending|queued)$/.test(state)) return { label: '待开始', tone: 'neutral', kind: 'pending' }
  if (/^(running|working|in_progress|started|open|waiting)$/.test(state)) return { label: '进行中', tone: 'active', kind: 'active' }
  if (/^(done|completed|complete|succeeded)$/.test(state)) return { label: '已回报', tone: 'neutral', kind: 'reported' }
  if (/^(failed|fail|blocked|rejected|error|timed_out|timeout)$/.test(state)) return { label: '受阻', tone: 'danger', kind: 'blocked' }
  if (/^(cancelled|canceled|abandoned)$/.test(state)) return { label: '已放弃', tone: 'neutral', kind: 'cancelled' }
  return { label: '状态未知', tone: 'neutral', kind: 'unknown' }
}

export function resolveTaskBadgePalette(badge: TaskStateBadge): BadgePalette {
  if (badge.kind === 'reported') return 'reported'
  if (badge.kind === 'active') return 'active'
  if (badge.kind === 'blocked') return 'danger'
  return 'neutral'
}

function taskTimestamp(task: Pick<SwarmTask, 'at' | 'completedAt'>): number | null {
  return task.completedAt ?? task.at
}

export function resolveEffectiveTaskState(
  task: SwarmTask,
  tasks: readonly SwarmTask[],
  roster: readonly RosterMember[]
): TaskStateBadge {
  const base = taskStateBadge(task)
  if (base.kind !== 'blocked') return base

  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const taskMembers = task.members
    .map((id) => rosterByKey.get(id))
    .filter((m): m is RosterMember => Boolean(m))
  const taskSlices = new Set(taskMembers.map((m) => m.slice).filter(Boolean))
  const taskTime = taskTimestamp(task)

  if (taskSlices.size > 0 && taskTime !== null) {
    const hasLaterRescue = tasks.some((other) => {
      if (other.id === task.id) return false
      if (taskStateBadge(other).kind !== 'reported') return false
      const otherTime = taskTimestamp(other)
      if (otherTime === null || otherTime <= taskTime) return false
      return other.members.some((id) => {
        const member = rosterByKey.get(id)
        return Boolean(member?.slice && taskSlices.has(member.slice))
      })
    })
    if (hasLaterRescue) {
      return { label: '已替代', tone: 'neutral', kind: 'superseded' }
    }
  }

  if (taskMembers.length > 0 && taskMembers.length === task.members.length && taskMembers.every((m) => m.retired)) {
    return { label: '已归档失败', tone: 'neutral', kind: 'archived-failed' }
  }

  return base
}

export function formatOutcome(outcome: string | null, post?: Pick<BoardPost, 'kind' | 'type'>): { label: string; tone: SemanticTone } | null {
  if (!outcome) return null
  const normalized = outcome.trim().toLowerCase()
  if (!normalized) return null
  if (normalized === 'succeeded') return { label: '成功', tone: 'neutral' }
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
  if (normalized === 'succeeded') return { ...formatted, palette: 'reported' }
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

export function resolvePostActionPill(post: BoardPost): { label: string; palette: BadgePalette } | null {
  if (post.kind !== 'inbox') return null
  if (/^(dispatch|assignment|worker_start)/i.test(post.type)) return { label: '已派发', palette: 'active' }
  if (/^(escalation)$/i.test(post.type)) return { label: '受阻上报', palette: 'danger' }
  if (/^(question|ask)$/i.test(post.type)) return { label: '提问', palette: 'warn' }
  if (/^(reply)$/i.test(post.type)) return { label: '已回复', palette: 'active' }
  if (/^(handoff)$/i.test(post.type)) return { label: '交棒', palette: 'active' }
  const to = post.to.trim().toLowerCase()
  if (to === '@all' || to === '@project' || to === '@broadcast') return { label: '同步', palette: 'neutral' }
  return { label: '消息', palette: 'neutral' }
}

export function resolveReviewDescPalette(desc: ReviewStateDescription, isCircuit = false): BadgePalette {
  if (isCircuit) return 'circuit'
  if (desc.code === 'STARTED' || desc.code === 'CIRCUIT_UNLOCK' || desc.code === 'CIRCUIT_ACK') return 'review'
  if (desc.tone === 'pass') return 'pass'
  if (desc.tone === 'danger') return 'danger'
  if (desc.tone === 'warn') return 'warn'
  if (desc.tone === 'active') return 'review'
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
  stale?: boolean
  tamperKind?: string | null
  unlock?: CircuitReset | null
  unlockLimit?: number | null
}

export type ReviewStateDescription = {
  code: string
  label: string
  detail: string
  tone: SemanticTone
  countsForBreaker: boolean
  isVoid: boolean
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
  const parts = [quota, unlock.reason ? `理由：${unlock.reason}` : unlock.action ? `操作：${unlock.action}` : null].filter(Boolean)
  return parts.length ? parts.join(' · ') : fallback
}

const REVIEW_STATE_TABLE = new Map<string, ReviewRuleEntry>([
  ['STARTED/PENDING', {
    code: 'STARTED',
    label: '终审已派发',
    detail: () => '已发起独立跨家族终审轮次',
    tone: 'active',
    countsForBreaker: false,
    isVoid: false
  }],
  ['STARTED', {
    code: 'STARTED',
    label: '终审已派发',
    detail: () => '已发起独立跨家族终审轮次',
    tone: 'active',
    countsForBreaker: false,
    isVoid: false
  }],
  ['REJECTED/FAIL', {
    code: 'REJECTED/FAIL',
    label: '终审未通过',
    detail: () => '独立终审判定未通过，计入连续失败次数',
    tone: 'danger',
    countsForBreaker: true,
    isVoid: false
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
    label: '报告缺少结论',
    detail: () => '终审报告缺少结论行，本轮作废（不计入熔断）',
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
  ['TAMPERED', {
    code: 'TAMPERED',
    label: '工作树被改动',
    detail: (input) => {
      const raw = input.tamperKind?.trim()
      const kind = raw ? TAMPER_KIND_LABELS[raw.toLowerCase()] ?? '树状态不一致' : null
      return kind
        ? `终审期间检测到${kind}，本轮作废（不计入熔断）`
        : '终审期间工作树被改动，本轮作废（不计入熔断）'
    },
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['HEAD_MISMATCH', {
    code: 'HEAD_MISMATCH',
    label: 'HEAD 已变更',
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
    label: '通过待核验',
    detail: () => '终审报告写明通过，但尚未完成核验回执（不计入熔断）',
    tone: 'warn',
    countsForBreaker: false,
    isVoid: true
  }],
  ['VERIFIED/PASS', {
    code: 'VERIFIED/PASS',
    label: '终审已通过',
    detail: (input) => {
      if (input.currentAssessment === 'invalid') {
        return '历史终审记录与当前工作树或验单摘要不一致，需重新终审'
      }
      const stale = input.stale === true ||
        input.currentAssessment === 'stale' ||
        Boolean(input.currentHead && input.head && input.head !== input.currentHead)
      if (stale) {
        return input.head
          ? `旧提交 ${input.head} 曾通过终审，当前 HEAD 需重新终审`
          : '旧提交曾通过终审，当前 HEAD 需重新终审'
      }
      if (input.currentAssessment === 'pass' && (!input.currentHead || !input.head || input.head === input.currentHead)) {
        return '当前 HEAD 已通过独立跨家族终审核验'
      }
      return input.head
        ? `提交 ${input.head} 曾记录终审核验通过`
        : '该轮曾记录终审核验通过'
    },
    tone: 'pass',
    countsForBreaker: false,
    isVoid: false
  }],
  ['CIRCUIT_UNLOCK', {
    code: 'CIRCUIT_UNLOCK',
    label: '已解除熔断',
    detail: (input) => formatUnlockDetail(input, '已重置连续失败计数，仍需重新发起终审'),
    tone: 'neutral',
    countsForBreaker: false,
    isVoid: false
  }],
  ['CIRCUIT_ACK', {
    code: 'CIRCUIT_ACK',
    label: '已确认解除熔断',
    detail: (input) => formatUnlockDetail(input, '已记录熔断解除确认，需重新发起终审'),
    tone: 'neutral',
    countsForBreaker: false,
    isVoid: false
  }]
])

export function describeReviewState(input: ReviewStateInput): ReviewStateDescription {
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
  const isInvalidPass = entry.code === 'VERIFIED/PASS' && input.currentAssessment === 'invalid'
  const isStalePass = entry.code === 'VERIFIED/PASS' && !isInvalidPass &&
    (input.stale === true || input.currentAssessment === 'stale' || Boolean(input.currentHead && input.head && input.head !== input.currentHead))
  const isUnverifiedCurrentPass = entry.code === 'VERIFIED/PASS' && !isInvalidPass && !isStalePass &&
    input.currentAssessment !== undefined && input.currentAssessment !== null && input.currentAssessment !== 'pass'
  return {
    code: entry.code,
    label: isInvalidPass ? '终审回执已失效' : isStalePass ? '旧 HEAD 曾通过' : entry.label,
    detail: entry.detail(input),
    tone: isInvalidPass ? 'danger' : isStalePass || isUnverifiedCurrentPass ? 'warn' : entry.tone,
    countsForBreaker: entry.countsForBreaker,
    isVoid: entry.isVoid
  }
}

export const BOARD_KINDS = [
  { id: 'all', label: '全部' },
  { id: 'dispatch', label: '派发 / 交棒' },
  { id: 'question', label: '提问 / 回复' },
  { id: 'review', label: '终审' },
  { id: 'verify', label: '验证' },
  { id: 'done', label: '已回报' }
] as const

export type BoardKindFilter = typeof BOARD_KINDS[number]['id']
export type BoardMemberFilter = { key: string; label: string; isMain: boolean }

export function iconSvg(pathD: string, size = 14, viewBox = '0 0 16 16'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.6')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', pathD)
  svg.appendChild(path)
  return svg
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
  | 'not-started'

export type SliceReviewJudgment = {
  kind: SliceReviewJudgmentKind
  tone: SemanticTone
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

export function resolveSliceReviewJudgment(slice: Slice): SliceReviewJudgment {
  const head = slice.head ?? 'HEAD 未知'
  const lastRound = slice.lastRound
  const roundMatchesCurrentHead = lastRound !== null &&
    (slice.crossReview !== 'unknown' || slice.head !== null) &&
    (!slice.head || !lastRound.head || lastRound.head === slice.head)
  const currentRoundEvent = roundMatchesCurrentHead && lastRound
    ? describeReviewState({
        status: lastRound.status,
        verdict: lastRound.verdict,
        reasonCode: lastRound.reasonCode,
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
  const unverifiedPass = (): SliceReviewJudgment => {
    const label = '通过待核验'
    const detail = '终审报告写明通过，但尚未完成核验回执（不计入熔断）'
    return {
      kind: 'unverified-pass',
      tone: 'warn',
      badgeLabel: ASSESSMENT_LABELS.pending,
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
    const label = '终审已通过'
    const detail = '当前 HEAD 已通过独立跨家族终审核验'
    return {
      kind: 'pass',
      tone: 'pass',
      badgeLabel: ASSESSMENT_LABELS.pass,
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

  if (slice.crossReview === 'invalid') {
    const isInvalidReport = slice.report?.verdict === 'invalid' && !slice.receiptHead && currentRoundEvent?.code !== 'VERIFIED/PASS'
    if (isInvalidReport) {
      const settledVoid = currentRoundEvent !== null && currentRoundEvent.isVoid
      const label = settledVoid ? currentRoundEvent.label : '报告缺少结论'
      const detail = settledVoid
        ? currentRoundEvent.detail
        : '终审报告缺少有效结论行，待核验作废后重新发起独立终审（不计入熔断）'
      return {
        kind: 'invalid-report',
        tone: 'danger',
        badgeLabel: ASSESSMENT_LABELS.invalid,
        label,
        detail,
        note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
        round: currentRoundNum,
        at: currentAt,
        sourceHead: slice.head,
        sourceLabel: roundSource(currentRoundNum, '终审报告'),
        pendingKind: 'review-fail',
        cardTitle: `终审证据不一致 · ${slice.label}`,
        cardBody: `当前 HEAD ${head} 的终审报告格式或结论行不一致，需重新发起独立终审。`
      }
    }
    const label = '终审回执已失效'
    const detail = '当前终审回执与工作树或验证回执摘要不一致，需重新终审'
    return {
      kind: 'invalid-receipt',
      tone: 'danger',
      badgeLabel: ASSESSMENT_LABELS.invalid,
      label,
      detail,
      note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
      round: currentRoundNum,
      at: currentAt ?? lastRound?.at ?? null,
      sourceHead: slice.receiptHead ?? slice.head,
      sourceLabel: '终审回执',
      pendingKind: 'review-fail',
      cardTitle: `终审证据不一致 · ${slice.label}`,
      cardBody: `当前 HEAD ${head} 的终审回执与工作树或验证回执摘要不一致，需重新终审。`
    }
  }

  if (slice.crossReview === 'fail') {
    const hasSettledCurrentOutcome = currentRoundEvent !== null &&
      (currentRoundEvent.countsForBreaker || currentRoundEvent.isVoid)
    const isUnsettled = !hasSettledCurrentOutcome && (
      currentRoundEvent?.code === 'STARTED' ||
      lastRound?.status.trim().toUpperCase() === 'STARTED' ||
      slice.report?.verdict === 'fail'
    )
    if (isUnsettled) {
      const label = '终审未通过'
      const detail = '报告判定未通过，待核验入账'
      return {
        kind: 'unsettled-fail',
        tone: 'danger',
        badgeLabel: ASSESSMENT_LABELS.fail,
        label,
        detail,
        note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
        round: currentRoundNum,
        at: currentAt ?? lastRound?.at ?? null,
        sourceHead: slice.head,
        sourceLabel: roundSource(currentRoundNum),
        pendingKind: 'review-fail',
        cardTitle: `终审未通过 · ${slice.label}`,
        cardBody: `${detail}${formatSettledStreak(slice, true)}`
      }
    }
    const label = hasSettledCurrentOutcome ? currentRoundEvent.label : '终审未通过'
    const detail = hasSettledCurrentOutcome ? currentRoundEvent.detail : '当前 HEAD 终审未通过，未载入具体失败原因'
    const streak = formatSettledStreak(slice, false)
    const cardBody = hasSettledCurrentOutcome
      ? `${currentRoundEvent.detail}${streak}`
      : `当前 HEAD 终审未通过${streak}，未载入具体失败原因。`
    return {
      kind: 'settled-fail',
      tone: 'danger',
      badgeLabel: ASSESSMENT_LABELS.fail,
      label,
      detail,
      note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
      round: currentRoundNum,
      at: currentAt,
      sourceHead: (roundMatchesCurrentHead ? lastRound?.head : null) ?? slice.head,
      sourceLabel: roundSource(currentRoundNum),
      pendingKind: 'review-fail',
      cardTitle: `终审未通过 · ${slice.label}`,
      cardBody
    }
  }

  if (slice.crossReview === 'pending') {
    if (currentRoundEvent?.countsForBreaker) {
      const streak = formatSettledStreak(slice, false)
      return {
        kind: 'settled-fail',
        tone: 'danger',
        badgeLabel: ASSESSMENT_LABELS.fail,
        label: currentRoundEvent.label,
        detail: currentRoundEvent.detail,
        note: `${roundPrefix(currentRoundNum)}${currentRoundEvent.label}：${currentRoundEvent.detail}`,
        round: currentRoundNum,
        at: currentAt,
        sourceHead: lastRound?.head ?? slice.head,
        sourceLabel: roundSource(currentRoundNum),
        pendingKind: 'review-fail',
        cardTitle: `终审未通过 · ${slice.label}`,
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
    const label = '终审进行中'
    const detail = '已派发独立终审，等待终审结论'
    return {
      kind: 'in-progress',
      tone: 'active',
      badgeLabel: '终审中',
      label,
      detail,
      note: `${roundPrefix(currentRoundNum)}${label}：${detail}`,
      round: currentRoundNum,
      at: currentAt,
      sourceHead: slice.head,
      sourceLabel: roundSource(currentRoundNum),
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
    const label = hadPassReceipt ? '旧 HEAD 曾通过' : '旧 HEAD 终审记录'
    const detail = hadPassReceipt
      ? (oldHead ? `旧提交 ${oldHead} 曾通过终审，当前 HEAD 需重新终审` : '旧提交曾通过终审，当前 HEAD 需重新终审')
      : (oldHead ? `最近终审记录停留在旧提交 ${oldHead}，当前 HEAD 尚未发起终审` : '最近终审记录属于旧提交，当前 HEAD 尚未发起终审')
    const cardBody = hadPassReceipt
      ? `当前 HEAD ${head}，终审回执指向旧 HEAD ${oldHead ?? '未知'}，需重新终审。`
      : `当前 HEAD ${head}，最近终审停留在旧 HEAD ${oldHead ?? '未知'}，需验证后重新终审。`
    return {
      kind: 'stale',
      tone: 'warn',
      badgeLabel: ASSESSMENT_LABELS.stale,
      label,
      detail,
      note: `${roundPrefix(staleRound)}${label}：${detail}`,
      round: staleRound,
      at: lastRound?.at ?? null,
      sourceHead: slice.head,
      sourceLabel: '旧 HEAD 需重验',
      pendingKind: 'stale-head',
      cardTitle: `旧 HEAD 需重验 · ${slice.label}`,
      cardBody
    }
  }

  const histNote = lastRound
    ? `仅见历史指标${lastRound.round !== null ? `第 ${lastRound.round} 轮` : '记录'}${lastRound.head ? `（提交 ${lastRound.head}）` : ''}，当前未载入有效终审文件`
    : null
  return {
    kind: 'not-started',
    tone: 'neutral',
    badgeLabel: ASSESSMENT_LABELS.unknown,
    label: '尚未终审',
    detail: '当前 HEAD 尚未发起独立终审',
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
  return slice.verify === 'pass' && resolveSliceReviewJudgment(slice).kind === 'pass'
}

export function verifyBadgeTone(slice: Slice): SemanticTone {
  const raw = assessmentTone(slice.verify)
  return raw === 'pass' && !isSliceVerifiedPass(slice) ? 'neutral' : raw
}

export function reviewBadgeTone(slice: Slice): SemanticTone {
  const judgment = resolveSliceReviewJudgment(slice)
  return judgment.tone === 'pass' && !isSliceVerifiedPass(slice) ? 'neutral' : judgment.tone
}

export function resolveReviewBadgePalette(slice: Slice): BadgePalette {
  const judgment = resolveSliceReviewJudgment(slice)
  if (judgment.kind === 'in-progress') return 'review'
  return reviewBadgeTone(slice)
}

export function isSliceCircuitOpen(slice: Pick<Slice, 'failures' | 'failuresLowerBound'>): boolean {
  return (slice.failures ?? slice.failuresLowerBound ?? 0) >= CIRCUIT_LIMIT
}

export function resolveSliceStagePalette(slice: Slice): BadgePalette {
  if (isSliceCircuitOpen(slice)) return 'circuit'
  const status = sliceStatus(slice)
  if (status.tone === 'blocked') return 'danger'
  if (status.tone === 'idle') return 'neutral'
  if (status.tone === 'pass') return 'pass'
  if (status.tone === 'warn') return 'warn'
  if (slice.stage === 3 || resolveSliceReviewJudgment(slice).kind === 'in-progress') return 'review'
  return 'active'
}

export function describeBoardReviewPost(snapshot: Snapshot, post: BoardPost): ReviewStateDescription | null {
  if (post.kind !== 'review' && post.kind !== 'unlock') return null
  const slice = post.sliceKey ? visibleSlices(snapshot).find((s) => s.key === post.sliceKey) ?? null : null
  const desc = describeReviewState({
    status: post.type,
    verdict: post.outcome,
    reasonCode: post.reasonCode,
    round: post.round,
    head: post.head,
    currentHead: slice?.head ?? null,
    currentAssessment: slice?.crossReview ?? null,
    tamperKind: post.tamperKind,
    unlock: post.unlock,
    unlockLimit: slice?.unlockLimit ?? null
  })
  const bothPass = slice ? isSliceVerifiedPass(slice) : false
  const tone: SemanticTone = desc.tone === 'pass' && !bothPass ? 'neutral' : desc.tone
  return tone === desc.tone ? desc : { ...desc, tone }
}

export function sliceStatus(slice: Slice): { label: string; tone: 'pass' | 'active' | 'warn' | 'blocked' | 'idle'; done: number; total: number } {
  const total = STAGES.length
  if (isReadOnlyMainSlice(slice)) {
    return { label: '只读协调', tone: 'idle', done: 0, total }
  }
  const circuit = (slice.failures !== null && slice.failures >= CIRCUIT_LIMIT) ||
    (slice.failuresLowerBound !== null && slice.failuresLowerBound >= CIRCUIT_LIMIT)
  const judgment = resolveSliceReviewJudgment(slice)
  const invalidEvidence = judgment.kind === 'invalid-receipt' || judgment.kind === 'invalid-report' || slice.verify === 'invalid'
  const reviewFailed = judgment.kind === 'unsettled-fail' || judgment.kind === 'settled-fail'
  const blocked = circuit || invalidEvidence || reviewFailed || slice.verify === 'fail'
  if (blocked) {
    const label = circuit ? '已熔断' : invalidEvidence ? '证据不一致' : '受阻'
    return { label, tone: 'blocked', done: Math.min(total - 1, Math.max(0, slice.stage ?? 0)), total }
  }
  if (slice.verify === 'stale' || judgment.kind === 'stale') {
    return { label: '旧 HEAD', tone: 'warn', done: Math.min(total - 1, Math.max(0, slice.stage ?? 2)), total }
  }
  if (judgment.kind === 'unverified-pass') {
    return { label: '待核验', tone: 'warn', done: Math.min(total - 1, Math.max(3, slice.stage ?? 3)), total }
  }
  if (judgment.kind === 'settled-void') {
    return { label: '本轮作废', tone: 'warn', done: Math.min(total - 1, Math.max(0, slice.stage ?? 3)), total }
  }
  if (slice.stage === 5) return { label: '待 Gate 2', tone: 'warn', done: 5, total }
  if (slice.stage === 4) return { label: '审核中', tone: 'active', done: 4, total }
  if (slice.stage === 3) {
    if (judgment.kind === 'pass') {
      const verifiedPass = slice.verify === 'pass'
      return { label: '终审已通过', tone: verifiedPass ? 'pass' : 'active', done: 4, total }
    }
    if (judgment.kind === 'in-progress') {
      return { label: '终审中', tone: 'active', done: 3, total }
    }
    return { label: '待终审', tone: 'active', done: 3, total }
  }
  if (slice.stage === 2) return { label: '待验证', tone: 'active', done: 2, total }
  if (slice.stage === 1) return { label: '进行中', tone: 'active', done: 1, total }
  if (slice.stage === 0) return { label: '待 Gate 1', tone: 'warn', done: 0, total }
  return { label: '空闲', tone: 'idle', done: 0, total }
}

export function visibleSlices(snapshot: Snapshot) {
  return snapshot.selectedRun ? snapshot.slices.filter((slice) => slice.runScope === 'current') : snapshot.slices
}

export type SituationKind =
  | 'circuit'
  | 'review-fail'
  | 'verify-fail'
  | 'stale-head'
  | 'gate1'
  | 'gate2'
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
  nextPendingSliceKey: string | null
  postId: string | null
  otherCount: number
  externalAlertCount: number
}

type PendingCandidate = {
  priority: number
  kind: 'circuit' | 'review-fail' | 'verify-fail' | 'stale-head' | 'gate1' | 'gate2'
  slice: Slice
}

function isCircuitSlice(slice: Slice, alertSlices: Set<string>): boolean {
  return alertSlices.has(slice.key) ||
    (slice.failures !== null && slice.failures >= CIRCUIT_LIMIT) ||
    (slice.failuresLowerBound !== null && slice.failuresLowerBound >= CIRCUIT_LIMIT)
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

function buildPendingCandidates(snapshot: Snapshot): PendingCandidate[] {
  const slices = visibleSlices(snapshot)
  const circuitAlerts = new Set(snapshot.alerts.filter((a) => a.kind === 'circuit').map((a) => a.slice))
  const gate1Alerts = new Set(snapshot.alerts.filter((a) => a.kind === 'gate1').map((a) => a.slice))
  const gate2Alerts = new Set(snapshot.alerts.filter((a) => a.kind === 'gate2').map((a) => a.slice))
  const out: PendingCandidate[] = []

  for (const slice of slices) {
    const judgment = resolveSliceReviewJudgment(slice)
    if (isCircuitSlice(slice, circuitAlerts)) {
      out.push({ priority: 1, kind: 'circuit', slice })
    } else if (judgment.pendingKind === 'review-fail') {
      out.push({ priority: 2, kind: 'review-fail', slice })
    } else if (slice.verify === 'fail' || slice.verify === 'invalid') {
      out.push({ priority: 3, kind: 'verify-fail', slice })
    } else if (slice.verify === 'stale' || judgment.pendingKind === 'stale-head') {
      out.push({ priority: 4, kind: 'stale-head', slice })
    } else if (gate1Alerts.has(slice.key) || (slice.tier === 'L3' && slice.stage === 0)) {
      out.push({ priority: 5, kind: 'gate1', slice })
    } else if (gate2Alerts.has(slice.key) || slice.stage === 5) {
      out.push({ priority: 6, kind: 'gate2', slice })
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

export function pickPrimarySituation(snapshot: Snapshot, now = Date.now()): PrimarySituation {
  const posts = newestBoard(snapshot)
  const pending = buildPendingCandidates(snapshot)
  const externalAlertCount = snapshot.externalAlerts.length

  if (pending.length > 0) {
    const top = pending[0]
    const otherCount = Math.max(0, pending.length - 1)
    const nextPendingSliceKey = pending[1]?.slice.key ?? null
    const slice = top.slice
    const head = slice.head ?? 'HEAD 未知'
    const refPost = findLatestSlicePost(posts, slice.key, top.kind === 'circuit' || top.kind === 'review-fail' || top.kind === 'stale-head')

    if (top.kind === 'circuit') {
      const failText = slice.failures !== null
        ? `连续 ${slice.failures} 轮终审未通过`
        : slice.failuresLowerBound !== null
          ? `连续至少 ${slice.failuresLowerBound} 轮终审未通过`
          : '连续终审失败已达熔断阈值'
      const roundDesc = slice.lastRound
        ? describeReviewState({ ...slice.lastRound, currentHead: slice.head, currentAssessment: slice.crossReview })
        : null
      const body = roundDesc && (roundDesc.countsForBreaker || roundDesc.isVoid)
        ? roundDesc.label === '终审未通过'
          ? `${failText}，请核对证据后决定下一步。`
          : `${failText}（${roundDesc.label}），请核对证据后决定下一步。`
        : `${failText}，未载入本轮具体原因明细，请核对证据。`
      const roundNum = slice.lastRound?.round ?? refPost?.round ?? slice.review
      const at = slice.lastRound?.at ?? refPost?.at ?? snapshot.at
      const sourceLine = [
        roundNum !== null ? `终审 R${roundNum}` : '终审熔断',
        slice.lastRound?.head ?? head,
        at !== null ? formatClock(at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'circuit',
        tone: 'danger',
        title: `已熔断 · ${slice.label}`,
        body,
        sourceLine,
        slice,
        nextPendingSliceKey,
        postId: refPost?.id ?? null,
        otherCount,
        externalAlertCount
      }
    }

    if (top.kind === 'review-fail') {
      const judgment = resolveSliceReviewJudgment(slice)
      const roundNum = judgment.round ?? refPost?.round ?? slice.review
      const at = judgment.at ?? refPost?.at ?? snapshot.at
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
        title: judgment.cardTitle ?? `终审未通过 · ${slice.label}`,
        body: judgment.cardBody ?? '当前 HEAD 终审未通过。',
        sourceLine,
        slice,
        nextPendingSliceKey,
        postId: refPost?.id ?? null,
        otherCount,
        externalAlertCount
      }
    }

    if (top.kind === 'verify-fail') {
      const verifyEvent = [...snapshot.timeline].reverse().find((e) => e.slice === slice.key && e.kind === 'verify-fail')
      const body = slice.verify === 'invalid'
        ? `当前 HEAD ${head} 的验证回执格式或字段不一致，需重新验证。`
        : `当前 HEAD ${head} 本地验证未通过，请修复后重新验证。`
      const sourceLine = [
        '本地验证',
        slice.verifyHead ?? head,
        verifyEvent?.at !== null && verifyEvent?.at !== undefined ? formatClock(verifyEvent.at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'verify-fail',
        tone: 'danger',
        title: `验证失败 · ${slice.label}`,
        body,
        sourceLine,
        slice,
        nextPendingSliceKey,
        postId: refPost?.id ?? null,
        otherCount,
        externalAlertCount
      }
    }

    if (top.kind === 'stale-head') {
      const judgment = resolveSliceReviewJudgment(slice)
      const useJudgment = judgment.pendingKind === 'stale-head' &&
        (judgment.kind === 'settled-void' || slice.verify !== 'stale')
      const title = useJudgment && judgment.cardTitle
        ? judgment.cardTitle
        : `旧 HEAD 需重验 · ${slice.label}`
      const body = useJudgment && judgment.cardBody
        ? judgment.cardBody
        : `当前 HEAD ${head}，验单指向旧 HEAD ${slice.verifyHead ?? '未知'}，需重新验证。`
      const at = judgment.at ?? slice.lastRound?.at ?? refPost?.at ?? snapshot.at
      const sourceLine = [
        useJudgment ? judgment.sourceLabel : '旧 HEAD 需重验',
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
        nextPendingSliceKey,
        postId: refPost?.id ?? null,
        otherCount,
        externalAlertCount
      }
    }

    if (top.kind === 'gate1') {
      return {
        kind: 'gate1',
        tone: 'warn',
        title: `待 Gate 1 · ${slice.label}`,
        body: 'L3 变更尚未确认三行边界与方案，请确认后再推进实现。',
        sourceLine: ['L3', head, snapshot.at !== null ? formatClock(snapshot.at, now) : null].filter(Boolean).join(' · '),
        slice,
        nextPendingSliceKey,
        postId: refPost?.id ?? null,
        otherCount,
        externalAlertCount
      }
    }

    const ciEvent = [...snapshot.timeline].reverse().find((e) => e.slice === slice.key && (e.kind === 'ci-ready' || e.kind === 'pr'))
    const bothPass = slice.verify === 'pass' && slice.crossReview === 'pass'
    return {
      kind: 'gate2',
      tone: 'warn',
      title: `待 Gate 2 · ${slice.label}`,
      body: bothPass
        ? '验证与独立终审均已通过当前 HEAD，等待人工确认放行。'
        : '已进入 Gate 2 阶段，请核对当前 HEAD 的验证与终审回执。',
      sourceLine: [
        'Gate 2',
        head,
        ciEvent?.at !== null && ciEvent?.at !== undefined ? formatClock(ciEvent.at, now) : null
      ].filter(Boolean).join(' · '),
      slice,
      nextPendingSliceKey,
      postId: refPost?.id ?? null,
      otherCount,
      externalAlertCount
    }
  }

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
    for (const memberId of task.members) {
      const member = rosterByKey.get(memberId)
      if (member) return { member, slice: resolveSliceForMember(member) }
    }
    return { member: null, slice: null }
  }

  const workingMembers = roster.filter((m) => !m.retired && m.state === 'working')
  const waitingMembers = roster.filter((m) => !m.retired && m.state === 'waiting')
  const blockedMembers = roster.filter((m) => !m.retired && m.state === 'blocked')
  const effectiveTaskKinds = new Map(
    snapshot.tasks.map((t) => [t.id, resolveEffectiveTaskState(t, snapshot.tasks, roster).kind])
  )
  const activeTasks = snapshot.tasks.filter((t) => effectiveTaskKinds.get(t.id) === 'active')
  const pendingTasks = snapshot.tasks.filter((t) => effectiveTaskKinds.get(t.id) === 'pending')
  const blockedTasks = snapshot.tasks.filter((t) => effectiveTaskKinds.get(t.id) === 'blocked')
  const activeSlices = currentSlices.filter((s) => !s.main && s.stage !== null)

  const selectedRun = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const hasRunContext = selectedRun !== null || snapshot.runs.length > 0
  const runConcluded = hasRunContext &&
    workingMembers.length === 0 &&
    waitingMembers.length === 0 &&
    blockedMembers.length === 0 &&
    activeTasks.length === 0 &&
    pendingTasks.length === 0 &&
    blockedTasks.length === 0 &&
    snapshot.alerts.length === 0 &&
    activeSlices.length === 0
  const isRetiredRun = selectedRun?.retired === true ||
    (snapshot.runs.length > 0 && snapshot.runs.every((r) => r.retired) && workingMembers.length === 0 && blockedMembers.length === 0 && activeTasks.length === 0) ||
    runConcluded

  if (!isRetiredRun && (blockedTasks.length > 0 || blockedMembers.length > 0)) {
    const blockedTask = blockedTasks[0] ?? null
    const taskOwner = resolveOwnerForTask(blockedTask)
    const ownerMember = blockedTask ? taskOwner.member : (blockedMembers[0] ?? null)
    const targetSlice = blockedTask ? taskOwner.slice : resolveSliceForMember(ownerMember)
    const blockedPost = (blockedTask ? posts.find((p) => p.taskId === blockedTask.id) : null) ??
      (ownerMember ? posts.find((p) => p.member === ownerMember.key || p.recipient === ownerMember.key) : null) ??
      null
    const targetLabel = targetSlice?.label || ownerMember?.label || '当前运行'
    const body = blockedTask
      ? `派工受阻：${blockedTask.title}${blockedTask.summary && blockedTask.summary !== blockedTask.title ? `（${blockedTask.summary}）` : ''}`
      : `${displayHandle(ownerMember!)} 处于受阻状态，请查看交接或核对证据。`
    const sourceLine = blockedPost
      ? [postReference(blockedPost), formatClock(blockedPost.at, now)].filter(Boolean).join(' · ')
      : targetSlice?.head
        ? [targetSlice.head, snapshot.at !== null ? formatClock(snapshot.at, now) : null].filter(Boolean).join(' · ')
        : snapshot.at !== null
          ? `快照 ${formatClock(snapshot.at, now)}`
          : null
    const secondBlockedSlice = blockedTasks.slice(1)
      .map((t) => resolveOwnerForTask(t).slice)
      .find((s) => s && s.key !== targetSlice?.key) ?? null
    return {
      kind: 'blocked',
      tone: 'danger',
      title: `运行受阻 · ${targetLabel}`,
      body,
      sourceLine,
      slice: targetSlice,
      nextPendingSliceKey: secondBlockedSlice?.key ?? null,
      postId: blockedPost?.id ?? null,
      otherCount: Math.max(0, blockedTasks.length - 1),
      externalAlertCount
    }
  }

  if (!isRetiredRun && (workingMembers.length > 0 || activeTasks.length > 0 || activeSlices.length > 0)) {
    const activeTask = activeTasks[0] ?? null
    const activeOwner = resolveOwnerForTask(activeTask)
    const workingChildSlice = workingMembers
      .map((m) => resolveSliceForMember(m))
      .find((s): s is Slice => Boolean(s && !isReadOnlyMainSlice(s))) ?? null
    const fallbackChildSlice = activeSlices[0] ?? currentSlices.find((s) => !isReadOnlyMainSlice(s)) ?? null
    const primarySlice = activeTask
      ? activeOwner.slice
      : (workingChildSlice ?? fallbackChildSlice ?? resolveSliceForMember(workingMembers[0]) ?? null)
    const latestPost = posts[0] ?? null
    const countLabel = workingMembers.length > 0
      ? `${workingMembers.length} 人工作中`
      : activeTasks.length > 0
        ? `${activeTasks.length} 项派工进行中`
        : primarySlice?.label ?? '推进中'
    const body = activeTask
      ? `正在推进：${activeTask.title}`
      : primarySlice && !isReadOnlyMainSlice(primarySlice)
        ? `${primarySlice.label} 当前处于${primarySlice.stage !== null ? STAGE_LABELS[primarySlice.stage] : '活跃阶段'}。`
        : primarySlice && isReadOnlyMainSlice(primarySlice)
          ? '主控会话正在协调推进，暂无子工作树在运行。'
          : '成员正在处理当前运行任务。'
    const sourceLine = latestPost
      ? [postReference(latestPost), formatClock(latestPost.at, now)].filter(Boolean).join(' · ')
      : snapshot.at !== null
        ? `快照 ${formatClock(snapshot.at, now)}`
        : null
    return {
      kind: 'active',
      tone: 'active',
      title: `进行中 · ${countLabel}`,
      body,
      sourceLine,
      slice: primarySlice,
      nextPendingSliceKey: null,
      postId: latestPost?.id ?? null,
      otherCount: 0,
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
      body: selectedRun?.retired === true
        ? '当前运行关联的工作树均已退出，可回看历史交接与证据。'
        : '当前运行派工均已结束，无活跃子工作树，可回看历史交接与证据。',
      sourceLine: selectedRun?.at !== null && selectedRun?.at !== undefined
        ? `运行时间 ${formatClock(selectedRun.at, now)}`
        : snapshot.at !== null
          ? `快照 ${formatClock(snapshot.at, now)}`
          : null,
      slice: primarySlice,
      nextPendingSliceKey: null,
      postId: latestPost?.id ?? null,
      otherCount: 0,
      externalAlertCount
    }
  }

  const reportedTasks = snapshot.tasks.filter((t) => taskStateBadge(t).kind === 'reported').length
  const allReported = snapshot.tasks.length > 0 && reportedTasks === snapshot.tasks.length
  const primarySlice = preferNonMainSlice(visibleSlices(snapshot))
  return {
    kind: 'idle',
    tone: 'neutral',
    title: allReported ? '全部已回报' : '当前空闲',
    body: allReported
      ? `本次 ${reportedTasks} 项派工均已回报（尚待独立验审确认），可核对证据或发起下一步。`
      : '当前没有活跃派工或待处理提醒。',
    sourceLine: snapshot.at !== null ? `快照 ${formatClock(snapshot.at, now)}` : null,
    slice: primarySlice,
    nextPendingSliceKey: null,
    postId: posts[0]?.id ?? null,
    otherCount: 0,
    externalAlertCount
  }
}

export function pickKeyHandoffs(snapshot: Snapshot, limit = 8): BoardPost[] {
  const posts = newestBoard(snapshot)
  if (!posts.length || limit <= 0) return []
  const selectedIds = new Set<string>()

  const latestExecByKey = new Set<string>()
  for (const post of posts) {
    if (post.kind !== 'inbox') continue
    const groupKey = post.taskId ?? post.dispatchId
    if (!groupKey || latestExecByKey.has(groupKey)) continue
    if (/^(worker_done|escalation|question|ask)$/i.test(post.type)) {
      latestExecByKey.add(groupKey)
      selectedIds.add(post.id)
    }
  }

  const roster = normalizedRoster(snapshot)
  const resolvedTaskKind = new Map(
    snapshot.tasks.map((task) => [task.id, resolveEffectiveTaskState(task, snapshot.tasks, roster).kind])
  )
  const blockedTaskKeys = new Set<string>()
  for (const task of snapshot.tasks) {
    if (resolvedTaskKind.get(task.id) === 'blocked') blockedTaskKeys.add(task.id)
  }
  for (const post of posts) {
    if (post.kind !== 'inbox') continue
    const isBlockedPost = /^(escalation)$/i.test(post.type) ||
      /^(fail|failed|blocked|rejected)$/i.test(post.outcome ?? '')
    if (!isBlockedPost) continue
    const taskKind = post.taskId ? resolvedTaskKind.get(post.taskId) : undefined
    if (taskKind === 'superseded' || taskKind === 'archived-failed') continue
    if (post.taskId) blockedTaskKeys.add(post.taskId)
    if (post.dispatchId) blockedTaskKeys.add(post.dispatchId)
  }
  if (blockedTaskKeys.size > 0) {
    const oldestFirst = [...posts].reverse()
    for (const key of blockedTaskKeys) {
      const candidates = oldestFirst.filter((p) => p.kind === 'inbox' && (p.taskId === key || p.dispatchId === key))
      const original = candidates.find((p) => /^(dispatch|assignment|worker_start)/i.test(p.type)) ?? candidates[0]
      if (original) selectedIds.add(original.id)
    }
  }

  const latestReviewBySlice = new Set<string>()
  const circuitTriggerBySlice = new Set<string>()
  for (const post of posts) {
    if (post.kind !== 'review' && post.kind !== 'unlock') continue
    const sliceKey = post.sliceKey ?? '__default__'
    if (!latestReviewBySlice.has(sliceKey)) {
      latestReviewBySlice.add(sliceKey)
      selectedIds.add(post.id)
    }
    const isCircuitTrigger = post.kind === 'review' &&
      post.round !== null && post.round >= CIRCUIT_LIMIT &&
      (post.type.toUpperCase() === 'REJECTED' || post.outcome?.toUpperCase() === 'FAIL')
    if (isCircuitTrigger && !circuitTriggerBySlice.has(sliceKey)) {
      circuitTriggerBySlice.add(sliceKey)
      selectedIds.add(post.id)
    }
  }

  const situation = pickPrimarySituation(snapshot)
  if (situation.postId) selectedIds.add(situation.postId)

  return posts.filter((p) => selectedIds.has(p.id)).slice(0, limit)
}

export function nextStepSuggestion(slice: Slice): string {
  if (isReadOnlyMainSlice(slice)) {
    return '主工作树 main 仅用于只读协调与派发，不在 main 上直接提交或验审。'
  }
  const circuit = (slice.failures !== null && slice.failures >= CIRCUIT_LIMIT) ||
    (slice.failuresLowerBound !== null && slice.failuresLowerBound >= CIRCUIT_LIMIT)
  if (circuit) {
    return slice.unlockable
      ? '先核对未通过原因与方案方向；确认必要后可申请解除熔断并重新发起终审。'
      : '连续失败已熔断，请在主工作区核对原因与解锁额度后再决定是否重置。'
  }
  const judgment = resolveSliceReviewJudgment(slice)
  if (judgment.kind === 'invalid-receipt') {
    return slice.verify === 'fail' || slice.verify === 'invalid'
      ? '本地验证未通过或验单无效导致原终审回执已失效，请先修复并重跑本地验证，再重新发起独立终审。'
      : '当前终审回执已失效，请核对验单与报告并基于当前 HEAD 重新发起独立终审。'
  }
  if (judgment.kind === 'invalid-report') {
    return '当前终审报告缺少有效结论，请核对报告并基于当前 HEAD 重新发起独立终审。'
  }
  if (judgment.kind === 'unsettled-fail') {
    return '先核验入账或根据终审意见修复代码并提交新 HEAD，重新运行验证后再发起独立终审。'
  }
  if (judgment.kind === 'settled-fail') {
    return '根据终审意见修复代码并提交新 HEAD，重新运行验证后再发起独立终审。'
  }
  if (slice.verify === 'fail' || slice.verify === 'invalid') {
    return '修复失败项并在当前 HEAD 重新运行本地验证签发有效验单。'
  }
  if (judgment.kind === 'settled-void') {
    return '当前终审轮次已作废（不计入熔断），请核对作废原因并基于当前 HEAD 重新发起独立终审。'
  }
  if (slice.verify === 'stale') {
    return '当前 HEAD 晚于验单提交，请重新运行本地验证更新验单。'
  }
  if (judgment.kind === 'unverified-pass') {
    return '运行终审核验命令签发当前 HEAD 的独立终审回执。'
  }
  if (judgment.kind === 'stale') {
    return slice.verify === 'pass'
      ? '当前 HEAD 本地验证已通过，请基于当前 HEAD 重新发起独立终审。'
      : '当前 HEAD 晚于终审回执，请重新验证并再次发起独立终审。'
  }
  if (judgment.kind === 'in-progress') {
    return '独立终审进行中，待终审报告落盘后运行终审核验。'
  }
  if (slice.tier === 'L3' && slice.stage === 0) {
    return '与负责人对齐 L3 三行边界并完成 Gate 1 确认后再开始实现。'
  }
  if (slice.stage === 5) {
    return slice.verify === 'pass' && judgment.kind === 'pass'
      ? '证据已齐备，可完成 Gate 2 人工放行与合并收口。'
      : '请先补齐当前 HEAD 的验证与终审回执，再进行 Gate 2 放行。'
  }
  if (slice.verify === 'pass' && judgment.kind === 'pass') {
    return '当前 HEAD 验审均已通过，可推送并创建 PR 或等待 CI 就绪。'
  }
  if (slice.verify === 'pass' && judgment.kind === 'not-started') {
    return '当前 HEAD 本地验证已通过，可发起跨家族独立终审。'
  }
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
      return { text: '已熔断', tone: 'danger' }
    case 'review-fail':
    case 'verify-fail':
      return { text: '未通过', tone: 'danger' }
    case 'blocked':
      return { text: '受阻', tone: 'danger' }
    case 'stale-head':
    case 'gate1':
    case 'gate2':
      return { text: '待确认', tone: 'warn' }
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
    snapshot.inboxScope.truncated ||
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
    snapshot.inboxScope.truncated ? `仅载入 ${snapshot.inboxScope.loadedRuns} / ${snapshot.inboxScope.totalRuns} 次运行消息` : null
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

export function formatSliceStageSummary(slice: Slice): string {
  if (isReadOnlyMainSlice(slice)) return '只读协调'
  const judgment = resolveSliceReviewJudgment(slice)
  const isLightweight = slice.tier === 'L1' || slice.tier === 'L2'
  if (slice.verify === 'pass' && judgment.kind === 'pass') {
    if (slice.stage === 5) return isLightweight ? '待合并收口' : '待 Gate 2 放行'
    if (slice.stage === 4) return 'PR 与 CI 监听'
    return '验审已通过'
  }
  if (slice.stage === null) return '阶段未知'
  if (isLightweight) {
    if (slice.stage === 0) return '准备开始'
    if (slice.stage === 5) return '待合并收口'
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
  const posts = newestBoard(snapshot).filter(
    (p) => (p.kind === 'review' || p.kind === 'unlock') && p.sliceKey === slice.key
  )
  if (posts.length > 0) {
    return posts.map((post) => ({
      id: post.id,
      kind: post.kind === 'unlock' ? 'unlock' : 'review',
      round: post.round,
      head: post.head,
      at: post.at,
      desc: describeReviewState({
        status: post.type,
        verdict: post.outcome,
        reasonCode: post.reasonCode,
        round: post.round,
        head: post.head,
        currentHead: slice.head,
        currentAssessment: slice.crossReview,
        tamperKind: post.tamperKind,
        unlock: post.unlock,
        unlockLimit: slice.unlockLimit
      })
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
        status: slice.lastRound.status,
        verdict: slice.lastRound.verdict,
        reasonCode: slice.lastRound.reasonCode,
        round: slice.lastRound.round,
        head: slice.lastRound.head,
        currentHead: slice.head,
        currentAssessment: slice.crossReview,
        unlockLimit: slice.unlockLimit
      })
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
    if (!desiredSet.has(child)) child.remove()
    child = next
  }
  let cursor = parent.firstChild
  for (const node of desired) {
    if (node === cursor) {
      cursor = cursor.nextSibling
    } else {
      parent.insertBefore(node, cursor)
    }
  }
}
