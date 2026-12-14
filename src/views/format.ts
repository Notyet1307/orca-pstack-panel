import { beePaletteFor, createBeeSvg, SVG_NS } from '../bees.ts'
import type { BeePaletteName } from '../bees.ts'
import { element } from '../frame.ts'
import { displayHandle, normalizedRoster } from '../graph-state.ts'
import type { UiState } from '../graph-state.ts'
import { CIRCUIT_LIMIT, STAGES, taskOutcome } from '../protocol.ts'
import type { AgentState, Assessment, BoardPost, EventKind, Role, RosterMember, Slice, Snapshot } from '../protocol.ts'

export const ASSESSMENT_LABELS: Record<Assessment, string> = {
  pass: '通过', fail: '失败', pending: '待核验', unknown: '未知', stale: '旧 HEAD', invalid: '证据不一致'
}
export const HEALTH_LABELS = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' } as const
export const SOURCE_LABELS = { available: '完整', partial: '仅部分可见', unknown: '未知' } as const
export const EVENT_LABELS: Record<EventKind, string> = {
  commit: '提交',
  'verify-pass': '验证通过',
  'verify-fail': '验证失败',
  'review-start': '终审派发',
  'review-pass': '终审通过',
  'review-fail': '终审失败',
  pr: '工作树已关联 PR',
  'ci-ready': 'Watch-PR 记录 CI 就绪'
}
export const ALERT_LABELS = {
  gate1: 'L3 Gate 1 待确认',
  circuit: '已记录连续三轮或以上终审失败',
  gate2: 'Watch-PR 记录待 Gate 2 放行'
} as const
export const ROLE_LABELS: Record<Role, string> = {
  main: 'Coordinator', implementer: 'Implementer', reviewer: 'Reviewer', 'watch-pr': 'Watch-PR', member: 'Member'
}
export const MEMBER_STATE_LABELS: Record<AgentState, string> = {
  working: '工作中', waiting: '等待中', blocked: '阻塞', done: '已完成', unknown: '未知'
}

export type MemberStatusTone = AgentState | 'retired'

export function memberStatusBadge(member: Pick<RosterMember, 'state' | 'retired'>): {
  label: string
  tone: MemberStatusTone
} {
  if (member.retired) return { label: '已退出', tone: 'retired' }
  return { label: MEMBER_STATE_LABELS[member.state], tone: member.state }
}

export const BOARD_KINDS = [
  { id: 'all', label: '全部' },
  { id: 'dispatch', label: '派发 / 交棒' },
  { id: 'question', label: '提问 / 回复' },
  { id: 'review', label: '终审' },
  { id: 'verify', label: '验证' },
  { id: 'done', label: '完成' }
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

export function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
}

export function formatDateTime(at: number | null): string {
  if (at === null) return '时间未知'
  return new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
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

export function sliceStatus(slice: Slice): { label: string; tone: 'done' | 'active' | 'blocked' | 'idle'; done: number; total: number } {
  const total = STAGES.length
  const blocked = (slice.failures !== null && slice.failures >= CIRCUIT_LIMIT) || slice.crossReview === 'fail' || slice.verify === 'fail'
  if (blocked) {
    return { label: 'Blocked', tone: 'blocked', done: Math.min(total - 1, Math.max(0, slice.stage ?? 0)), total }
  }
  if (slice.stage === 5) return { label: 'Gate 2', tone: 'active', done: 5, total }
  if (slice.stage === 4) return { label: 'In Review', tone: 'active', done: 4, total }
  if (slice.stage === 3) return { label: 'Active', tone: 'active', done: slice.crossReview === 'pass' ? 4 : 3, total }
  if (slice.stage === 2) return { label: 'Active', tone: 'active', done: 2, total }
  if (slice.stage === 1) return { label: 'Active', tone: 'active', done: 1, total }
  if (slice.stage === 0) return { label: 'Gate 1', tone: 'active', done: 0, total }
  return { label: 'Idle', tone: 'idle', done: 0, total }
}

export function visibleSlices(snapshot: Snapshot) {
  return snapshot.selectedRun ? snapshot.slices.filter((slice) => slice.runScope === 'current') : snapshot.slices
}

export function headerStatus(snapshot: Snapshot): { text: string; tone: 'is-live' | 'is-done' | 'is-warn' } {
  if (snapshot.availability === 'loading') return { text: 'Loading', tone: 'is-done' }
  if (snapshot.availability === 'unavailable') return { text: 'Unavailable', tone: 'is-warn' }
  if (snapshot.availability === 'no-project' || snapshot.availability === 'non-pstack') return { text: 'Idle', tone: 'is-done' }
  if (snapshot.selectedRun) {
    const selected = snapshot.runs.find((r) => r.id === snapshot.selectedRun)
    if (selected?.retired) return { text: 'Done', tone: 'is-done' }
  }
  const roster = normalizedRoster(snapshot)
  const hasActiveWork = roster.some((m) => !m.retired && ['working', 'waiting', 'blocked'].includes(m.state)) ||
    snapshot.tasks.some((t) => taskOutcome(t) === 'active') ||
    snapshot.alerts.length > 0
  if (snapshot.runs.length && snapshot.runs.every((r) => r.retired) && !hasActiveWork) {
    return { text: 'Done', tone: 'is-done' }
  }
  return hasActiveWork || visibleSlices(snapshot).some((slice) => !slice.main && slice.stage !== null)
    ? { text: 'Live', tone: 'is-live' }
    : { text: snapshot.runs.length ? 'Done' : 'Idle', tone: 'is-done' }
}

export function postReference(post: Pick<BoardPost, 'sequence' | 'round'>) {
  if (post.sequence !== null) return `#${post.sequence}`
  return post.round === null ? null : `终审 R${post.round}`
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

export function formatHandleLabel(raw: string, memberKey: string | null, roster: RosterMember[]): string {
  if (memberKey) {
    const match = roster.find((m) => m.key === memberKey)
    if (match) return `@${displayHandle(match)}`
  }
  if (raw === '@main' || raw === 'main') return '@coordinator'
  return raw.startsWith('@') ? raw : `@${raw}`
}

export function renderSourceNotice(snapshot: Snapshot): HTMLElement | null {
  const incomplete = snapshot.availability === 'unavailable' ||
    snapshot.orchestration !== 'available' ||
    snapshot.metrics !== 'available' ||
    snapshot.inboxScope.truncated
  if (!incomplete) return null
  const notice = element('div', undefined, `data-notice${snapshot.availability === 'unavailable' ? ' is-error' : ''}`)
  notice.setAttribute('role', 'status')
  const lead = snapshot.availability === 'unavailable'
    ? '项目来源不可用'
    : '部分数据源仅部分可见或未知'
  const details = [
    snapshot.inventoryTruncated ? '工作树清单不完整' : null,
    `编排 ${SOURCE_LABELS[snapshot.orchestration]}`,
    snapshot.metricsReason === 'size-limit' ? '指标超过读取上限' :
      snapshot.metricsReason === 'malformed' ? '指标包含无法读取的记录' : `指标 ${SOURCE_LABELS[snapshot.metrics]}`,
    snapshot.inboxScope.truncated ? `已载入 ${snapshot.inboxScope.loadedRuns}/${snapshot.inboxScope.totalRuns} 个运行的消息` : null,
    `本机健康 ${HEALTH_LABELS[snapshot.health]}`
  ].filter(Boolean)
  notice.append(element('strong', lead), element('span', details.join(' · '), 'muted'))
  return notice
}
