import { element, reconcileSelectOptions, renderRuns, snapshotOrder } from '../frame.ts'
import { handoffFocus, replaceViewChildren } from './focus.ts'
import type { SelectOptionSpec } from '../frame.ts'
import {
  initialUiState,
  reduceUiState
} from '../graph-state.ts'
import type { TabId, UiAction } from '../graph-state.ts'
import { emptySnapshot } from '../protocol.ts'
import type { BoardPost, CanvasIntent, PostDetail, ProjectDecision, Snapshot } from '../protocol.ts'
import { unlockConfirmation } from '../unlock-ui.ts'
import { renderBoard } from './board.ts'
import { renderCanvasInspector, renderSituationStrip } from './canvas.ts'
import type { DrawerFocusTarget, SwarmViewContext } from './context.ts'
import { currentReception } from './delivery-state.ts'
import {
  buildDispatchGroups,
  formatClock,
  headerStatus,
  renderSourceNotice
} from './format.ts'
import { attachSlidingGlassLens, wireGlassToolbarNavigation } from './glass.ts'
import {
  deriveHeaderSourceModel,
  decisionBelongsToEntry,
  deriveInspectorVisibility,
  deriveRootCauseModel,
  initialOnDemandInspectorState,
  normalizePrimaryTab,
  personalDecisions,
  reduceOnDemandInspector
} from './lg-fusion-model.ts'
import type { InspectorHeadComparison, InspectorScope, OnDemandInspectorAction, OnDemandInspectorState } from './lg-fusion-model.ts'
import { createPopoverController, nativeOverlayOpen } from './popover.ts'
import { buildProgressLedger, locateDelivery, renderProgress, targetWorktree } from './progress.ts'
import { createRoutesController } from './routes.ts'
import { buildDeliveryEntries, deliveryIndex, isRetiredDeliveryRun, progressScope, resolveDeliverySelection } from './task-detail.ts'
import type { SwarmSurfaceConfig } from './surface.ts'

const SOFT_REFRESH_INTERVAL = 30_000

type ActionFeedbackKind = 'report' | 'canvas' | 'unlock' | 'focus'
type FeedbackScope = Pick<Snapshot, 'stream' | 'project' | 'selectedRun'>
type FeedbackEntry = {
  text: string
  scope: FeedbackScope
  seq: number
}
export type FeedbackController = {
  beginRequest(): number
  isCurrentRequest(seq: number, scope: FeedbackScope): boolean
  nextPushSeq(): number
  recordRendered(snapshot: Pick<Snapshot, 'availability' | 'stream' | 'project' | 'selectedRun'>, seq: number): boolean
  recordFetchFailure(reqSeq: number, scope: FeedbackScope, text: string): boolean
  beginAction(kind: ActionFeedbackKind, scope: FeedbackScope): number
  isCurrentAction(kind: ActionFeedbackKind, seq: number, scope: FeedbackScope): boolean
  finishAction(kind: ActionFeedbackKind, actionSeq: number, scope: FeedbackScope, text: string): boolean
  getText(): string
}

function snapshotFeedbackScope(snapshot: FeedbackScope): FeedbackScope {
  return { stream: snapshot.stream, project: snapshot.project, selectedRun: snapshot.selectedRun }
}

function sameFeedbackScope(a: FeedbackScope, b: FeedbackScope): boolean {
  return a.stream === b.stream && a.project === b.project && a.selectedRun === b.selectedRun
}

