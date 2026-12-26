import { element, moveOrInsertBefore, reconcileSelectOptions } from '../frame.ts'
import { handoffFocus, replaceViewChildren } from './focus.ts'
import type { SelectOptionSpec } from '../frame.ts'
import { normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT } from '../protocol.ts'
import type { BoardPost, RosterMember, Slice, SwarmTask } from '../protocol.ts'
import { openSituationTarget, renderNextPendingButton, situationActionLabel, situationActions } from './board.ts'
import { deriveInspectorVisibility, deriveTaskExecution } from './lg-fusion-model.ts'
import type { InspectorHeadComparison } from './lg-fusion-model.ts'
import type { SwarmViewContext } from './context.ts'
import {
  ALERT_LABELS,
  EXTERNAL_ALERT_REASONS,
  buildDispatchGroups,
  currentTaskMemberKeys,
  disambiguateMemberLabels,
  formatClock,
  formatDecision,
  formatDispatchHeaderCounter,
  formatEngineModel,
  formatHandleLabel,
  formatSlicePr,
  formatSliceStageSummary,
  formatUnlockQuota,
  headerStatus,
  historicalPrMerge,
  iconSvg,
  isCurrentDeliveryMerged,
  isReadOnlyMainSlice,
  earlyCircuitReason,
  isSliceCircuitOpen,
  nextStepSuggestion,
  pickPrimarySituation,
  postReference,
  reconcileKeyedChildren,
  renderReviewExcerpts,
  renderStatusBadge,
  renderVerifySummary,
  resolveEffectiveTaskState,
  resolveFocusedSlice,
  resolveReviewBadgePalette,
  resolveReviewDescPalette,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  reviewBadgeTone,
  sliceName,
  sliceReviewHistory,
  verifyBadgeLabel,
  verifyBadgeTone,
  visibleSlices
} from './format.ts'
import type { DispatchGroup, PendingTarget, SliceReviewEntry, StatusBadgeOptions } from './format.ts'
import { buildProgressLedger, targetWorktree } from './progress.ts'
import type { RoutesController } from './routes.ts'
import type { SwarmSurfaceConfig } from './surface.ts'
import { buildDeliveryEntries, deliveryReviewHistory, deliveryStage, NO_WORKTREE_EVIDENCE, renderDeliveryEvidence } from './task-detail.ts'

export const CANVAS_SURFACE: SwarmSurfaceConfig = {
  id: 'canvas',
  defaultTab: 'progress',
  canOpenCanvas: false,
  noProjectMessage: '请从上方或右侧栏选择本机 Git 项目。'
}

type TaskGroupEntry = {
  wrapEl: HTMLElement
  rowEl: HTMLButtonElement
  titleEl: HTMLElement
  subEl: HTMLElement
  badgeEl: HTMLSpanElement
  priorDetailsEl: HTMLDetailsElement | null
  priorSummaryEl: HTMLElement | null
  priorListEl: HTMLElement | null
  groupKey: string
  taskIds: string[]
  latestTitle: string
  priorSig: string
}

type PersistentSliceSwitcher = {
  selectEl: HTMLSelectElement
  nameEl: HTMLSpanElement
  sync(ctx: SwarmViewContext, activeSlice: Slice | null, parent: HTMLElement, before: Node | null): void
  reset(): void
}

type InspectorDom = {
  renderedKind: 'default' | 'evidence' | 'source' | 'routes' | null
  taskListEl: HTMLElement | null
  taskCountEl: HTMLElement | null
  taskEmptyEl: HTMLElement | null
  taskGroups: Map<string, TaskGroupEntry>
  openPriorGroups: Set<string>
  focusSectionEl: HTMLElement | null
  focusHeadEl: HTMLElement | null
  focusBodyEl: HTMLElement | null
  focusSwitcher: PersistentSliceSwitcher | null
  focusBodySig: string
  evidenceTopbarEl: HTMLElement | null
  evidenceBackBtn: HTMLButtonElement | null
  evidenceTopRightEl: HTMLElement | null
  evidenceCloseBtn: HTMLButtonElement | null
  evidenceSwitcher: PersistentSliceSwitcher | null
  evidenceBodyEl: HTMLElement | null
  evidenceCtx: SwarmViewContext | null
  evidenceSig: string
  sourceTopbarEl: HTMLElement | null
  sourceTitleEl: HTMLElement | null
  sourceCloseBtn: HTMLButtonElement | null
  sourceBodyEl: HTMLElement | null
  sourceCtx: SwarmViewContext | null
  sourceSig: string
}

const inspectorDoms = new WeakMap<HTMLElement, InspectorDom>()

function getInspectorDom(el: HTMLElement): InspectorDom {
  let state = inspectorDoms.get(el)
  if (!state) {
    state = {
      renderedKind: null,
      taskListEl: null,
      taskCountEl: null,
      taskEmptyEl: null,
      taskGroups: new Map(),
      openPriorGroups: new Set(),
      focusSectionEl: null,
      focusHeadEl: null,
      focusBodyEl: null,
      focusSwitcher: null,
      focusBodySig: '',
      evidenceTopbarEl: null,
      evidenceBackBtn: null,
      evidenceTopRightEl: null,
      evidenceCloseBtn: null,
      evidenceSwitcher: null,
      evidenceBodyEl: null,
      evidenceCtx: null,
      evidenceSig: '',
      sourceTopbarEl: null,
      sourceTitleEl: null,
      sourceCloseBtn: null,
      sourceBodyEl: null,
      sourceCtx: null,
      sourceSig: ''
    }
    inspectorDoms.set(el, state)
  }
  return state
}

function sameFilterIds(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return Boolean(a && a.length === b.length && a.every((v, idx) => v === b[idx]))
}

function toggleTaskFilter(ctx: SwarmViewContext, ids: readonly string[], label: string) {
  const isSame = sameFilterIds(ctx.boardTaskFilter?.ids, ids)
  ctx.boardTaskFilter = isSame ? null : { ids: [...ids], label }
  if (!isSame) {
    ctx.boardMemberFilter = null
    ctx.boardHandoffMode = 'all'
  }
  if (ctx.inspectorDrawerOpen) ctx.closeInspector(false)
  if (ctx.ui.tab !== 'board') {
    ctx.dispatch({ type: 'switchTab', tab: 'board' })
  } else {
    ctx.renderActiveTab()
  }
  ctx.renderInspector()
}

function dispatchSubline(ctx: SwarmViewContext, group: DispatchGroup, rosterByKey: Map<string, RosterMember>): string {
  const parts = [taskMetaText(ctx, group.latest, rosterByKey)]
  if (group.priorAttempts.length > 0) {
    const prev = group.priorAttempts.at(-1)!
    parts.push(`第 ${group.totalAttempts} 次尝试`, `接替第 ${prev.attemptNumber} 次（${prev.reasonLabel}）`)
  }
  if (group.badge.source === 'authoritative' && group.executionBadge.palette === 'submitted') {
    parts.push('执行：执行者已回报')
  }
  if (group.ownedSlice?.explore && group.badge !== group.authoritativeBadge) {
    parts.push(formatSliceStageSummary(group.ownedSlice, ctx.snapshot))
  }
  return parts.join(' · ')
}

function inspectorFocus(ctx: SwarmViewContext) {
  const progress = ctx.ui.tab === 'progress' && ctx.progressMount?.entries.length ? ctx.progressMount : null
  const entry = progress?.active
  const slice = progress ? entry?.slice ?? null : resolveFocusedSlice(ctx.snapshot, ctx.inspectorSliceKey)
  if (!slice) {
    const empty = entry ? deriveTaskExecution(ctx.snapshot, entry).worktreeVisibility ?? NO_WORKTREE_EVIDENCE : '当前筛选下没有待核对的任务。'
    return { slice: null, entry, empty: progress ? empty : null }
  }
  const stage = entry && deliveryStage(ctx.snapshot, entry)
  return {
    slice,
    entry,
    empty: null,
    stagePalette: stage?.palette ?? resolveSliceStagePalette(slice, ctx.snapshot),
    stageSummary: stage?.label ?? formatSliceStageSummary(slice, ctx.snapshot),
    nextStep: entry?.guidance.action ?? nextStepSuggestion(slice, ctx.snapshot)
  }
}

