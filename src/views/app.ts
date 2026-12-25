import { element, renderRuns, snapshotOrder } from '../frame.ts'
import {
  initialUiState,
  reduceUiState
} from '../graph-state.ts'
import type { TabId, UiAction } from '../graph-state.ts'
import { emptySnapshot } from '../protocol.ts'
import type { BoardPost, CanvasIntent, PostDetail, Snapshot } from '../protocol.ts'
import { unlockConfirmation } from '../unlock-ui.ts'
import { renderBoard } from './board.ts'
import { renderCanvasInspector, renderSituationStrip } from './canvas.ts'
import type { SwarmViewContext } from './context.ts'
import {
  buildDispatchGroups,
  formatClock,
  headerStatus,
  renderSourceNotice
} from './format.ts'
import { attachSlidingGlassLens, wireGlassToolbarNavigation } from './glass.ts'
import {
  deriveHeaderSourceModel,
  deriveRootCauseModel,
  initialOnDemandInspectorState,
  normalizePrimaryTab,
  reduceOnDemandInspector
} from './lg-fusion-model.ts'
import type { InspectorHeadComparison, InspectorScope } from './lg-fusion-model.ts'
import { createPopoverController } from './popover.ts'
import { buildProgressLedger, renderProgress, targetWorktree } from './progress.ts'
import { createRoutesController } from './routes.ts'
import { buildDeliveryEntries, isRetiredDeliveryRun, progressScope, resolveDeliverySelection } from './task-detail.ts'
import type { SwarmSurfaceConfig } from './surface.ts'

const SOFT_REFRESH_INTERVAL = 30_000

export function refreshWhileVisible(page: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  frame: EventTarget, snapshotAt: () => number | null, refresh: () => void) {
  let timer: ReturnType<typeof setInterval> | undefined
  const pause = () => {
    clearInterval(timer)
    timer = undefined
  }
  const sync = () => {
    pause()
    if (page.visibilityState !== 'visible') return
    const at = snapshotAt()
    if (at === null || Date.now() - at >= SOFT_REFRESH_INTERVAL) refresh()
    timer = setInterval(refresh, SOFT_REFRESH_INTERVAL)
    const handle = timer as unknown as { unref?: () => void }
    handle.unref?.()
  }
  const stop = () => {
    pause()
    page.removeEventListener('visibilitychange', sync)
  }
  frame.addEventListener('pagehide', stop)
  frame.addEventListener('pageshow', () => {
    page.addEventListener('visibilitychange', sync)
    sync()
  })
  page.addEventListener('visibilitychange', sync)
  sync()
}

export function createPostDetailOpener(deps: {
  getRevision: () => number
  requestDetail: (revision: number, postId: string) => Promise<PostDetail>
}) {
  let detailRequest = 0
  let detailDialog: HTMLDialogElement | null = null

  async function openPostDetail(post: BoardPost) {
    const token = ++detailRequest
    let result: PostDetail | null = null
    if (post.truncated) {
      const revision = deps.getRevision()
      result = await deps.requestDetail(revision, post.id).catch(() => null)
      if (token !== detailRequest) return
    }
    if (!detailDialog || detailDialog.parentNode === null) {
      detailDialog = element('dialog', undefined, 'post-detail-dialog')
      detailDialog.setAttribute('aria-label', '交接消息详情')
      document.body.append(detailDialog)
    }
    const title = element('h2', post.sequence === null ? '交接消息详情' : `交接消息 #${post.sequence}`)
    const body = element('pre', (post.truncated ? result?.body : null) || post.body || post.subject, 'post-detail-body')
    const actions = element('div', undefined, 'dialog-actions')
    const close = element('button', '关闭')
    close.type = 'button'
    close.addEventListener('click', () => detailDialog?.close())
    actions.append(close)
    detailDialog.replaceChildren(title)
    if (post.truncated && (!result?.available || result.truncated)) {
      detailDialog.append(element('p', result?.available ? '消息超过 8 KB，已截断' : '仅载入已缓存片段', 'evidence-note'))
    }
    detailDialog.append(body, actions)
    if (!detailDialog.open) detailDialog.showModal()
  }

  function invalidate() {
    detailRequest += 1
    if (detailDialog?.open) detailDialog.close()
  }

  return { openPostDetail, invalidate }
}

function wrapDrawerTab(event: KeyboardEvent, drawer: HTMLElement) {
  const controls = Array.from(drawer.querySelectorAll<HTMLElement>('button, input, select, summary, a[href], [tabindex]'))
    .filter((control) => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length)
  const edge = event.shiftKey ? controls[0] : controls.at(-1)
  const active = document.activeElement
  if (active instanceof HTMLElement && controls.includes(active) && active !== edge) return
  event.preventDefault()
  const target = event.shiftKey ? controls.at(-1) : controls[0]
  target?.focus()
}

