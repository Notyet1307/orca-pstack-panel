import { element } from '../frame.ts'
import { normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT } from '../protocol.ts'
import type { BoardPost, RosterMember, Slice, SwarmTask } from '../protocol.ts'
import { openSituationTarget, renderNextPendingButton, situationActionLabel, situationActions } from './board.ts'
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
import type { DispatchGroup, PendingTarget, StatusBadgeOptions } from './format.ts'
import { buildProgressLedger, targetWorktree } from './progress.ts'
import type { RoutesController } from './routes.ts'
import type { SwarmSurfaceConfig } from './surface.ts'
import { buildDeliveryEntries, deliveryStage, NO_WORKTREE_EVIDENCE } from './task-detail.ts'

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

type InspectorState = {
  mode: 'default' | 'evidence' | 'source' | 'routes' | null
  taskListEl: HTMLElement | null
  taskCountEl: HTMLElement | null
  taskEmptyEl: HTMLElement | null
  taskGroups: Map<string, TaskGroupEntry>
  openPriorGroups: Set<string>
  focusSectionEl: HTMLElement | null
  evidenceSig: string
  sourceSig: string
}

const inspectorStates = new WeakMap<HTMLElement, InspectorState>()

function getInspectorState(el: HTMLElement): InspectorState {
  let state = inspectorStates.get(el)
  if (!state) {
    state = {
      mode: null,
      taskListEl: null,
      taskCountEl: null,
      taskEmptyEl: null,
      taskGroups: new Map(),
      openPriorGroups: new Set(),
      focusSectionEl: null,
      evidenceSig: '',
      sourceSig: ''
    }
    inspectorStates.set(el, state)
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
  if (ctx.inspectorDrawerOpen) ctx.closeInspectorDrawer(false)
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
    parts.push('执行：已交卷')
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
    const empty = entry ? NO_WORKTREE_EVIDENCE : '当前筛选下没有待核对的任务。'
    return { slice: null, empty: progress ? empty : null }
  }
  const stage = entry && deliveryStage(ctx.snapshot, entry)
  return {
    slice,
    empty: null,
    stagePalette: stage?.palette ?? resolveSliceStagePalette(slice, ctx.snapshot),
    stageSummary: stage?.label ?? formatSliceStageSummary(slice, ctx.snapshot),
    nextStep: entry?.guidance.action ?? nextStepSuggestion(slice, ctx.snapshot)
  }
}

type InspectorFocus = ReturnType<typeof inspectorFocus>

function inspectorMode(ctx: SwarmViewContext): 'default' | 'evidence' | 'source' | 'routes' {
  if (ctx.isDrawerViewport()) {
    if (!ctx.inspectorDrawerOpen) return 'default'
    if (ctx.inspectorPinned && ctx.inspectorMode === 'default') return 'default'
    return ctx.inspectorState.open ? ctx.inspectorState.kind : ctx.inspectorMode
  }
  if (ctx.inspectorPinned && ctx.inspectorMode === 'default') return 'default'
  if (ctx.inspectorState.open) return ctx.inspectorState.kind
  if (ctx.inspectorMode !== 'default') return ctx.inspectorMode
  return 'default'
}

function isWideInspectorOpen(ctx: SwarmViewContext): boolean {
  if (ctx.ui.tab === 'progress' && ctx.progressMount !== null) {
    return ctx.inspectorState.open || ctx.inspectorMode !== 'default' || ctx.inspectorPinned
  }
  return true
}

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
  if (ctx.ui.tab === 'progress') {
    ctx.inspectSliceEvidence(key)
  } else {
    targetWorktree(ctx, key)
    ctx.renderInspector()
  }
}

function renderSliceSwitcher(ctx: SwarmViewContext, activeSlice: Slice | null): HTMLElement {
  const choices = pickerSlices(ctx)
  if (!choices.length || (activeSlice && choices.length === 1)) {
    return element('span', activeSlice?.label ?? '', 'inspector-slice-name')
  }
  const select = element('select', undefined, 'inspector-slice-select')
  select.setAttribute('aria-label', '选择工作树')
  if (!activeSlice) {
    const prompt = element('option', '切换工作树')
    prompt.value = ''
    prompt.disabled = true
    select.append(prompt)
  }
  for (const item of choices) {
    const opt = element('option', item.label)
    opt.value = item.key
    select.append(opt)
  }
  select.value = activeSlice?.key ?? ''
  select.addEventListener('change', () => switchWorktree(ctx, select.value))
  return select
}