type InspectorFocus = ReturnType<typeof inspectorFocus>

function taskMetaText(ctx: SwarmViewContext, task: SwarmTask, rosterByKey: Map<string, RosterMember>): string {
  const key = currentTaskMemberKeys(task)[0]
  const first = key && rosterByKey.get(key)
  if (!first) return '归属未确认'
  const tree = first.label || sliceName(ctx.snapshot, first.slice)
  const engine = formatEngineModel(first)
  return `${tree} · ${engine}`
}

function makeDrawerCloseBtn(ctx: SwarmViewContext, alwaysVisible = false, label = '关闭检查栏'): HTMLButtonElement {
  const btn = element('button', undefined, `drawer-close-btn${alwaysVisible ? ' is-always-visible' : ''}`)
  btn.type = 'button'
  btn.dataset.action = 'inspector-close'
  btn.setAttribute('aria-label', label)
  btn.title = label
  btn.append(iconSvg('M4.5 4.5 L11.5 11.5 M11.5 4.5 L4.5 11.5', 13))
  btn.addEventListener('click', () => ctx.closeInspector(true))
  return btn
}

function renderDetailRow(dl: HTMLDListElement, label: string, build: (dd: HTMLElement) => void) {
  dl.append(element('dt', label))
  const dd = element('dd')
  build(dd)
  dl.append(dd)
}

function renderExternalAlertsBox(ctx: SwarmViewContext): HTMLElement | null {
  const alerts = ctx.snapshot.externalAlerts
  if (!alerts.length) return null
  const details = element('details', undefined, 'inspector-external')
  details.open = ctx.externalAlertsExpanded
  details.addEventListener('toggle', () => {
    ctx.externalAlertsExpanded = details.open
  })
  const summary = element('summary', `其他工作树 ${alerts.length} 项提醒`, 'inspector-external-summary')
  const list = element('ul', undefined, 'inspector-external-list')
  for (const item of alerts) {
    const li = element('li')
    const reason = EXTERNAL_ALERT_REASONS[item.reason]
    li.append(
      element('strong', item.label),
      document.createTextNode(` · ${ALERT_LABELS[item.kind]}（${reason}）`)
    )
    list.append(li)
  }
  details.append(summary, list)
  return details
}

function pickerSlices(ctx: SwarmViewContext): Slice[] {
  if (ctx.ui.tab === 'progress' && ctx.progressMount?.entries.length) {
    return ctx.progressMount.entries.flatMap((entry) => entry.slice ? [entry.slice] : [])
  }
  return visibleSlices(ctx.snapshot)
}

function switchWorktree(ctx: SwarmViewContext, key: string) {
  if (ctx.ui.tab === 'progress' || ctx.inspectorState.kind === 'evidence') {
    ctx.inspectSliceEvidence(key)
  } else {
    targetWorktree(ctx, key)
    ctx.renderInspector()
  }
}

function switcherScopeKey(ctx: SwarmViewContext): string {
  return JSON.stringify([ctx.snapshot.stream, ctx.snapshot.project, ctx.snapshot.selectedRun])
}

function isSelectOpen(el: HTMLSelectElement): boolean {
  try {
    return typeof el.matches === 'function' && el.matches(':open')
  } catch {
    return false
  }
}

function createPersistentSliceSwitcher(): PersistentSliceSwitcher {
  const selectEl = element('select', undefined, 'inspector-slice-select')
  selectEl.name = 'inspector-worktree'
  selectEl.setAttribute('aria-label', '选择工作树')
  const nameEl = element('span', '', 'inspector-slice-name')

  let currentCtx: SwarmViewContext | null = null
  let currentScope = ''
  let openedScope: string | null = null
  let interacting = false
  let committedValue = ''

  const beginInteraction = () => {
    interacting = true
    openedScope = currentScope
  }

  const cancelInteraction = () => {
    interacting = false
    openedScope = null
    if (selectEl.value !== committedValue) selectEl.value = committedValue
  }

  const handleBlurOrFocusOut = (event: Event) => {
    const related = (event as FocusEvent)?.relatedTarget
    if (typeof Node !== 'undefined' && related instanceof Node && selectEl.contains(related)) return
    if (isSelectOpen(selectEl)) return
    cancelInteraction()
  }

  selectEl.addEventListener('pointerdown', beginInteraction)
  selectEl.addEventListener('mousedown', beginInteraction)
  selectEl.addEventListener('keydown', (event) => {
    const keyEvent = event as KeyboardEvent
    const key = keyEvent?.key
    if (key === 'Escape') {
      if (interacting || isSelectOpen(selectEl)) {
        keyEvent.stopPropagation?.()
        cancelInteraction()
      }
    } else if (key === 'Enter' || key === ' ' || key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      beginInteraction()
    }
  })
  selectEl.addEventListener('keyup', (event) => {
    if ((event as KeyboardEvent)?.key === 'Escape' && !isSelectOpen(selectEl)) cancelInteraction()
  })
  selectEl.addEventListener('blur', handleBlurOrFocusOut)
  selectEl.addEventListener('focusout', handleBlurOrFocusOut)
  selectEl.addEventListener('change', () => {
    const chosen = selectEl.value
    const interactionScope = openedScope ?? currentScope
    interacting = false
    openedScope = null
    if (!currentCtx || !selectEl.parentNode || interactionScope !== currentScope || !chosen) {
      if (selectEl.value !== committedValue) selectEl.value = committedValue
      return
    }
    const choices = pickerSlices(currentCtx)
    if (!choices.some((item) => item.key === chosen)) {
      if (selectEl.value !== committedValue) selectEl.value = committedValue
      return
    }
    committedValue = chosen
    switchWorktree(currentCtx, chosen)
  })

  return {
    selectEl,
    nameEl,
    sync(ctx: SwarmViewContext, activeSlice: Slice | null, parent: HTMLElement, before: Node | null) {
      const nextScope = switcherScopeKey(ctx)
      const openNow = isSelectOpen(selectEl)
      if (nextScope !== currentScope) {
        const wasInteracting = interacting || openNow
        const staleScope = openedScope ?? currentScope
        currentScope = nextScope
        interacting = false
        openedScope = wasInteracting && staleScope ? staleScope : null
        if (openNow) handoffFocus(selectEl)
      }
      currentCtx = ctx
      const choices = pickerSlices(ctx)
      const showSelect = choices.length > 0 && !(activeSlice && choices.length === 1)
      if (!showSelect) {
        if (selectEl.parentNode === parent) {
          handoffFocus(selectEl)
          selectEl.remove()
        }
        const label = activeSlice?.label ?? ''
        if (nameEl.textContent !== label) nameEl.textContent = label
        if (nameEl.parentNode !== parent) moveOrInsertBefore(parent, nameEl, before)
        interacting = false
        openedScope = null
        committedValue = activeSlice?.key ?? ''
        return
      }

      if (nameEl.parentNode === parent) nameEl.remove()
      const options: SelectOptionSpec[] = []
      if (!activeSlice) {
        options.push({ value: '', label: '切换工作树', disabled: true })
      }
      for (const item of choices) {
        options.push({ value: item.key, label: item.label })
      }
      const desiredValue = activeSlice?.key ?? ''
      committedValue = desiredValue
      const active = typeof document === 'undefined' ? null : document.activeElement
      const isFocused = typeof document === 'undefined' || active === selectEl ||
        (typeof Node !== 'undefined' && active instanceof Node && selectEl.contains(active))
      const preserveUserValue = (interacting || isSelectOpen(selectEl)) && isFocused
      reconcileSelectOptions(selectEl, options, desiredValue, { preserveUserValue })
      if (selectEl.parentNode !== parent) {
        moveOrInsertBefore(parent, selectEl, before)
      }
    },
    reset() {
      interacting = false
      openedScope = null
      currentScope = ''
      committedValue = ''
      currentCtx = null
    }
  }
}