export function mountSwarmView(config: SwarmSurfaceConfig) {
  const isSidebar = config.id === 'panel'
  const shellEl = document.querySelector<HTMLElement>('.swarm-shell')
  const innerEl = document.querySelector<HTMLElement>('.canvas-inner')
  const headerEl = document.querySelector<HTMLElement>('.canvas-header')
  const tabsNavEl = document.querySelector<HTMLElement>('.swarm-tabs')
  const headerActionGroupEl = document.querySelector<HTMLElement>('.header-action-group')
  const titleEl = document.querySelector<HTMLElement>('#swarm-title')
  const statusPill = document.querySelector<HTMLElement>('#live-pill')!
  const sourcePillEl = document.querySelector<HTMLButtonElement>('#source-pill')
  const popoverShellEl = document.querySelector<HTMLElement>('#lg-popover')
  const snapshotTimeEl = document.querySelector<HTMLElement>('#snapshot-time')
  const projectSelect = document.querySelector<HTMLSelectElement>('#project')
  const runSelect = document.querySelector<HTMLSelectElement>('#run')!
  const refreshBtn = document.querySelector<HTMLButtonElement>('#refresh')!
  const routesBtn = document.querySelector<HTMLButtonElement>('#routes')!
  const openCanvasBtn = document.querySelector<HTMLButtonElement>('#open-canvas')
  const sourceNoticeEl = document.querySelector<HTMLElement>('#source-notice')
  const feedbackEl = document.querySelector<HTMLElement>('#feedback')!
  const stripEl = document.querySelector<HTMLElement>('#situation-strip')
  const workbenchEl = document.querySelector<HTMLElement>('#canvas-workbench')
  const inspectorEl = document.querySelector<HTMLElement>('#inspector')
  const backdropEl = document.querySelector<HTMLElement>('#inspector-backdrop')
  const contentEl = document.querySelector<HTMLElement>('#content')!
  const tabButtons = tabsNavEl
    ? Array.from(tabsNavEl.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    : Array.from(document.querySelectorAll<HTMLButtonElement>('.swarm-tabs [role="tab"]'))
  const progressCountEl = document.querySelector<HTMLElement>('#count-progress')
  const boardCountEl = document.querySelector<HTMLElement>('#count-board')

  const accept = snapshotOrder()
  let pending = false
  let sourceRequest = 0
  const tabLens = tabsNavEl ? attachSlidingGlassLens(tabsNavEl, '[role="tab"]') : null
  const headerToolbar = headerActionGroupEl ? wireGlassToolbarNavigation(headerActionGroupEl) : null
  const syncHeaderScrolled = () => {
    if (!headerEl || !innerEl) return
    headerEl.classList.toggle('is-scrolled', innerEl.scrollTop > 6)
  }
  innerEl?.addEventListener('scroll', syncHeaderScrolled, { passive: true })
  syncHeaderScrolled()
  const postDetail = createPostDetailOpener({
    getRevision: () => ctx.snapshot.revision,
    requestDetail: (revision, postId) => orca.plugin.request('swarm.post.detail', { revision, postId })
  })
  const popover = createPopoverController({
    shell: popoverShellEl,
    scrollHost: innerEl,
    isFrozen: () => deriveHeaderSourceModel(ctx.snapshot).freezeWriteAndMotion,
    canOpen: (locked) => {
      if (ctx.ui.unlockDialog !== 'closed' || document.querySelector('dialog[open]')) return false
      if (ctx.inspectorDrawerOpen) return false
      const wideOnDemandOpen = ctx.inspectorState.open ||
        (ctx.ui.tab === 'progress' && (ctx.inspectorPinned || ctx.inspectorMode !== 'default')) ||
        (ctx.ui.tab === 'board' && ctx.inspectorMode !== 'default')
      if (!locked && wideOnDemandOpen) return false
      return true
    },
    onBeforeLockedOpen: () => {
      if (ctx.inspectorMode === 'routes') {
        routes.close()
        ctx.routesTaskId = null
        ctx.routesReturnState = null
        ctx.routesReturnFocus = null
      }
      if (ctx.inspectorState.open || ctx.inspectorDrawerOpen || ctx.inspectorPinned || ctx.inspectorMode !== 'default') {
        closeInspector(false)
      }
    }
  })
  const routes = createRoutesController({
    getSnapshot: () => ctx.snapshot,
    load: (revision, taskId) => orca.plugin.request('swarm.routes', taskId ? { revision, taskId } : { revision }),
    refresh: () => request(() => orca.plugin.request('swarm.refresh')),
    onScopeInvalidated: () => closeRoutes(false)
  })
  const syncRoutesButton = () => {
    const frozen = deriveHeaderSourceModel(ctx.snapshot).freezeWriteAndMotion
    routesBtn.hidden = ctx.snapshot.availability !== 'ready'
    routesBtn.disabled = routesBtn.hidden || frozen || pending || ctx.ui.unlockDialog !== 'closed'
    routesBtn.setAttribute('aria-expanded', String(!routesBtn.hidden && ctx.inspectorMode === 'routes'))
  }
  routesBtn.addEventListener('click', () => {
    if (ctx.inspectorMode === 'routes' && !ctx.routesTaskId) closeRoutes(true)
    else ctx.openRoutes(undefined, routesBtn)
  })
  function sourceDetailLines(snapshot: Snapshot): string[] {
    const { availability, orchestration, runs, runCount, selectedRun, tasks, taskScope } = snapshot
    if (availability !== 'ready') return []
    const lines: string[] = []
    if (orchestration === 'available' && typeof runCount === 'number' && runs.length < runCount) {
      lines.push(`已加载最近 ${runs.length} / ${runCount} 次运行`)
    }
    if (taskScope && tasks.length) {
      lines.push(`${selectedRun ? '当前运行' : '全部运行'}任务 ${tasks.length}${taskScope.total === null ? ' 项，总数未知' : ` / ${taskScope.total}`}（上限 ${taskScope.limit}）`)
    }
    const notice = renderSourceNotice(snapshot, true)?.textContent?.trim()
    if (notice) lines.push(notice)
    return lines
  }

  if (sourcePillEl) {
    popover.wireTrigger(sourcePillEl, () => {
      const compact = deriveHeaderSourceModel(ctx.snapshot).compactPill
      if (!compact) return null
      const extra = sourceDetailLines(ctx.snapshot)
      const lines = [...new Set([...extra, ...compact.popoverLines])]
      return {
        id: 'header-source-pill',
        title: compact.hasPartialWarning ? '数据源概览 · 数据不完整' : '数据源概览',
        subtitle: compact.mainLabel,
        tone: compact.hasPartialWarning ? 'warn' : 'pass',
        lines
      }
    }, { toggleOnClick: true, setAriaExpanded: true, popoverKey: 'header-source-pill' })
  }

  function setStatus(text: string) {
    feedbackEl.textContent = text
    feedbackEl.hidden = !text
  }

  function currentInspectorScope(): InspectorScope {
    const active = ctx.ui.tab === 'progress' ? ctx.progressMount?.active : undefined
    return {
      projectKey: ctx.snapshot.project,
      runId: ctx.snapshot.selectedRun,
      tab: ctx.ui.tab,
      entryId: active?.id ?? null,
      sliceKey: active?.slice?.key ?? ctx.inspectorSliceKey ?? null
    }
  }

  function clearSourceState() {
    sourceRequest += 1
    ctx.sourcePost = null
    ctx.sourcePostDetail = null
    ctx.sourcePostLoading = false
    ctx.sourcePostHeadComparison = null
  }

  function syncInspectorContext() {
    const nextScope = currentInspectorScope()
    const prev = ctx.inspectorState
    const next = reduceOnDemandInspector(prev, { type: 'sync-context', scope: nextScope })
    ctx.inspectorState = next
    if (prev.open && !next.open) {
      if (ctx.inspectorMode === 'routes') routes.close()
      ctx.routesTaskId = null
      ctx.routesReturnState = null
      ctx.routesReturnFocus = null
      ctx.inspectorMode = 'default'
      ctx.inspectorPinned = false
      ctx.inspectorDrawerOpen = false
      ctx.drawerReturnFocus = null
      clearSourceState()
      popover.close(false)
    } else if (next.open && next.kind === 'routes') {
      ctx.inspectorMode = 'routes'
    }
  }

  function dispatch(action: UiAction, skipRender = false) {
    const next = reduceUiState(ctx.ui, action)
    if (next === ctx.ui) return
    ctx.ui = next
    syncRoutesButton()
    if (action.type === 'switchTab') {
      popover.close(false)
      if (ctx.inspectorMode === 'routes') {
        ctx.routesReturnState = {
          mode: 'default',
          pinned: false,
          drawerWasOpen: false,
          inspectorState: initialOnDemandInspectorState(currentInspectorScope())
        }
        if (isDrawerBreakpoint()) ctx.inspectorDrawerOpen = false
      } else {
        ctx.inspectorPinned = false
        syncInspectorContext()
      }
    }
    syncTabAttributes()
    if (!skipRender) ctx.renderActiveTab()
  }

  function syncTabAttributes() {
    for (const button of tabButtons) {
      const selected = button.dataset.tab === ctx.ui.tab
      button.setAttribute('aria-selected', String(selected))
      button.tabIndex = selected ? 0 : -1
    }
    contentEl.setAttribute('aria-labelledby', `tab-${ctx.ui.tab}`)
    tabLens?.sync()
  }

  function formatCompactCoverage(
    runCoverage: { loaded: number; total: number | null; label: string },
    taskCoverage: { loaded: number; total: number | null; label: string }
  ): string {
    const runShort = runCoverage.total !== null && runCoverage.loaded < runCoverage.total
    const taskShort = taskCoverage.total !== null && taskCoverage.loaded < taskCoverage.total
    if (runShort && taskShort) return `${runCoverage.label}·${taskCoverage.label}`
    if (taskShort) return taskCoverage.label
    return runCoverage.label
  }

  function syncSourceNotice() {
    const headerSource = deriveHeaderSourceModel(ctx.snapshot)
    document.body.classList.toggle('is-source-frozen', headerSource.freezeWriteAndMotion)

    if (sourceNoticeEl) {
      if (headerSource.showUnavailableBanner && headerSource.unavailableText) {
        sourceNoticeEl.textContent = headerSource.unavailableText
        sourceNoticeEl.classList.add('is-error')
        sourceNoticeEl.hidden = false
      } else {
        sourceNoticeEl.hidden = true
        sourceNoticeEl.textContent = ''
        sourceNoticeEl.classList.remove('is-error')
      }
    }

    if (sourcePillEl) {
      const pill = headerSource.compactPill
      if (!pill) {
        sourcePillEl.hidden = true
        sourcePillEl.replaceChildren()
        sourcePillEl.setAttribute('aria-expanded', 'false')
        sourcePillEl.removeAttribute('aria-label')
        if (popover.isOpen('header-source-pill')) popover.close(false)
      } else {
        sourcePillEl.hidden = false
        sourcePillEl.className = `source-coverage-pill${pill.hasPartialWarning ? ' has-warning' : ''}`
        const detailSummary = [pill.summary, ...sourceDetailLines(ctx.snapshot)].filter(Boolean).join(' · ')
        sourcePillEl.setAttribute('aria-label', detailSummary)
        const dot = element('span', undefined, `source-pill-dot${pill.hasPartialWarning ? ' is-warn' : pill.mainLabel === '主控在线' ? ' is-online' : ' is-idle'}`)
        dot.setAttribute('aria-hidden', 'true')
        const mainText = element('span', pill.mainLabel, 'source-pill-main')
        const ratio = element('span', formatCompactCoverage(pill.runCoverage, pill.taskCoverage), 'source-pill-ratio mono')
        const children: HTMLElement[] = [dot, mainText, ratio]
        if (pill.hasPartialWarning) {
          children.push(element('span', '不完整', 'source-pill-warn'))
        }
        sourcePillEl.replaceChildren(...children)
      }
    }
  }

  function resetMounts() {
    ctx.boardMount?.cleanup()
    ctx.progressMount?.cleanup()
    ctx.progressMount = null
    ctx.boardMount = null
    ctx.membersMount = null
  }

  function renderInspector() {
    renderSituationStrip(ctx, stripEl)
    renderCanvasInspector(ctx, inspectorEl, workbenchEl, backdropEl, routes)
    syncRoutesButton()
    ctx.progressMount?.rulerLens?.sync(true)
    tabLens?.sync(true)
  }

  function isDrawerBreakpoint(): boolean {
    if (!shellEl) return false
    return shellEl.clientWidth > 0 && shellEl.clientWidth < 960
  }

  function captureFocusTarget(triggerEl?: HTMLElement | null) {
    const el = triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    const ownerSliceKey = el && typeof el.closest === 'function'
      ? el.closest<HTMLElement>('[data-slice-key]')?.dataset.sliceKey ?? null
      : null
    const ownerTaskId = el && typeof el.closest === 'function'
      ? el.closest<HTMLElement>('[data-task-id]')?.dataset.taskId ?? null
      : null
    return {
      el,
      action: el?.dataset.action ?? null,
      sliceKey: ownerSliceKey,
      taskId: ownerTaskId
    }
  }

  function captureDrawerFocus(triggerEl?: HTMLElement | null) {
    const candidate = triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    if (candidate && inspectorEl?.contains(candidate)) return
    ctx.drawerReturnFocus = captureFocusTarget(candidate)
  }

  function openRoutes(taskId?: string, triggerEl?: HTMLElement | null) {
    if (pending || ctx.ui.unlockDialog !== 'closed' || ctx.snapshot.availability !== 'ready') return
    if (taskId && !ctx.snapshot.tasks.some((task) => task.id === taskId && task.detail?.canPreviewReview)) return
    popover.close(false)
    if (ctx.inspectorMode !== 'routes') {
      ctx.routesReturnState = {
        mode: ctx.inspectorMode,
        pinned: ctx.inspectorPinned,
        drawerWasOpen: ctx.inspectorDrawerOpen,
        inspectorState: ctx.inspectorState
      }
      ctx.routesReturnFocus = captureFocusTarget(triggerEl)
    }
    ctx.routesTaskId = taskId ?? null
    ctx.inspectorMode = 'routes'
    ctx.inspectorPinned = false
    ctx.inspectorState = reduceOnDemandInspector(
      { ...ctx.inspectorState, scope: currentInspectorScope() },
      { type: 'open-routes', previewTaskId: taskId }
    )
    if (isDrawerBreakpoint()) ctx.inspectorDrawerOpen = true
    const focusedSlice = ctx.progressMount ? ctx.progressMount.active?.slice :
      ctx.snapshot.slices.find((s) => ctx.inspectorSliceKey ? s.key === ctx.inspectorSliceKey : !s.main)
    routes.open(taskId, focusedSlice?.tier ?? null)
    renderInspector()
    routes.focusInitial()
  }

  function closeRoutes(restoreFocus = true) {
    const wasRoutes = ctx.inspectorMode === 'routes' || routes.isOpen()
    routes.close()
    ctx.routesTaskId = null
    if (!wasRoutes) {
      syncRoutesButton()
      return
    }
    const prev = ctx.routesReturnState
    const savedFocus = ctx.routesReturnFocus
    ctx.routesReturnState = null
    ctx.routesReturnFocus = null
    const scope = currentInspectorScope()
    const restoredState = prev?.inspectorState
      ? reduceOnDemandInspector(prev.inspectorState, { type: 'sync-context', scope })
      : initialOnDemandInspectorState(scope)
    ctx.inspectorState = restoredState
    ctx.inspectorMode = restoredState.open ? restoredState.kind : (prev?.mode === 'default' ? 'default' : 'default')
    ctx.inspectorPinned = Boolean(prev?.pinned && ctx.inspectorMode === 'default')
    ctx.inspectorDrawerOpen = isDrawerBreakpoint() && Boolean(prev?.drawerWasOpen)
    renderInspector()
    if (restoreFocus) {
      const target = resolveDrawerReturnFocus(savedFocus) ?? (!routesBtn.hidden && !routesBtn.disabled ? routesBtn : null)
      target?.focus()
    }
  }

  function openInspectorDefault(triggerEl?: HTMLElement | null) {
    popover.close(false)
    if (ctx.inspectorMode === 'routes') routes.close()
    clearSourceState()
    ctx.routesTaskId = null
    ctx.routesReturnState = null
    ctx.routesReturnFocus = null
    const openDrawer = isDrawerBreakpoint()
    ctx.inspectorMode = 'default'
    ctx.inspectorPinned = !openDrawer && ctx.ui.tab === 'progress'
    ctx.inspectorSliceKey = null
    ctx.inspectorState = initialOnDemandInspectorState(currentInspectorScope())
    captureDrawerFocus(triggerEl)
    if (openDrawer) {
      ctx.inspectorDrawerOpen = true
    }
    renderInspector()
    if (openDrawer && inspectorEl) {
      const target = inspectorEl.querySelector<HTMLElement>('.drawer-close-btn, .inspector-task-row')
      target?.focus()
    }
  }

  function inspectSliceEvidence(sliceKey: string | null, triggerEl?: HTMLElement | null) {
    popover.close(false)
    if (ctx.inspectorMode === 'routes') routes.close()
    clearSourceState()
    ctx.routesTaskId = null
    ctx.routesReturnState = null
    ctx.routesReturnFocus = null
    const openDrawer = isDrawerBreakpoint()
    const wasInInspector = Boolean(
      inspectorEl && document.activeElement instanceof HTMLElement && inspectorEl.contains(document.activeElement)
    )
    const wasSelectFocused = wasInInspector &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement.classList.contains('inspector-slice-select')
    if (!ctx.inspectorState.open && !ctx.inspectorDrawerOpen) captureDrawerFocus(triggerEl)
    else if (triggerEl) captureDrawerFocus(triggerEl)
    const savedReturnFocus = ctx.drawerReturnFocus
    if (sliceKey) targetWorktree(ctx, sliceKey)
    const needsProgressRender = ctx.ui.tab === 'progress' && sliceKey !== ctx.progressMount?.active?.slice?.key
    if (needsProgressRender) renderActiveTab()
    if (savedReturnFocus && !ctx.drawerReturnFocus) ctx.drawerReturnFocus = savedReturnFocus
    ctx.inspectorMode = 'evidence'
    ctx.inspectorPinned = false
    if (openDrawer) ctx.inspectorDrawerOpen = true
    ctx.inspectorState = reduceOnDemandInspector(
      initialOnDemandInspectorState(currentInspectorScope()),
      { type: 'open-evidence' }
    )
    renderInspector()
    if (inspectorEl && openDrawer) {
      const target = (wasSelectFocused
        ? inspectorEl.querySelector<HTMLElement>('.inspector-slice-select')
        : null) ?? inspectorEl.querySelector<HTMLElement>('[data-action="inspector-back"], .drawer-close-btn')
      target?.focus()
    }
  }

  function isSourceDetailActive(postId: string): boolean {
    if (ctx.sourcePost?.id !== postId) return false
    if (ctx.inspectorState.open && ctx.inspectorState.kind === 'source') return true
    return ctx.inspectorMode === 'routes' && ctx.routesReturnState?.mode === 'source'
  }

  async function openPostDetail(
    post: BoardPost,
    headComparison?: InspectorHeadComparison | null,
    triggerEl?: HTMLElement | null
  ) {
    popover.close(false)
    if (!inspectorEl) {
      await postDetail.openPostDetail(post)
      return
    }
    if (ctx.inspectorMode === 'routes') routes.close()
    ctx.routesTaskId = null
    ctx.routesReturnState = null
    ctx.routesReturnFocus = null
    if (!ctx.inspectorState.open && !ctx.inspectorDrawerOpen) captureDrawerFocus(triggerEl)
    else if (triggerEl) captureDrawerFocus(triggerEl)

    const token = ++sourceRequest
    ctx.sourcePost = post
    ctx.sourcePostDetail = null
    ctx.sourcePostLoading = post.truncated
    ctx.sourcePostHeadComparison = headComparison ?? null
    ctx.inspectorMode = 'source'
    ctx.inspectorPinned = false
    ctx.inspectorState = reduceOnDemandInspector(
      { ...ctx.inspectorState, scope: currentInspectorScope() },
      { type: 'open-source', headComparison: headComparison ?? undefined }
    )
    const openDrawer = isDrawerBreakpoint()
    if (openDrawer) ctx.inspectorDrawerOpen = true
    renderInspector()
    if (openDrawer) {
      inspectorEl.querySelector<HTMLElement>('[data-action="inspector-close"], .drawer-close-btn')?.focus()
    }
    if (post.truncated) {
      const revision = ctx.snapshot.revision
      const result = await orca.plugin.request('swarm.post.detail', { revision, postId: post.id }).catch(() => null)
      if (token !== sourceRequest || !isSourceDetailActive(post.id)) {
        return
      }
      ctx.sourcePostDetail = result
      ctx.sourcePostLoading = false
      if (ctx.inspectorState.open && ctx.inspectorState.kind === 'source') {
        renderInspector()
      }
    }
  }

  function resolveDrawerReturnFocus(target: SwarmViewContext['drawerReturnFocus']): HTMLElement | null {
    if (!target) return null
    if (target.el && target.el.isConnected) return target.el
    if (target.taskId && target.action) {
      const cards = document.querySelectorAll<HTMLElement>('[data-task-id]')
      for (const card of Array.from(cards)) {
        if (card.dataset.taskId !== target.taskId) continue
        const btn = card.querySelector<HTMLElement>(`[data-action="${target.action}"]`)
        if (btn) return btn
      }
    }
    if (target.sliceKey && target.action) {
      const cards = document.querySelectorAll<HTMLElement>('[data-slice-key]')
      for (const card of Array.from(cards)) {
        if (card.dataset.sliceKey !== target.sliceKey) continue
        const btn = card.querySelector<HTMLElement>(`[data-action="${target.action}"]`)
        if (btn) return btn
      }
    }
    if (target.action && !target.taskId && !target.sliceKey) {
      return document.querySelector<HTMLElement>(`[data-action="${target.action}"]`)
    }
    return null
  }

  function closeInspectorDrawer(restoreFocus = true) {
    if (!ctx.inspectorDrawerOpen) return
    ctx.inspectorDrawerOpen = false
    if (ctx.inspectorMode === 'source') clearSourceState()
    ctx.inspectorMode = 'default'
    ctx.inspectorPinned = false
    ctx.inspectorState = reduceOnDemandInspector(ctx.inspectorState, { type: 'close' })
    renderInspector()
    const saved = ctx.drawerReturnFocus
    ctx.drawerReturnFocus = null
    if (restoreFocus) {
      resolveDrawerReturnFocus(saved)?.focus()
    }
  }

  function closeInspector(restoreFocus = true) {
    if (ctx.inspectorMode === 'routes') {
      closeRoutes(restoreFocus)
      return
    }
    const wasOpen = ctx.inspectorDrawerOpen || ctx.inspectorState.open || ctx.inspectorPinned || ctx.inspectorMode !== 'default'
    if (!wasOpen) return
    ctx.inspectorDrawerOpen = false
    clearSourceState()
    ctx.inspectorMode = 'default'
    ctx.inspectorPinned = false
    ctx.inspectorState = reduceOnDemandInspector(ctx.inspectorState, { type: 'close' })
    renderInspector()
    const saved = ctx.drawerReturnFocus
    ctx.drawerReturnFocus = null
    if (restoreFocus) {
      resolveDrawerReturnFocus(saved)?.focus()
    }
  }

  function openWorktreesFold(opts?: { expandExternalAlerts?: boolean; focusMemberKey?: string }) {
    ctx.worktreesFoldOpen = true
    if (opts?.expandExternalAlerts) ctx.externalAlertsExpanded = true
    if (ctx.ui.tab !== 'progress') ctx.dispatch({ type: 'switchTab', tab: 'progress' })
    else ctx.renderActiveTab()
    const fold = contentEl.querySelector<HTMLElement>('#overview-worktrees-fold')
    fold?.scrollIntoView?.({ block: 'nearest' })
    if (opts?.focusMemberKey) {
      const row = Array.from(contentEl.querySelectorAll<HTMLElement>('[data-member-key]'))
        .find((item) => item.dataset.memberKey === opts.focusMemberKey)
      row?.querySelector<HTMLElement>('[data-action="filter-member"]')?.focus()
    }
  }

  function renderActiveTab() {
    syncSourceNotice()
    const unavailableBody = ctx.snapshot.availability === 'loading'
      ? '正在读取项目进度…'
      : ctx.snapshot.availability === 'non-pstack'
        ? '当前项目未启用 pstack 工作流，可从上方切换 pstack 项目。'
        : ctx.snapshot.availability === 'no-project'
          ? config.noProjectMessage
          : ctx.snapshot.availability === 'unavailable' && !ctx.snapshot.project
            ? '项目来源不可用。'
            : null

    if (unavailableBody) {
      resetMounts()
      workbenchEl?.classList.add('is-empty')
      contentEl.replaceChildren(element('p', unavailableBody, 'empty-state'))
      renderInspector()
      return
    }
    workbenchEl?.classList.remove('is-empty')

    if (ctx.ui.tab === 'progress') {
      ctx.boardMount?.cleanup()
      ctx.boardMount = null
      renderProgress(ctx)
    } else {
      ctx.progressMount?.cleanup()
      ctx.progressMount = null
      ctx.membersMount = null
      renderBoard(ctx)
    }
    syncInspectorContext()
    renderInspector()
    popover.refresh()
  }

  function renderHeader() {
    const activeProject = ctx.snapshot.projects.find((p) => p.key === ctx.snapshot.project)
    const activeRun = ctx.snapshot.selectedRun ? ctx.snapshot.runs.find((r) => r.id === ctx.snapshot.selectedRun) : null
    if (titleEl) {
      if (ctx.snapshot.availability === 'non-pstack') {
        titleEl.textContent = '非 pstack 工作流项目'
      } else if (ctx.snapshot.availability === 'no-project') {
        titleEl.textContent = '协作画布'
      } else {
        titleEl.textContent = ctx.snapshot.goal || activeRun?.label || (activeProject ? `${activeProject.label} · 并发交付与审核进展` : '协作画布')
      }
    }

    const ledger = buildProgressLedger(ctx.snapshot)
    const allEntries = buildDeliveryEntries(ctx.snapshot, ledger, 'all').all
    const pill = headerStatus(ctx.snapshot)
    const activeEntries = allEntries.filter((entry) => !entry.ended && entry.lane === 'active' && entry.slice)
    const allActiveStalled = pill.tone === 'active' &&
      activeEntries.length > 0 &&
      activeEntries.every((entry) =>
        deriveRootCauseModel(ctx.snapshot, entry, undefined, ctx.snapshot.at ?? NaN).kind === 'stall'
      )
    const headerTone = allActiveStalled ? 'warn' : pill.tone
    statusPill.className = `status-pill is-${headerTone}`
    statusPill.dataset.tone = headerTone
    if (allActiveStalled) statusPill.dataset.stalled = 'true'
    else delete statusPill.dataset.stalled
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
    syncRoutesButton()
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

    const deliveryCount = allEntries.length
    if (progressCountEl) progressCountEl.textContent = deliveryCount ? String(deliveryCount) : ''
    if (boardCountEl) boardCountEl.textContent = ctx.snapshot.board.length ? String(ctx.snapshot.board.length) : ''
    tabLens?.sync()
    headerToolbar?.sync()
  }

  function redraw(next: Snapshot) {
    if (!accept(ctx.snapshot, next)) return
    ctx.unlock.update(next)
    if (next.project !== ctx.snapshot.project || next.stream !== ctx.snapshot.stream || next.selectedRun !== ctx.snapshot.selectedRun) {
      postDetail.invalidate()
      clearSourceState()
      popover.close(false)
    }
    if (next.project !== ctx.snapshot.project && next.availability !== 'loading') {
      ctx.expandedSlices.clear()
      ctx.expandedPosts.clear()
      ctx.expandedProgressChains.clear()
      ctx.expandedActiveSlices.clear()
      ctx.expandedPassedSlices.clear()
      ctx.archivedProgressExpanded = false
      ctx.worktreesFoldOpen = null
      ctx.inspectedStage = null
      ctx.queueCollapsed = null
      ctx.externalAlertsExpanded = false
      ctx.stageToggleOverrides.clear()
      ctx.progressFilter = 'all'
      ctx.boardMemberFilter = null
      ctx.boardTaskFilter = null
      ctx.boardQuery = ''
      ctx.memberQuery = ''
      ctx.boardHandoffMode = 'key'
      routes.close()
      ctx.routesTaskId = null
      ctx.routesReturnState = null
      ctx.routesReturnFocus = null
      ctx.inspectorMode = 'default'
      ctx.inspectorPinned = false
      ctx.inspectorSliceKey = null
      ctx.inspectorState = initialOnDemandInspectorState()
      closeInspectorDrawer(false)
      ctx.boardMount?.cleanup()
      ctx.boardMount = null
      ctx.progressMount?.cleanup()
      ctx.progressMount = null
      ctx.membersMount = null
    } else if (next.selectedRun !== ctx.snapshot.selectedRun) {
      ctx.expandedProgressChains.clear()
      ctx.expandedActiveSlices.clear()
      ctx.expandedPassedSlices.clear()
      ctx.archivedProgressExpanded = false
      ctx.worktreesFoldOpen = null
      ctx.inspectedStage = null
      ctx.queueCollapsed = null
      ctx.externalAlertsExpanded = false
      ctx.stageToggleOverrides.clear()
      ctx.progressFilter = 'all'
      ctx.boardMemberFilter = null
      ctx.boardTaskFilter = null
      ctx.boardHandoffMode = 'key'
      routes.close()
      ctx.routesTaskId = null
      ctx.routesReturnState = null
      ctx.routesReturnFocus = null
      ctx.inspectorMode = 'default'
      ctx.inspectorPinned = false
      ctx.inspectorSliceKey = null
      ctx.inspectorState = initialOnDemandInspectorState()
      closeInspectorDrawer(false)
      ctx.boardMount?.cleanup()
      ctx.boardMount = null
      ctx.progressMount?.cleanup()
      ctx.progressMount = null
      ctx.membersMount = null
    }
    if (isRetiredDeliveryRun(next) !== isRetiredDeliveryRun(ctx.snapshot)) ctx.progressFilter = 'all'
    ctx.snapshot = next
    if (ctx.taskSelection.choice !== 'auto' && (ctx.ui.tab !== 'progress' || next.availability !== 'ready')) {
      const scope = progressScope(next)
      const entries = next.availability === 'ready'
        ? buildDeliveryEntries(next, buildProgressLedger(next), ctx.progressFilter).all
        : []
      ctx.taskSelection = resolveDeliverySelection(ctx.taskSelection, scope, entries).selection
    }
    renderHeader()
    renderActiveTab()
    routes.update(next)
  }

  function selectTab(tab: TabId) {
    dispatch({ type: 'switchTab', tab })
  }

  async function openCanvas(intent: CanvasIntent = {}) {
    if (ctx.snapshot.availability !== 'ready') return
    if (openCanvasBtn) openCanvasBtn.disabled = true
    try {
      const { opened } = await orca.plugin.request('swarm.openCanvas', intent)
      if (!opened) setStatus('无法打开全宽画布，请检查工作树及 .orca 指针。')
    } catch {
      setStatus('无法打开全宽画布。')
    } finally {
      if (openCanvasBtn) openCanvasBtn.disabled = pending || ctx.snapshot.availability !== 'ready'
    }
  }

  async function consumeCanvasIntent() {
    try {
      const navigation = await orca.plugin.request('swarm.consumeIntent')
      if (!navigation || navigation.expiresAt <= Date.now()) return
      const { stream, project, revision, intent } = navigation
      if (stream !== ctx.snapshot.stream || revision > ctx.snapshot.revision) {
        redraw(await orca.plugin.request('swarm.get'))
      }
      if (stream !== ctx.snapshot.stream || project !== ctx.snapshot.project ||
          revision !== ctx.snapshot.revision || navigation.expiresAt <= Date.now()) return
      const task = ctx.snapshot.tasks.find((item) => item.id === intent.taskId)
      const slice = ctx.snapshot.slices.find((item) => item.key === intent.sliceKey)
      if ((intent.taskId && !task) || (intent.sliceKey && !slice)) return
      if (task) {
        const matchedGroup = buildDispatchGroups(ctx.snapshot).find((g) => g.latest.id === task.id)
        ctx.boardTaskFilter = { ids: matchedGroup ? [...matchedGroup.taskIds] : [task.id], label: task.title }
        ctx.boardMemberFilter = null
        ctx.boardKindFilter = 'all'
        ctx.boardQuery = ''
        ctx.boardHandoffMode = 'all'
      } else if (intent.detail) {
        ctx.boardTaskFilter = null
      }
      if (intent.tab) {
        const normalized = normalizePrimaryTab(intent.tab)
        if (normalized.expandWorktreesFold) ctx.worktreesFoldOpen = true
        dispatch({ type: 'switchTab', tab: normalized.tab }, true)
      }
      if (intent.detail && slice) ctx.inspectSliceEvidence(slice.key)
      else if (intent.detail === false) {
        ctx.inspectorMode = 'default'
        ctx.inspectorPinned = false
        if (slice) targetWorktree(ctx, slice.key)
        else ctx.inspectorSliceKey = null
        ctx.closeInspector(false)
      }
      renderActiveTab()
    } catch {}
  }

  async function openReport(key: string) {
    const revision = ctx.snapshot.revision
    setStatus('')
    try {
      const { opened } = await orca.plugin.request('swarm.openReport', { revision, key })
      if (opened) return
    } catch {}
    setStatus('终审报告暂时无法打开，请刷新后核对。')
  }

  const unlock = unlockConfirmation(
    () => ctx.snapshot,
    redraw,
    setStatus,
    (dialogState) => {
      if (dialogState === 'open') {
        popover.close(false)
        dispatch({ type: 'unlockOpen' }, true)
      } else if (dialogState === 'submitting') dispatch({ type: 'unlockSubmit' }, true)
      else if (ctx.ui.unlockDialog === 'submitting') dispatch({ type: 'unlockSettled' }, true)
      else dispatch({ type: 'unlockCancel' }, true)
    }
  )

  const ctx: SwarmViewContext = {
    surface: config.id,
    canOpenCanvas: config.canOpenCanvas,
    snapshot: emptySnapshot(),
    ui: initialUiState(config.defaultTab),
    contentEl,
    unlock,
    popover,
    retiredExpanded: false,
    externalAlertsExpanded: false,
    archivedProgressExpanded: false,
    worktreesFoldOpen: null,
    queueCollapsed: null,
    progressFilter: 'all',
    taskSelection: { scope: '', choice: 'auto' },
    inspectedStage: null,
    stageToggleOverrides: new Map<string, boolean>(),
    boardFiltersOpen: false,
    boardHandoffMode: 'key',
    boardQuery: '',
    memberQuery: '',
    boardMemberFilter: null,
    boardTaskFilter: null,
    boardKindFilter: 'all',
    inspectorState: initialOnDemandInspectorState(),
    inspectorMode: 'default',
    inspectorPinned: false,
    inspectorSliceKey: null,
    inspectorDrawerOpen: false,
    drawerReturnFocus: null,
    sourcePost: null,
    sourcePostDetail: null,
    sourcePostLoading: false,
    sourcePostHeadComparison: null,
    routesTaskId: null,
    routesReturnState: null,
    routesReturnFocus: null,
    expandedSlices: new Set<string>(),
    expandedPosts: new Set<string>(),
    expandedProgressChains: new Set<string>(),
    expandedActiveSlices: new Set<string>(),
    expandedPassedSlices: new Set<string>(),
    progressMount: null,
    boardMount: null,
    membersMount: null,
    isDrawerViewport: isDrawerBreakpoint,
    setStatus,
    dispatch,
    renderActiveTab,
    renderInspector,
    syncInspectorContext,
    inspectSliceEvidence,
    openInspectorDefault,
    closeInspectorDrawer,
    closeInspector,
    openWorktreesFold,
    syncSourceNotice,
    openCanvas,
    openReport,
    openRoutes,
    closeRoutes,
    openPostDetail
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

  if (backdropEl) {
    backdropEl.addEventListener('click', () => {
      closeInspector(true)
    })
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' && event.key !== 'Tab') return
    if (ctx.ui.unlockDialog !== 'closed' || document.querySelector('dialog[open]')) return
    if (event.key === 'Tab') {
      if (ctx.inspectorDrawerOpen && inspectorEl) wrapDrawerTab(event, inspectorEl)
      return
    }
    if (popover.isOpen()) return
    if (ctx.inspectorMode === 'routes') {
      event.preventDefault()
      closeRoutes(true)
    } else if (ctx.inspectorDrawerOpen || ctx.inspectorState.open || (ctx.ui.tab === 'progress' && ctx.inspectorPinned)) {
      event.preventDefault()
      closeInspector(true)
    }
  })

  let lastDrawerState = isDrawerBreakpoint()
  const syncDrawerBreakpoint = () => {
    const nextDrawer = isDrawerBreakpoint()
    if (nextDrawer === lastDrawerState) return
    lastDrawerState = nextDrawer
    popover.close(false)
    if (ctx.inspectorMode === 'routes' || ctx.inspectorState.open) {
      ctx.inspectorDrawerOpen = nextDrawer
    } else if (!nextDrawer && ctx.inspectorDrawerOpen) {
      ctx.inspectorDrawerOpen = false
      ctx.drawerReturnFocus = null
    }
    if (ctx.snapshot.availability !== 'ready') return
    renderInspector()
    if (ctx.inspectorDrawerOpen && !inspectorEl?.contains(document.activeElement) && !document.querySelector('dialog[open]')) {
      if (ctx.inspectorMode === 'routes') routes.focusInitial()
      else inspectorEl?.querySelector<HTMLElement>('.drawer-close-btn, [data-action="inspector-back"]')?.focus()
    }
  }
  if (shellEl && typeof ResizeObserver !== 'undefined') {
    const resizeObserver = new ResizeObserver(syncDrawerBreakpoint)
    resizeObserver.observe(shellEl)
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', syncDrawerBreakpoint)
  }

  async function request(load: () => Promise<Snapshot>) {
    if (pending) return
    pending = true
    syncRoutesButton()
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
      syncRoutesButton()
      refreshBtn.disabled = false
      runSelect.disabled = !ctx.snapshot.runs.length
      if (projectSelect) projectSelect.disabled = false
      if (openCanvasBtn) openCanvasBtn.disabled = ctx.snapshot.availability !== 'ready'
      headerToolbar?.sync()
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

  orca.plugin.on('swarm.snapshot', redraw)
  if (!isSidebar) orca.plugin.on('swarm.intent', () => void consumeCanvasIntent())
  syncTabAttributes()
  redraw(ctx.snapshot)
  void request(() => orca.plugin.request('swarm.get')).then(() => {
    if (!isSidebar) void consumeCanvasIntent()
  })
  let softPending = false
  refreshWhileVisible(document, window, () => ctx.snapshot.at, () => {
    if (document.visibilityState !== 'visible' || pending || softPending || ctx.ui.unlockDialog !== 'closed') return
    softPending = true
    void orca.plugin.request('swarm.refresh', { force: false }).then(redraw).catch(() => {}).finally(() => {
      softPending = false
    })
  })
}
