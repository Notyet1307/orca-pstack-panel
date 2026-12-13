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
  reduceUiState
} from './graph-state.ts'
import type { GraphPacing, GraphSpeed, TabId, UiAction, UiState } from './graph-state.ts'
import { renderGraphSvg, serializeGraphSvg } from './graph-svg.ts'
import { CIRCUIT_LIMIT, emptySnapshot, STAGES } from './protocol.ts'
import type { Assessment, BoardPost, Role, RosterMember, Slice, Snapshot, SwarmTask } from './protocol.ts'
import { appendFormattedText } from './safe-text.ts'
import { unlockConfirmation } from './unlock-ui.ts'

const ASSESSMENT_LABELS: Record<Assessment, string> = {
  pass: '通过', fail: '失败', pending: '待核验', unknown: '未知', stale: '旧 HEAD', invalid: '证据不一致'
}
const HEALTH_LABELS = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' } as const
const ALERT_LABELS = {
  gate1: 'L3 Gate 1 待确认',
  circuit: '已记录连续三轮或以上终审失败',
  gate2: 'Watch-PR 记录待 Gate 2 放行'
} as const
const ROLE_LABELS: Record<Role, string> = {
  main: 'Coordinator', implementer: 'Implementer', reviewer: 'Reviewer', 'watch-pr': 'Watch-PR', member: 'Member'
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

function isTaskDone(task: SwarmTask): boolean {
  return task.completedAt !== null || /^(done|completed|succeeded|verified|pass)$/i.test(task.state)
}

function isTaskFailed(task: SwarmTask): boolean {
  return /^(fail|failed|rejected|blocked|error|abandoned)$/i.test(task.state)
}

function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
}