function activeControlIn(host: HTMLElement) {
  const active = document.activeElement
  return typeof HTMLElement !== 'undefined' && active instanceof HTMLElement && host.contains(active) ? active : null
}

function renderFocusSliceSection(ctx: SwarmViewContext, host: HTMLElement, state: InspectorDom, focus: InspectorFocus) {
  if (!state.focusHeadEl || !state.focusBodyEl || !state.focusSwitcher || !host.contains(state.focusHeadEl)) {
    state.focusHeadEl = element('div', undefined, 'inspector-section-head')
    state.focusHeadEl.append(element('h2', '焦点工作树', 'inspector-heading'))
    state.focusSwitcher = createPersistentSliceSwitcher()
    state.focusBodyEl = element('div', undefined, 'inspector-focus-body')
    state.focusBodySig = ''
    replaceViewChildren(host, state.focusHeadEl, state.focusBodyEl)
  }

  const situation = pickPrimarySituation(ctx.snapshot)
  const { slice, stagePalette } = focus
  if (slice || focus.empty) {
    state.focusSwitcher.sync(ctx, slice, state.focusHeadEl, null)
  } else {
    handoffFocus(state.focusSwitcher.selectEl)
    state.focusSwitcher.selectEl.remove()
    state.focusSwitcher.nameEl.remove()
    state.focusSwitcher.reset()
  }

  const unmapped = !ctx.progressMount?.entries.length && !situation.slice && situation.postId &&
    (situation.kind === 'question' || situation.kind === 'blocked')
  const judgment = slice ? resolveSliceReviewJudgment(slice, ctx.snapshot) : null
  const readOnly = slice ? isReadOnlyMainSlice(slice) : false
  const prLabel = slice ? formatSlicePr(slice) : null
  const mergeHistory = slice ? historicalPrMerge(slice, ctx.snapshot) : null
  const otherPending = situation.otherPending.filter(
    (target) => target.kind !== 'slice' || target.key !== slice?.key
  )
  const vTone = slice && !readOnly ? verifyBadgeTone(slice, ctx.snapshot) : null
  const vLabel = slice && !readOnly ? verifyBadgeLabel(slice, ctx.snapshot) : null
  const rTone = slice && !readOnly ? reviewBadgeTone(slice, ctx.snapshot) : null
  const rPalette = slice && !readOnly ? resolveReviewBadgePalette(slice, ctx.snapshot) : null

  const bodySig = JSON.stringify({
    unmapped,
    sitTitle: unmapped ? situation.title : null,
    sitBody: unmapped ? situation.body : null,
    empty: focus.empty,
    slice: slice ? {
      key: slice.key,
      label: slice.label,
      tier: slice.tier,
      head: slice.head,
      prLabel,
      stagePalette,
      stageSummary: focus.stageSummary,
      readOnly,
      verify: slice.verify,
      verifyHead: slice.verifyHead,
      vTone,
      vLabel,
      rTone,
      rPalette,
      judgmentKind: judgment?.kind ?? null,
      judgmentBadge: judgment?.badgeLabel ?? null,
      judgmentNote: judgment?.note ?? null,
      receiptHead: slice.receiptHead,
      mergeHistory,
      nextStep: focus.nextStep
    } : null,
    otherPending,
    extAlerts: ctx.snapshot.externalAlerts,
    extExpanded: ctx.externalAlertsExpanded
  })

  if (state.focusBodySig !== bodySig || state.focusBodyEl.childNodes.length === 0) {
    state.focusBodySig = bodySig
    const bodyEl = state.focusBodyEl
    const previousAction = activeControlIn(bodyEl)?.dataset.action
    replaceViewChildren(bodyEl)
    if (unmapped) bodyEl.append(element('strong', situation.title), element('p', situation.body, 'inspector-note'))
    if (!slice) {
      if (!unmapped) bodyEl.append(element('p', focus.empty ?? '当前运行暂无可核对工作树。', focus.empty ? 'inspector-empty inspector-unbound' : 'inspector-empty'))
    } else if (judgment) {
      const card = element('div', undefined, 'inspector-card')
      const dotTone = stagePalette === 'circuit' || stagePalette === 'danger'
        ? 'blocked'
        : stagePalette === 'neutral' || stagePalette === 'submitted'
          ? 'idle'
          : stagePalette
      const titleRow = element('div', undefined, 'inspector-slice-title-row')
      titleRow.append(
        element('span', undefined, `thread-dot is-${dotTone}`),
        element('strong', slice.label, 'inspector-slice-title')
      )
      if (slice.tier) {
        titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))
      }
      if (prLabel) {
        titleRow.append(element('span', prLabel, 'pr-tag mono'))
      }
      const stagePill = renderStatusBadge({ label: focus.stageSummary, palette: stagePalette })
      titleRow.append(stagePill)
      card.append(titleRow)

      const dl = element('dl', undefined, 'inspector-dl')
      renderDetailRow(dl, '当前提交', (dd) => {
        dd.append(element('span', slice.head ?? '未知', 'mono'))
      })

      if (!readOnly && vTone && vLabel && rTone && rPalette) {
        renderDetailRow(dl, '本地验证', (dd) => {
          const pill = renderStatusBadge({ label: vLabel, palette: vTone, tone: vTone })
          dd.append(pill)
          if (slice.verify === 'stale' && slice.verifyHead && slice.verifyHead !== slice.head) {
            dd.append(document.createTextNode(' · 旧 HEAD '), element('span', slice.verifyHead, 'mono'))
          }
        })

        renderDetailRow(dl, '独立终审', (dd) => {
          const pill = renderStatusBadge({ label: judgment.badgeLabel, palette: rPalette, tone: rTone })
          dd.append(pill)
          if (judgment.kind === 'stale' && slice.receiptHead) {
            dd.append(
              document.createTextNode(' · 回执 '),
              element('span', slice.receiptHead, 'mono')
            )
          }
          if (judgment.note) {
            dd.append(element('p', judgment.note, 'inspector-note'))
          }
        })
      }

      if (mergeHistory) renderDetailRow(dl, 'PR 记录', (dd) => { dd.textContent = mergeHistory })
      renderDetailRow(dl, '下一步', (dd) => {
        dd.textContent = focus.nextStep
      })

      card.append(dl)

      const actions = element('div', undefined, 'inspector-actions')
      const inspectBtn = element('button', '核对证据 →', 'primary-btn inspector-primary-btn')
      inspectBtn.type = 'button'
      inspectBtn.dataset.action = 'inspector-open-evidence'
      const sliceKey = slice.key
      inspectBtn.addEventListener('click', () => {
        ctx.inspectSliceEvidence(sliceKey, inspectBtn)
      })
      actions.append(inspectBtn)
      card.append(actions)

      bodyEl.append(card)
    }

    const moreBtn = renderNextPendingButton(ctx, otherPending)
    if (moreBtn) bodyEl.append(moreBtn)

    const ext = renderExternalAlertsBox(ctx)
    if (ext) bodyEl.append(ext)
    if (previousAction) bodyEl.querySelector<HTMLElement>(`[data-action="${previousAction}"]`)?.focus({ preventScroll: true })
  }
}

