import { beePaletteFor, createBeeSvg, SVG_NS } from '../bees.ts'
import type { BeePaletteName } from '../bees.ts'
import { element } from '../frame.ts'
import { displayHandle, normalizedRoster } from '../graph-state.ts'
import type { UiState } from '../graph-state.ts'
import { CIRCUIT_LIMIT, CIRCUIT_UNLOCK_LIMIT, STAGES } from '../protocol.ts'
import type { AgentState, Assessment, BoardPost, CircuitReset, EventKind, Role, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'

export type SemanticTone = 'pass' | 'danger' | 'warn' | 'active' | 'neutral'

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

export const MEMBER_STATE_LABELS: Record<AgentState, string> = {
  working: '工作中',
  waiting: '等待中',
  blocked: '阻塞',
  done: '已回报',
  unknown: '未知'
}

export type MemberStatusTone = AgentState | 'retired'

export function memberStatusBadge(member: Pick<RosterMember, 'state' | 'retired'>): {
  label: string
  tone: MemberStatusTone
} {
  if (member.retired) return { label: '已退出', tone: 'retired' }
  return { label: MEMBER_STATE_LABELS[member.state], tone: member.state }
}

export function assessmentTone(assessment: Assessment): SemanticTone {
  if (assessment === 'pass') return 'pass'
  if (assessment === 'fail' || assessment === 'invalid') return 'danger'
  if (assessment === 'stale' || assessment === 'pending') return 'warn'
  return 'neutral'
}

export type TaskStateKind = 'pending' | 'active' | 'reported' | 'blocked' | 'cancelled' | 'unknown'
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
    label: '终审进行中',
    detail: () => '已派发独立终审，等待终审结论',
    tone: 'active',
    countsForBreaker: false,
    isVoid: false
  }],
  ['STARTED', {
    code: 'STARTED',
    label: '终审进行中',
    detail: () => '已派发独立终审，等待终审结论',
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

export function beeAvatar(palette: BeePaletteName, options: { size: number; sleeping?: boolean; retired?: boolean; large?: boolean }) {
  const wrap = element('span', undefined, `bee-avatar bee-bg-${palette}${options.large ? ' bee-lg' : ''}${options.retired ? ' bee-retired' : ''}`)
  wrap.setAttribute('aria-hidden', 'true')
  wrap.append(createBeeSvg(palette, { size: options.size, sleeping: options.sleeping, retired: options.retired }))
  return wrap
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

export function sliceStatus(slice: Slice): { label: string; tone: 'pass' | 'active' | 'warn' | 'blocked' | 'idle'; done: number; total: number } {
  const total = STAGES.length
  const circuit = (slice.failures !== null && slice.failures >= CIRCUIT_LIMIT) ||
    (slice.failuresLowerBound !== null && slice.failuresLowerBound >= CIRCUIT_LIMIT)
  const invalidEvidence = slice.crossReview === 'invalid' || slice.verify === 'invalid'
  const blocked = circuit || invalidEvidence || slice.crossReview === 'fail' || slice.verify === 'fail'
  if (blocked) {
    const label = circuit ? '已熔断' : invalidEvidence ? '证据不一致' : '受阻'
    return { label, tone: 'blocked', done: Math.min(total - 1, Math.max(0, slice.stage ?? 0)), total }
  }
  if (slice.verify === 'stale' || slice.crossReview === 'stale') {
    return { label: '旧 HEAD', tone: 'warn', done: Math.min(total - 1, Math.max(0, slice.stage ?? 2)), total }
  }
  if (slice.stage === 5) return { label: '待 Gate 2', tone: 'warn', done: 5, total }
  if (slice.stage === 4) return { label: '审核中', tone: 'active', done: 4, total }
  if (slice.stage === 3) {
    if (slice.crossReview === 'pass') {
      const verifiedPass = slice.verify === 'pass'
      return { label: '终审已通过', tone: verifiedPass ? 'pass' : 'active', done: 4, total }
    }
    if (slice.crossReview === 'pending') {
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

function newestBoard(snapshot: Snapshot): BoardPost[] {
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
    if (isCircuitSlice(slice, circuitAlerts)) {
      out.push({ priority: 1, kind: 'circuit', slice })
    } else if (slice.crossReview === 'fail' || slice.crossReview === 'invalid') {
      out.push({ priority: 2, kind: 'review-fail', slice })
    } else if (slice.verify === 'fail' || slice.verify === 'invalid') {
      out.push({ priority: 3, kind: 'verify-fail', slice })
    } else if (
      slice.verify === 'stale' ||
      slice.crossReview === 'stale' ||
      slice.lastRound?.status.toUpperCase() === 'UNVERIFIED_PASS'
    ) {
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
      const roundNum = slice.lastRound?.round ?? refPost?.round ?? slice.review
      const at = slice.lastRound?.at ?? refPost?.at ?? snapshot.at
      if (slice.crossReview === 'invalid') {
        const sourceLine = [
          '终审回执',
          slice.receiptHead ?? head,
          at !== null ? formatClock(at, now) : null
        ].filter(Boolean).join(' · ')
        return {
          kind: 'review-fail',
          tone: 'danger',
          title: `终审证据不一致 · ${slice.label}`,
          body: `当前 HEAD ${head} 的终审回执与工作树或验证回执摘要不一致，需重新终审。`,
          sourceLine,
          slice,
          nextPendingSliceKey,
          postId: refPost?.id ?? null,
          otherCount,
          externalAlertCount
        }
      }
      const roundDesc = slice.lastRound
        ? describeReviewState({ ...slice.lastRound, currentHead: slice.head, currentAssessment: slice.crossReview })
        : null
      const streak = slice.failures !== null ? `（连续 ${slice.failures} / ${CIRCUIT_LIMIT} 轮）` : ''
      const body = roundDesc && roundDesc.code !== 'VERIFIED/PASS'
        ? `${roundDesc.detail}${streak}`
        : `当前 HEAD 终审未通过${streak}，未载入具体失败原因。`
      const sourceLine = [
        roundNum !== null ? `终审 R${roundNum}` : '独立终审',
        slice.lastRound?.head ?? head,
        at !== null ? formatClock(at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'review-fail',
        tone: 'danger',
        title: `终审未通过 · ${slice.label}`,
        body,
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
      const unverified = slice.lastRound?.status.toUpperCase() === 'UNVERIFIED_PASS'
      const body = unverified
        ? '终审报告写明通过，但尚未完成核验回执（不计入熔断）。'
        : slice.verify === 'stale'
          ? `当前 HEAD ${head}，验单指向旧 HEAD ${slice.verifyHead ?? '未知'}，需重新验证。`
          : `当前 HEAD ${head}，终审回执指向旧 HEAD ${slice.receiptHead ?? '未知'}，需重新终审。`
      const at = slice.lastRound?.at ?? refPost?.at ?? snapshot.at
      const sourceLine = [
        unverified ? '通过待核验' : '旧 HEAD 需重验',
        head,
        at !== null ? formatClock(at, now) : null
      ].filter(Boolean).join(' · ')
      return {
        kind: 'stale-head',
        tone: 'warn',
        title: `${unverified ? '通过待核验' : '旧 HEAD 需重验'} · ${slice.label}`,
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
    return sliceByKey.get(member.slice) ?? snapshot.slices.find((s) => s.key === member.slice) ?? null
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
  const blockedMembers = roster.filter((m) => !m.retired && m.state === 'blocked')
  const activeTasks = snapshot.tasks.filter((t) => taskStateBadge(t).kind === 'active')
  const blockedTasks = snapshot.tasks.filter((t) => taskStateBadge(t).kind === 'blocked')
  const activeSlices = currentSlices.filter((s) => !s.main && s.stage !== null)

  const selectedRun = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const isRetiredRun = selectedRun?.retired === true ||
    (snapshot.runs.length > 0 && snapshot.runs.every((r) => r.retired) && workingMembers.length === 0 && blockedMembers.length === 0 && activeTasks.length === 0)

  if (!isRetiredRun && (blockedTasks.length > 0 || blockedMembers.length > 0)) {
    const blockedTask = blockedTasks[0] ?? null
    const taskOwner = resolveOwnerForTask(blockedTask)
    const ownerMember = taskOwner.member ?? blockedMembers[0] ?? null
    const targetSlice = taskOwner.slice ?? resolveSliceForMember(ownerMember)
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
    const primarySlice = activeOwner.slice ??
      resolveSliceForMember(workingMembers[0]) ??
      activeSlices[0] ??
      null
    const latestPost = posts[0] ?? null
    const countLabel = workingMembers.length > 0
      ? `${workingMembers.length} 人工作中`
      : activeTasks.length > 0
        ? `${activeTasks.length} 项派工进行中`
        : primarySlice?.label ?? '推进中'
    const body = activeTask
      ? `正在推进：${activeTask.title}`
      : primarySlice
        ? `${primarySlice.label} 当前处于${primarySlice.stage !== null ? STAGE_LABELS[primarySlice.stage] : '活跃阶段'}。`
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
    const primarySlice = visibleSlices(snapshot)[0] ?? null
    const latestPost = posts[0] ?? null
    return {
      kind: 'retired',
      tone: 'neutral',
      title: '已结束',
      body: '当前运行关联的工作树均已退出，可打开全宽画布回看历史交接与证据。',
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
  const primarySlice = visibleSlices(snapshot)[0] ?? null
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

  const blockedTaskKeys = new Set<string>()
  for (const task of snapshot.tasks) {
    if (taskStateBadge(task).kind === 'blocked') blockedTaskKeys.add(task.id)
  }
  for (const post of posts) {
    if (post.kind !== 'inbox') continue
    const isBlockedPost = /^(escalation)$/i.test(post.type) ||
      /^(fail|failed|blocked|rejected)$/i.test(post.outcome ?? '')
    if (!isBlockedPost) continue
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
  const circuit = (slice.failures !== null && slice.failures >= CIRCUIT_LIMIT) ||
    (slice.failuresLowerBound !== null && slice.failuresLowerBound >= CIRCUIT_LIMIT)
  if (circuit) {
    return slice.unlockable
      ? '先核对未通过原因与方案方向；确认必要后可申请解除熔断并重新发起终审。'
      : '连续失败已熔断，请在主工作区核对原因与解锁额度后再决定是否重置。'
  }
  if (slice.crossReview === 'fail' || slice.crossReview === 'invalid') {
    return '根据终审意见修复代码并提交新 HEAD，重新运行验证后再发起独立终审。'
  }
  if (slice.verify === 'fail' || slice.verify === 'invalid') {
    return '修复失败项并在当前 HEAD 重新运行本地验证签发有效验单。'
  }
  if (slice.verify === 'stale') {
    return '当前 HEAD 晚于验单提交，请重新运行本地验证更新验单。'
  }
  if (slice.crossReview === 'stale') {
    return '当前 HEAD 晚于终审回执，请重新验证并再次发起独立终审。'
  }
  if (slice.lastRound?.status.toUpperCase() === 'UNVERIFIED_PASS') {
    return '运行终审核验命令签发当前 HEAD 的独立终审回执。'
  }
  if (slice.tier === 'L3' && slice.stage === 0) {
    return '与负责人对齐 L3 三行边界并完成 Gate 1 确认后再开始实现。'
  }
  if (slice.stage === 5) {
    return slice.verify === 'pass' && slice.crossReview === 'pass'
      ? '证据已齐备，可完成 Gate 2 人工放行与合并收口。'
      : '请先补齐当前 HEAD 的验证与终审回执，再进行 Gate 2 放行。'
  }
  if (slice.verify === 'pass' && slice.crossReview === 'pass') {
    return '当前 HEAD 验审均已通过，可推送并创建 PR 或等待 CI 就绪。'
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

export function playbackTimerSignature(ui: UiState, posts: readonly { id: string; offsetMs: number }[]): string {
  const prevOffset = ui.cursor > 0 && ui.cursor - 1 < posts.length ? posts[ui.cursor - 1].offsetMs : ''
  const nextOffset = ui.cursor < posts.length ? posts[ui.cursor].offsetMs : ''
  return `${ui.cursor}:${ui.pacing}:${ui.speed}:${posts.length}:${prevOffset}:${nextOffset}`
}

export function sliceName(snapshot: Snapshot, key: string): string {
  return snapshot.slices.find((s) => s.key === key)?.label ?? '工作树'
}

export function memberPalette(member: Pick<RosterMember, 'role' | 'label' | 'key'>): BeePaletteName {
  return beePaletteFor(member.role, `${member.role}:${member.label}:${member.key}`)
}

export function paletteForHandle(from: string, memberKey: string | null, roster: RosterMember[]): BeePaletteName {
  if (memberKey) {
    const match = roster.find((m) => m.key === memberKey)
    if (match) return memberPalette(match)
  }
  const lower = from.replace(/^@/, '').toLowerCase()
  if (lower === 'main' || lower === 'coordinator') return 'coordinator'
  if (lower.includes('review')) return 'amber'
  if (lower.includes('watch')) return 'lavender'
  return beePaletteFor('implementer', lower)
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