function formatDateTime(at: number | null): string {
  if (at === null) return '时间未知'
  return new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function classifyPostKind(post: BoardPost): BoardKindFilter {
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

function sliceStatus(slice: Slice): { label: string; tone: 'done' | 'active' | 'blocked' | 'idle'; done: number; total: number } {
  const total = STAGES.length
  const blocked = (slice.failures !== null && slice.failures >= CIRCUIT_LIMIT) || slice.crossReview === 'fail' || slice.verify === 'fail'
  const passed = slice.verify === 'pass' && slice.crossReview === 'pass'
  const stageDone = slice.stage === null ? (passed ? total : 0) : Math.min(total, slice.stage + (passed ? 1 : 0))
  if (blocked) return { label: 'Blocked', tone: 'blocked', done: Math.max(1, stageDone), total }
  if (passed || slice.stage === total - 1) return { label: 'Done', tone: 'done', done: total, total }
  if (slice.stage !== null || slice.implementation !== null) return { label: 'Active', tone: 'active', done: Math.max(1, stageDone), total }
  return { label: 'Idle', tone: 'idle', done: 0, total }
}

function runIsLive(snapshot: Snapshot): boolean {
  if (snapshot.availability !== 'ready') return false
  if (snapshot.selectedRun) {
    const selected = snapshot.runs.find((r) => r.id === snapshot.selectedRun)
    if (selected?.retired) return false
  }
  const hasActiveWork = snapshot.roster.some((m) => !m.retired && (m.state === 'working' || m.state === 'waiting')) ||
    snapshot.members.some((m) => m.state === 'working' || m.state === 'waiting') ||
    snapshot.tasks.some((t) => !isTaskDone(t)) ||
    snapshot.alerts.length > 0
  if (snapshot.runs.length && snapshot.runs.every((r) => r.retired) && !hasActiveWork) return false
  return hasActiveWork || snapshot.slices.length > 0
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
  let tasksExpanded = true
  let retiredExpanded = true
  let boardFiltersOpen = false
  let boardQuery = ''
  let boardMemberFilter = ''
  let boardKindFilter: BoardKindFilter = 'all'
  let memberQuery = ''
  const expandedSlices = new Set<string>()
  const expandedPosts = new Set<string>()
  let lastGraphSvg: SVGSVGElement | null = null

  function setStatus(text: string) {
    feedbackEl.textContent = text
    feedbackEl.hidden = !text
  }

  function clearPlayTimer() {
    if (playTimer !== undefined) {
      clearTimeout(playTimer)
      playTimer = undefined
    }
  }

  function syncPlayTimer() {
    clearPlayTimer()
    if (ui.playback !== 'playing' || ui.tab !== 'graph' || ui.unlockDialog !== 'closed') return
    const delay = computeStepDelayMs(snapshot.graph.posts, ui.cursor, ui.pacing, ui.speed)
    playTimer = setTimeout(() => {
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

  function renderHeader() {
    const activeProject = snapshot.projects.find((p) => p.key === snapshot.project)
    const activeRun = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) : null
    titleEl.textContent = activeRun?.label || activeProject?.label || 'Pstack Swarm'
    if (projectBadge) {
      projectBadge.textContent = activeProject ? `${activeProject.label}${snapshot.configuredReviewer ? ` · L3 终审 ${snapshot.configuredReviewer}` : ''}` : '未聚焦本机 Git 项目'
    }
    const live = runIsLive(snapshot)
    statusPill.className = `status-pill ${live ? 'is-live' : 'is-done'}`
    statusPill.replaceChildren(element('span', undefined, 'status-dot'), element('span', live ? 'Live' : 'Done'))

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
    membersCountEl.textContent = String(activeMembers || roster.length)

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

  function renderGoalCard(roster: RosterMember[]): HTMLElement {
    const card = element('section', undefined, 'surface-card goal-card')
    card.append(element('p', 'GOAL', 'section-eyebrow'))
    const activeRun = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) : null
    const activeProject = snapshot.projects.find((p) => p.key === snapshot.project)
    const headline = snapshot.goal || activeRun?.label || (activeProject ? `${activeProject.label} · 并发交付与审核进展` : 'Pstack Swarm 交付总览')
    card.append(element('h2', headline, 'goal-title'))

    const doneTasks = snapshot.tasks.filter(isTaskDone).length
    const reviewPass = snapshot.slices.filter((s) => s.crossReview === 'pass').length
    const reviewFail = snapshot.slices.filter((s) => s.crossReview === 'fail').length
    const summaryParts = [
      snapshot.tasks.length ? `${doneTasks}/${snapshot.tasks.length} 项任务已完成` : `${snapshot.slices.length} 棵活跃工作树`,
      reviewFail ? `${reviewFail} 棵终审待修复` : reviewPass ? `${reviewPass} 棵跨家族终审通过` : snapshot.configuredReviewer ? `终审模型 ${snapshot.configuredReviewer}` : '跨家族终审待触发',
      `本机健康 ${HEALTH_LABELS[snapshot.health]}`,
      `${roster.filter((m) => !m.retired).length} 位活跃成员`
    ]
    card.append(element('p', summaryParts.join(' · '), 'goal-subtitle'))
    return card
  }

  function renderTasksCard(roster: RosterMember[]): HTMLElement {
    const card = element('section', undefined, 'surface-card tasks-card')
    const total = snapshot.tasks.length
    const done = snapshot.tasks.filter(isTaskDone).length
    const headerBtn = element('button', undefined, 'tasks-toggle')
    headerBtn.type = 'button'
    headerBtn.setAttribute('aria-expanded', String(tasksExpanded))

    const left = element('span', undefined, 'tasks-toggle-left')
    const badge = element('span', undefined, `task-icon ${total > 0 && done === total ? 'is-done' : 'is-active'}`)
    badge.append(iconSvg(total > 0 && done === total ? 'M4 8.2 L6.8 11 L12 5.4' : 'M8 3.5 A4.5 4.5 0 1 1 3.5 8', 13))
    const countText = element('span', undefined, 'tasks-count')
    countText.append(element('strong', `${done} of ${total}`), document.createTextNode(' tasks done'))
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
        const taskDone = isTaskDone(task)
        const taskFail = isTaskFailed(task)
        const stateIcon = element('span', undefined, `task-icon ${taskFail ? 'is-fail' : taskDone ? 'is-done' : 'is-active'}`)
        stateIcon.append(iconSvg(
          taskFail ? 'M5 5 L11 11 M11 5 L5 11' : taskDone ? 'M4 8.2 L6.8 11 L12 5.4' : 'M8 4.2 A3.8 3.8 0 1 1 4.2 8',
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
      slice.failures === null ? '连续 FAIL 状态未知' : `连续 FAIL ${slice.failures}（距熔断 ${Math.max(0, CIRCUIT_LIMIT - slice.failures)} 轮）`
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
      const list = element('ul', undefined, 'tsv-list')
      for (const row of rows.slice(0, 6)) {
        list.append(element('li', `${formatDateTime(row.at)} · ${row.phase} · ${row.result}`))
      }
      evidenceBox.append(list)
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
    contentEl.append(renderGoalCard(roster))
    contentEl.append(renderTasksCard(roster))

    const threadsSection = element('section', undefined, 'overview-group')
    threadsSection.append(element('h2', 'Threads', 'group-heading'))
    if (snapshot.slices.length) {
      for (const slice of snapshot.slices) threadsSection.append(renderSliceThreadCard(slice))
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
      threadsSection.append(element('p', '当前项目暂无活跃工作树或交付线程。', 'empty-inline'))
    }
    contentEl.append(threadsSection)

    const teamSection = element('section', undefined, 'overview-group')
    teamSection.append(element('h2', 'The team', 'group-heading'))
    const teamMembers = roster.filter((m) => !m.retired).sort((a, b) => Number(b.role === 'main') - Number(a.role === 'main'))
    const shown = teamMembers.length ? teamMembers.slice(0, 4) : roster.slice(0, 2)
    if (!shown.length) {
      teamSection.append(element('p', '暂无可确认的团队成员。', 'empty-inline'))
    } else {
      for (const member of shown) {
        const card = element('div', undefined, 'surface-card team-card')
        const latestPost = [...posts].reverse().find((p) => p.member === member.key || (member.role === 'main' && (p.from === '@main' || p.from === '@coordinator')))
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

  function renderBoard() {
    const roster = normalizedRoster(snapshot)
    const allPosts = chronologicalBoard(snapshot)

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
      renderBoardFeed(feedHost, roster, allPosts)
    })
    searchWrap.append(searchInput)

    const filterBtn = element('button', undefined, `icon-btn${boardFiltersOpen || boardMemberFilter || boardKindFilter !== 'all' ? ' is-active' : ''}`)
    filterBtn.type = 'button'
    filterBtn.setAttribute('aria-label', '筛选消息')
    filterBtn.setAttribute('aria-expanded', String(boardFiltersOpen))
    filterBtn.append(iconSvg('M2.5 4.5 H13.5 M4.5 8 H11.5 M6.5 11.5 H9.5', 15))
    filterBtn.addEventListener('click', () => {
      boardFiltersOpen = !boardFiltersOpen
      renderActiveTab()
    })
    searchRow.append(searchWrap, filterBtn)
    contentEl.append(searchRow)

    if (boardFiltersOpen || boardMemberFilter || boardKindFilter !== 'all') {
      const panel = element('div', undefined, 'filter-panel')
      const kindGroup = element('div', undefined, 'filter-chips')
      for (const item of BOARD_KINDS) {
        const chip = element('button', item.label, `filter-chip${boardKindFilter === item.id ? ' is-selected' : ''}`)
        chip.type = 'button'
        chip.setAttribute('aria-pressed', String(boardKindFilter === item.id))
        chip.addEventListener('click', () => {
          boardKindFilter = item.id
          renderActiveTab()
        })
        kindGroup.append(chip)
      }
      panel.append(kindGroup)

      const participants = new Set<string>()
      for (const post of allPosts) {
        participants.add(formatHandleLabel(post.from, post.member, roster))
        participants.add(formatHandleLabel(post.to, post.recipient, roster))
      }
      if (participants.size) {
        const memberGroup = element('div', undefined, 'filter-chips')
        const allChip = element('button', '全部成员', `filter-chip${!boardMemberFilter ? ' is-selected' : ''}`)
        allChip.type = 'button'
        allChip.setAttribute('aria-pressed', String(!boardMemberFilter))
        allChip.addEventListener('click', () => {
          boardMemberFilter = ''
          renderActiveTab()
        })
        memberGroup.append(allChip)
        for (const handle of participants) {
          const chip = element('button', handle, `filter-chip${boardMemberFilter === handle ? ' is-selected' : ''}`)
          chip.type = 'button'
          chip.setAttribute('aria-pressed', String(boardMemberFilter === handle))
          chip.addEventListener('click', () => {
            boardMemberFilter = boardMemberFilter === handle ? '' : handle
            renderActiveTab()
          })
          memberGroup.append(chip)
        }
        panel.append(memberGroup)
      }
      contentEl.append(panel)
    }

    const feedHost = element('div', undefined, 'board-feed')
    renderBoardFeed(feedHost, roster, allPosts)
    contentEl.append(feedHost)
  }

  function renderBoardFeed(host: HTMLElement, roster: RosterMember[], allPosts: BoardPost[]) {
    host.replaceChildren()
    const needle = boardQuery.trim().toLowerCase()
    const filtered = allPosts.filter((post) => {
      if (boardKindFilter !== 'all' && classifyPostKind(post) !== boardKindFilter) return false
      const fromLabel = formatHandleLabel(post.from, post.member, roster)
      const toLabel = formatHandleLabel(post.to, post.recipient, roster)
      if (boardMemberFilter) {
        const target = boardMemberFilter.toLowerCase()
        if (fromLabel.toLowerCase() !== target && toLabel.toLowerCase() !== target &&
            post.from.toLowerCase() !== target && post.to.toLowerCase() !== target) return false
      }
      if (needle) {
        const hay = `${fromLabel} ${toLabel} ${post.subject} ${post.body} ${post.type} ${post.outcome ?? ''}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })

    if (!filtered.length) {
      host.append(element('p', allPosts.length ? '没有符合筛选条件的消息。' : '当前运行暂无消息或终审记录。', 'empty-inline'))
      return
    }

    filtered.forEach((post, idx) => {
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
      const seqLabel = `#${post.sequence ?? idx + 1} · ${formatClock(post.at)}`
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

  function renderMembers() {
    const roster = normalizedRoster(snapshot)
    const posts = chronologicalBoard(snapshot)

    const searchWrap = element('div', undefined, 'search-field search-full')
    searchWrap.append(iconSvg('M11 11 L14 14 M7 11.5 A4.5 4.5 0 1 1 7 2.5 A4.5 4.5 0 0 1 7 11.5', 14))
    const input = element('input', undefined, 'search-input')
    input.type = 'search'
    input.placeholder = 'Search members'
    input.setAttribute('aria-label', '搜索成员')
    input.value = memberQuery
    input.addEventListener('input', () => {
      memberQuery = input.value
      renderMemberLists(listHost, roster, posts)
    })
    searchWrap.append(input)
    contentEl.append(searchWrap)

    const listHost = element('div', undefined, 'members-host')
    renderMemberLists(listHost, roster, posts)
    contentEl.append(listHost)
  }

  function renderMemberLists(host: HTMLElement, roster: RosterMember[], posts: BoardPost[]) {
    host.replaceChildren()
    const needle = memberQuery.trim().toLowerCase()
    const matches = (member: RosterMember) => {
      if (!needle) return true
      const task = snapshot.tasks.find((t) => t.members.includes(member.key))
      const hay = `@${displayHandle(member)} ${member.label} ${member.role} ${member.engine ?? ''} ${member.model ?? ''} ${task?.title ?? ''}`.toLowerCase()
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
      titleGroup.append(
        element('strong', `@${displayHandle(member)}`, 'member-handle'),
        element('span', roleSubtitle, 'member-role muted')
      )

      const memberPosts = posts.filter((p) => p.member === member.key || (member.role === 'main' && (p.from === '@main' || p.from === '@coordinator')))
      const lastPost = memberPosts.at(-1)
      const seq = lastPost ? `#${lastPost.sequence ?? posts.indexOf(lastPost) + 1}` : null
      const modelMeta = [member.engine, member.model].filter(Boolean).join('/') || (member.role === 'main' ? 'coordinator' : 'local')
      top.append(titleGroup, element('span', [modelMeta, seq].filter(Boolean).join(' · '), 'member-meta mono muted'))
      info.append(top)

      const summaryText = lastPost?.body || task?.summary || `${sliceName(member.slice)} · ${member.retired ? '已完成并退出' : member.state}`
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

    const activeList = element('div', undefined, 'member-list')
    for (const member of active) activeList.append(makeMemberCard(member))
    host.append(activeList)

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

  function renderGraph() {
    const scene = buildGraphScene(snapshot, ui)
    const wrap = element('div', undefined, 'graph-view')

    const playbackBar = element('div', undefined, 'graph-playback')
    const btnStart = element('button', undefined, 'ctrl-btn')
    btnStart.type = 'button'
    btnStart.setAttribute('aria-label', '回到起点')
    btnStart.disabled = ui.postCount === 0 || ui.cursor === 0
    btnStart.append(filledIconSvg('M3.5 3.5 H5 V12.5 H3.5 Z M12.5 3.5 L6.5 8 L12.5 12.5 Z', 13))
    btnStart.addEventListener('click', () => dispatch({ type: 'jumpStart' }))

    const btnPrev = element('button', undefined, 'ctrl-btn')
    btnPrev.type = 'button'
    btnPrev.setAttribute('aria-label', '上一步')
    btnPrev.disabled = ui.postCount === 0 || ui.cursor === 0
    btnPrev.append(iconSvg('M10 3.5 L5.5 8 L10 12.5', 14))
    btnPrev.addEventListener('click', () => dispatch({ type: 'stepBack' }))

    const isPlaying = ui.playback === 'playing'
    const btnPlay = element('button', undefined, 'ctrl-btn ctrl-play')
    btnPlay.type = 'button'
    btnPlay.setAttribute('aria-label', isPlaying ? '暂停回放' : '播放回放')
    btnPlay.disabled = ui.postCount === 0
    btnPlay.append(filledIconSvg(isPlaying ? 'M4.5 3.5 H7 V12.5 H4.5 Z M9 3.5 H11.5 V12.5 H9 Z' : 'M5 3.2 L12.5 8 L5 12.8 Z', 14))
    btnPlay.addEventListener('click', () => dispatch({ type: isPlaying ? 'pause' : 'play' }))

    const btnNext = element('button', undefined, 'ctrl-btn')
    btnNext.type = 'button'
    btnNext.setAttribute('aria-label', '下一步')
    btnNext.disabled = ui.postCount === 0 || ui.cursor >= ui.postCount
    btnNext.append(iconSvg('M6 3.5 L10.5 8 L6 12.5', 14))
    btnNext.addEventListener('click', () => dispatch({ type: 'stepForward' }))

    const slider = element('input', undefined, 'graph-scrubber')
    slider.type = 'range'
    slider.min = '0'
    slider.max = String(Math.max(1, ui.postCount))
    slider.value = String(ui.postCount === 0 ? 1 : ui.cursor)
    slider.disabled = ui.postCount === 0
    slider.setAttribute('aria-label', '消息时间轴进度')
    slider.addEventListener('input', () => dispatch({ type: 'scrub', cursor: Number(slider.value) }))

    const liveState = element('span', undefined, `graph-live ${ui.playback === 'live' ? 'is-live' : ''}`)
    liveState.append(
      element('span', undefined, 'status-dot'),
      element('span', ui.playback === 'live' ? 'Live' : ui.playback === 'playing' ? `${ui.cursor}/${ui.postCount}` : `Paused ${ui.cursor}/${ui.postCount}`)
    )

    playbackBar.append(btnStart, btnPrev, btnPlay, btnNext, slider, liveState)
    wrap.append(playbackBar)

    const controls = element('div', undefined, 'graph-controls')
    const stat = element('span', undefined, 'graph-stat')
    stat.append(
      element('strong', `${scene.visiblePostCount} posts`),
      element('span', ` over ${formatDuration(scene.spanMs)}`, 'muted')
    )

    const seg = element('div', undefined, 'segmented')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', '拓扑视图模式')
    for (const [mode, label] of [['hive', 'Hive'], ['mentions', 'Mentions']] as const) {
      const btn = element('button', label, `seg-btn${ui.mode === mode ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.setAttribute('aria-pressed', String(ui.mode === mode))
      btn.addEventListener('click', () => dispatch({ type: 'setMode', mode }))
      seg.append(btn)
    }

    const makeSwitch = (id: string, labelText: string, checked: boolean, onChange: (val: boolean) => void) => {
      const label = element('label', undefined, 'switch-control')
      label.htmlFor = id
      const input = element('input', undefined, 'switch-input')
      input.type = 'checkbox'
      input.id = id
      input.setAttribute('role', 'switch')
      input.checked = checked
      input.addEventListener('change', () => onChange(input.checked))
      label.append(input, element('span', undefined, 'switch-track'), element('span', labelText))
      return label
    }

    const hideSwitch = makeSwitch(`sw-hide-${surface}`, 'Hide inactive', ui.hideInactive, (value) => dispatch({ type: 'setHideInactive', value }))
    const expandSwitch = makeSwitch(`sw-expand-${surface}`, 'Expand @all', ui.expandAll, (value) => dispatch({ type: 'setExpandAll', value }))

    const pacingSelect = element('select', undefined, 'compact-select')
    pacingSelect.setAttribute('aria-label', '回放节奏')
    for (const [val, text] of [['even', 'Even pacing'], ['realtime', 'Real time']] as const) {
      const opt = element('option', text)
      opt.value = val
      pacingSelect.append(opt)
    }
    pacingSelect.value = ui.pacing
    pacingSelect.addEventListener('change', () => dispatch({ type: 'setPacing', pacing: pacingSelect.value as GraphPacing }))

    const speedSelect = element('select', undefined, 'compact-select')
    speedSelect.setAttribute('aria-label', '回放倍速')
    for (const val of [0.5, 1, 2] as const) {
      const opt = element('option', `${val}×`)
      opt.value = String(val)
      speedSelect.append(opt)
    }
    speedSelect.value = String(ui.speed)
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

    controls.append(stat, seg, hideSwitch, expandSwitch, pacingSelect, speedSelect, exportBtn)
    wrap.append(controls)

    const stage = element('div', undefined, 'graph-stage')
    if (!scene.nodes.length) {
      stage.append(element('p', '当前运行暂无可绘制的节点。', 'empty-inline'))
      lastGraphSvg = null
    } else {
      lastGraphSvg = renderGraphSvg(scene, ui.selectedNodeId, (nodeId) => dispatch({ type: 'selectNode', nodeId }), isDarkModeActive())
      stage.append(lastGraphSvg)
    }
    wrap.append(stage)

    if (ui.selectedNodeId) {
      const selectedNode = scene.nodes.find((n) => n.id === ui.selectedNodeId)
      if (selectedNode) {
        const bar = element('div', undefined, 'selection-bar')
        bar.append(element('span', `已选中 ${selectedNode.kind === 'member' ? `@${selectedNode.label}` : selectedNode.label}`))
        const jumpBtn = element('button', '在 Board 中筛选', 'ghost-btn')
        jumpBtn.type = 'button'
        jumpBtn.addEventListener('click', () => {
          if (selectedNode.kind === 'member') {
            boardMemberFilter = `@${selectedNode.label}`
            boardQuery = ''
          } else {
            boardMemberFilter = ''
            boardQuery = selectedNode.filterTerm
          }
          boardFiltersOpen = true
          dispatch({ type: 'switchTab', tab: 'board' })
        })
        const clearBtn = element('button', '清除', 'link-btn')
        clearBtn.type = 'button'
        clearBtn.addEventListener('click', () => dispatch({ type: 'selectNode', nodeId: null }))
        bar.append(jumpBtn, clearBtn)
        wrap.append(bar)
      }
    }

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

    contentEl.append(wrap)
  }

  function renderActiveTab() {
    alertsEl.hidden = !snapshot.alerts.length || ui.tab !== 'overview'
    contentEl.replaceChildren()
    if (snapshot.availability === 'loading') {
      contentEl.append(element('p', '正在读取项目进度…', 'empty-state'))
      return
    }
    if (snapshot.availability === 'no-project') {
      contentEl.append(element('p', surface === 'panel' ? '未聚焦本机 Git 项目。可从上方选择项目。' : '请从右侧栏选择本机 Git 项目。', 'empty-state'))
      return
    }
    if (snapshot.availability === 'unavailable' && !snapshot.project) {
      contentEl.append(element('p', '项目来源不可用或清单不完整。', 'empty-state'))
      return
    }
    if (ui.tab === 'overview') renderOverview()
    else if (ui.tab === 'board') renderBoard()
    else if (ui.tab === 'members') renderMembers()
    else if (ui.tab === 'graph') renderGraph()
  }

  function redraw(next: Snapshot) {
    if (!accept(snapshot, next)) return
    unlock.update(next)
    if (next.project !== snapshot.project && next.availability !== 'loading') {
      expandedSlices.clear()
      expandedPosts.clear()
      boardMemberFilter = ''
      boardQuery = ''
      memberQuery = ''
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