function mountDefaultInspector(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorDom) {
  replaceViewChildren(inspectorEl)
  state.taskGroups.clear()
  state.renderedKind = 'default'
  state.focusHeadEl = null
  state.focusBodyEl = null
  state.focusSwitcher?.reset()
  state.focusSwitcher = null
  state.focusBodySig = ''
  state.evidenceSig = ''
  state.sourceSig = ''

  const drawerBar = element('div', undefined, 'inspector-drawer-bar')
  drawerBar.append(element('span', '工作台检查栏', 'inspector-drawer-title'), makeDrawerCloseBtn(ctx))
  inspectorEl.append(drawerBar)

  const tasksSection = element('section', undefined, 'inspector-section inspector-tasks')
  const tasksHead = element('div', undefined, 'inspector-section-head')
  const taskCountEl = element('span', '', 'inspector-count')
  tasksHead.append(element('h2', '本次派工', 'inspector-heading'), taskCountEl)
  const taskListEl = element('div', undefined, 'inspector-task-list')
  const taskEmptyEl = element('p', '当前运行暂无派工记录。', 'inspector-empty')
  tasksSection.append(tasksHead, taskListEl, taskEmptyEl)

  const focusSectionEl = element('section', undefined, 'inspector-section inspector-focus')

  inspectorEl.append(tasksSection, focusSectionEl)
  state.taskListEl = taskListEl
  state.taskCountEl = taskCountEl
  state.taskEmptyEl = taskEmptyEl
  state.focusSectionEl = focusSectionEl
}

function updateDefaultInspector(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorDom, focus: InspectorFocus) {
  if (state.renderedKind !== 'default' || !state.taskListEl || !state.taskCountEl || !state.taskEmptyEl || !state.focusSectionEl) {
    mountDefaultInspector(ctx, inspectorEl, state)
  }

  const tasks = ctx.snapshot.tasks
  const roster = normalizedRoster(ctx.snapshot)
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const groups = buildDispatchGroups(ctx.snapshot)
  state.taskCountEl!.textContent = formatDispatchHeaderCounter(groups)

  if (!groups.length) {
    handoffFocus(state.taskListEl!)
    state.taskListEl!.hidden = true
    state.taskEmptyEl!.hidden = false
    state.taskGroups.clear()
    replaceViewChildren(state.taskListEl!)
  } else {
    state.taskListEl!.hidden = false
    state.taskEmptyEl!.hidden = true
    const desiredEls: HTMLElement[] = []
    const activeKeys = new Set<string>()
    for (const group of groups) {
      activeKeys.add(group.key)
      const latest = group.latest
      const latestEffective = resolveEffectiveTaskState(latest, tasks, roster, ctx.snapshot.slices)
      const selected = sameFilterIds(ctx.boardTaskFilter?.ids, group.taskIds)
      const subText = dispatchSubline(ctx, group, rosterByKey)
      let entry = state.taskGroups.get(group.key)
      if (!entry) {
        const wrapEl = element('div', undefined, 'inspector-task-group')
        wrapEl.dataset.groupKey = group.key
        const rowEl = element('button', undefined, 'inspector-task-row')
        rowEl.type = 'button'
        rowEl.dataset.taskId = latest.id
        rowEl.dataset.groupKey = group.key
        const main = element('span', undefined, 'inspector-task-main')
        const titleEl = element('span', latest.title, 'inspector-task-title')
        const subEl = element('span', subText, 'inspector-task-sub')
        main.append(titleEl, subEl)
        const badgeEl = renderStatusBadge(group.badge)
        rowEl.append(main, badgeEl)
        wrapEl.append(rowEl)
        entry = {
          wrapEl,
          rowEl,
          titleEl,
          subEl,
          badgeEl,
          priorDetailsEl: null,
          priorSummaryEl: null,
          priorListEl: null,
          groupKey: group.key,
          taskIds: [...group.taskIds],
          latestTitle: latest.title,
          priorSig: ''
        }
        const ref = entry
        rowEl.addEventListener('click', () => {
          toggleTaskFilter(ctx, ref.taskIds, ref.latestTitle)
        })
        state.taskGroups.set(group.key, entry)
      }
      entry.taskIds = [...group.taskIds]
      entry.latestTitle = latest.title
      entry.rowEl.dataset.taskId = latest.id
      if (entry.titleEl.textContent !== latest.title) entry.titleEl.textContent = latest.title
      if (entry.subEl.textContent !== subText) entry.subEl.textContent = subText
      const badge = group.badge
      if (
        entry.badgeEl.textContent !== badge.label ||
        entry.badgeEl.dataset.palette !== badge.palette ||
        entry.badgeEl.dataset.tone !== badge.tone
      ) {
        renderStatusBadge({ ...badge, target: entry.badgeEl })
      }
      entry.rowEl.dataset.taskState = latestEffective.kind
      entry.rowEl.dataset.badgeSource = badge.source
      const nextRowClass = `inspector-task-row${selected ? ' is-selected' : ''}`
      if (entry.rowEl.className !== nextRowClass) entry.rowEl.className = nextRowClass
      entry.rowEl.setAttribute('aria-pressed', String(selected))

      if (group.priorAttempts.length > 0) {
        const priorSig = JSON.stringify([
          group.priorAttempts.map((p) => [
            p.task.id,
            p.attemptNumber,
            p.task.title,
            taskMetaText(ctx, p.task, rosterByKey),
            p.badge.label,
            p.palette,
            sameFilterIds(ctx.boardTaskFilter?.ids, [p.task.id])
          ])
        ])
        if (!entry.priorDetailsEl) {
          const details = element('details', undefined, 'inspector-prior-attempts')
          const groupKey = group.key
          details.open = state.openPriorGroups.has(groupKey)
          details.addEventListener('toggle', () => {
            if (details.open) state.openPriorGroups.add(groupKey)
            else state.openPriorGroups.delete(groupKey)
          })
          const summary = element('summary', '', 'inspector-prior-summary')
          const list = element('div', undefined, 'inspector-prior-list')
          details.append(summary, list)
          entry.wrapEl.append(details)
          entry.priorDetailsEl = details
          entry.priorSummaryEl = summary
          entry.priorListEl = list
          entry.priorSig = ''
        }
        if (!state.openPriorGroups.has(group.key)) handoffFocus(entry.priorListEl!, entry.priorSummaryEl)
        entry.priorDetailsEl.open = state.openPriorGroups.has(group.key)
        if (entry.priorSig !== priorSig) {
          entry.priorSig = priorSig
          entry.priorSummaryEl!.textContent = `▸ ${group.priorAttempts.length} 次前序尝试`
          const priorBtns: HTMLElement[] = []
          for (const prior of group.priorAttempts) {
            const priorSelected = sameFilterIds(ctx.boardTaskFilter?.ids, [prior.task.id])
            const btn = element('button', undefined, `inspector-prior-row${priorSelected ? ' is-selected' : ''}`)
            btn.type = 'button'
            btn.dataset.taskId = prior.task.id
            btn.setAttribute('aria-pressed', String(priorSelected))
            const main = element('span', undefined, 'inspector-task-main')
            main.append(
              element('span', `第 ${prior.attemptNumber} 次 · ${prior.task.title}`, 'inspector-prior-title'),
              element('span', taskMetaText(ctx, prior.task, rosterByKey), 'inspector-task-sub')
            )
            btn.dataset.taskState = prior.badge.kind
            btn.append(main, renderStatusBadge({
              label: prior.badge.label, palette: prior.palette, tone: prior.badge.tone
            }))
            const { id, title } = prior.task
            btn.addEventListener('click', () => {
              toggleTaskFilter(ctx, [id], title)
            })
            priorBtns.push(btn)
          }
          replaceViewChildren(entry.priorListEl!, ...priorBtns)
        }
      } else if (entry.priorDetailsEl) {
        handoffFocus(entry.priorDetailsEl, entry.rowEl)
        entry.priorDetailsEl.remove()
        entry.priorDetailsEl = null
        entry.priorSummaryEl = null
        entry.priorListEl = null
        entry.priorSig = ''
      }

      desiredEls.push(entry.wrapEl)
    }
    for (const key of [...state.taskGroups.keys()]) {
      if (!activeKeys.has(key)) state.taskGroups.delete(key)
    }
    reconcileKeyedChildren(state.taskListEl!, desiredEls)
  }

  renderFocusSliceSection(ctx, state.focusSectionEl!, state, focus)
}