export function createFeedbackController(initialScope: FeedbackScope = { stream: '', project: null, selectedRun: null }): FeedbackController {
  let seq = 0
  let lastRenderedSeq = 0
  let lastRenderedScope: FeedbackScope = { ...initialScope }
  let fetchError: FeedbackEntry | null = null
  let latestRequest = 0
  const actions = new Map<ActionFeedbackKind, FeedbackEntry>()

  function isCurrentRequest(request: number, scope: FeedbackScope) {
    return request === latestRequest && request >= lastRenderedSeq && sameFeedbackScope(scope, lastRenderedScope)
  }

  function isCurrentAction(kind: ActionFeedbackKind, actionSeq: number, scope: FeedbackScope) {
    const current = actions.get(kind)
    return current?.seq === actionSeq && sameFeedbackScope(current.scope, scope) && sameFeedbackScope(scope, lastRenderedScope)
  }

  function beginAction(kind: ActionFeedbackKind, scope: FeedbackScope) {
    actions.set(kind, { seq: ++seq, scope: { ...scope }, text: '' })
    return seq
  }

  function latestFeedback() {
    let latest: FeedbackEntry | null = null
    for (const entry of actions.values()) {
      if (entry.text && (!latest || latest.seq < entry.seq)) latest = entry
    }
    return latest
  }

  return {
    beginRequest() {
      latestRequest = ++seq
      return latestRequest
    },
    isCurrentRequest,
    nextPushSeq() {
      return ++seq
    },
    recordRendered(snapshot, renderSeq) {
      const nextScope = snapshotFeedbackScope(snapshot)
      if (!sameFeedbackScope(lastRenderedScope, nextScope)) {
        actions.clear()
        if (nextScope.project !== null && fetchError && !sameFeedbackScope(fetchError.scope, nextScope)) fetchError = null
        latestRequest = 0
        lastRenderedScope = nextScope
      }
      if (snapshot.availability === 'loading' || snapshot.availability === 'unavailable') return false
      lastRenderedSeq = Math.max(renderSeq, lastRenderedSeq)
      if (fetchError && (!sameFeedbackScope(fetchError.scope, nextScope) || renderSeq >= fetchError.seq)) fetchError = null
      return true
    },
    recordFetchFailure(reqSeq, scope, text) {
      if (!isCurrentRequest(reqSeq, scope)) return false
      fetchError = { text, scope: { ...scope }, seq: reqSeq }
      return true
    },
    beginAction,
    isCurrentAction,
    finishAction(kind, actionSeq, scope, text) {
      if (!isCurrentAction(kind, actionSeq, scope)) return false
      actions.get(kind)!.text = text
      return true
    },
    getText() {
      return fetchError?.text || latestFeedback()?.text || ''
    }
  }
}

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
  beforeOpen?: () => void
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
    deps.beforeOpen?.()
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
  const decisionButton = document.querySelector<HTMLButtonElement>('#personal-decisions')
  const worktreesButton = document.querySelector<HTMLButtonElement>('#worktrees-toggle')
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
  const feedback = createFeedbackController()
  let pending = false
  let sourceRequest = 0
  let inspectorState: OnDemandInspectorState = initialOnDemandInspectorState()
  let drawerReturnFocus: DrawerFocusTarget | null = null
  let routesReturnFocus: DrawerFocusTarget | null = null
  const tabLens = tabsNavEl ? attachSlidingGlassLens(tabsNavEl, '[role="tab"]') : null
  const headerToolbar = headerActionGroupEl ? wireGlassToolbarNavigation(headerActionGroupEl) : null
  let statusDotEl = statusPill.querySelector<HTMLElement>('.status-dot')
  let statusLabelEl = statusDotEl?.nextElementSibling instanceof HTMLElement ? statusDotEl.nextElementSibling : null
  if (!statusDotEl || !statusLabelEl) {
    statusDotEl = element('span', undefined, 'status-dot')
    statusLabelEl = element('span', statusPill.textContent ?? '空闲')
    statusPill.replaceChildren(statusDotEl, statusLabelEl)
  }
  let snapshotTimePrefixEl: Text | null = null
  let snapshotTimeClockEl: HTMLElement | null = null
  let sourcePillNodes: {
    dot: HTMLElement
    main: HTMLElement
    ratio: HTMLElement
    warn: HTMLElement
  } | null = null
  const syncHeaderScrolled = () => {
    if (!headerEl || !innerEl) return
    headerEl.classList.toggle('is-scrolled', innerEl.scrollTop > 6)
  }
  innerEl?.addEventListener('scroll', syncHeaderScrolled, { passive: true })
  syncHeaderScrolled()
  function closeSwitcher() {
    if (!ctx.deliverySwitcherOpen) return
    ctx.deliverySwitcherOpen = false
    if (ctx.progressMount) renderProgress(ctx)
  }
  const postDetail = createPostDetailOpener({
    beforeOpen: closeSwitcher,
    getRevision: () => ctx.snapshot.revision,
    requestDetail: (revision, postId) => orca.plugin.request('swarm.post.detail', { revision, postId })
  })
  const popover = createPopoverController({
    shell: popoverShellEl,
    scrollHost: innerEl,
    isFrozen: () => deriveHeaderSourceModel(ctx.snapshot).freezeWriteAndMotion,
    canOpen: (locked) => {
      if (ctx.ui.unlockDialog !== 'closed' || document.querySelector('dialog[open]')) return false
      return !ctx.inspectorDrawerOpen && (locked || !inspectorState.open && !ctx.deliverySwitcherOpen)
    },
    onBeforeLockedOpen: () => {
      closeSwitcher()
      closeInspector(false)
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
    routesBtn.setAttribute('aria-expanded', String(!routesBtn.hidden && inspectorState.kind === 'routes'))
  }
  routesBtn.addEventListener('click', () => {
    if (inspectorState.kind === 'routes' && !inspectorState.previewTaskId) closeRoutes(true)
    else ctx.openRoutes(undefined, routesBtn)
  })
  worktreesButton?.addEventListener('click', () => {
    if (ctx.ui.tab === 'progress' && ctx.worktreesFoldOpen) {
      ctx.worktreesFoldOpen = false
      renderActiveTab()
    } else {
      openWorktreesFold()
    }
  })
  function sourceDetailLines(snapshot: Snapshot): string[] {
    const { availability, orchestration, runs, runCount, selectedRun, tasks, taskScope } = snapshot
    if (availability !== 'ready' || snapshot.runCoverage) return []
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
      if (ctx.snapshot.at !== null) extra.push(`快照 ${formatClock(ctx.snapshot.at)}`)
      const lines = [...new Set([...extra, ...compact.popoverLines])]
      return {
        id: 'header-source-pill',
        title: compact.hasPartialWarning ? '数据源概览 · 数据不完整' : '数据源概览',
        subtitle: compact.mainLabel,
        tone: compact.hasPartialWarning ? 'warn' : 'neutral',
        lines
      }
    }, { toggleOnClick: true, setAriaExpanded: true, popoverKey: 'header-source-pill' })
  }

  function decisionEntry(decision: ProjectDecision) {
    const { snapshot } = ctx
    return buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all
      .find((entry) => !entry.ended && decisionBelongsToEntry(decision, entry))
  }

  async function locateDecision(id: string) {
    const { project, stream, selectedRun, runs } = ctx.snapshot
    const decision = personalDecisions(ctx.snapshot).find((item) => item.id === id)
    if (!decision) return
    if (!decisionEntry(decision) && decision.runId !== selectedRun && runs.some((run) => run.id === decision.runId)) {
      await request(() => orca.plugin.request('swarm.selectRun', { runId: decision.runId }))
    }
    if (ctx.snapshot.project !== project || ctx.snapshot.stream !== stream) return
    const current = personalDecisions(ctx.snapshot).find((item) => item.id === id)
    const entry = current && decisionEntry(current)
    if (entry) {
      dispatch({ type: 'switchTab', tab: 'progress' }, true)
      locateDelivery(ctx, entry.id)
    } else {
      beginAction('focus').status('该审批来源仍可查看，当前无法定位到交付。')
    }
  }

  if (decisionButton) {
    popover.wireTrigger(decisionButton, () => {
      const items = personalDecisions(ctx.snapshot)
      if (!items.length) return null
      return {
        id: 'personal-decisions',
        title: `需要我处理 ${items.length} 项`,
        tone: 'warn',
        lines: items.flatMap((item) => {
          const run = ctx.snapshot.runs.find(({ id }) => id === item.runId)
          const source = run?.label ?? (item.runId ? '历史运行 · 当前列表未展开' : '运行归属待核')
          return [`${item.kind === 'gate1' ? '待 Gate 1' : '待 Gate 2'} · ${item.label} · ${source}`,
            ...(item.question ? [item.question] : [])]
        }),
        actions: items.filter((item) => decisionEntry(item) || ctx.snapshot.runs.some(({ id }) => id === item.runId))
          .map((item) => ({ label: `定位 ${item.label}`, action: 'locate-personal-decision',
            onClick: () => void locateDecision(item.id) }))
      }
    }, { toggleOnClick: true, setAriaExpanded: true, popoverKey: 'personal-decisions' })
  }

  function syncFeedbackEl() {
    const text = feedback.getText()
    if (feedbackEl.textContent !== text) feedbackEl.textContent = text
    const nextHidden = !text
    if (feedbackEl.hidden !== nextHidden) feedbackEl.hidden = nextHidden
  }

  function beginAction(kind: ActionFeedbackKind) {
    const scope = snapshotFeedbackScope(ctx.snapshot)
    const seq = feedback.beginAction(kind, scope)
    syncFeedbackEl()
    return {
      current: (next: Snapshot) => sameFeedbackScope(scope, next) && feedback.isCurrentAction(kind, seq, scope),
      status(text: string) {
        if (feedback.finishAction(kind, seq, scope, text)) syncFeedbackEl()
      }
    }
  }

  function beginRead() {
    const scope = snapshotFeedbackScope(ctx.snapshot)
    const seq = feedback.beginRequest()
    return {
      receive: (next: Snapshot) => feedback.isCurrentRequest(seq, scope) && redraw(next, seq),
      fail: () => feedback.recordFetchFailure(seq, scope, '无法读取项目进度，请刷新后重试。')
    }
  }

  function currentInspectorScope(): InspectorScope {
    const active = ctx.ui.tab === 'progress' ? ctx.progressMount?.active : undefined
    return {
      projectKey: ctx.snapshot.project,
      runId: ctx.snapshot.selectedRun,
      tab: ctx.ui.tab,
      entryId: active?.id ?? null,
      sliceKey: active ? active.slice?.key ?? null : ctx.inspectorSliceKey
    }
  }

  function holdsSource(state: OnDemandInspectorState): boolean {
    return state.kind === 'source' || (state.kind === 'routes' && state.returnTo.kind === 'source')
  }

  function updateInspector(action: OnDemandInspectorAction) {
    const previous = inspectorState
    inspectorState = reduceOnDemandInspector(previous, action)
    if (action.type.startsWith('open-') || ctx.inspectorDrawerOpen) closeSwitcher()
    if (previous.kind === 'routes' && inspectorState.kind !== 'routes') {
      routes.close()
      routesReturnFocus = null
    }
    if (holdsSource(previous) && !holdsSource(inspectorState)) {
      sourceRequest += 1
      ctx.sourcePost = null
      ctx.sourcePostDetail = null
      ctx.sourcePostLoading = false
    }
    if (previous.open && !inspectorState.open) drawerReturnFocus = null
  }

  function syncInspectorContext() {
    updateInspector({ type: 'sync-context', scope: currentInspectorScope() })
  }

  function dispatch(action: UiAction, skipRender = false) {
    const next = reduceUiState(ctx.ui, action)
    if (next === ctx.ui) return
    ctx.ui = next
    if (action.type === 'switchTab') {
      ctx.deliverySwitcherOpen = false
      popover.close(false)
      syncInspectorContext()
    }
    syncRoutesButton()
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
    document.body.classList.toggle('has-delivery-catalog', Boolean(ctx.snapshot.deliveryCatalog))
    if (worktreesButton) {
      const visible = Boolean(ctx.snapshot.deliveryCatalog)
      const expanded = String(ctx.ui.tab === 'progress' && ctx.worktreesFoldOpen === true)
      if (worktreesButton.hidden === visible) worktreesButton.hidden = !visible
      if (worktreesButton.getAttribute('aria-expanded') !== expanded) worktreesButton.setAttribute('aria-expanded', expanded)
    }
    if (decisionButton) {
      const count = headerSource.compactPill?.decisionCount ?? 0
      if (!count && !decisionButton.hidden) {
        const open = popover.isOpen('personal-decisions')
        const restoreFocus = document.activeElement === decisionButton || open && popoverShellEl?.contains(document.activeElement)
        if (open) popover.close(false)
        if (restoreFocus) sourcePillEl?.focus({ preventScroll: true })
      }
      if (decisionButton.hidden !== !count) decisionButton.hidden = !count
      const label = count ? `需要我处理 ${count}` : ''
      if (decisionButton.textContent !== label) decisionButton.textContent = label
    }

    if (sourceNoticeEl) {
      if (headerSource.showUnavailableBanner && headerSource.unavailableText) {
        if (sourceNoticeEl.textContent !== headerSource.unavailableText) {
          sourceNoticeEl.textContent = headerSource.unavailableText
        }
        sourceNoticeEl.classList.add('is-error')
        if (sourceNoticeEl.hidden) sourceNoticeEl.hidden = false
      } else {
        if (!sourceNoticeEl.hidden) sourceNoticeEl.hidden = true
        if (sourceNoticeEl.textContent !== '') sourceNoticeEl.textContent = ''
        sourceNoticeEl.classList.remove('is-error')
      }
    }

    if (sourcePillEl) {
      const pill = headerSource.compactPill
      if (!pill) {
        handoffFocus(sourcePillEl)
        if (!sourcePillEl.hidden) sourcePillEl.hidden = true
        if (sourcePillEl.getAttribute('aria-expanded') !== 'false') sourcePillEl.setAttribute('aria-expanded', 'false')
        if (sourcePillEl.hasAttribute('aria-label')) sourcePillEl.removeAttribute('aria-label')
        if (popover.isOpen('header-source-pill')) popover.close(false)
      } else {
        if (sourcePillEl.hidden) sourcePillEl.hidden = false
        const scope = ctx.snapshot.runCoverage
        const warning = scope && !scope.gatesComplete ? '待办范围待核'
          : scope && !scope.identifiedComplete ? '识别范围待核'
          : pill.hasPartialWarning ? '不完整' : ''
        const highlighted = Boolean(warning)
        const nextClass = `source-coverage-pill${highlighted ? ' has-warning' : ''}`
        if (sourcePillEl.className !== nextClass) sourcePillEl.className = nextClass
        const details = ctx.snapshot.runCoverage ? pill.popoverLines : sourceDetailLines(ctx.snapshot)
        const detailSummary = [pill.summary, ...details].filter(Boolean).join(' · ')
        if (sourcePillEl.getAttribute('aria-label') !== detailSummary) {
          sourcePillEl.setAttribute('aria-label', detailSummary)
        }
        if (!sourcePillNodes || !sourcePillEl.contains(sourcePillNodes.main)) {
          const dot = element('span', undefined, 'source-pill-dot')
          dot.setAttribute('aria-hidden', 'true')
          const main = element('span', '', 'source-pill-main')
          const ratio = element('span', '', 'source-pill-ratio mono')
          const warn = element('span', '不完整', 'source-pill-warn')
          sourcePillEl.replaceChildren(dot, main, ratio, warn)
          sourcePillNodes = { dot, main, ratio, warn }
        }
        const dotClass = `source-pill-dot${highlighted ? ' is-warn' : pill.mainWorking ? ' is-online' : ' is-idle'}`
        if (sourcePillNodes.dot.className !== dotClass) sourcePillNodes.dot.className = dotClass
        const sourceLabel = ctx.snapshot.runCoverage ? '来源' : pill.mainLabel
        if (sourcePillNodes.main.textContent !== sourceLabel) sourcePillNodes.main.textContent = sourceLabel
        const ratioText = ctx.snapshot.runCoverage ? `近 ${pill.runCoverage.loaded} 次` : formatCompactCoverage(pill.runCoverage, pill.taskCoverage)
        if (sourcePillNodes.ratio.textContent !== ratioText) sourcePillNodes.ratio.textContent = ratioText
        if (sourcePillNodes.warn.textContent !== warning) sourcePillNodes.warn.textContent = warning
        const warnHidden = !warning
        if (sourcePillNodes.warn.hidden !== warnHidden) sourcePillNodes.warn.hidden = warnHidden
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
    syncInspectorContext()
    updateInspector({ type: 'sync-viewport', drawerViewport: isDrawerBreakpoint() })
    renderSituationStrip(ctx, stripEl)
    renderCanvasInspector(ctx, inspectorEl, workbenchEl, backdropEl, routes)
    syncRoutesButton()
    tabLens?.sync(true)
  }

  function isDrawerBreakpoint(): boolean {
    if (!shellEl) return false
    return shellEl.clientWidth > 0 && shellEl.clientWidth < 960
  }

  function captureFocusTarget(el = activeControl()): DrawerFocusTarget | null {
    if (!el) return null
    return {
      el,
      action: el.dataset.action ?? null,
      sliceKey: el.closest<HTMLElement>('[data-slice-key]')?.dataset.sliceKey ?? null,
      taskId: el.closest<HTMLElement>('[data-task-id]')?.dataset.taskId ?? null,
      role: el.dataset.role ?? null,
      stageKey: el.dataset.stageKey ?? null,
      postId: el.dataset.postId ?? null,
      popoverKey: el.dataset.popoverKey ?? null
    }
  }

  function activeControl(): HTMLElement | null {
    return document.activeElement instanceof HTMLElement ? document.activeElement : null
  }

  function captureDrawerFocus(triggerEl?: HTMLElement | null) {
    const candidate = triggerEl ?? activeControl()
    if (candidate && !inspectorEl?.contains(candidate)) drawerReturnFocus = captureFocusTarget(candidate)
  }

  function focusInspectorControl(selector = '.drawer-close-btn, .inspector-task-row') {
    inspectorEl?.querySelector<HTMLElement>(selector)?.focus()
  }

  function openRoutes(taskId?: string, triggerEl?: HTMLElement | null) {
    if (pending || ctx.ui.unlockDialog !== 'closed' || ctx.snapshot.availability !== 'ready') return
    if (taskId && !ctx.snapshot.tasks.some((task) => task.id === taskId && task.detail?.canPreviewReview)) return
    popover.close(false)
    syncInspectorContext()
    if (inspectorState.kind !== 'routes') routesReturnFocus = captureFocusTarget(triggerEl ?? activeControl())
    updateInspector({ type: 'open-routes', previewTaskId: taskId })
    const focusedSlice = ctx.progressMount ? ctx.progressMount.active?.slice :
      ctx.snapshot.slices.find((s) => ctx.inspectorSliceKey ? s.key === ctx.inspectorSliceKey : !s.main)
    routes.open(taskId, focusedSlice?.tier ?? null)
    renderInspector()
    routes.focusInitial()
  }

  function closeRoutes(restoreFocus = true) {
    if (inspectorState.kind !== 'routes') return
    const savedFocus = routesReturnFocus
    updateInspector({ type: 'close-routes' })
    renderInspector()
    if (!restoreFocus) return
    const target = resolveDrawerReturnFocus(savedFocus)
    if (target) target.focus()
    else if (ctx.inspectorDrawerOpen) focusInspectorControl()
    else if (canRestoreFocus(routesBtn)) routesBtn.focus()
  }

  function openInspectorDefault(triggerEl?: HTMLElement | null) {
    popover.close(false)
    if (!inspectorState.open || triggerEl) captureDrawerFocus(triggerEl)
    if (!inspectorEl?.contains(triggerEl ?? activeControl())) ctx.inspectorSliceKey = null
    syncInspectorContext()
    updateInspector({ type: 'open-default', drawerViewport: isDrawerBreakpoint() })
    renderInspector()
    if (ctx.inspectorDrawerOpen) focusInspectorControl()
  }

  function inspectSliceEvidence(sliceKey: string | null, triggerEl?: HTMLElement | null) {
    closeSwitcher()
    popover.close(false)
    const active = activeControl()
    const wasSelectFocused = Boolean(active?.closest('.inspector-slice-select'))
    if (!inspectorState.open || triggerEl) captureDrawerFocus(triggerEl)
    const savedFocus = drawerReturnFocus
    if (sliceKey) targetWorktree(ctx, sliceKey)
    if (ctx.ui.tab === 'progress' && sliceKey !== ctx.progressMount?.active?.slice?.key) {
      syncSourceNotice()
      if (ctx.snapshot.availability === 'ready') {
        ctx.boardMount?.cleanup()
        ctx.boardMount = null
        renderProgress(ctx)
      }
    }
    syncInspectorContext()
    updateInspector({ type: 'open-evidence' })
    drawerReturnFocus = savedFocus
    renderInspector()
    popover.refresh()
    if (ctx.inspectorDrawerOpen) {
      if (wasSelectFocused) {
        const selectEl = inspectorEl?.querySelector<HTMLElement>('.inspector-slice-select')
        if (selectEl && document.activeElement !== selectEl) selectEl.focus()
      } else {
        focusInspectorControl('[data-action="inspector-back"], .drawer-close-btn')
      }
    }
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
    syncInspectorContext()
    if (!inspectorState.open || triggerEl) captureDrawerFocus(triggerEl)
    const token = ++sourceRequest
    ctx.sourcePost = post
    ctx.sourcePostDetail = null
    ctx.sourcePostLoading = post.truncated
    updateInspector({ type: 'open-source', headComparison: headComparison ?? undefined })
    renderInspector()
    if (ctx.inspectorDrawerOpen) focusInspectorControl('[data-action="inspector-close"]')
    if (post.truncated) {
      const revision = ctx.snapshot.revision
      const result = await orca.plugin.request('swarm.post.detail', { revision, postId: post.id }).catch(() => null)
      if (token !== sourceRequest) return
      ctx.sourcePostDetail = revision === ctx.snapshot.revision ? result : null
      ctx.sourcePostLoading = false
      if (ctx.inspectorState.kind === 'source') renderInspector()
    }
  }

  function canRestoreFocus(control: HTMLElement | null): control is HTMLElement {
    return Boolean(control?.isConnected && !control.closest('[inert], [hidden]') &&
      !control.matches(':disabled') && control.getClientRects().length)
  }

  function resolveDrawerReturnFocus(target: DrawerFocusTarget | null): HTMLElement | null {
    if (!target) return null
    const matchesControl = (el: HTMLElement) =>
      (el.dataset.action ?? null) === target.action &&
      (el.dataset.role ?? null) === target.role &&
      (el.dataset.stageKey ?? null) === target.stageKey &&
      (el.dataset.postId ?? null) === target.postId &&
      (el.dataset.popoverKey ?? null) === target.popoverKey &&
      canRestoreFocus(el)
    const matchesOwner = (el: HTMLElement) =>
      (el.closest<HTMLElement>('[data-task-id]')?.dataset.taskId ?? null) === target.taskId &&
      (el.closest<HTMLElement>('[data-slice-key]')?.dataset.sliceKey ?? null) === target.sliceKey
    if (matchesControl(target.el) && matchesOwner(target.el)) return target.el
    if (!target.action) return null
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('[data-action]')).filter(matchesControl)
    return candidates.find(matchesOwner) ??
      (target.sliceKey ? candidates.find((el) => el.closest('.focus-task-card')) : null) ?? null
  }

  function closeInspector(restoreFocus = true) {
    if (!inspectorState.open) return
    const savedFocus = routesReturnFocus ?? drawerReturnFocus
    updateInspector({ type: 'close' })
    renderInspector()
    if (restoreFocus) {
      const control = resolveDrawerReturnFocus(savedFocus)
      control?.focus()
      control?.closest('.delivery-queue-row')?.scrollIntoView?.({ block: 'center' })
    }
  }

  function dismissInspector() {
    if (inspectorState.kind === 'routes') closeRoutes()
    else closeInspector()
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
      ctx.deliverySwitcherOpen = false
      resetMounts()
      workbenchEl?.classList.add('is-empty')
      replaceViewChildren(contentEl, element('p', unavailableBody, 'empty-state'))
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
    renderInspector()
    popover.refresh()
  }

  function renderHeader() {
    const activeProject = ctx.snapshot.projects.find((p) => p.key === ctx.snapshot.project)
    const activeRun = ctx.snapshot.selectedRun ? ctx.snapshot.runs.find((r) => r.id === ctx.snapshot.selectedRun) : null
    if (titleEl) {
      const nextTitle = ctx.snapshot.availability === 'non-pstack'
        ? '非 pstack 工作流项目'
        : ctx.snapshot.availability === 'no-project'
          ? '协作画布'
          : ctx.snapshot.goal || activeRun?.label || (activeProject ? `${activeProject.label} · 并发交付与审核进展` : '协作画布')
      if (titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle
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
    const nextPillClass = `status-pill is-${headerTone}`
    if (statusPill.className !== nextPillClass) statusPill.className = nextPillClass
    if (statusPill.dataset.tone !== headerTone) statusPill.dataset.tone = headerTone
    if (allActiveStalled) {
      if (statusPill.dataset.stalled !== 'true') statusPill.dataset.stalled = 'true'
    } else if (statusPill.dataset.stalled !== undefined) {
      delete statusPill.dataset.stalled
    }
    const outcomes = new Map<string, number>()
    if (ctx.snapshot.deliveryCatalog && pill.text === '已结束') {
      for (const entry of allEntries) {
        if (!entry.delivery || entry.delivery.kind === 'explore' || !entry.ended) continue
        const label = entry.result === 'merged' ? (currentReception(entry.delivery)?.pr === null ? '本地已验收' : '已合并')
          : entry.result === 'reviewed' ? '独审通过'
          : entry.result === 'verified' ? '验审通过'
          : entry.result === 'reported' ? '执行者已回报'
          : entry.result === 'unfinished' ? '未完成' : '待核对'
        outcomes.set(label, (outcomes.get(label) ?? 0) + 1)
      }
    }
    const pillText = [pill.text, ...Array.from(outcomes, ([label, count]) => `${count} ${label}`)].join(' · ')
    if (statusLabelEl!.textContent !== pillText) statusLabelEl!.textContent = pillText

    if (snapshotTimeEl) {
      if (ctx.snapshot.at !== null && ctx.snapshot.availability === 'ready') {
        const nextClock = formatClock(ctx.snapshot.at)
        if (!snapshotTimePrefixEl || !snapshotTimeClockEl || !snapshotTimeEl.contains(snapshotTimeClockEl)) {
          snapshotTimePrefixEl = document.createTextNode('快照 ')
          snapshotTimeClockEl = element('span', nextClock, 'mono')
          snapshotTimeEl.replaceChildren(snapshotTimePrefixEl, snapshotTimeClockEl)
        } else if (snapshotTimeClockEl.textContent !== nextClock) {
          snapshotTimeClockEl.textContent = nextClock
        }
      } else if (snapshotTimeEl.childNodes.length > 0 || snapshotTimeEl.textContent !== '') {
        snapshotTimePrefixEl = null
        snapshotTimeClockEl = null
        snapshotTimeEl.textContent = ''
      }
      const goalTip = ctx.snapshot.goal || activeRun?.label || activeProject?.label || ''
      if (goalTip) {
        if (snapshotTimeEl.title !== goalTip) snapshotTimeEl.title = goalTip
      } else if (snapshotTimeEl.hasAttribute('title')) {
        snapshotTimeEl.removeAttribute('title')
      }
    }

    renderRuns(runSelect, ctx.snapshot)
    const runDisabled = pending || !ctx.snapshot.runs.length
    if (runSelect.disabled !== runDisabled) runSelect.disabled = runDisabled
    syncRoutesButton()
    syncCanvasButton()

    if (projectSelect) {
      const projectOptions: SelectOptionSpec[] = [
        { value: '', label: activeProject && !ctx.snapshot.pinned ? `跟随 · ${activeProject.label}` : '跟随聚焦项目' },
        ...ctx.snapshot.projects.map((item) => ({ value: item.key, label: item.label }))
      ]
      if (ctx.snapshot.pinned && !projectOptions.some((o) => o.value === ctx.snapshot.pinned)) {
        projectOptions.push({ value: ctx.snapshot.pinned, label: '固定项目不可用', disabled: true })
      }
      reconcileSelectOptions(projectSelect, projectOptions, ctx.snapshot.pinned ?? '')
      if (projectSelect.disabled !== pending) projectSelect.disabled = pending
    }

    const deliveryCount = allEntries.length ? String(allEntries.length) : ''
    if (progressCountEl && progressCountEl.textContent !== deliveryCount) progressCountEl.textContent = deliveryCount
    const boardCount = ctx.snapshot.board.length ? String(ctx.snapshot.board.length) : ''
    if (boardCountEl && boardCountEl.textContent !== boardCount) boardCountEl.textContent = boardCount
    tabLens?.sync()
    headerToolbar?.sync()
  }

  function redraw(next: Snapshot, seq?: number): boolean {
    if (!accept(ctx.snapshot, next)) return false
    const renderSeq = seq ?? feedback.nextPushSeq()
    ctx.unlock.update(next)
    if (next.project !== ctx.snapshot.project || next.stream !== ctx.snapshot.stream || next.selectedRun !== ctx.snapshot.selectedRun) {
      intentRequest += 1
      postDetail.invalidate()
      updateInspector({ type: 'close' })
      popover.close(false)
      ctx.deliverySwitcherOpen = false
      ctx.deliveryPage = 0
      ctx.deliveryQuery = ''
      ctx.deliveryLocate = undefined
      ctx.deliveryReviewId = null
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
      ctx.inspectorSliceKey = null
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
      ctx.inspectorSliceKey = null
      ctx.boardMount?.cleanup()
      ctx.boardMount = null
      ctx.progressMount?.cleanup()
      ctx.progressMount = null
      ctx.membersMount = null
    }
    if (isRetiredDeliveryRun(next) !== isRetiredDeliveryRun(ctx.snapshot)) ctx.progressFilter = 'all'
    ctx.snapshot = next
    if (next.availability !== 'ready') updateInspector({ type: 'close' })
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
    feedback.recordRendered(next, renderSeq)
    syncFeedbackEl()
    return true
  }

  function selectTab(tab: TabId) {
    dispatch({ type: 'switchTab', tab })
  }

  let activeCanvas: ReturnType<typeof beginAction> | null = null
  let intentRequest = 0

  function syncCanvasButton() {
    if (activeCanvas && !activeCanvas.current(ctx.snapshot)) activeCanvas = null
    if (openCanvasBtn) openCanvasBtn.disabled = pending || Boolean(activeCanvas) || ctx.snapshot.availability !== 'ready'
  }

  async function openCanvas(intent: CanvasIntent = {}) {
    if (ctx.snapshot.availability !== 'ready') return
    const action = beginAction('canvas')
    activeCanvas = action
    syncCanvasButton()
    try {
      const { opened } = await orca.plugin.request('swarm.openCanvas', intent)
      action.status(opened ? '' : '无法打开全宽画布，请检查工作树及 .orca 指针。')
    } catch {
      action.status('无法打开全宽画布。')
    } finally {
      if (activeCanvas === action) {
        activeCanvas = null
        syncCanvasButton()
      }
    }
  }

  async function consumeCanvasIntent() {
    try {
      const request = ++intentRequest
      const navigation = await orca.plugin.request('swarm.consumeIntent')
      if (request !== intentRequest || !navigation || navigation.expiresAt <= Date.now()) return
      const { stream, project, revision, intent } = navigation
      if (stream !== ctx.snapshot.stream || revision > ctx.snapshot.revision) {
        const read = beginRead()
        const next = await orca.plugin.request('swarm.get')
        if (request !== intentRequest || !read.receive(next)) return
      }
      if (stream !== ctx.snapshot.stream || project !== ctx.snapshot.project ||
          revision !== ctx.snapshot.revision || navigation.expiresAt <= Date.now()) return
      const index = deliveryIndex(ctx.snapshot)
      const task = intent.taskId ? index.tasks.get(intent.taskId) : undefined
      const delivery = task ? index.byTask.get(task.id) : undefined
      const slice = ctx.snapshot.slices.find((item) => item.key === intent.sliceKey)
      if ((intent.taskId && !task) || (intent.sliceKey && !slice)) return
      if (task) {
        const matchedGroup = buildDispatchGroups(ctx.snapshot).find((g) => g.latest.id === task.id)
        ctx.boardTaskFilter = { ids: delivery ? [...new Set([delivery.taskId, ...delivery.attempts.map(({ taskId }) => taskId),
          ...delivery.reviews.map(({ taskId }) => taskId)])] : matchedGroup ? [...matchedGroup.taskIds] : [task.id], label: task.title }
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
      if (ctx.ui.tab === 'progress' && delivery) {
        const review = delivery.reviews.find(({ taskId }) => taskId === task?.id)
        const found = locateDelivery(ctx, delivery.id, intent.detail ? review?.id ?? null : null)
        if (found && intent.detail && !review) ctx.inspectSliceEvidence(slice?.key ?? ctx.progressMount?.active?.slice?.key ?? null)
      } else if (intent.detail && slice) ctx.inspectSliceEvidence(slice.key)
      else if (intent.detail === false) {
        if (slice) targetWorktree(ctx, slice.key)
        else ctx.inspectorSliceKey = null
        ctx.closeInspector(false)
      }
      renderActiveTab()
    } catch {}
  }

  async function openReport(key: string) {
    const { revision } = ctx.snapshot
    const action = beginAction('report')
    try {
      const { opened } = await orca.plugin.request('swarm.openReport', { revision, key })
      if (opened) return action.status('')
    } catch {}
    action.status('终审报告暂时无法打开，请刷新后核对。')
  }

  const unlock = unlockConfirmation(
    () => ctx.snapshot,
    () => beginAction('unlock'),
    async (action) => {
      const read = beginRead()
      const next = await orca.plugin.request('swarm.refresh')
      if (action.current(next)) read.receive(next)
    },
    (dialogState) => {
      if (dialogState === 'open') {
        closeSwitcher()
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
    deliverySwitcherOpen: false,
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
    get inspectorState() { return inspectorState },
    get inspectorDrawerOpen() { return deriveInspectorVisibility(inspectorState, ctx.ui.tab, isDrawerBreakpoint()).drawerOpen },
    inspectorSliceKey: null,
    sourcePost: null,
    sourcePostDetail: null,
    sourcePostLoading: false,
    expandedSlices: new Set<string>(),
    expandedPosts: new Set<string>(),
    expandedProgressChains: new Set<string>(),
    expandedActiveSlices: new Set<string>(),
    expandedPassedSlices: new Set<string>(),
    progressMount: null,
    boardMount: null,
    membersMount: null,
    isDrawerViewport: isDrawerBreakpoint,
    beginFocus: () => beginAction('focus').status,
    dispatch,
    renderActiveTab,
    renderInspector,
    inspectSliceEvidence,
    openInspectorDefault,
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

  backdropEl?.addEventListener('click', dismissInspector)

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || ctx.ui.unlockDialog !== 'closed') return
    const switcher = ctx.progressMount?.switcher
    const shortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k'
    const slash = event.key === '/' && !event.metaKey && !event.ctrlKey &&
      !document.activeElement?.closest('input, select, textarea, [contenteditable]')
    if (!shortcut && !slash && event.key !== 'Escape' && event.key !== 'Tab') return
    if (nativeOverlayOpen()) return
    if ((shortcut || slash) && !event.altKey && !ctx.inspectorDrawerOpen && ctx.ui.tab === 'progress' &&
      ctx.snapshot.deliveryCatalog && switcher?.trigger.isConnected) {
      event.preventDefault()
      if (!event.repeat) switcher.toggle(slash || !ctx.deliverySwitcherOpen)
      return
    }
    if (event.key === 'Tab') {
      if (ctx.inspectorDrawerOpen && inspectorEl) wrapDrawerTab(event, inspectorEl)
      return
    }
    if (event.key !== 'Escape' || popover.isOpen()) return
    if (ctx.deliverySwitcherOpen && switcher) {
      event.preventDefault()
      switcher.toggle(false)
      return
    }
    if (!inspectorState.open) return
    event.preventDefault()
    dismissInspector()
  })

  let lastDrawerViewport = isDrawerBreakpoint()
  const syncDrawerBreakpoint = () => {
    if (headerEl && innerEl) {
      const offset = `${headerEl.offsetHeight}px`
      if (innerEl.style.getPropertyValue('--swarm-header-height') !== offset) {
        innerEl.style.setProperty('--swarm-header-height', offset)
      }
    }
    const drawerViewport = isDrawerBreakpoint()
    if (drawerViewport === lastDrawerViewport) return
    lastDrawerViewport = drawerViewport
    popover.close(false)
    if (ctx.snapshot.availability !== 'ready') return
    const focusedListClose = activeControl()?.matches('.inspector-drawer-bar .drawer-close-btn')
    if (ctx.snapshot.deliveryCatalog && ctx.ui.tab === 'progress' && ctx.progressMount) renderProgress(ctx)
    renderInspector()
    if (!drawerViewport && focusedListClose && !inspectorState.open) focusInspectorControl('.inspector-task-row')
    if (ctx.inspectorDrawerOpen && !inspectorEl?.contains(document.activeElement) && !document.querySelector('dialog[open]')) {
      if (inspectorState.kind === 'routes') routes.focusInitial()
      else inspectorEl?.querySelector<HTMLElement>('.drawer-close-btn, [data-action="inspector-back"]')?.focus()
    }
  }
  if (shellEl && typeof ResizeObserver !== 'undefined') {
    const resizeObserver = new ResizeObserver(syncDrawerBreakpoint)
    resizeObserver.observe(shellEl)
    if (headerEl) resizeObserver.observe(headerEl)
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', syncDrawerBreakpoint)
  }

  async function request(load: () => Promise<Snapshot>) {
    if (pending) return
    pending = true
    const read = beginRead()
    syncRoutesButton()
    refreshBtn.disabled = true
    runSelect.disabled = true
    if (projectSelect) projectSelect.disabled = true
    if (openCanvasBtn) openCanvasBtn.disabled = true
    try {
      read.receive(await load())
    } catch {
      if (!read.fail()) return
      syncFeedbackEl()
      runSelect.value = ctx.snapshot.selectedRun ?? ''
      if (projectSelect) projectSelect.value = ctx.snapshot.pinned ?? ''
    } finally {
      pending = false
      syncRoutesButton()
      refreshBtn.disabled = false
      runSelect.disabled = !ctx.snapshot.runs.length
      if (projectSelect) projectSelect.disabled = false
      syncCanvasButton()
      headerToolbar?.sync()
    }
  }

  refreshBtn.addEventListener('click', () => void request(() => orca.plugin.request('swarm.refresh')))
  runSelect.addEventListener('change', () => {
    closeSwitcher()
    const runId = runSelect.value || null
    void request(() => orca.plugin.request('swarm.selectRun', { runId }))
  })
  if (projectSelect) {
    projectSelect.addEventListener('change', () => {
      closeSwitcher()
      const key = projectSelect.value || null
      void request(() => orca.plugin.request('swarm.select', { key }))
    })
  }
  if (openCanvasBtn) {
    openCanvasBtn.addEventListener('click', () => void openCanvas())
  }

  orca.plugin.on('swarm.snapshot', (next) => { redraw(next) })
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
    const read = beginRead()
    void orca.plugin.request('swarm.refresh', { force: false })
      .then(read.receive)
      .catch(() => {})
      .finally(() => {
        softPending = false
      })
  })
}
