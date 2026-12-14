import { element, renderRuns, snapshotOrder } from '../frame.ts'
import { computeStepDelayMs, initialUiState, normalizedRoster, reduceUiState } from '../graph-state.ts'
import type { TabId, UiAction } from '../graph-state.ts'
import { emptySnapshot } from '../protocol.ts'
import type { Snapshot } from '../protocol.ts'
import { unlockConfirmation } from '../unlock-ui.ts'
import { renderBoard } from './board.ts'
import type { SwarmViewContext } from './context.ts'
import { ALERT_LABELS, formatClock, headerStatus, playbackTimerSignature, renderSourceNotice } from './format.ts'
import { renderGraph } from './graph.ts'
import { renderMembers } from './members.ts'
import { renderOverview } from './overview.ts'
import { renderSidebarContent } from './sidebar.ts'
import type { SwarmSurfaceConfig } from './surface.ts'

export function mountSwarmView(config: SwarmSurfaceConfig) {
  const isSidebar = config.id === 'panel'
  const titleEl = document.querySelector<HTMLElement>('#swarm-title')
  const statusPill = document.querySelector<HTMLElement>('#live-pill')!
  const snapshotTimeEl = document.querySelector<HTMLElement>('#snapshot-time')
  const projectSelect = document.querySelector<HTMLSelectElement>('#project')
  const projectBadge = document.querySelector<HTMLElement>('#canvas-project')
  const runSelect = document.querySelector<HTMLSelectElement>('#run')!
  const refreshBtn = document.querySelector<HTMLButtonElement>('#refresh')!
  const openCanvasBtn = document.querySelector<HTMLButtonElement>('#open-canvas')
  const feedbackEl = document.querySelector<HTMLElement>('#feedback')!
  const alertsEl = document.querySelector<HTMLElement>('#alerts')
  const contentEl = document.querySelector<HTMLElement>('#content')!
  const tabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  const boardCountEl = document.querySelector<HTMLElement>('#count-board')
  const membersCountEl = document.querySelector<HTMLElement>('#count-members')

  const accept = snapshotOrder()
  let pending = false
  let playTimer: ReturnType<typeof setTimeout> | undefined
  let playTimerSig = ''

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
    if (ctx.ui.playback !== 'playing' || ctx.ui.tab !== 'graph' || ctx.ui.unlockDialog !== 'closed') {
      clearPlayTimer()
      return
    }
    const sig = playbackTimerSignature(ctx.ui, ctx.snapshot.graph.posts)
    if (playTimer !== undefined && playTimerSig === sig) return
    clearPlayTimer()
    playTimerSig = sig
    const delay = computeStepDelayMs(ctx.snapshot.graph.posts, ctx.ui.cursor, ctx.ui.pacing, ctx.ui.speed)
    playTimer = setTimeout(() => {
      playTimer = undefined
      playTimerSig = ''
      dispatch({ type: 'tick' })
    }, delay)
  }

  function dispatch(action: UiAction, skipRender = false) {
    const next = reduceUiState(ctx.ui, action)
    if (next === ctx.ui) return
    if (action.type === 'switchTab') ctx.sidebarEvidenceSlice = null
    ctx.ui = next
    syncTabAttributes()
    syncPlayTimer()
    if (!skipRender) ctx.renderActiveTab()
  }

  function syncTabAttributes() {
    for (const button of tabButtons) {
      const selected = button.dataset.tab === ctx.ui.tab
      button.setAttribute('aria-selected', String(selected))
      button.tabIndex = selected ? 0 : -1
    }
    contentEl.setAttribute('aria-labelledby', `tab-${ctx.ui.tab}`)
  }

  function syncSourceNotice() {
    const existingNotice = contentEl.querySelector('.data-notice')
    const nextNotice = renderSourceNotice(ctx.snapshot)
    if (existingNotice && !nextNotice) existingNotice.remove()
    else if (nextNotice && !existingNotice) contentEl.prepend(nextNotice)
    else if (nextNotice && existingNotice) existingNotice.replaceWith(nextNotice)
  }

  function resetMounts() {
    ctx.graphMount = null
    ctx.boardMount = null
    ctx.membersMount = null
  }

  function renderActiveTab() {
    if (alertsEl) alertsEl.hidden = !ctx.snapshot.alerts.length || ctx.ui.tab !== 'overview'
    if (ctx.snapshot.availability === 'loading') {
      resetMounts()
      contentEl.replaceChildren(element('p', '正在读取项目进度…', 'empty-state'))
      return
    }
    if (ctx.snapshot.availability === 'non-pstack') {
      resetMounts()
      contentEl.replaceChildren(element('p', '当前项目未启用 pstack 工作流，可从上方切换 pstack 项目。', 'empty-state'))
      return
    }
    if (ctx.snapshot.availability === 'no-project') {
      resetMounts()
      contentEl.replaceChildren(element('p', config.noProjectMessage, 'empty-state'))
      return
    }
    if (ctx.snapshot.availability === 'unavailable' && !ctx.snapshot.project) {
      resetMounts()
      contentEl.replaceChildren(element('p', '项目来源不可用。', 'empty-state'))
      return
    }
    if (isSidebar) {
      resetMounts()
      renderSidebarContent(ctx)
      return
    }
    if (ctx.ui.tab === 'graph') {
      ctx.boardMount = null
      ctx.membersMount = null
      renderGraph(ctx)
      return
    }
    if (ctx.ui.tab === 'board') {
      ctx.graphMount = null
      ctx.membersMount = null
      renderBoard(ctx)
      return
    }
    if (ctx.ui.tab === 'members') {
      ctx.graphMount = null
      ctx.boardMount = null
      renderMembers(ctx)
      return
    }
    resetMounts()
    contentEl.replaceChildren()
    renderOverview(ctx)
  }

  function renderHeader() {
    const activeProject = ctx.snapshot.projects.find((p) => p.key === ctx.snapshot.project)
    const activeRun = ctx.snapshot.selectedRun ? ctx.snapshot.runs.find((r) => r.id === ctx.snapshot.selectedRun) : null
    if (titleEl) {
      titleEl.textContent = activeRun?.label || activeProject?.label || '协作画布'
    }
    if (projectBadge) {
      const parts = [
        activeProject?.label ?? (ctx.snapshot.availability === 'non-pstack' ? '非 pstack 工作流项目' : '未聚焦本机 Git 项目'),
        activeProject && ctx.snapshot.configuredReviewer ? `L3 终审 ${ctx.snapshot.configuredReviewer}` : null
      ].filter(Boolean)
      projectBadge.textContent = parts.join(' · ')
    }

    const pill = headerStatus(ctx.snapshot)
    statusPill.className = `status-pill is-${pill.tone}`
    statusPill.dataset.tone = pill.tone
    statusPill.replaceChildren(element('span', undefined, 'status-dot'), element('span', pill.text))

    if (snapshotTimeEl) {
      snapshotTimeEl.replaceChildren()
      if (ctx.snapshot.at !== null && ctx.snapshot.availability === 'ready') {
        snapshotTimeEl.append(document.createTextNode('快照 '), element('span', formatClock(ctx.snapshot.at), 'mono'))
      } else {
        snapshotTimeEl.textContent = ''
      }
      const goalTip = ctx.snapshot.goal || activeRun?.label || activeProject?.label || ''
      if (goalTip) snapshotTimeEl.title = goalTip
      else snapshotTimeEl.removeAttribute('title')
    }

    renderRuns(runSelect, ctx.snapshot)
    runSelect.disabled = pending || !ctx.snapshot.runs.length
    if (openCanvasBtn) openCanvasBtn.disabled = pending || ctx.snapshot.availability !== 'ready'

    if (projectSelect) {
      const follow = element('option', activeProject && !ctx.snapshot.pinned ? `跟随 · ${activeProject.label}` : '跟随聚焦项目')
      follow.value = ''
      const options = ctx.snapshot.projects.map((item) => {
        const option = element('option', item.label)
        option.value = item.key
        return option
      })
      if (ctx.snapshot.pinned && !options.some((o) => o.value === ctx.snapshot.pinned)) {
        const unavailable = element('option', '固定项目不可用')
        unavailable.value = ctx.snapshot.pinned
        unavailable.disabled = true
        options.push(unavailable)
      }
      projectSelect.replaceChildren(follow, ...options)
      projectSelect.value = ctx.snapshot.pinned ?? ''
      projectSelect.disabled = pending
    }

    const roster = normalizedRoster(ctx.snapshot)
    const activeMembers = roster.filter((m) => !m.retired).length
    if (boardCountEl) boardCountEl.textContent = ctx.snapshot.board.length ? String(ctx.snapshot.board.length) : ''
    if (membersCountEl) membersCountEl.textContent = String(activeMembers)

    if (alertsEl) {
      alertsEl.replaceChildren(...ctx.snapshot.alerts.map((alert) => {
        const tree = ctx.snapshot.slices.find((s) => s.key === alert.slice)
        const label = tree?.label ?? '工作树'
        const box = element('div', undefined, `alert-banner ${alert.kind}`)
        const copy = element('div', undefined, 'alert-copy')
        copy.append(
          element('span', '待处理', 'alert-tag'),
          element('strong', label),
          element('span', ALERT_LABELS[alert.kind], 'alert-text')
        )
        box.append(copy)
        if (alert.kind === 'circuit' && tree?.unlockable) {
          box.append(ctx.unlock.offer(alert.slice, label))
        }
        return box
      }))
      alertsEl.hidden = !ctx.snapshot.alerts.length || ctx.ui.tab !== 'overview'
    }
  }

  function redraw(next: Snapshot) {
    if (!accept(ctx.snapshot, next)) return
    ctx.unlock.update(next)
    if (next.project !== ctx.snapshot.project && next.availability !== 'loading') {
      ctx.expandedSlices.clear()
      ctx.expandedPosts.clear()
      ctx.boardMemberFilter = null
      ctx.boardTaskFilter = null
      ctx.boardQuery = ''
      ctx.memberQuery = ''
      ctx.sidebarEvidenceSlice = null
      ctx.sidebarTasksExpanded = false
    } else if (next.selectedRun !== ctx.snapshot.selectedRun) {
      ctx.boardMemberFilter = null
      ctx.boardTaskFilter = null
      ctx.sidebarEvidenceSlice = null
      ctx.sidebarTasksExpanded = false
    }
    ctx.snapshot = next
    ctx.ui = reduceUiState(ctx.ui, { type: 'snapshot', postCount: next.board.length })
    syncPlayTimer()
    renderHeader()
    renderActiveTab()
  }

  function selectTab(tab: TabId) {
    dispatch({ type: 'switchTab', tab })
  }

  async function openCanvas() {
    if (ctx.snapshot.availability !== 'ready') return
    if (openCanvasBtn) openCanvasBtn.disabled = true
    try {
      const { opened } = await orca.plugin.request('swarm.openCanvas', {})
      if (!opened) setStatus('无法打开全宽画布，请检查工作树及 .orca 指针。')
    } catch {
      setStatus('无法打开全宽画布。')
    } finally {
      if (openCanvasBtn) openCanvasBtn.disabled = pending || ctx.snapshot.availability !== 'ready'
    }
  }

  const unlock = unlockConfirmation(
    () => ctx.snapshot,
    redraw,
    setStatus,
    (dialogState) => {
      if (dialogState === 'open') dispatch({ type: 'unlockOpen' }, true)
      else if (dialogState === 'submitting') dispatch({ type: 'unlockSubmit' }, true)
      else if (ctx.ui.unlockDialog === 'submitting') dispatch({ type: 'unlockSettled' }, true)
      else dispatch({ type: 'unlockCancel' }, true)
    }
  )

  const ctx: SwarmViewContext = {
    surface: config.id,
    snapshot: emptySnapshot(),
    ui: initialUiState(0),
    contentEl,
    unlock,
    tasksExpanded: true,
    retiredExpanded: true,
    boardFiltersOpen: false,
    boardQuery: '',
    memberQuery: '',
    boardMemberFilter: null,
    boardTaskFilter: null,
    boardKindFilter: 'all',
    sidebarEvidenceSlice: null,
    sidebarTasksExpanded: false,
    sidebarHandoffMode: 'key',
    expandedSlices: new Set<string>(),
    expandedPosts: new Set<string>(),
    graphMount: null,
    boardMount: null,
    membersMount: null,
    setStatus,
    dispatch,
    renderActiveTab,
    syncSourceNotice,
    openCanvas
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
      setStatus('无法读取项目进度，请刷新后重试。')
      runSelect.value = ctx.snapshot.selectedRun ?? ''
      if (projectSelect) projectSelect.value = ctx.snapshot.pinned ?? ''
    } finally {
      pending = false
      refreshBtn.disabled = false
      runSelect.disabled = !ctx.snapshot.runs.length
      if (projectSelect) projectSelect.disabled = false
      if (openCanvasBtn) openCanvasBtn.disabled = ctx.snapshot.availability !== 'ready'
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
    openCanvasBtn.addEventListener('click', () => void openCanvas())
  }

  if (typeof window.matchMedia === 'function') {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (ctx.ui.tab === 'graph') renderActiveTab()
    })
  }

  orca.plugin.on('swarm.snapshot', redraw)
  syncTabAttributes()
  redraw(ctx.snapshot)
  void request(() => orca.plugin.request('swarm.get'))
}