function ensureEvidenceShell(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorDom) {
  state.evidenceCtx = ctx
  if (
    state.renderedKind === 'evidence' &&
    state.evidenceTopbarEl &&
    state.evidenceTopRightEl &&
    state.evidenceCloseBtn &&
    state.evidenceSwitcher &&
    state.evidenceBodyEl &&
    inspectorEl.contains(state.evidenceTopbarEl) &&
    inspectorEl.contains(state.evidenceBodyEl)
  ) {
    return
  }

  state.renderedKind = 'evidence'
  state.evidenceSig = ''
  state.sourceSig = ''
  state.taskGroups.clear()
  state.taskListEl = null
  state.focusSectionEl = null
  state.focusHeadEl = null
  state.focusBodyEl = null
  state.focusBodySig = ''

  if (!state.evidenceTopbarEl) {
    const topbar = element('div', undefined, 'inspector-evidence-topbar')
    const backBtn = element('button', '← 返回派工列表', 'back-btn')
    backBtn.type = 'button'
    backBtn.dataset.action = 'inspector-back'
    backBtn.addEventListener('click', () => state.evidenceCtx?.openInspectorDefault(backBtn))
    const topRight = element('div', undefined, 'inspector-topbar-right')
    const closeBtn = element('button', undefined, 'drawer-close-btn')
    closeBtn.type = 'button'
    closeBtn.dataset.action = 'inspector-close'
    closeBtn.setAttribute('aria-label', '关闭检查栏')
    closeBtn.title = '关闭检查栏'
    closeBtn.append(iconSvg('M4.5 4.5 L11.5 11.5 M11.5 4.5 L4.5 11.5', 13))
    closeBtn.addEventListener('click', () => state.evidenceCtx?.closeInspector(true))
    topRight.append(closeBtn)
    topbar.append(backBtn, topRight)
    state.evidenceTopbarEl = topbar
    state.evidenceBackBtn = backBtn
    state.evidenceTopRightEl = topRight
    state.evidenceCloseBtn = closeBtn
    state.evidenceSwitcher = createPersistentSliceSwitcher()
  }

  if (!state.evidenceBodyEl) {
    state.evidenceBodyEl = element('div', undefined, 'inspector-evidence-body')
  }
  replaceViewChildren(state.evidenceBodyEl)
  replaceViewChildren(inspectorEl, state.evidenceTopbarEl, state.evidenceBodyEl)
}