function renderFocusSliceSection(ctx: SwarmViewContext, host: HTMLElement, focus: InspectorFocus) {
  host.replaceChildren()
  const situation = pickPrimarySituation(ctx.snapshot)
  const { slice, stagePalette } = focus

  const head = element('div', undefined, 'inspector-section-head')
  head.append(element('h2', '焦点工作树', 'inspector-heading'))
  if (slice || focus.empty) head.append(renderSliceSwitcher(ctx, slice))
  host.append(head)

  const unmapped = !ctx.progressMount?.entries.length && !situation.slice && situation.postId &&
    (situation.kind === 'question' || situation.kind === 'blocked')
  if (unmapped) host.append(element('strong', situation.title), element('p', situation.body, 'inspector-note'))
  if (!slice) {
    if (!unmapped) host.append(element('p', focus.empty ?? '当前运行暂无可核对工作树。', focus.empty ? 'inspector-empty inspector-unbound' : 'inspector-empty'))
  } else {
    const card = element('div', undefined, 'inspector-card')
    const judgment = resolveSliceReviewJudgment(slice, ctx.snapshot)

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
    const prLabel = formatSlicePr(slice)
    if (prLabel) {
      titleRow.append(element('span', prLabel, 'pr-tag mono'))
    }
    const stagePill = renderStatusBadge({ label: focus.stageSummary, palette: stagePalette })
    titleRow.append(stagePill)
    card.append(titleRow)

    const dl = element('dl', undefined, 'inspector-dl')
    const readOnly = isReadOnlyMainSlice(slice)
    renderDetailRow(dl, '当前提交', (dd) => {
      dd.append(element('span', slice.head ?? '未知', 'mono'))
    })

    if (!readOnly) {
      renderDetailRow(dl, '本地验证', (dd) => {
        const vTone = verifyBadgeTone(slice, ctx.snapshot)
        const pill = renderStatusBadge({ label: verifyBadgeLabel(slice, ctx.snapshot), palette: vTone, tone: vTone })
        dd.append(pill)
        if (slice.verify === 'stale' && slice.verifyHead && slice.verifyHead !== slice.head) {
          dd.append(document.createTextNode(' · 旧 HEAD '), element('span', slice.verifyHead, 'mono'))
        }
      })

      renderDetailRow(dl, '独立终审', (dd) => {
        const rTone = reviewBadgeTone(slice, ctx.snapshot)
        const rPalette = resolveReviewBadgePalette(slice, ctx.snapshot)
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

    const mergeHistory = historicalPrMerge(slice, ctx.snapshot)
    if (mergeHistory) renderDetailRow(dl, 'PR 记录', (dd) => { dd.textContent = mergeHistory })
    renderDetailRow(dl, '下一步', (dd) => {
      dd.textContent = focus.nextStep
    })

    card.append(dl)

    const actions = element('div', undefined, 'inspector-actions')
    const inspectBtn = element('button', '核对证据 →', 'primary-btn inspector-primary-btn')
    inspectBtn.type = 'button'
    inspectBtn.dataset.action = 'inspector-open-evidence'
    inspectBtn.addEventListener('click', () => {
      ctx.inspectSliceEvidence(slice.key, inspectBtn)
    })
    actions.append(inspectBtn)
    card.append(actions)

    host.append(card)
  }

  const moreBtn = renderNextPendingButton(ctx, situation.otherPending.filter(
    (target) => target.kind !== 'slice' || target.key !== slice?.key
  ))
  if (moreBtn) host.append(moreBtn)

  const ext = renderExternalAlertsBox(ctx)
  if (ext) host.append(ext)
}

function mountDefaultInspector(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorState) {
  inspectorEl.replaceChildren()
  state.taskGroups.clear()
  state.mode = 'default'
  state.evidenceSig = ''
  state.sourceSig = ''

  const showBar = ctx.isDrawerViewport() || (ctx.ui.tab === 'progress' && ctx.inspectorPinned)
  const drawerBar = element('div', undefined, `inspector-drawer-bar${showBar ? ' is-always-visible' : ''}`)
  drawerBar.append(element('span', '工作台检查栏', 'inspector-drawer-title'), makeDrawerCloseBtn(ctx, showBar))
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

function updateDefaultInspector(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorState, focus: InspectorFocus) {
  if (state.mode !== 'default' || !state.taskListEl || !state.taskCountEl || !state.taskEmptyEl || !state.focusSectionEl) {
    mountDefaultInspector(ctx, inspectorEl, state)
  }

  const tasks = ctx.snapshot.tasks
  const roster = normalizedRoster(ctx.snapshot)
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const groups = buildDispatchGroups(ctx.snapshot)
  state.taskCountEl!.textContent = formatDispatchHeaderCounter(groups)

  if (!groups.length) {
    state.taskListEl!.hidden = true
    state.taskEmptyEl!.hidden = false
    state.taskGroups.clear()
    state.taskListEl!.replaceChildren()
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
          details.open = state.openPriorGroups.has(group.key)
          details.addEventListener('toggle', () => {
            if (details.open) state.openPriorGroups.add(group.key)
            else state.openPriorGroups.delete(group.key)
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
            btn.addEventListener('click', () => {
              toggleTaskFilter(ctx, [prior.task.id], prior.task.title)
            })
            priorBtns.push(btn)
          }
          entry.priorListEl!.replaceChildren(...priorBtns)
        }
      } else if (entry.priorDetailsEl) {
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

  renderFocusSliceSection(ctx, state.focusSectionEl!, focus)
}

function evidenceTopbar(ctx: SwarmViewContext, slice: Slice | null) {
  const topbar = element('div', undefined, 'inspector-evidence-topbar')
  const backBtn = element('button', '← 返回派工列表', 'back-btn')
  backBtn.type = 'button'
  backBtn.dataset.action = 'inspector-back'
  backBtn.addEventListener('click', () => {
    ctx.inspectorMode = 'default'
    ctx.inspectorPinned = true
    ctx.renderInspector()
  })
  const topRight = element('div', undefined, 'inspector-topbar-right')
  const showClose = ctx.isDrawerViewport() || ctx.ui.tab === 'progress'
  topRight.append(renderSliceSwitcher(ctx, slice), makeDrawerCloseBtn(ctx, showClose))
  topbar.append(backBtn, topRight)
  return topbar
}

function renderEvidenceInspector(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorState, focus: InspectorFocus) {
  const { slice, stageSummary, stagePalette, nextStep } = focus
  if (!slice && focus.empty) {
    state.mode = 'evidence'
    state.evidenceSig = ''
    inspectorEl.replaceChildren(evidenceTopbar(ctx, null), element('div', focus.empty, 'inspector-card inspector-unbound'))
    return
  }
  if (!slice) {
    ctx.inspectorSliceKey = null
    ctx.inspectorMode = 'default'
    ctx.inspectorPinned = false
    updateDefaultInspector(ctx, inspectorEl, state, focus)
    return
  }

  const history = sliceReviewHistory(ctx.snapshot, slice)
  const decisionRows = ctx.snapshot.decisions.filter((d) => d.slice === slice.key)
  const slices = pickerSlices(ctx)
  const judgment = resolveSliceReviewJudgment(slice, ctx.snapshot)
  const readOnly = isReadOnlyMainSlice(slice)
  const vTone = readOnly ? null : verifyBadgeTone(slice, ctx.snapshot)
  const rTone = readOnly ? null : reviewBadgeTone(slice, ctx.snapshot)
  const rPalette = readOnly ? null : resolveReviewBadgePalette(slice, ctx.snapshot)
  const sliceInCircuit = isSliceCircuitOpen(slice)
  const roundItems = history.slice(0, 6).map((item) => {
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
    rounds: roundItems.map(({ item, roundPalette }) => [
      item.id,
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
    sliceKeys: slices.map((s) => [s.key, s.label]),
    canOpenCanvas: ctx.canOpenCanvas,
    availability: ctx.snapshot.availability
  })
  if (state.mode === 'evidence' && state.evidenceSig === nextSig && inspectorEl.childNodes.length > 0) {
    return
  }

  const activeEl = typeof document !== 'undefined' &&
    typeof HTMLElement !== 'undefined' &&
    document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null
  const hadFocusInside = Boolean(activeEl && typeof inspectorEl.contains === 'function' && inspectorEl.contains(activeEl))
  const focusedSelect = Boolean(hadFocusInside && activeEl?.classList.contains('inspector-slice-select'))
  const focusedAction = hadFocusInside ? activeEl?.dataset.action ?? null : null

  state.mode = 'evidence'
  state.evidenceSig = nextSig
  state.taskGroups.clear()
  state.taskListEl = null
  state.focusSectionEl = null

  inspectorEl.replaceChildren(evidenceTopbar(ctx, slice))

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
      list.append(li)
    }
    roundsSection.append(list)
  }
  card.append(roundsSection)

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
    const actions = element('div', undefined, 'inspector-actions inspector-evidence-actions')
    if (unlock) actions.append(unlock)
    if (slice.reportRef) {
      const report = element('button', '打开终审报告', 'situation-btn')
      report.type = 'button'
      report.addEventListener('click', () => void ctx.openReport(slice.key))
      actions.append(report)
    }
    if (ctx.canOpenCanvas) {
      const fullBtn = element('button', '在全宽画布中核对 →', 'sb-canvas-btn')
      fullBtn.type = 'button'
      fullBtn.dataset.action = 'inspector-open-canvas'
      fullBtn.disabled = ctx.snapshot.availability !== 'ready'
      fullBtn.addEventListener('click', () => void ctx.openCanvas({ sliceKey: slice.key, tab: 'progress', detail: true }))
      actions.append(fullBtn)
    }
    card.append(actions)
  }

  inspectorEl.append(card)
  if (hadFocusInside) {
    const target = (focusedSelect
      ? inspectorEl.querySelector<HTMLElement>('.inspector-slice-select')
      : focusedAction
        ? inspectorEl.querySelector<HTMLElement>(`[data-action="${focusedAction}"]`)
        : null) ?? inspectorEl.querySelector<HTMLElement>('[data-action="inspector-back"], .drawer-close-btn')
    target?.focus()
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

function renderSourceInspector(ctx: SwarmViewContext, inspectorEl: HTMLElement, state: InspectorState) {
  const post = ctx.sourcePost
  if (!post) {
    ctx.closeInspector(false)
    return
  }
  const roster = normalizedRoster(ctx.snapshot)
  const memberLabels = disambiguateMemberLabels(roster)
  const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
  const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)
  const headCmp = ctx.sourcePostHeadComparison
  const detail = ctx.sourcePostDetail
  const bodyText = (post.truncated ? detail?.body : null) || post.body || post.subject
  const nextSig = JSON.stringify([
    post.id, post.sequence, post.at, post.kind, post.type, post.truncated, fromLabel, toLabel,
    headCmp, ctx.sourcePostLoading, detail?.available ?? null, detail?.truncated ?? null, bodyText
  ])
  if (state.mode === 'source' && state.sourceSig === nextSig && inspectorEl.childNodes.length > 0) return

  const activeEl = typeof document !== 'undefined' &&
    typeof HTMLElement !== 'undefined' &&
    document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null
  const hadFocusInside = Boolean(activeEl && typeof inspectorEl.contains === 'function' && inspectorEl.contains(activeEl))
  const focusedAction = hadFocusInside ? activeEl?.dataset.action ?? null : null
  const focusedInTopbar = Boolean(hadFocusInside && activeEl?.closest('.inspector-source-topbar'))

  state.mode = 'source'
  state.sourceSig = nextSig
  state.evidenceSig = ''
  state.taskGroups.clear()
  state.taskListEl = null
  state.focusSectionEl = null

  const topbar = element('div', undefined, 'inspector-evidence-topbar inspector-source-topbar')
  const titleText = post.sequence === null ? '交接原文' : `交接消息 #${post.sequence}`
  topbar.append(
    element('strong', titleText, 'inspector-source-title'),
    makeDrawerCloseBtn(ctx, true, '关闭原文面板')
  )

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
  inspectorEl.replaceChildren(topbar, card)
  const shouldKeepDrawerFocus = hadFocusInside ||
    (ctx.isDrawerViewport() && ctx.inspectorDrawerOpen && !document.querySelector('dialog[open]'))
  if (shouldKeepDrawerFocus) {
    const target = (focusedInTopbar
      ? inspectorEl.querySelector<HTMLElement>('.inspector-source-topbar [data-action="inspector-close"]')
      : focusedAction
        ? inspectorEl.querySelector<HTMLElement>(`.inspector-source-card [data-action="${focusedAction}"]`)
        : null) ?? inspectorEl.querySelector<HTMLElement>('[data-action="inspector-close"], .drawer-close-btn')
    target?.focus()
  }
}

function routesBackLabel(ctx: SwarmViewContext): string {
  const tabNames = { progress: '项目总览', board: '交接与审计' } as const
  if (ctx.isDrawerViewport()) return `← 返回${tabNames[ctx.ui.tab]}`
  const prev = ctx.routesReturnState
  if (prev?.mode === 'evidence') return '← 返回证据'
  if (prev?.mode === 'source') return '← 返回原文'
  if (ctx.ui.tab === 'progress' && !prev?.inspectorState.open) return '← 返回项目总览'
  return '← 返回派工列表'
}

function syncInspectorDrawer(
  ctx: SwarmViewContext,
  inspectorEl: HTMLElement,
  workbenchEl: HTMLElement | null,
  backdropEl: HTMLElement | null,
  effectiveMode: 'default' | 'evidence' | 'source' | 'routes',
  wideVisible: boolean
) {
  const drawerActive = ctx.isDrawerViewport() && ctx.inspectorDrawerOpen
  workbenchEl?.classList.toggle('is-drawer-open', drawerActive)
  workbenchEl?.classList.toggle('is-inspector-closed', !wideVisible)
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
  const state = getInspectorState(inspectorEl)
  const resetInspectorDom = () => {
    state.mode = null
    state.evidenceSig = ''
    state.sourceSig = ''
    state.taskGroups.clear()
    state.taskListEl = null
    state.taskCountEl = null
    state.taskEmptyEl = null
    state.focusSectionEl = null
    inspectorEl.replaceChildren()
  }

  if (ctx.snapshot.availability !== 'ready') {
    inspectorEl.hidden = true
    ctx.inspectorDrawerOpen = false
    syncInspectorDrawer(ctx, inspectorEl, workbenchEl, backdropEl, 'default', false)
    resetInspectorDom()
    return
  }

  const isDrawer = ctx.isDrawerViewport()
  const wideVisible = isWideInspectorOpen(ctx)
  const visible = isDrawer ? ctx.inspectorDrawerOpen : wideVisible
  const effectiveMode = inspectorMode(ctx)
  syncInspectorDrawer(ctx, inspectorEl, workbenchEl, backdropEl, effectiveMode, wideVisible)
  inspectorEl.hidden = !visible
  if (!visible) {
    resetInspectorDom()
    return
  }

  const focus = inspectorFocus(ctx)

  if (effectiveMode === 'routes' && routesController) {
    if (state.mode !== 'routes') {
      state.mode = 'routes'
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

  if (effectiveMode === 'source') {
    renderSourceInspector(ctx, inspectorEl, state)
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
    stripEl.hidden = true
    return
  }
  if (ctx.ui.tab === 'progress' && (ctx.progressMount?.entries.length ??
    buildDeliveryEntries(ctx.snapshot, buildProgressLedger(ctx.snapshot), 'all').all.length) > 0) {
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
    stripEl.replaceChildren(left, moreBtn, evidenceBtn, btn)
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
  state.moreBtn.hidden = !moreLabel
  state.evidenceBtn.hidden = !evidence
}
