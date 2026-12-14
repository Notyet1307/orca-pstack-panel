import { beePaletteFor, createBeeSvg, SVG_NS } from './bees.ts'
import type { BeePaletteName } from './bees.ts'
import { element, renderRuns, snapshotOrder } from './frame.ts'
import {
  buildGraphScene,
  chronologicalBoard,
  computeStepDelayMs,
  displayHandle,
  formatDuration,
  initialUiState,
  normalizedRoster,
  reduceUiState,
  taskOutcome
} from './graph-state.ts'
import type { GraphPacing, GraphSpeed, TabId, UiAction, UiState } from './graph-state.ts'
import { renderGraphSvg, serializeGraphSvg } from './graph-svg.ts'
import { CIRCUIT_LIMIT, emptySnapshot, STAGES } from './protocol.ts'
import type { AgentState, Assessment, BoardPost, EventKind, Role, RosterMember, Slice, Snapshot } from './protocol.ts'
import { appendFormattedText } from './safe-text.ts'
import { unlockConfirmation } from './unlock-ui.ts'

const ASSESSMENT_LABELS: Record<Assessment, string> = {
  pass: '通过', fail: '失败', pending: '待核验', unknown: '未知', stale: '旧 HEAD', invalid: '证据不一致'
}
const HEALTH_LABELS = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' } as const
const SOURCE_LABELS = { available: '完整', partial: '仅部分可见', unknown: '未知' } as const
const EVENT_LABELS: Record<EventKind, string> = {
  commit: '提交',
  'verify-pass': '验证通过',
  'verify-fail': '验证失败',
  'review-start': '终审派发',
  'review-pass': '终审通过',
  'review-fail': '终审失败',
  pr: '工作树已关联 PR',
  'ci-ready': 'Watch-PR 记录 CI 就绪'
}
const ALERT_LABELS = {
  gate1: 'L3 Gate 1 待确认',
  circuit: '已记录连续三轮或以上终审失败',
  gate2: 'Watch-PR 记录待 Gate 2 放行'
} as const
const ROLE_LABELS: Record<Role, string> = {
  main: 'Coordinator', implementer: 'Implementer', reviewer: 'Reviewer', 'watch-pr': 'Watch-PR', member: 'Member'
}
const MEMBER_STATE_LABELS: Record<AgentState, string> = {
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
const BOARD_KINDS = [
  { id: 'all', label: '全部' },
  { id: 'dispatch', label: '派发 / 交棒' },
  { id: 'question', label: '提问 / 回复' },
  { id: 'review', label: '终审' },
  { id: 'verify', label: '验证' },
  { id: 'done', label: '完成' }
] as const

type BoardKindFilter = typeof BOARD_KINDS[number]['id']

type BoardMemberFilter = { key: string; label: string; isMain: boolean }

type GraphMount = {
  root: HTMLElement
  btnStart: HTMLButtonElement
  btnPrev: HTMLButtonElement
  btnPlay: HTMLButtonElement
  btnNext: HTMLButtonElement
  slider: HTMLInputElement
  liveState: HTMLElement
  stat: HTMLElement
  segButtons: Map<'hive' | 'mentions', HTMLButtonElement>
  hideInput: HTMLInputElement
  expandInput: HTMLInputElement
  pacingSelect: HTMLSelectElement
  speedSelect: HTMLSelectElement
  stage: HTMLElement
  selectionHost: HTMLElement
}

type BoardMount = {
  root: HTMLElement
  searchInput: HTMLInputElement
  filterBtn: HTMLButtonElement
  filterHost: HTMLElement
  feedHost: HTMLElement
}

type MembersMount = {
  root: HTMLElement
  searchInput: HTMLInputElement
  listHost: HTMLElement
}

function iconSvg(pathD: string, size = 14, viewBox = '0 0 16 16'): SVGSVGElement {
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

function filledIconSvg(pathD: string, size = 14): SVGSVGElement {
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

function beeAvatar(palette: BeePaletteName, options: { size: number; sleeping?: boolean; retired?: boolean; large?: boolean }) {
  const wrap = element('span', undefined, `bee-avatar bee-bg-${palette}${options.large ? ' bee-lg' : ''}${options.retired ? ' bee-retired' : ''}`)
  wrap.setAttribute('aria-hidden', 'true')
  wrap.append(createBeeSvg(palette, { size: options.size, sleeping: options.sleeping, retired: options.retired }))
  return wrap
}

function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
}

function formatDateTime(at: number | null): string {
  if (at === null) return '时间未知'
  return new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function classifyPostKind(post: BoardPost): BoardKindFilter {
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

function isDarkModeActive(): boolean {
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

function visibleSlices(snapshot: Snapshot) {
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

export function mountSwarmSurface(surface: 'panel' | 'canvas') {
  const titleEl = document.querySelector<HTMLElement>('#swarm-title')!
  const statusPill = document.querySelector<HTMLElement>('#live-pill')!
  const projectSelect = document.querySelector<HTMLSelectElement>('#project')
  const projectBadge = document.querySelector<HTMLElement>('#canvas-project')
  const runSelect = document.querySelector<HTMLSelectElement>('#run')!
  const refreshBtn = document.querySelector<HTMLButtonElement>('#refresh')!
  const openCanvasBtn = document.querySelector<HTMLButtonElement>('#open-canvas')
  const feedbackEl = document.querySelector<HTMLElement>('#feedback')!
  const alertsEl = document.querySelector<HTMLElement>('#alerts')!
  const contentEl = document.querySelector<HTMLElement>('#content')!
  const tabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  const boardCountEl = document.querySelector<HTMLElement>('#count-board')!
  const membersCountEl = document.querySelector<HTMLElement>('#count-members')!

  const accept = snapshotOrder()
  let snapshot = emptySnapshot()
  let ui: UiState = initialUiState(0)
  let pending = false
  let playTimer: ReturnType<typeof setTimeout> | undefined
  let playTimerSig = ''
  let tasksExpanded = true
  let retiredExpanded = true
  let boardFiltersOpen = false
  let boardQuery = ''
  let boardMemberFilter: BoardMemberFilter | null = null
  let boardTaskFilter: { id: string; label: string } | null = null
  let boardKindFilter: BoardKindFilter = 'all'
  let memberQuery = ''
  const expandedSlices = new Set<string>()
  const expandedPosts = new Set<string>()
  let lastGraphSvg: SVGSVGElement | null = null
  let graphMount: GraphMount | null = null
  let boardMount: BoardMount | null = null
  let membersMount: MembersMount | null = null

  function setStatus(text: string) {
    feedbackEl.textContent = text
    feedbackEl.hidden = !text
  }

  function clearPlayTimer() {
    if (playTimer !== undefined) {
      clearTimeout(playTimer)
      playTimer = undefined
    }
    playTimerSig = ''
  }

  function syncPlayTimer() {
    if (ui.playback !== 'playing' || ui.tab !== 'graph' || ui.unlockDialog !== 'closed') {
      clearPlayTimer()
      return
    }
    const sig = playbackTimerSignature(ui, snapshot.graph.posts)
    if (playTimer !== undefined && playTimerSig === sig) return
    clearPlayTimer()
    playTimerSig = sig
    const delay = computeStepDelayMs(snapshot.graph.posts, ui.cursor, ui.pacing, ui.speed)
    playTimer = setTimeout(() => {
      playTimer = undefined
      playTimerSig = ''
      dispatch({ type: 'tick' })
    }, delay)
  }

  function dispatch(action: UiAction, skipRender = false) {
    const next = reduceUiState(ui, action)
    if (next === ui) return
    ui = next
    syncTabAttributes()
    syncPlayTimer()
    if (!skipRender) renderActiveTab()
  }

  const unlock = unlockConfirmation(
    () => snapshot,
    redraw,
    setStatus,
    (dialogState) => {
      if (dialogState === 'open') dispatch({ type: 'unlockOpen' }, true)
      else if (dialogState === 'submitting') dispatch({ type: 'unlockSubmit' }, true)
      else if (ui.unlockDialog === 'submitting') dispatch({ type: 'unlockSettled' }, true)
      else dispatch({ type: 'unlockCancel' }, true)
    }
  )

  function syncTabAttributes() {
    for (const button of tabButtons) {
      const selected = button.dataset.tab === ui.tab
      button.setAttribute('aria-selected', String(selected))
      button.tabIndex = selected ? 0 : -1
    }
    contentEl.setAttribute('aria-labelledby', `tab-${ui.tab}`)
  }

  function sliceName(key: string): string {
    return snapshot.slices.find((s) => s.key === key)?.label ?? '工作树'
  }

  function memberPalette(member: Pick<RosterMember, 'role' | 'label' | 'key'>): BeePaletteName {
    return beePaletteFor(member.role, `${member.role}:${member.label}:${member.key}`)
  }

  function paletteForHandle(from: string, memberKey: string | null, roster: RosterMember[]): BeePaletteName {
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

  function formatHandleLabel(raw: string, memberKey: string | null, roster: RosterMember[]): string {
    if (memberKey) {
      const match = roster.find((m) => m.key === memberKey)
      if (match) return `@${displayHandle(match)}`
    }
    if (raw === '@main' || raw === 'main') return '@coordinator'
    return raw.startsWith('@') ? raw : `@${raw}`
  }

  function syncSourceNotice() {
    const existingNotice = contentEl.querySelector('.data-notice')
    const nextNotice = renderSourceNotice()
    if (existingNotice && !nextNotice) existingNotice.remove()
    else if (nextNotice && !existingNotice) contentEl.prepend(nextNotice)
    else if (nextNotice && existingNotice) existingNotice.replaceWith(nextNotice)
  }

  function renderHeader() {
    const activeProject = snapshot.projects.find((p) => p.key === snapshot.project)
    const activeRun = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) : null
    titleEl.textContent = activeRun?.label || activeProject?.label || 'Pstack Swarm'
    if (projectBadge) {
      const parts = [
        activeProject?.label ?? (snapshot.availability === 'non-pstack' ? '非 pstack 工作流项目' : '未聚焦本机 Git 项目'),
        activeProject && snapshot.configuredReviewer ? `L3 终审 ${snapshot.configuredReviewer}` : null
      ].filter(Boolean)
      projectBadge.textContent = parts.join(' · ')
    }
    const pill = headerStatus(snapshot)
    statusPill.className = `status-pill ${pill.tone}`
    statusPill.replaceChildren(element('span', undefined, 'status-dot'), element('span', pill.text))

    renderRuns(runSelect, snapshot)
    runSelect.disabled = pending || !snapshot.runs.length
    if (openCanvasBtn) openCanvasBtn.disabled = pending || snapshot.availability !== 'ready'

    if (projectSelect) {
      const follow = element('option', activeProject && !snapshot.pinned ? `跟随 · ${activeProject.label}` : '跟随聚焦项目')
      follow.value = ''
      const options = snapshot.projects.map((item) => {
        const option = element('option', item.label)
        option.value = item.key
        return option
      })
      if (snapshot.pinned && !options.some((o) => o.value === snapshot.pinned)) {
        const unavailable = element('option', '固定项目不可用')
        unavailable.value = snapshot.pinned
        unavailable.disabled = true
        options.push(unavailable)
      }
      projectSelect.replaceChildren(follow, ...options)
      projectSelect.value = snapshot.pinned ?? ''
      projectSelect.disabled = pending
    }

    const roster = normalizedRoster(snapshot)
    const activeMembers = roster.filter((m) => !m.retired).length
    boardCountEl.textContent = snapshot.board.length ? String(snapshot.board.length) : ''
    membersCountEl.textContent = String(activeMembers)

    alertsEl.replaceChildren(...snapshot.alerts.map((alert) => {
      const tree = snapshot.slices.find((s) => s.key === alert.slice)
      const label = tree?.label ?? '工作树'
      const box = element('div', undefined, `alert-banner ${alert.kind}`)
      const copy = element('div', undefined, 'alert-copy')
      copy.append(
        element('span', 'NEEDS YOU', 'alert-tag'),
        element('strong', label),
        element('span', ALERT_LABELS[alert.kind], 'alert-text')
      )
      box.append(copy)
      if (alert.kind === 'circuit' && tree?.unlockable) {
        box.append(unlock.offer(alert.slice, label))
      }
      return box
    }))
    alertsEl.hidden = !snapshot.alerts.length || ui.tab !== 'overview'
  }

  function renderSourceNotice(): HTMLElement | null {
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

  function renderGoalCard(roster: RosterMember[]): HTMLElement {
    const card = element('section', undefined, 'surface-card goal-card')
    card.append(element('p', 'GOAL', 'section-eyebrow'))
    const activeRun = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) : null
    const activeProject = snapshot.projects.find((p) => p.key === snapshot.project)
    const headline = snapshot.goal || activeRun?.label || (activeProject ? `${activeProject.label} · 并发交付与审核进展` : 'Pstack Swarm 交付总览')
    card.append(element('h2', headline, 'goal-title'))

    const passedTasks = snapshot.tasks.filter((t) => taskOutcome(t) === 'passed').length
    const failedTasks = snapshot.tasks.filter((t) => taskOutcome(t) === 'failed').length
    const slices = visibleSlices(snapshot)
    const reviewPass = slices.filter((s) => s.crossReview === 'pass').length
    const reviewFail = slices.filter((s) => s.crossReview === 'fail').length
    const activeCount = roster.filter((m) => !m.retired).length
    const taskPart = snapshot.availability === 'unavailable'
      ? '工作树清单不可用'
      : snapshot.tasks.length
        ? failedTasks
          ? `${passedTasks}/${snapshot.tasks.length} 项任务通过 · ${failedTasks} 项失败`
          : `${passedTasks}/${snapshot.tasks.length} 项任务已完成`
        : `${slices.length} 棵工作树`
    const summaryParts = [
      taskPart,
      reviewFail ? `${reviewFail} 棵终审待修复` : reviewPass ? `${reviewPass} 棵跨家族终审通过` : snapshot.configuredReviewer ? `终审模型 ${snapshot.configuredReviewer}` : '跨家族终审待触发',
      `本机健康 ${HEALTH_LABELS[snapshot.health]}`,
      `编排 ${SOURCE_LABELS[snapshot.orchestration]}`,
      `指标 ${SOURCE_LABELS[snapshot.metrics]}`,
      `${activeCount} 位活跃成员`
    ]
    card.append(element('p', summaryParts.join(' · '), 'goal-subtitle'))
    return card
  }

  function renderTasksCard(roster: RosterMember[]): HTMLElement {
    const card = element('section', undefined, 'surface-card tasks-card')
    const total = snapshot.tasks.length
    const passed = snapshot.tasks.filter((t) => taskOutcome(t) === 'passed').length
    const failed = snapshot.tasks.filter((t) => taskOutcome(t) === 'failed').length
    const headerBtn = element('button', undefined, 'tasks-toggle')
    headerBtn.type = 'button'
    headerBtn.setAttribute('aria-expanded', String(tasksExpanded))

    const left = element('span', undefined, 'tasks-toggle-left')
    const allPassed = total > 0 && passed === total && failed === 0
    const badgeClass = failed > 0 ? 'is-fail' : allPassed ? 'is-done' : 'is-active'
    const badgePath = failed > 0 ? 'M5 5 L11 11 M11 5 L5 11' : allPassed ? 'M4 8.2 L6.8 11 L12 5.4' : 'M8 3.5 A4.5 4.5 0 1 1 3.5 8'
    const badge = element('span', undefined, `task-icon ${badgeClass}`)
    badge.append(iconSvg(badgePath, 13))
    const countText = element('span', undefined, 'tasks-count')
    countText.append(
      element('strong', `${passed} of ${total}`),
      document.createTextNode(failed > 0 ? ` tasks done · ${failed} failed` : ' tasks done')
    )
    left.append(badge, countText)

    const chevron = element('span', undefined, `chevron${tasksExpanded ? ' is-open' : ''}`)
    chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
    headerBtn.append(left, chevron)
    headerBtn.addEventListener('click', () => {
      tasksExpanded = !tasksExpanded
      renderActiveTab()
    })
    card.append(headerBtn)

    if (!tasksExpanded) return card
    const list = element('div', undefined, 'tasks-list')
    if (!snapshot.tasks.length) {
      list.append(element('p', '当前运行暂无可归属任务。', 'empty-inline'))
    } else {
      const rosterByKey = new Map(roster.map((m) => [m.key, m]))
      for (const task of snapshot.tasks) {
        const row = element('div', undefined, 'task-row')
        const outcome = taskOutcome(task)
        const stateIcon = element('span', undefined, `task-icon ${outcome === 'failed' ? 'is-fail' : outcome === 'passed' ? 'is-done' : 'is-active'}`)
        stateIcon.append(iconSvg(
          outcome === 'failed' ? 'M5 5 L11 11 M11 5 L5 11' : outcome === 'passed' ? 'M4 8.2 L6.8 11 L12 5.4' : 'M8 4.2 A3.8 3.8 0 1 1 4.2 8',
          12
        ))
        const body = element('div', undefined, 'task-body')
        body.append(element('div', task.title, 'task-title'))
        if (task.summary) body.append(element('div', task.summary, 'task-summary'))
        row.append(stateIcon, body)

        const assigneeId = task.members[0]
        const assignee = assigneeId ? rosterByKey.get(assigneeId) : undefined
        if (assignee) {
          const pill = element('span', undefined, 'assignee-pill')
          pill.append(createBeeSvg(memberPalette(assignee), { size: 16 }), element('span', displayHandle(assignee)))
          row.append(pill)
        }
        list.append(row)
      }
    }
    card.append(list)
    return card
  }

  function renderSliceThreadCard(slice: Slice): HTMLElement {
    const details = element('details', undefined, 'surface-card thread-card')
    details.open = expandedSlices.has(slice.key)
    details.addEventListener('toggle', () => {
      if (details.open) expandedSlices.add(slice.key)
      else expandedSlices.delete(slice.key)
    })

    const info = sliceStatus(slice)
    const summary = element('summary', undefined, 'thread-summary')
    const left = element('span', undefined, 'thread-main')
    const titleRow = element('span', undefined, 'thread-title-row')
    titleRow.append(
      element('span', undefined, `thread-dot is-${info.tone}`),
      element('strong', slice.label, 'thread-title'),
      element('span', info.label, `thread-status is-${info.tone}`)
    )
    if (slice.tier) titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))

    const subRow = element('span', undefined, 'thread-subtitle')
    const stageText = slice.stage === null ? '当前阶段未知' : STAGES[slice.stage]
    subRow.append(
      element('span', slice.head ?? 'HEAD 未知', 'mono'),
      document.createTextNode(` · 验证 ${ASSESSMENT_LABELS[slice.verify]} · 终审 ${ASSESSMENT_LABELS[slice.crossReview]} · `),
      element('span', stageText, 'stage-label')
    )
    const stageNodes = element('span', undefined, 'stage-nodes')
    stageNodes.setAttribute('aria-hidden', 'true')
    for (const idx of STAGES.keys()) {
      const doneStep = slice.stage !== null && idx < slice.stage
      stageNodes.append(element('span', undefined, idx === slice.stage ? 'current' : doneStep ? 'done' : undefined))
    }
    left.append(titleRow, subRow, stageNodes)

    const right = element('span', undefined, 'thread-progress')
    const bar = element('span', undefined, 'mini-progress')
    const fill = element('span', undefined, `mini-progress-fill is-${info.tone}`)
    fill.style.width = `${Math.round((info.done / info.total) * 100)}%`
    bar.append(fill)
    const arrow = element('span', undefined, 'thread-arrow')
    arrow.append(iconSvg('M6 4 L10 8 L6 12', 13))
    right.append(bar, element('span', `${info.done}/${info.total}`, 'mono muted'), arrow)

    summary.append(left, right)

    const body = element('div', undefined, 'thread-detail')
    const metaLine = `实现 ${slice.implementation === null ? '?' : `R${slice.implementation}`} · 终审 ${slice.review === null ? '?' : `R${slice.review}`}/3 · ${
      slice.failures !== null ? `连续 FAIL ${slice.failures}（距熔断 ${Math.max(0, CIRCUIT_LIMIT - slice.failures)} 轮）`
        : slice.failuresLowerBound !== null ? `连续 FAIL ≥${slice.failuresLowerBound}` : '连续 FAIL 状态未知'
    }`
    body.append(element('p', metaLine, 'detail-meta'))

    const pipeline = element('ol', undefined, 'pipeline')
    for (const [idx, label] of STAGES.entries()) {
      const skipped = idx === 0 && (slice.tier === 'L1' || slice.tier === 'L2')
      const completed = !skipped && slice.stage !== null && idx < slice.stage
      const active = !skipped && slice.stage === idx
      const li = element('li', skipped ? `${label} · 跳过` : label, skipped ? 'skipped' : active ? 'active' : completed ? 'completed' : undefined)
      if (active) li.setAttribute('aria-current', 'step')
      pipeline.append(li)
    }
    body.append(pipeline)

    const evidenceBox = element('div', undefined, 'evidence-strip')
    if (slice.report) {
      const r = slice.report
      evidenceBox.append(element(
        'p',
        `终审报告 ${ASSESSMENT_LABELS[r.verdict]} · 独立验收${r.independent ? '已记录' : '未知'} · 隐含决策${r.decisions ? '已记录' : '未知'} · 未覆盖项${r.gaps ? '已记录' : '未知'}`,
        'detail-meta'
      ))
    } else if (slice.tier === 'L3') {
      evidenceBox.append(element('p', `L3 Blast-Radius 独立验收待记录 · TSV 决策 ${slice.decisions} 条`, 'detail-meta'))
    }
    const rows = snapshot.decisions.filter((d) => d.slice === slice.key)
    if (rows.length) {
      evidenceBox.append(element('p', `TSV 决策记录（${rows.length} 条）`, 'evidence-subhead'))
      const list = element('ul', undefined, 'tsv-list')
      for (const row of rows) {
        list.append(element('li', `${formatDateTime(row.at)} · ${row.phase} · ${row.result}`))
      }
      evidenceBox.append(list)
    }
    const sliceEvents = snapshot.timeline.filter((ev) => ev.slice === slice.key)
    if (sliceEvents.length) {
      evidenceBox.append(element('p', `轮次事件（${sliceEvents.length} 条）`, 'evidence-subhead'))
      const evList = element('ul', undefined, 'tsv-list')
      for (const ev of sliceEvents) {
        const meta = [formatDateTime(ev.at), ev.head, ev.round ? `终审 R${ev.round}` : null].filter(Boolean).join(' · ')
        evList.append(element('li', `${EVENT_LABELS[ev.kind]} · ${meta}`))
      }
      evidenceBox.append(evList)
    }
    if (evidenceBox.childNodes.length) body.append(evidenceBox)

    if (slice.unlockable) {
      const actionRow = element('div', undefined, 'thread-actions')
      actionRow.append(unlock.offer(slice.key, slice.label))
      body.append(actionRow)
    }

    details.append(summary, body)
    return details
  }

  function renderOverview() {
    const roster = normalizedRoster(snapshot)
    const posts = chronologicalBoard(snapshot)
    const notice = renderSourceNotice()
    if (notice) contentEl.append(notice)
    contentEl.append(renderGoalCard(roster))
    contentEl.append(renderTasksCard(roster))

    const threadsSection = element('section', undefined, 'overview-group')
    threadsSection.append(element('h2', 'Threads', 'group-heading'))
    const slices = visibleSlices(snapshot)
    if (slices.length) {
      for (const slice of slices) threadsSection.append(renderSliceThreadCard(slice))
    } else if (snapshot.threads.length) {
      for (const thread of snapshot.threads) {
        const card = element('div', undefined, 'surface-card thread-fallback')
        const left = element('div', undefined, 'thread-main')
        const row = element('div', undefined, 'thread-title-row')
        row.append(element('span', undefined, 'thread-dot is-done'), element('strong', thread.subject, 'thread-title'), element('span', 'Done', 'thread-status is-done'))
        left.append(row, element('p', `${thread.posts.length} 条记录`, 'thread-subtitle'))
        const right = element('div', undefined, 'thread-progress')
        right.append(element('span', `${thread.posts.length}/${thread.posts.length}`, 'mono muted'))
        card.append(left, right)
        threadsSection.append(card)
      }
    } else {
      const msg = snapshot.availability === 'unavailable'
        ? '项目工作树清单不可用，无法确认交付线程。'
        : '当前项目暂无活跃工作树或交付线程。'
      threadsSection.append(element('p', msg, 'empty-inline'))
    }
    contentEl.append(threadsSection)

    if (snapshot.timeline.length) {
      const timelineSection = element('section', undefined, 'overview-group')
      timelineSection.append(element('h2', `Timeline · ${snapshot.timeline.length}`, 'group-heading'))
      const card = element('div', undefined, 'surface-card timeline-card')
      const list = element('ul', undefined, 'timeline-list')
      for (const ev of snapshot.timeline) {
        const li = element('li', undefined, 'timeline-row')
        const left = element('div', undefined, 'timeline-main')
        left.append(element('strong', EVENT_LABELS[ev.kind]), element('span', sliceName(ev.slice), 'muted'))
        const right = element('span', [formatDateTime(ev.at), ev.head, ev.round ? `终审 R${ev.round}` : null].filter(Boolean).join(' · '), 'mono muted')
        li.append(left, right)
        list.append(li)
      }
      card.append(list)
      timelineSection.append(card)
      contentEl.append(timelineSection)
    }

    const teamSection = element('section', undefined, 'overview-group')
    teamSection.append(element('h2', 'The team', 'group-heading'))
    const teamMembers = roster.filter((m) => !m.retired).sort((a, b) => Number(b.role === 'main') - Number(a.role === 'main'))
    const shown = teamMembers.length ? teamMembers.slice(0, 4) : roster.slice(0, 2)
    if (!shown.length) {
      teamSection.append(element('p', '暂无可确认的团队成员。', 'empty-inline'))
    } else {
      for (const member of shown) {
        const card = element('div', undefined, 'surface-card team-card')
        const latestPost = [...posts].reverse().find((p) => p.member === member.key || (member.role === 'main' && !p.member && (p.from === '@main' || p.from === '@coordinator')))
        const sleeping = member.role === 'main' && member.state !== 'working'
        card.append(beeAvatar(memberPalette(member), { size: 38, sleeping, retired: member.retired, large: true }))
        const copy = element('div', undefined, 'team-copy')
        const nameRow = element('div', undefined, 'team-name-row')
        nameRow.append(
          element('strong', member.role === 'main' ? 'Coordinator' : `@${displayHandle(member)}`, 'team-name'),
          element('span', [member.engine, member.model].filter(Boolean).join(' / ') || ROLE_LABELS[member.role], 'mono muted')
        )
        const latestText = latestPost?.body || latestPost?.subject || `${member.label} · ${member.retired ? '已归档' : member.state === 'working' ? '执行中' : '待命中'}`
        copy.append(nameRow, element('p', latestText, 'team-summary'))
        card.append(copy)
        teamSection.append(card)
      }
    }
    contentEl.append(teamSection)
  }

  function createBoardMount(): BoardMount {
    const root = element('div', undefined, 'board-view')
    const searchRow = element('div', undefined, 'search-bar-row')
    const searchWrap = element('div', undefined, 'search-field')
    searchWrap.append(iconSvg('M11 11 L14 14 M7 11.5 A4.5 4.5 0 1 1 7 2.5 A4.5 4.5 0 0 1 7 11.5', 14))
    const searchInput = element('input', undefined, 'search-input')
    searchInput.type = 'search'
    searchInput.placeholder = 'Search'
    searchInput.setAttribute('aria-label', '搜索消息')
    searchInput.value = boardQuery
    searchInput.addEventListener('input', () => {
      boardQuery = searchInput.value
      if (boardMount) renderBoardFeed(boardMount.feedHost, normalizedRoster(snapshot), chronologicalBoard(snapshot))
    })
    searchWrap.append(searchInput)

    const filterBtn = element('button', undefined, 'icon-btn')
    filterBtn.type = 'button'
    filterBtn.setAttribute('aria-label', '筛选消息')
    filterBtn.append(iconSvg('M2.5 4.5 H13.5 M4.5 8 H11.5 M6.5 11.5 H9.5', 15))
    filterBtn.addEventListener('click', () => {
      boardFiltersOpen = !boardFiltersOpen
      if (boardMount) updateBoardMount(boardMount)
    })
    searchRow.append(searchWrap, filterBtn)

    const filterHost = element('div', undefined, 'filter-host')
    const feedHost = element('div', undefined, 'board-feed')
    root.append(searchRow, filterHost, feedHost)
    return { root, searchInput, filterBtn, filterHost, feedHost }
  }

  function updateBoardMount(mount: BoardMount) {
    const roster = normalizedRoster(snapshot)
    const allPosts = chronologicalBoard(snapshot)
    if (mount.searchInput.value !== boardQuery) mount.searchInput.value = boardQuery
    const hasActiveFilter = Boolean(boardMemberFilter || boardTaskFilter || boardKindFilter !== 'all')
    mount.filterBtn.className = `icon-btn${boardFiltersOpen || hasActiveFilter ? ' is-active' : ''}`
    mount.filterBtn.setAttribute('aria-expanded', String(boardFiltersOpen))

    mount.filterHost.replaceChildren()
    if (boardFiltersOpen || hasActiveFilter) {
      const panel = element('div', undefined, 'filter-panel')
      if (boardTaskFilter) {
        const taskGroup = element('div', undefined, 'filter-chips')
        const taskChip = element('button', `任务：${boardTaskFilter.label} ×`, 'filter-chip is-selected')
        taskChip.type = 'button'
        taskChip.setAttribute('aria-label', `清除任务筛选 ${boardTaskFilter.label}`)
        taskChip.addEventListener('click', () => {
          boardTaskFilter = null
          updateBoardMount(mount)
        })
        taskGroup.append(taskChip)
        panel.append(taskGroup)
      }

      const kindGroup = element('div', undefined, 'filter-chips')
      for (const item of BOARD_KINDS) {
        const chip = element('button', item.label, `filter-chip${boardKindFilter === item.id ? ' is-selected' : ''}`)
        chip.type = 'button'
        chip.setAttribute('aria-pressed', String(boardKindFilter === item.id))
        chip.addEventListener('click', () => {
          boardKindFilter = item.id
          updateBoardMount(mount)
        })
        kindGroup.append(chip)
      }
      panel.append(kindGroup)

      const memberOptions: BoardMemberFilter[] = []
      const seenKeys = new Set<string>()
      const labelCounts = new Map<string, number>()
      const addParticipant = (key: string, label: string, isMain: boolean) => {
        if (seenKeys.has(key)) return
        seenKeys.add(key)
        const count = (labelCounts.get(label) ?? 0) + 1
        labelCounts.set(label, count)
        memberOptions.push({ key, label: count > 1 ? `${label} (${count})` : label, isMain })
      }
      for (const member of roster) {
        const hasPosts = allPosts.some((p) => postMatchesMemberFilter(p, { key: member.key, label: `@${displayHandle(member)}`, isMain: member.role === 'main' }))
        if (hasPosts) addParticipant(member.key, `@${displayHandle(member)}`, member.role === 'main')
      }
      if (boardMemberFilter && !seenKeys.has(boardMemberFilter.key)) {
        addParticipant(boardMemberFilter.key, boardMemberFilter.label, boardMemberFilter.isMain)
      }
      if (memberOptions.length) {
        const memberGroup = element('div', undefined, 'filter-chips')
        const allChip = element('button', '全部成员', `filter-chip${!boardMemberFilter ? ' is-selected' : ''}`)
        allChip.type = 'button'
        allChip.setAttribute('aria-pressed', String(!boardMemberFilter))
        allChip.addEventListener('click', () => {
          boardMemberFilter = null
          updateBoardMount(mount)
        })
        memberGroup.append(allChip)
        for (const opt of memberOptions) {
          const selected = boardMemberFilter?.key === opt.key
          const chip = element('button', opt.label, `filter-chip${selected ? ' is-selected' : ''}`)
          chip.type = 'button'
          chip.setAttribute('aria-pressed', String(selected))
          chip.addEventListener('click', () => {
            boardMemberFilter = selected ? null : opt
            updateBoardMount(mount)
          })
          memberGroup.append(chip)
        }
        panel.append(memberGroup)
      }
      mount.filterHost.append(panel)
    }

    renderBoardFeed(mount.feedHost, roster, allPosts)
  }

  function renderBoard() {
    if (boardMount && contentEl.contains(boardMount.root)) {
      syncSourceNotice()
      updateBoardMount(boardMount)
      return
    }
    contentEl.replaceChildren()
    const notice = renderSourceNotice()
    if (notice) contentEl.append(notice)
    boardMount = createBoardMount()
    contentEl.append(boardMount.root)
    updateBoardMount(boardMount)
  }

  function renderBoardFeed(host: HTMLElement, roster: RosterMember[], allPosts: BoardPost[]) {
    host.replaceChildren()
    const needle = boardQuery.trim().toLowerCase()
    const filtered = allPosts.filter((post) => {
      if (boardTaskFilter && post.taskId !== boardTaskFilter.id) return false
      if (boardKindFilter !== 'all' && classifyPostKind(post) !== boardKindFilter) return false
      if (boardMemberFilter && !postMatchesMemberFilter(post, boardMemberFilter)) return false
      if (needle) {
        const fromLabel = formatHandleLabel(post.from, post.member, roster)
        const toLabel = formatHandleLabel(post.to, post.recipient, roster)
        const hay = `${fromLabel} ${toLabel} ${post.subject} ${post.body} ${post.type} ${post.outcome ?? ''}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })

    if (!filtered.length) {
      host.append(element('p', allPosts.length ? '没有符合筛选条件的消息。' : '当前运行暂无消息或终审记录。', 'empty-inline'))
      return
    }

    filtered.forEach((post) => {
      const article = element('article', undefined, 'board-post')
      const fromLabel = formatHandleLabel(post.from, post.member, roster)
      const toLabel = formatHandleLabel(post.to, post.recipient, roster)
      const palette = paletteForHandle(post.from, post.member, roster)
      article.append(beeAvatar(palette, { size: 22 }))

      const right = element('div', undefined, 'post-content')
      const head = element('div', undefined, 'post-head')
      const route = element('div', undefined, 'post-route')
      route.append(element('strong', fromLabel), element('span', ' → ', 'muted'), element('span', toLabel, 'muted'))
      if (post.outcome) route.append(element('span', post.outcome, 'outcome-pill'))
      const seqLabel = [postReference(post), formatClock(post.at)].filter(Boolean).join(' · ')
      head.append(route, element('span', seqLabel, 'post-time mono muted'))
      right.append(head)

      const fullText = post.body || post.subject
      const isLong = fullText.length > 260 || fullText.split('\n').length > 5
      const expanded = expandedPosts.has(post.id)
      const bodyWrap = element('div', undefined, `post-body-wrap${isLong && !expanded ? ' is-clamped' : ''}`)
      if (post.subject && post.body && post.subject !== post.type && !post.body.startsWith(post.subject)) {
        bodyWrap.append(element('p', post.subject, 'post-subject'))
      }
      appendFormattedText(bodyWrap, fullText)
      right.append(bodyWrap)

      if (isLong) {
        const toggle = element('button', expanded ? '收起' : '展开全文', 'link-btn')
        toggle.type = 'button'
        toggle.addEventListener('click', () => {
          if (expandedPosts.has(post.id)) expandedPosts.delete(post.id)
          else expandedPosts.add(post.id)
          renderBoardFeed(host, roster, allPosts)
        })
        right.append(toggle)
      }

      article.append(right)
      host.append(article)
    })
  }

  function createMembersMount(): MembersMount {
    const root = element('div', undefined, 'members-view')
    const searchWrap = element('div', undefined, 'search-field search-full')
    searchWrap.append(iconSvg('M11 11 L14 14 M7 11.5 A4.5 4.5 0 1 1 7 2.5 A4.5 4.5 0 0 1 7 11.5', 14))
    const searchInput = element('input', undefined, 'search-input')
    searchInput.type = 'search'
    searchInput.placeholder = 'Search members'
    searchInput.setAttribute('aria-label', '搜索成员')
    searchInput.value = memberQuery
    searchInput.addEventListener('input', () => {
      memberQuery = searchInput.value
      if (membersMount) renderMemberLists(membersMount.listHost, normalizedRoster(snapshot), chronologicalBoard(snapshot))
    })
    searchWrap.append(searchInput)
    const listHost = element('div', undefined, 'members-host')
    root.append(searchWrap, listHost)
    return { root, searchInput, listHost }
  }

  function renderMembers() {
    if (membersMount && contentEl.contains(membersMount.root)) {
      syncSourceNotice()
      if (membersMount.searchInput.value !== memberQuery) membersMount.searchInput.value = memberQuery
      renderMemberLists(membersMount.listHost, normalizedRoster(snapshot), chronologicalBoard(snapshot))
      return
    }
    contentEl.replaceChildren()
    const notice = renderSourceNotice()
    if (notice) contentEl.append(notice)
    membersMount = createMembersMount()
    contentEl.append(membersMount.root)
    renderMemberLists(membersMount.listHost, normalizedRoster(snapshot), chronologicalBoard(snapshot))
  }

  function renderMemberLists(host: HTMLElement, roster: RosterMember[], posts: BoardPost[]) {
    host.replaceChildren()
    const needle = memberQuery.trim().toLowerCase()
    const matches = (member: RosterMember) => {
      if (!needle) return true
      const task = snapshot.tasks.find((t) => t.members.includes(member.key))
      const status = memberStatusBadge(member)
      const hay = `@${displayHandle(member)} ${member.label} ${member.role} ${member.state} ${status.label} ${member.engine ?? ''} ${member.model ?? ''} ${task?.title ?? ''}`.toLowerCase()
      return hay.includes(needle)
    }

    const active = roster.filter((m) => !m.retired && matches(m)).sort((a, b) => Number(b.role === 'main') - Number(a.role === 'main'))
    const retired = roster.filter((m) => m.retired && matches(m))

    const makeMemberCard = (member: RosterMember) => {
      const row = element('article', undefined, `member-row${member.retired ? ' is-retired' : ''}`)
      const sleeping = member.role === 'main' && member.state !== 'working'
      row.append(beeAvatar(memberPalette(member), { size: 28, sleeping, retired: member.retired }))

      const info = element('div', undefined, 'member-info')
      const top = element('div', undefined, 'member-top')
      const titleGroup = element('div', undefined, 'member-title-group')
      const task = snapshot.tasks.find((t) => t.members.includes(member.key))
      const roleSubtitle = member.role === 'main' ? 'Coordinator' : (task?.title || member.label || ROLE_LABELS[member.role])
      const status = memberStatusBadge(member)
      const statusPill = element('span', status.label, `member-state is-${status.tone}`)
      statusPill.dataset.memberState = status.tone
      titleGroup.append(
        element('strong', `@${displayHandle(member)}`, 'member-handle'),
        statusPill,
        element('span', roleSubtitle, 'member-role muted')
      )

      const memberPosts = posts.filter((p) => p.member === member.key || (member.role === 'main' && !p.member && (p.from === '@main' || p.from === '@coordinator')))
      const lastPost = memberPosts.at(-1)
      const seq = lastPost ? postReference(lastPost) : null
      const modelMeta = [member.engine, member.model].filter(Boolean).join('/') || (member.role === 'main' ? 'coordinator' : 'local')
      top.append(titleGroup, element('span', [modelMeta, seq].filter(Boolean).join(' · '), 'member-meta mono muted'))
      info.append(top)

      const summaryText = lastPost?.body || task?.summary || `${sliceName(member.slice)} · ${status.label}`
      info.append(element('p', summaryText, 'member-summary'))

      if (member.jump && !member.retired) {
        const focusBtn = element('button', member.jump === 'terminal' ? '定位终端' : '打开工作区', 'ghost-btn')
        focusBtn.type = 'button'
        const revision = snapshot.revision
        focusBtn.addEventListener('click', async () => {
          focusBtn.disabled = true
          try {
            const res = await orca.plugin.request('swarm.focus', { revision, key: member.key })
            setStatus(res.result === 'unavailable' ? '终端或工作区已不可用。' : '')
          } catch {
            setStatus('定位失败。终端或工作区不可用。')
          } finally {
            focusBtn.disabled = false
          }
        })
        info.append(focusBtn)
      }

      row.append(info)
      return row
    }

    if (!active.length && !retired.length) {
      host.append(element('p', roster.length ? '没有匹配的成员。' : '暂无可确认的成员。', 'empty-inline'))
      return
    }

    if (active.length) {
      const activeList = element('div', undefined, 'member-list')
      for (const member of active) activeList.append(makeMemberCard(member))
      host.append(activeList)
    }

    if (retired.length) {
      const divider = element('div', undefined, 'retired-section')
      const header = element('button', undefined, 'retired-toggle')
      header.type = 'button'
      header.setAttribute('aria-expanded', String(retiredExpanded))
      const label = element('span', undefined, 'retired-label')
      label.append(element('span', 'RETIRED'), element('span', String(retired.length), 'muted'))
      const chevron = element('span', undefined, `chevron${retiredExpanded ? ' is-open' : ''}`)
      chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
      header.append(label, chevron)
      header.addEventListener('click', () => {
        retiredExpanded = !retiredExpanded
        renderMemberLists(host, roster, posts)
      })
      divider.append(header)
      if (retiredExpanded) {
        const retiredList = element('div', undefined, 'member-list retired-list')
        for (const member of retired) retiredList.append(makeMemberCard(member))
        divider.append(retiredList)
      }
      host.append(divider)
    }
  }

  function createGraphMount(): GraphMount {
    const wrap = element('div', undefined, 'graph-view')
    const playbackBar = element('div', undefined, 'graph-playback')

    const btnStart = element('button', undefined, 'ctrl-btn')
    btnStart.type = 'button'
    btnStart.setAttribute('aria-label', '回到起点')
    btnStart.append(filledIconSvg('M3.5 3.5 H5 V12.5 H3.5 Z M12.5 3.5 L6.5 8 L12.5 12.5 Z', 13))
    btnStart.addEventListener('click', () => dispatch({ type: 'jumpStart' }))

    const btnPrev = element('button', undefined, 'ctrl-btn')
    btnPrev.type = 'button'
    btnPrev.setAttribute('aria-label', '上一步')
    btnPrev.append(iconSvg('M10 3.5 L5.5 8 L10 12.5', 14))
    btnPrev.addEventListener('click', () => dispatch({ type: 'stepBack' }))

    const btnPlay = element('button', undefined, 'ctrl-btn ctrl-play')
    btnPlay.type = 'button'
    btnPlay.addEventListener('click', () => dispatch({ type: ui.playback === 'playing' ? 'pause' : 'play' }))

    const btnNext = element('button', undefined, 'ctrl-btn')
    btnNext.type = 'button'
    btnNext.setAttribute('aria-label', '下一步')
    btnNext.append(iconSvg('M6 3.5 L10.5 8 L6 12.5', 14))
    btnNext.addEventListener('click', () => dispatch({ type: 'stepForward' }))

    const slider = element('input', undefined, 'graph-scrubber')
    slider.type = 'range'
    slider.min = '0'
    slider.setAttribute('aria-label', '消息时间轴进度')
    slider.addEventListener('input', () => dispatch({ type: 'scrub', cursor: Number(slider.value) }))

    const liveState = element('span', undefined, 'graph-live')
    playbackBar.append(btnStart, btnPrev, btnPlay, btnNext, slider, liveState)
    wrap.append(playbackBar)

    const controls = element('div', undefined, 'graph-controls')
    const stat = element('span', undefined, 'graph-stat')

    const seg = element('div', undefined, 'segmented')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', '拓扑视图模式')
    const segButtons = new Map<'hive' | 'mentions', HTMLButtonElement>()
    for (const [mode, label] of [['hive', 'Hive'], ['mentions', 'Mentions']] as const) {
      const btn = element('button', label, 'seg-btn')
      btn.type = 'button'
      btn.addEventListener('click', () => dispatch({ type: 'setMode', mode }))
      segButtons.set(mode, btn)
      seg.append(btn)
    }

    const makeSwitch = (id: string, labelText: string, onChange: (val: boolean) => void) => {
      const label = element('label', undefined, 'switch-control')
      label.htmlFor = id
      const input = element('input', undefined, 'switch-input')
      input.type = 'checkbox'
      input.id = id
      input.setAttribute('role', 'switch')
      input.addEventListener('change', () => onChange(input.checked))
      label.append(input, element('span', undefined, 'switch-track'), element('span', labelText))
      return { label, input }
    }

    const hideSw = makeSwitch(`sw-hide-${surface}`, 'Hide inactive', (value) => dispatch({ type: 'setHideInactive', value }))
    const expandSw = makeSwitch(`sw-expand-${surface}`, 'Expand @all', (value) => dispatch({ type: 'setExpandAll', value }))

    const pacingSelect = element('select', undefined, 'compact-select')
    pacingSelect.setAttribute('aria-label', '回放节奏')
    for (const [val, text] of [['even', 'Even pacing'], ['realtime', 'Real time']] as const) {
      const opt = element('option', text)
      opt.value = val
      pacingSelect.append(opt)
    }
    pacingSelect.addEventListener('change', () => dispatch({ type: 'setPacing', pacing: pacingSelect.value as GraphPacing }))

    const speedSelect = element('select', undefined, 'compact-select')
    speedSelect.setAttribute('aria-label', '回放倍速')
    for (const val of [0.5, 1, 2] as const) {
      const opt = element('option', `${val}×`)
      opt.value = String(val)
      speedSelect.append(opt)
    }
    speedSelect.addEventListener('change', () => dispatch({ type: 'setSpeed', speed: Number(speedSelect.value) as GraphSpeed }))

    const exportBtn = element('button', undefined, 'export-btn')
    exportBtn.type = 'button'
    exportBtn.append(iconSvg('M8 2.5 V10.5 M5 7.5 L8 10.5 L11 7.5 M3 13 H13', 13), element('span', 'Export SVG'))
    exportBtn.addEventListener('click', () => {
      if (!lastGraphSvg) return
      const xml = serializeGraphSvg(lastGraphSvg)
      const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'pstack-swarm-graph.svg'
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setStatus('已导出本地 SVG 拓扑图。')
    })

    controls.append(stat, seg, hideSw.label, expandSw.label, pacingSelect, speedSelect, exportBtn)
    wrap.append(controls)

    const stage = element('div', undefined, 'graph-stage')
    const selectionHost = element('div', undefined, 'selection-host')
    wrap.append(stage, selectionHost)

    const legend = element('div', undefined, 'graph-legend')
    const item1 = element('span', undefined, 'legend-item')
    item1.append(iconSvg('M2 8 H13 M9.5 4.5 L13 8 L9.5 11.5', 14), document.createTextNode('@mention, width = count'))
    const item2 = element('span', undefined, 'legend-item')
    item2.append(element('span', undefined, 'legend-dashed-arrow'), document.createTextNode('via @all'))
    const item3 = element('span', undefined, 'legend-item')
    item3.append(element('span', undefined, 'legend-dashed-pill'), document.createTextNode('posted with no mention'))
    const item4 = element('span', undefined, 'legend-item')
    item4.append(element('span', '@all 2', 'legend-all-pill'), document.createTextNode('@all posts, drawn by Expand @all'))
    legend.append(item1, item2, item3, item4)
    wrap.append(legend)

    return {
      root: wrap,
      btnStart,
      btnPrev,
      btnPlay,
      btnNext,
      slider,
      liveState,
      stat,
      segButtons,
      hideInput: hideSw.input,
      expandInput: expandSw.input,
      pacingSelect,
      speedSelect,
      stage,
      selectionHost
    }
  }

  function updateGraphMount(mount: GraphMount) {
    const scene = buildGraphScene(snapshot, ui)
    if (ui.selectedNodeId && !scene.nodes.some((n) => n.id === ui.selectedNodeId)) {
      ui = reduceUiState(ui, { type: 'reconcileSelection', visibleNodeIds: scene.nodes.map((n) => n.id) })
    }

    const isPlaying = ui.playback === 'playing'
    mount.btnStart.disabled = ui.postCount === 0 || ui.cursor === 0
    mount.btnPrev.disabled = ui.postCount === 0 || ui.cursor === 0
    mount.btnPlay.disabled = ui.postCount === 0
    mount.btnPlay.setAttribute('aria-label', isPlaying ? '暂停回放' : '播放回放')
    mount.btnPlay.replaceChildren(filledIconSvg(isPlaying ? 'M4.5 3.5 H7 V12.5 H4.5 Z M9 3.5 H11.5 V12.5 H9 Z' : 'M5 3.2 L12.5 8 L5 12.8 Z', 14))
    mount.btnNext.disabled = ui.postCount === 0 || ui.cursor >= ui.postCount

    const nextMax = String(Math.max(1, ui.postCount))
    const nextVal = String(ui.postCount === 0 ? 1 : ui.cursor)
    if (mount.slider.max !== nextMax) mount.slider.max = nextMax
    if (mount.slider.value !== nextVal) mount.slider.value = nextVal
    mount.slider.disabled = ui.postCount === 0

    mount.liveState.className = `graph-live ${ui.playback === 'live' ? 'is-live' : ''}`
    mount.liveState.replaceChildren(
      element('span', undefined, 'status-dot'),
      element('span', ui.playback === 'live' ? 'Live' : ui.playback === 'playing' ? `${ui.cursor}/${ui.postCount}` : `Paused ${ui.cursor}/${ui.postCount}`)
    )

    mount.stat.replaceChildren(
      element('strong', `${scene.visiblePostCount} posts`),
      element('span', ` over ${formatDuration(scene.spanMs)}`, 'muted')
    )

    for (const [mode, btn] of mount.segButtons) {
      const active = ui.mode === mode
      btn.className = `seg-btn${active ? ' is-active' : ''}`
      btn.setAttribute('aria-pressed', String(active))
    }
    mount.hideInput.checked = ui.hideInactive
    mount.expandInput.checked = ui.expandAll
    mount.pacingSelect.value = ui.pacing
    mount.speedSelect.value = String(ui.speed)

    mount.stage.replaceChildren()
    if (!scene.nodes.length) {
      mount.stage.append(element('p', '当前运行暂无可绘制的节点。', 'empty-inline'))
      lastGraphSvg = null
    } else {
      lastGraphSvg = renderGraphSvg(scene, ui.selectedNodeId, (nodeId) => dispatch({ type: 'selectNode', nodeId }), isDarkModeActive())
      mount.stage.append(lastGraphSvg)
    }

    mount.selectionHost.replaceChildren()
    if (ui.selectedNodeId) {
      const selectedNode = scene.nodes.find((n) => n.id === ui.selectedNodeId)
      if (selectedNode) {
        const bar = element('div', undefined, 'selection-bar')
        bar.append(element('span', `已选中 ${selectedNode.kind === 'member' ? `@${selectedNode.label}` : selectedNode.label}`))
        const jumpBtn = element('button', '在 Board 中筛选', 'ghost-btn')
        jumpBtn.type = 'button'
        jumpBtn.addEventListener('click', () => {
          if (selectedNode.kind === 'member') {
            boardMemberFilter = { key: selectedNode.id, label: `@${selectedNode.label}`, isMain: selectedNode.role === 'main' }
            boardTaskFilter = null
            boardQuery = ''
          } else {
            boardTaskFilter = { id: selectedNode.id, label: selectedNode.label }
            boardMemberFilter = null
            boardQuery = ''
          }
          boardFiltersOpen = true
          dispatch({ type: 'switchTab', tab: 'board' })
        })
        const clearBtn = element('button', '清除', 'link-btn')
        clearBtn.type = 'button'
        clearBtn.addEventListener('click', () => dispatch({ type: 'selectNode', nodeId: null }))
        bar.append(jumpBtn, clearBtn)
        mount.selectionHost.append(bar)
      }
    }
  }

  function renderGraph() {
    if (graphMount && contentEl.contains(graphMount.root)) {
      syncSourceNotice()
      updateGraphMount(graphMount)
      return
    }
    contentEl.replaceChildren()
    const notice = renderSourceNotice()
    if (notice) contentEl.append(notice)
    graphMount = createGraphMount()
    contentEl.append(graphMount.root)
    updateGraphMount(graphMount)
  }

  function resetMounts() {
    graphMount = null
    boardMount = null
    membersMount = null
  }

  function renderActiveTab() {
    alertsEl.hidden = !snapshot.alerts.length || ui.tab !== 'overview'
    if (snapshot.availability === 'loading') {
      resetMounts()
      contentEl.replaceChildren(element('p', '正在读取项目进度…', 'empty-state'))
      return
    }
    if (snapshot.availability === 'non-pstack') {
      resetMounts()
      contentEl.replaceChildren(element('p', '当前项目未启用 pstack 工作流。可从上方切换 pstack 项目。', 'empty-state'))
      return
    }
    if (snapshot.availability === 'no-project') {
      resetMounts()
      contentEl.replaceChildren(element('p', surface === 'panel' ? '未聚焦本机 Git 项目。可从上方选择项目。' : '请从右侧栏选择本机 Git 项目。', 'empty-state'))
      return
    }
    if (snapshot.availability === 'unavailable' && !snapshot.project) {
      resetMounts()
      contentEl.replaceChildren(element('p', '项目来源不可用。', 'empty-state'))
      return
    }
    if (ui.tab === 'graph') {
      boardMount = null
      membersMount = null
      renderGraph()
      return
    }
    if (ui.tab === 'board') {
      graphMount = null
      membersMount = null
      renderBoard()
      return
    }
    if (ui.tab === 'members') {
      graphMount = null
      boardMount = null
      renderMembers()
      return
    }
    resetMounts()
    contentEl.replaceChildren()
    renderOverview()
  }

  function redraw(next: Snapshot) {
    if (!accept(snapshot, next)) return
    unlock.update(next)
    if (next.project !== snapshot.project && next.availability !== 'loading') {
      expandedSlices.clear()
      expandedPosts.clear()
      boardMemberFilter = null
      boardTaskFilter = null
      boardQuery = ''
      memberQuery = ''
    } else if (next.selectedRun !== snapshot.selectedRun) {
      boardMemberFilter = null
      boardTaskFilter = null
    }
    snapshot = next
    ui = reduceUiState(ui, { type: 'snapshot', postCount: next.board.length })
    syncPlayTimer()
    renderHeader()
    renderActiveTab()
  }

  function selectTab(tab: TabId) {
    dispatch({ type: 'switchTab', tab })
  }

  tabButtons.forEach((button, index) => {
    button.addEventListener('click', () => selectTab(button.dataset.tab as TabId))
    button.addEventListener('keydown', (event) => {
      const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      const target = event.key === 'Home' ? tabButtons[0] : event.key === 'End' ? tabButtons.at(-1) :
        offset ? tabButtons[(index + offset + tabButtons.length) % tabButtons.length] : undefined
      if (!target) return
      event.preventDefault()
      selectTab(target.dataset.tab as TabId)
      target.focus()
    })
  })

  async function request(load: () => Promise<Snapshot>) {
    if (pending) return
    pending = true
    refreshBtn.disabled = true
    runSelect.disabled = true
    if (projectSelect) projectSelect.disabled = true
    if (openCanvasBtn) openCanvasBtn.disabled = true
    try {
      setStatus('')
      redraw(await load())
    } catch {
      setStatus('无法读取项目进度。请刷新后重试。')
      runSelect.value = snapshot.selectedRun ?? ''
      if (projectSelect) projectSelect.value = snapshot.pinned ?? ''
    } finally {
      pending = false
      refreshBtn.disabled = false
      runSelect.disabled = !snapshot.runs.length
      if (projectSelect) projectSelect.disabled = false
      if (openCanvasBtn) openCanvasBtn.disabled = snapshot.availability !== 'ready'
    }
  }

  refreshBtn.addEventListener('click', () => void request(() => orca.plugin.request('swarm.refresh')))
  runSelect.addEventListener('change', () => {
    const runId = runSelect.value || null
    void request(() => orca.plugin.request('swarm.selectRun', { runId }))
  })
  if (projectSelect) {
    projectSelect.addEventListener('change', () => {
      const key = projectSelect.value || null
      void request(() => orca.plugin.request('swarm.select', { key }))
    })
  }
  if (openCanvasBtn) {
    openCanvasBtn.addEventListener('click', async () => {
      openCanvasBtn.disabled = true
      try {
        const { opened } = await orca.plugin.request('swarm.openCanvas', {})
        if (!opened) setStatus('无法打开全宽画布。请检查工作树及 .orca 指针。')
      } catch {
        setStatus('无法打开全宽画布。')
      } finally {
        openCanvasBtn.disabled = pending || snapshot.availability !== 'ready'
      }
    })
  }

  if (typeof window.matchMedia === 'function') {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (ui.tab === 'graph') renderActiveTab()
    })
  }

  orca.plugin.on('swarm.snapshot', redraw)
  syncTabAttributes()
  redraw(snapshot)
  void request(() => orca.plugin.request('swarm.get'))
}