function renderEvidenceInspector(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorDom, focus: InspectorFocus) {
  ensureEvidenceShell(ctx, inspectorEl, state)
  const { slice, entry, stageSummary, stagePalette, nextStep } = focus
  const showClose = ctx.isDrawerViewport() || ctx.ui.tab === 'progress'
  const nextCloseClass = `drawer-close-btn${showClose ? ' is-always-visible' : ''}`
  if (state.evidenceCloseBtn!.className !== nextCloseClass) {
    if (!showClose) handoffFocus(state.evidenceCloseBtn!, state.evidenceBackBtn)
    state.evidenceCloseBtn!.className = nextCloseClass
  }
  state.evidenceSwitcher!.sync(ctx, slice, state.evidenceTopRightEl!, state.evidenceCloseBtn!)

  const bodyHost = state.evidenceBodyEl!
  if (!slice) {
    const emptyText = focus.empty ?? '当前运行暂无可核对工作树。'
    const emptySig = JSON.stringify({ empty: emptyText, title: entry?.title, delivery: entry?.delivery,
      round: ctx.deliveryReviewId, interventions: entry?.linkedInterventions })
    if (state.evidenceSig === emptySig && bodyHost.childNodes.length > 0) return
    state.evidenceSig = emptySig
    const card = element('div', emptyText, 'inspector-card inspector-unbound')
    const evidence = entry && renderDeliveryEvidence(ctx, entry)
    if (evidence) card.append(evidence)
    replaceViewChildren(bodyHost, card)
    return
  }

  const history: (SliceReviewEntry & { reviewId?: string })[] = entry
    ? deliveryReviewHistory(ctx.snapshot, entry) : sliceReviewHistory(ctx.snapshot, slice)
  const decisionRows = ctx.snapshot.decisions.filter((d) => d.slice === slice.key)
  const judgment = resolveSliceReviewJudgment(slice, ctx.snapshot)
  const readOnly = isReadOnlyMainSlice(slice)
  const vTone = readOnly ? null : verifyBadgeTone(slice, ctx.snapshot)
  const rTone = readOnly ? null : reviewBadgeTone(slice, ctx.snapshot)
  const rPalette = readOnly ? null : resolveReviewBadgePalette(slice, ctx.snapshot)
  const sliceInCircuit = isSliceCircuitOpen(slice)
  const visibleRounds = history.slice(0, 6)
  const targetRound = ctx.deliveryReviewId && history.find((item) => item.reviewId === ctx.deliveryReviewId)
  if (targetRound && !visibleRounds.includes(targetRound)) visibleRounds.push(targetRound)
  const roundItems = visibleRounds.map((item) => {
    const isCircuitRound = sliceInCircuit &&
      item.kind === 'review' &&
      item.desc.countsForBreaker &&
      (slice.lastRound?.round === null || slice.lastRound?.round === undefined || item.round === null || item.round === slice.lastRound.round)
    const roundPalette = resolveReviewDescPalette(item.desc, isCircuitRound)
    return { item, roundPalette }
  })
  const latestDecisions = [...decisionRows].sort((a, b) => b.at - a.at).slice(0, 5)
  const decisionTotal = Math.max(slice.decisions, decisionRows.length)
  const prLabel = formatSlicePr(slice)
  const mergeHistory = historicalPrMerge(slice, ctx.snapshot)
  const nextSig = JSON.stringify({
    key: slice.key,
    label: slice.label,
    head: slice.head,
    pr: slice.pr ?? null,
    tier: slice.tier,
    stage: slice.stage,
    stagePalette,
    stageSummary,
    readOnly,
    verify: slice.verify,
    verifyHead: slice.verifyHead,
    verifySummary: slice.verifySummary,
    verifyChecks: slice.verifyChecks,
    verifyReusedFrom: slice.verifyReusedFrom,
    reviewReusedFrom: slice.reviewReusedFrom,
    baselineStatus: slice.baselineStatus,
    deliveryGaps: slice.deliveryGaps,
    vTone,
    crossReview: slice.crossReview,
    receiptHead: slice.receiptHead,
    judgment,
    rTone,
    rPalette,
    failures: slice.failures,
    failuresLowerBound: slice.failuresLowerBound,
    circuitOpen: slice.circuitOpen,
    unlocksUsed: slice.unlocksUsed,
    unlockLimit: slice.unlockLimit,
    unlockable: slice.unlockable,
    report: slice.report,
    reportRef: slice.reportRef,
    blockingFindings: slice.blockingFindings,
    reviewMessage: ctx.snapshot.board.find((post) => post.id === slice.reviewMessageId),
    implicitDecisions: slice.implicitDecisions,
    notCovered: slice.notCovered,
    independentVerification: slice.independentVerification,
    diffScope: slice.diffScope,
    lastRound: slice.lastRound,
    historyTotal: history.length,
    delivery: entry?.delivery,
    interventions: entry?.linkedInterventions,
    selectedRound: ctx.deliveryReviewId,
    rounds: roundItems.map(({ item, roundPalette }) => [
      item.id,
      item.reviewId,
      item.kind,
      item.round,
      item.head,
      item.at,
      item.desc.code,
      item.desc.label,
      item.desc.tone,
      item.desc.detail,
      item.desc.isVoid,
      roundPalette
    ]),
    decisions: latestDecisions.map(formatDecision),
    decisionTotal,
    nextStep,
    mergeHistory,
    canOpenCanvas: ctx.canOpenCanvas,
    availability: ctx.snapshot.availability
  })
  if (state.evidenceSig === nextSig && bodyHost.childNodes.length > 0) {
    return
  }

  const activeBodyEl = activeControlIn(bodyHost)
  const focusedAction = activeBodyEl?.dataset.action
  const focusedUnlock = Boolean(activeBodyEl?.classList.contains('unlock-offer'))
  const prevScrollTop = inspectorEl.scrollTop

  state.evidenceSig = nextSig

  const card = element('section', undefined, 'inspector-card inspector-evidence-card')

  const dotTone = stagePalette === 'circuit' || stagePalette === 'danger'
    ? 'blocked'
    : stagePalette === 'neutral' || stagePalette === 'submitted'
      ? 'idle'
      : stagePalette
  const titleRow = element('div', undefined, 'inspector-slice-title-row')
  titleRow.append(
    element('span', undefined, `thread-dot is-${dotTone}`),
    element('strong', slice.label, 'inspector-slice-title')
  )
  if (slice.tier) {
    titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))
  }
  if (prLabel) {
    titleRow.append(element('span', prLabel, 'pr-tag mono'))
  }
  const stageBadge = renderStatusBadge({ label: stageSummary, palette: stagePalette })
  titleRow.append(stageBadge)
  card.append(titleRow)

  const dl = element('dl', undefined, 'inspector-dl')
  renderDetailRow(dl, '当前提交', (dd) => {
    dd.append(element('span', slice.head ?? '未知', 'mono'))
  })

  if (slice.targetBranch && isCurrentDeliveryMerged(slice, ctx.snapshot)) {
    renderDetailRow(dl, '目标分支', (dd) => dd.append(element('span', slice.targetBranch, 'mono')))
  }

  if (!readOnly && vTone && rTone && rPalette) {
    renderDetailRow(dl, '本地验证', (dd) => {
      const pill = renderStatusBadge({ label: verifyBadgeLabel(slice, ctx.snapshot), palette: vTone, tone: vTone })
      dd.append(pill)
      renderVerifySummary(dd, slice, ctx.snapshot)
    })

    renderDetailRow(dl, '独立终审', (dd) => {
      const pill = renderStatusBadge({ label: judgment.badgeLabel, palette: rPalette, tone: rTone })
      dd.append(pill)
      if (judgment.note) {
        dd.append(element('p', judgment.note, 'inspector-note'))
      }
      if (slice.crossReview === 'stale' && slice.receiptHead && slice.receiptHead !== slice.head) {
        dd.append(
          element('p', `当前 HEAD ${slice.head ?? '未知'} · 旧回执 ${slice.receiptHead}`, 'inspector-note')
        )
      }
      renderReviewExcerpts(dd, ctx.snapshot, slice)
    })

    renderDetailRow(dl, '熔断与额度', (dd) => {
      const failPart = slice.failures !== null
        ? `连续失败 ${slice.failures} / ${CIRCUIT_LIMIT} 轮`
        : slice.failuresLowerBound !== null
          ? `连续失败 ≥ ${slice.failuresLowerBound} 轮`
          : '失败计数未知'
      dd.textContent = `${earlyCircuitReason(slice) ?? failPart} · ${formatUnlockQuota(slice)}`
    })
  }

  if (mergeHistory) renderDetailRow(dl, 'PR 记录', (dd) => { dd.textContent = mergeHistory })
  renderDetailRow(dl, '下一步', (dd) => {
    dd.textContent = nextStep
  })

  card.append(dl)

  const roundsSection = element('div', undefined, 'inspector-subblock')
  roundsSection.append(element('h3', `终审与解锁轮次（${history.length}）`, 'inspector-subheading'))
  if (!roundItems.length) {
    roundsSection.append(element('p', '当前工作树暂无终审轮次记录。', 'inspector-empty'))
  } else {
    const list = element('ul', undefined, 'inspector-round-list')
    for (const { item, roundPalette } of roundItems) {
      const li = element('li', undefined, 'inspector-round-item')
      if (item.reviewId) {
        li.dataset.reviewId = item.reviewId
        if (ctx.deliveryReviewId === item.reviewId) li.setAttribute('aria-current', 'true')
      }
      const head = element('div', undefined, 'inspector-round-head')
      const tag = item.kind === 'unlock' ? '熔断解锁' : item.round !== null ? `终审 R${item.round}` : '终审记录'
      const roundBadge = renderStatusBadge({ label: item.desc.label, palette: roundPalette, tone: item.desc.tone })
      const left = element('span', undefined, 'inspector-round-left')
      left.append(
        element('span', tag, item.round !== null ? 'mono' : undefined),
        roundBadge
      )
      if (item.desc.isVoid) {
        left.append(element('span', '不计入熔断', 'void-tag'))
      }
      const right = element('span', undefined, 'inspector-round-meta muted')
      const metaParts = [item.head, item.at !== null ? formatClock(item.at) : null].filter(Boolean)
      metaParts.forEach((p, idx) => {
        if (idx > 0) right.append(document.createTextNode(' · '))
        right.append(element('span', p!, 'mono'))
      })
      head.append(left, right)
      li.append(head, element('p', item.desc.detail, 'inspector-round-detail'))
      const reportId = entry?.delivery?.reviews.find((round) => round.id === item.reviewId)?.postId
      const report = reportId && ctx.snapshot.board.find((post) => post.id === reportId)
      if (report) {
        const button = element('button', '查看该轮回报', 'link-btn')
        button.type = 'button'
        button.addEventListener('click', () => void ctx.openPostDetail(report, null, button))
        li.append(button)
      }
      list.append(li)
    }
    roundsSection.append(list)
  }
  card.append(roundsSection)
  const deliveryEvidence = entry && renderDeliveryEvidence(ctx, entry, false)
  if (deliveryEvidence) card.append(deliveryEvidence)

  const decisionsSection = element('div', undefined, 'inspector-subblock')
  decisionsSection.append(element('h3', `决策记录（${decisionTotal} 条）`, 'inspector-subheading'))
  if (latestDecisions.length > 0) {
    const list = element('ul', undefined, 'tsv-list')
    for (const row of latestDecisions) {
      list.append(element('li', formatDecision(row)))
    }
    decisionsSection.append(list)
  } else if (decisionTotal > 0) {
    decisionsSection.append(element('p', `已记录 ${decisionTotal} 条决策，详细内容待载入。`, 'inspector-empty'))
  } else {
    decisionsSection.append(element('p', '当前工作树暂无决策记录。', 'inspector-empty'))
  }
  card.append(decisionsSection)

  const unlock = ctx.unlock.offer(slice)
  if (unlock || slice.reportRef || ctx.canOpenCanvas) {
    const sliceKey = slice.key
    const actions = element('div', undefined, 'inspector-actions inspector-evidence-actions')
    if (unlock) actions.append(unlock)
    if (slice.reportRef) {
      const report = element('button', '打开终审报告', 'situation-btn')
      report.type = 'button'
      report.dataset.action = 'inspector-open-report'
      report.addEventListener('click', () => void ctx.openReport(sliceKey))
      actions.append(report)
    }
    if (ctx.canOpenCanvas) {
      const fullBtn = element('button', '在全宽画布中核对 →', 'sb-canvas-btn')
      fullBtn.type = 'button'
      fullBtn.dataset.action = 'inspector-open-canvas'
      fullBtn.disabled = ctx.snapshot.availability !== 'ready'
      fullBtn.addEventListener('click', () => void ctx.openCanvas({ sliceKey, tab: 'progress', detail: true }))
      actions.append(fullBtn)
    }
    card.append(actions)
  }

  replaceViewChildren(bodyHost, card)
  if (prevScrollTop > 0) inspectorEl.scrollTop = prevScrollTop
  if (activeBodyEl) {
    const target = (focusedAction
      ? bodyHost.querySelector<HTMLElement>(`[data-action="${focusedAction}"]`)
      : focusedUnlock
        ? bodyHost.querySelector<HTMLElement>('.unlock-offer')
        : null) ?? inspectorEl.querySelector<HTMLElement>('[data-action="inspector-back"], .drawer-close-btn')
    target?.focus({ preventScroll: true })
  }
}

function postSourceTypeLabel(post: BoardPost): string {
  if (post.kind === 'review') return post.round !== null ? `独立终审 R${post.round}` : '独立终审'
  if (post.kind === 'unlock') return '熔断解锁'
  const lower = post.type.toLowerCase()
  if (lower === 'worker_done') return '执行回报'
  if (lower === 'escalation') return '受阻上报'
  if (lower === 'question' || lower === 'ask') return '提问'
  if (lower === 'handoff') return '交接'
  if (lower === 'reply') return '回复'
  return '交接消息'
}

function ensureSourceShell(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorDom) {
  state.sourceCtx = ctx
  if (
    state.renderedKind === 'source' &&
    state.sourceTopbarEl &&
    state.sourceTitleEl &&
    state.sourceBodyEl &&
    inspectorEl.contains(state.sourceTopbarEl) &&
    inspectorEl.contains(state.sourceBodyEl)
  ) {
    return
  }
  state.renderedKind = 'source'
  state.sourceSig = ''
  state.evidenceSig = ''
  state.taskGroups.clear()
  state.taskListEl = null
  state.focusSectionEl = null
  state.focusHeadEl = null
  state.focusBodyEl = null
  state.focusBodySig = ''
  state.evidenceSwitcher?.reset()

  if (!state.sourceTopbarEl) {
    const topbar = element('div', undefined, 'inspector-evidence-topbar inspector-source-topbar')
    const titleEl = element('strong', '交接原文', 'inspector-source-title')
    const closeBtn = element('button', undefined, 'drawer-close-btn is-always-visible')
    closeBtn.type = 'button'
    closeBtn.dataset.action = 'inspector-close'
    closeBtn.setAttribute('aria-label', '关闭原文面板')
    closeBtn.title = '关闭原文面板'
    closeBtn.append(iconSvg('M4.5 4.5 L11.5 11.5 M11.5 4.5 L4.5 11.5', 13))
    closeBtn.addEventListener('click', () => state.sourceCtx?.closeInspector(true))
    topbar.append(titleEl, closeBtn)
    state.sourceTopbarEl = topbar
    state.sourceTitleEl = titleEl
    state.sourceCloseBtn = closeBtn
  }
  if (!state.sourceBodyEl) {
    state.sourceBodyEl = element('div', undefined, 'inspector-source-body-host')
  }
  replaceViewChildren(state.sourceBodyEl)
  replaceViewChildren(inspectorEl, state.sourceTopbarEl, state.sourceBodyEl)
}

function renderSourceInspector(
  ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorDom, headCmp: InspectorHeadComparison | null
) {
  const post = ctx.sourcePost
  if (!post) {
    ctx.closeInspector(false)
    return
  }
  ensureSourceShell(ctx, inspectorEl, state)
  const titleText = post.sequence === null ? '交接原文' : `交接消息 #${post.sequence}`
  if (state.sourceTitleEl!.textContent !== titleText) {
    state.sourceTitleEl!.textContent = titleText
  }

  const roster = normalizedRoster(ctx.snapshot)
  const memberLabels = disambiguateMemberLabels(roster)
  const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
  const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)
  const detail = ctx.sourcePostDetail
  const bodyText = (post.truncated ? detail?.body : null) || post.body || post.subject
  const nextSig = JSON.stringify([
    post.id, post.sequence, post.at, post.kind, post.type, post.truncated, fromLabel, toLabel,
    headCmp, ctx.sourcePostLoading, detail?.available ?? null, detail?.truncated ?? null, bodyText
  ])
  const bodyHost = state.sourceBodyEl!
  if (state.sourceSig === nextSig && bodyHost.childNodes.length > 0) return

  const activeBodyEl = activeControlIn(bodyHost)
  const focusedAction = activeBodyEl?.dataset.action
  const prevScrollTop = inspectorEl.scrollTop
  const activeAnywhereInInspector = activeControlIn(inspectorEl)

  state.sourceSig = nextSig

  const card = element('section', undefined, 'inspector-card inspector-source-card')
  const header = element('div', undefined, 'inspector-source-header')
  const metaRow = element('div', undefined, 'inspector-source-meta-row')
  metaRow.append(element('span', postSourceTypeLabel(post), 'inspector-source-type'))
  const ref = postReference(post)
  if (ref) metaRow.append(element('span', ref, ref.startsWith('#') ? 'mono muted' : 'muted'))
  metaRow.append(element('span', formatClock(post.at), 'inspector-source-time mono muted'))

  const routeRow = element('div', undefined, 'inspector-source-route')
  routeRow.append(element('strong', fromLabel), element('span', ' → ', 'muted'), element('span', toLabel, 'muted'))
  header.append(metaRow, routeRow)

  if (headCmp && (headCmp.rejectedHead || headCmp.currentHead)) {
    const compare = element('p', undefined, 'inspector-head-compare mono')
    const dirtySuffix = headCmp.dirtyWorktree ? '（有未提交改动）' : ''
    compare.textContent = `退回提交 ${headCmp.rejectedHead ?? '未知'} → 当前 ${headCmp.currentHead ?? '未知'}${dirtySuffix}`
    header.append(compare)
  }

  if (ctx.sourcePostLoading) {
    header.append(element('p', '正在读取完整原文…', 'evidence-note'))
  } else if (post.truncated && (!detail?.available || detail.truncated)) {
    header.append(element('p', detail?.available ? '消息超过 8 KB，已截断' : '仅载入已缓存片段', 'evidence-note'))
  }

  const body = element('pre', bodyText, 'post-detail-body inspector-source-body')
  const actions = element('div', undefined, 'inspector-actions inspector-source-actions')
  const closeBtn = element('button', '关闭', 'toolbar-btn')
  closeBtn.type = 'button'
  closeBtn.dataset.action = 'inspector-close'
  closeBtn.addEventListener('click', () => ctx.closeInspector(true))
  actions.append(closeBtn)

  card.append(header, body, actions)
  replaceViewChildren(bodyHost, card)
  if (prevScrollTop > 0) inspectorEl.scrollTop = prevScrollTop
  if (activeBodyEl) {
    const target = (focusedAction
      ? bodyHost.querySelector<HTMLElement>(`[data-action="${focusedAction}"]`)
      : null) ?? inspectorEl.querySelector<HTMLElement>('[data-action="inspector-close"], .drawer-close-btn')
    target?.focus({ preventScroll: true })
  } else if (!activeAnywhereInInspector && ctx.inspectorDrawerOpen && !document.querySelector('dialog[open]')) {
    inspectorEl.querySelector<HTMLElement>('[data-action="inspector-close"], .drawer-close-btn')?.focus()
  }
}

function routesBackLabel(ctx: SwarmViewContext): string {
  const tabNames = { progress: '项目总览', board: '交接与审计' } as const
  const previous = ctx.inspectorState.kind === 'routes' ? ctx.inspectorState.returnTo.kind : null
  if (previous === 'evidence') return '← 返回证据'
  if (previous === 'source') return '← 返回原文'
  if (previous === 'default' || (!ctx.isDrawerViewport() && ctx.ui.tab === 'board')) return '← 返回派工列表'
  return `← 返回${tabNames[ctx.ui.tab]}`
}

function syncInspectorDrawer(
  ctx: SwarmViewContext,
  inspectorEl: HTMLElement,
  workbenchEl: HTMLElement | null,
  backdropEl: HTMLElement | null,
  effectiveMode: 'default' | 'evidence' | 'source' | 'routes',
  { drawerOpen: drawerActive, inlineOpen }: ReturnType<typeof deriveInspectorVisibility>
) {
  workbenchEl?.classList.toggle('is-drawer-open', drawerActive)
  workbenchEl?.classList.toggle('is-inspector-closed', !inlineOpen)
  if (backdropEl) backdropEl.hidden = !drawerActive
  ctx.contentEl.inert = drawerActive
  for (const sibling of Array.from(workbenchEl?.parentElement?.children ?? [])) {
    if (sibling !== workbenchEl && sibling instanceof HTMLElement) sibling.inert = drawerActive
  }
  const ariaLabel = effectiveMode === 'routes'
    ? '模型路由'
    : effectiveMode === 'source'
      ? '交接原文'
      : drawerActive ? '工作台检查栏' : '检查栏'
  if (drawerActive) {
    inspectorEl.setAttribute('role', 'dialog')
    inspectorEl.setAttribute('aria-modal', 'true')
    inspectorEl.setAttribute('aria-label', ariaLabel)
  } else {
    inspectorEl.removeAttribute?.('role')
    inspectorEl.removeAttribute?.('aria-modal')
    inspectorEl.setAttribute('aria-label', ariaLabel)
  }
}

export function renderCanvasInspector(
  ctx: SwarmViewContext,
  inspectorEl: HTMLElement | null,
  workbenchEl: HTMLElement | null,
  backdropEl: HTMLElement | null,
  routesController?: RoutesController
) {
  if (!inspectorEl) return
  const state = getInspectorDom(inspectorEl)
  const resetInspectorDom = () => {
    state.renderedKind = null
    state.evidenceSig = ''
    state.sourceSig = ''
    state.focusBodySig = ''
    state.taskGroups.clear()
    state.taskListEl = null
    state.taskCountEl = null
    state.taskEmptyEl = null
    state.focusSectionEl = null
    state.focusHeadEl = null
    state.focusBodyEl = null
    state.focusSwitcher?.reset()
    state.focusSwitcher = null
    state.evidenceSwitcher?.reset()
    replaceViewChildren(inspectorEl)
  }

  const inspector = ctx.inspectorState
  const ready = ctx.snapshot.availability === 'ready'
  const visibility = ready
    ? deriveInspectorVisibility(inspector, ctx.ui.tab, ctx.isDrawerViewport())
    : { drawerOpen: false, inlineOpen: false }
  const effectiveMode = ready ? inspector.kind ?? 'default' : 'default'
  syncInspectorDrawer(ctx, inspectorEl, workbenchEl, backdropEl, effectiveMode, visibility)
  const hidden = !visibility.drawerOpen && !visibility.inlineOpen
  if (hidden) handoffFocus(inspectorEl)
  inspectorEl.hidden = hidden
  inspectorEl.classList.toggle('is-dismissible', inspector.open)
  if (inspectorEl.hidden) {
    resetInspectorDom()
    return
  }

  const focus = inspectorFocus(ctx)

  if (effectiveMode === 'routes' && routesController) {
    if (state.renderedKind !== 'routes') {
      state.renderedKind = 'routes'
      state.evidenceSig = ''
      state.sourceSig = ''
      state.taskGroups.clear()
      state.taskListEl = null
      state.focusSectionEl = null
    }
    routesController.mount(inspectorEl, {
      backLabel: routesBackLabel(ctx),
      showCloseBtn: ctx.isDrawerViewport() || ctx.ui.tab === 'progress',
      onBack: () => ctx.closeRoutes(true),
      onCloseDrawer: () => ctx.closeRoutes(true)
    })
    return
  }

  if (inspector.kind === 'source') {
    renderSourceInspector(ctx, inspectorEl, state, inspector.headComparison)
    return
  }

  if (effectiveMode === 'evidence') {
    renderEvidenceInspector(ctx, inspectorEl, state, focus)
  } else {
    updateDefaultInspector(ctx, inspectorEl, state, focus)
  }
}

type StripState = {
  sig: string
  btn: HTMLButtonElement
  target: PendingTarget | null
  evidenceBtn: HTMLButtonElement
  evidence: PendingTarget | null
  moreBtn: HTMLButtonElement
  nextPending: PendingTarget | null
  badgeEl: HTMLSpanElement
  treeEl: HTMLElement
  factEl: HTMLElement
}

const stripStates = new WeakMap<HTMLElement, StripState>()

export function renderSituationStrip(ctx: SwarmViewContext, stripEl: HTMLElement | null) {
  if (!stripEl) return
  if (ctx.snapshot.availability !== 'ready') {
    handoffFocus(stripEl)
    stripEl.hidden = true
    return
  }
  if (ctx.ui.tab === 'progress' && (ctx.progressMount?.entries.length ??
    buildDeliveryEntries(ctx.snapshot, buildProgressLedger(ctx.snapshot), 'all').all.length) > 0) {
    handoffFocus(stripEl)
    stripEl.hidden = true
    return
  }
  stripEl.hidden = false
  const situation = pickPrimarySituation(ctx.snapshot)
  const pill = headerStatus(ctx.snapshot)
  const { slice, primary: target, evidence } = situationActions(ctx.snapshot, situation)
  const worktreeLabel = slice?.label ??
    (ctx.snapshot.selectedRun ? ctx.snapshot.runs.find((r) => r.id === ctx.snapshot.selectedRun)?.label : null) ??
    '当前运行'

  const actionLabel = target
    ? situationActionLabel(target)
    : ctx.snapshot.tasks.length > 0
      ? '查看派工'
      : '打开检查栏'

  const stripBadgePalette = situation.kind === 'circuit' ? 'circuit' : pill.tone
  const badge: StatusBadgeOptions = { label: pill.text, palette: stripBadgePalette, tone: pill.tone }
  const nextPending = situation.otherPending[0] ?? null
  const moreLabel = nextPending ? `另有 ${situation.otherPending.length} 项待处理 →` : ''
  const nextSig = JSON.stringify([situation.tone, pill.text, pill.tone, stripBadgePalette, worktreeLabel, situation.body, actionLabel, moreLabel, Boolean(evidence)])
  let state = stripStates.get(stripEl)
  if (!state || !stripEl.contains(state.btn)) {
    const left = element('div', undefined, 'strip-main')
    const badgeEl = renderStatusBadge(badge)
    const treeEl = element('strong', worktreeLabel, 'strip-worktree')
    const sep = element('span', '·', 'strip-sep muted')
    const factEl = element('span', situation.body, 'strip-fact')
    left.append(badgeEl, treeEl, sep, factEl)

    const btn = element('button', actionLabel, 'toolbar-btn strip-btn')
    btn.type = 'button'
    btn.dataset.action = 'strip-inspect-evidence'
    const moreBtn = element('button', moreLabel, 'sb-inline-link strip-more-btn')
    moreBtn.type = 'button'
    moreBtn.dataset.action = 'strip-next-pending'
    const evidenceBtn = element('button', '核对证据', 'sb-inline-link strip-more-btn')
    evidenceBtn.type = 'button'
    evidenceBtn.dataset.action = 'strip-source-evidence'
    state = { sig: '', btn, target, evidenceBtn, evidence, moreBtn, nextPending, badgeEl, treeEl, factEl }
    const ref = state
    btn.addEventListener('click', () => {
      if (ref.target) openSituationTarget(ctx, ref.target, btn)
      else ctx.openInspectorDefault(btn)
    })
    moreBtn.addEventListener('click', () => {
      if (ref.nextPending) openSituationTarget(ctx, ref.nextPending, moreBtn)
    })
    evidenceBtn.addEventListener('click', () => {
      if (ref.evidence) openSituationTarget(ctx, ref.evidence, evidenceBtn)
    })
    replaceViewChildren(stripEl, left, moreBtn, evidenceBtn, btn)
    stripStates.set(stripEl, state)
  }

  state.target = target
  state.nextPending = nextPending
  state.evidence = evidence
  if (state.sig === nextSig) return
  state.sig = nextSig

  stripEl.className = `situation-strip is-${situation.tone}`
  stripEl.dataset.tone = situation.tone
  renderStatusBadge({ ...badge, target: state.badgeEl })
  state.treeEl.textContent = worktreeLabel
  state.factEl.textContent = situation.body
  state.btn.textContent = actionLabel
  state.btn.disabled = false
  state.moreBtn.textContent = moreLabel
  if (!moreLabel) handoffFocus(state.moreBtn, state.btn)
  if (!evidence) handoffFocus(state.evidenceBtn, state.btn)
  state.moreBtn.hidden = !moreLabel
  state.evidenceBtn.hidden = !evidence
}
