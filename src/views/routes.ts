import { element, reconcileSelectOptions } from '../frame.ts'
import { ROUTE_REASONS, TIERS } from '../routes.ts'
import type { Candidate, ReviewPlan, Routes, Scenario, Target, TaskRoute } from '../routes.ts'
import type { Snapshot, Tier } from '../protocol.ts'
import { handoffFocus, replaceViewChildren } from './focus.ts'
import { iconSvg } from './format.ts'

export const KIND_LABELS: Record<string, string> = {
  backend: '常规后端、CLI、单测',
  'backend-hard': '高难后端、并发、复杂修复',
  'frontend-polish': '前端小修、文案',
  'visual-frontend': '视觉与布局',
  'stateful-frontend': '复杂前端状态',
  mixed: '混合任务（需拆分）',
  architecture: '架构判断',
  rescue: '疑难救援'
}

const CLI_LABELS: Record<string, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  pi: 'Pi'
}

const STATUS_LABELS = {
  recommended: '预计',
  conditional: '有条件',
  fallback: '备选',
  refused: '已拒绝',
  indeterminate: '无法确定'
} as const

const POOL_STATUS = {
  enabled: '已开启',
  disabled: '已停用',
  unknown: '状态未知'
} as const

const SHEET_LABEL = {
  project: '项目模型表',
  project_pi_home: '项目 Pi home 模型表',
  global: '全局模型表'
} as const

const SHEET_STATUS = {
  missing: '未配置',
  read: '已采用',
  invalid: '异常'
} as const

function cliLabel(cli: string): string {
  return CLI_LABELS[cli] ?? cli
}

function targetEffortText(target: Target): string | null {
  if (target.effort) return target.effort
  if (target.embeddedEffort) return `内嵌 ${target.embeddedEffort}`
  return null
}

function describeCandidateShort(candidate: Candidate): string {
  const { target, status, reason } = candidate
  if (!target) return `${STATUS_LABELS[status]}（${ROUTE_REASONS[reason]}）`
  const effort = targetEffortText(target)
  return [cliLabel(target.cli), target.model, effort ? `effort ${effort}` : null].filter(Boolean).join(' · ')
}

function effectiveReviewCandidate(plan: ReviewPlan): { active: Candidate; secondary: Candidate | null; secondaryTag: string | null } {
  if ((plan.primary.status === 'refused' || plan.primary.status === 'indeterminate') && plan.fallback) {
    return { active: plan.fallback, secondary: plan.primary, secondaryTag: '首选未启用' }
  }
  return { active: plan.primary, secondary: plan.fallback, secondaryTag: plan.fallback ? '备选条件' : null }
}

function renderCandidateBlock(
  roleLabel: string,
  candidate: Candidate,
  opts?: { simulated?: boolean; secondary?: Candidate | null; secondaryTag?: string | null }
): HTMLElement {
  const row = element('div', undefined, `route-role-row is-${candidate.status}`)
  row.append(element('span', roleLabel, 'route-role-label'))

  const body = element('div', undefined, 'route-role-body')
  const head = element('div', undefined, 'route-role-head')
  const cliText = candidate.target ? cliLabel(candidate.target.cli) : '未选定'
  head.append(element('strong', cliText, 'route-role-cli'))

  const statusText = opts?.simulated && (candidate.status === 'recommended' || candidate.status === 'conditional')
    ? `模拟 · ${STATUS_LABELS[candidate.status]}`
    : STATUS_LABELS[candidate.status]
  head.append(element('span', statusText, `route-status-tag is-${candidate.status}${opts?.simulated ? ' is-simulated' : ''}`))
  body.append(head)

  if (candidate.target) {
    const spec = element('div', undefined, 'route-role-spec')
    spec.append(element('span', candidate.target.model, 'route-model-id mono'))
    const effort = targetEffortText(candidate.target)
    if (effort) spec.append(element('span', effort, 'assignment-effort mono'))
    body.append(spec)

    const metaParts: string[] = []
    if (candidate.target.provider) metaParts.push(`Pi 提供方 · ${candidate.target.provider}`)
    if (candidate.target.family) metaParts.push(`家族 · ${candidate.target.family}`)
    if (candidate.target.embeddedEffort) metaParts.push('档位内嵌于模型标识')
    if (metaParts.length) {
      body.append(element('p', metaParts.join(' · '), 'route-role-meta muted'))
    }
  }

  body.append(element('p', ROUTE_REASONS[candidate.reason], 'route-role-reason'))

  if (opts?.secondary) {
    const sec = opts.secondary
    const secWrap = element('div', undefined, `route-fallback-box is-${sec.status}`)
    const secHead = element('div', undefined, 'route-fallback-head')
    secHead.append(
      element('span', opts.secondaryTag ?? '备选', 'route-fallback-label'),
      element('span', STATUS_LABELS[sec.status], `route-status-tag is-${sec.status}`)
    )
    secWrap.append(secHead)
    if (sec.target) {
      const secSpec = element('div', undefined, 'route-role-spec')
      secSpec.append(element('span', `${cliLabel(sec.target.cli)} · ${sec.target.model}`, 'route-model-id mono'))
      const effort = targetEffortText(sec.target)
      if (effort) secSpec.append(element('span', effort, 'assignment-effort mono'))
      secWrap.append(secSpec)
      if (sec.target.provider) {
        secWrap.append(element('p', `Pi 提供方 · ${sec.target.provider}`, 'route-role-meta muted'))
      }
    }
    secWrap.append(element('p', ROUTE_REASONS[sec.reason], 'route-role-reason muted'))
    body.append(secWrap)
  }

  row.append(body)
  return row
}

function renderComparisonNote(currentReview: ReviewPlan | null, simulatedReview: ReviewPlan | null): HTMLElement | null {
  if (!currentReview || !simulatedReview) return null
  const realActive = effectiveReviewCandidate(currentReview).active
  const simActive = effectiveReviewCandidate(simulatedReview).active
  const realDesc = describeCandidateShort(realActive)
  const simDesc = describeCandidateShort(simActive)
  const changed = realDesc !== simDesc || realActive.status !== simActive.status
  const box = element('div', undefined, `route-diff-callout${changed ? ' is-changed' : ''}`)
  box.append(
    element('strong', changed ? '与真实规则对照（有变化）' : '与真实规则对照（无变化）', 'route-diff-title'),
    element(
      'p',
      changed
        ? `真实规则：${realDesc}（${ROUTE_REASONS[realActive.reason]}） → 模拟恢复：${simDesc}（${ROUTE_REASONS[simActive.reason]}）`
        : `该任务的跨家族终审不依赖 Pi Gemini 池，真实与模拟结果一致：${realDesc}。`,
      'route-diff-body'
    )
  )
  return box
}

export type RoutesMountOptions = {
  backLabel: string
  showCloseBtn: boolean
  onBack: () => void
  onCloseDrawer?: () => void
}

export type RoutesController = {
  isOpen(): boolean
  open(taskId?: string, preferredTier?: Tier | null): void
  close(): void
  mount(host: HTMLElement, opts: RoutesMountOptions): void
  update(snapshot: Snapshot): void
  focusInitial(): void
}

export function createRoutesController(deps: {
  getSnapshot: () => Snapshot
  load: (revision: number, taskId?: string) => Promise<Routes | null>
  refresh: () => Promise<void>
  onScopeInvalidated: () => void
}): RoutesController {
  let active = false
  let request = 0
  let scope = ''
  let loadedRevision = -1
  let taskId: string | undefined
  let kind = 'stateful-frontend'
  let tier: Tier = 'L3'
  let simulate = false
  let routesData: Routes | null = null
  let loadState: 'idle' | 'loading' | 'ready' | 'unavailable' = 'idle'
  let lastOutputSig = ''
  const openDetails = new Set<string>()

  type DisclosureNodes = {
    details: HTMLDetailsElement
    summary: HTMLElement
    body: HTMLElement
  }

  // Interactive controls and disclosure shells are mounted once per session so
  // same-scope refreshes update body content without replacing focused nodes.
  let rootEl: HTMLElement | null = null
  let backBtnEl: HTMLButtonElement | null = null
  let closeBtnEl: HTMLButtonElement | null = null
  let reloadBtnEl: HTMLButtonElement | null = null
  let titleEl: HTMLElement | null = null
  let switchAllBtnEl: HTMLButtonElement | null = null
  let statusEl: HTMLElement | null = null
  let controlsCardEl: HTMLElement | null = null
  let kindFieldEl: HTMLElement | null = null
  let kindSelectEl: HTMLSelectElement | null = null
  let tierGroupEl: HTMLElement | null = null
  let tierButtons: HTMLButtonElement[] = []
  let simWrapEl: HTMLElement | null = null
  let simCheckboxEl: HTMLInputElement | null = null
  let resultHostEl: HTMLElement | null = null
  let policyHostEl: HTMLElement | null = null
  let refsHostEl: HTMLElement | null = null
  let coordinatorDisclosure: DisclosureNodes | null = null
  let defaultsDisclosure: DisclosureNodes | null = null
  let legendDisclosure: DisclosureNodes | null = null
  let mountOpts: RoutesMountOptions | null = null

  const snapshotScope = (snapshot: Snapshot) => JSON.stringify([snapshot.stream, snapshot.project, snapshot.selectedRun])

  function createPersistentDisclosure(key: string, summaryText: string): DisclosureNodes {
    const details = element('details', undefined, 'inspector-card routes-disclosure')
    details.dataset.routesSection = key
    details.open = openDetails.has(key)
    details.addEventListener('toggle', () => {
      if (details.open) openDetails.add(key)
      else openDetails.delete(key)
    })
    const summary = element('summary', summaryText, 'routes-disclosure-summary')
    const body = element('div', undefined, 'routes-disclosure-body')
    details.append(summary, body)
    return { details, summary, body }
  }

  function ensureDom() {
    if (rootEl) return
    rootEl = element('div', undefined, 'routes-panel')
    rootEl.setAttribute('aria-label', '模型路由')

    const topbar = element('div', undefined, 'inspector-evidence-topbar routes-topbar')
    backBtnEl = element('button', '← 返回', 'back-btn')
    backBtnEl.type = 'button'
    backBtnEl.dataset.action = 'routes-back'
    backBtnEl.addEventListener('click', () => mountOpts?.onBack())

    const topRight = element('div', undefined, 'inspector-topbar-right')
    reloadBtnEl = element('button', '重新读取', 'toolbar-btn routes-reload-btn')
    reloadBtnEl.type = 'button'
    reloadBtnEl.dataset.action = 'routes-reload'
    reloadBtnEl.addEventListener('click', async () => {
      if (!reloadBtnEl) return
      handoffFocus(reloadBtnEl, backBtnEl)
      reloadBtnEl.disabled = true
      const previous = loadedRevision
      try {
        await deps.refresh()
        if (active && previous === loadedRevision) void read(true)
      } finally {
        if (reloadBtnEl) reloadBtnEl.disabled = false
      }
    })

    closeBtnEl = element('button', undefined, 'drawer-close-btn')
    closeBtnEl.type = 'button'
    closeBtnEl.setAttribute('aria-label', '关闭模型路由')
    closeBtnEl.title = '关闭模型路由'
    closeBtnEl.append(iconSvg('M4.5 4.5 L11.5 11.5 M11.5 4.5 L4.5 11.5', 13))
    closeBtnEl.addEventListener('click', () => {
      if (mountOpts?.onCloseDrawer) mountOpts.onCloseDrawer()
      else mountOpts?.onBack()
    })

    topRight.append(reloadBtnEl, closeBtnEl)
    topbar.append(backBtnEl, topRight)

    const headBlock = element('div', undefined, 'routes-header')
    titleEl = element('h2', '模型路由', 'routes-title')
    switchAllBtnEl = element('button', '查看全部项目路由规则 ›', 'link-btn routes-switch-all')
    switchAllBtnEl.type = 'button'
    switchAllBtnEl.dataset.action = 'routes-show-project'
    switchAllBtnEl.hidden = true
    switchAllBtnEl.addEventListener('click', () => {
      if (!taskId) return
      taskId = undefined
      simulate = false
      lastOutputSig = ''
      routesData = null
      loadState = 'loading'
      syncDom()
      void read(true)
    })
    statusEl = element('p', '', 'routes-status muted')
    statusEl.setAttribute('aria-live', 'polite')
    statusEl.hidden = true
    headBlock.append(titleEl, switchAllBtnEl, statusEl)

    controlsCardEl = element('section', undefined, 'inspector-card routes-primary-card')

    kindFieldEl = element('div', undefined, 'routes-controls-block')
    const kindLabel = element('label', '下次派什么任务', 'routes-field-label')
    const selectId = 'routes-kind-select'
    kindLabel.setAttribute('for', selectId)
    kindSelectEl = element('select', undefined, 'routes-kind-select')
    kindSelectEl.id = selectId
    kindSelectEl.setAttribute('aria-label', '任务类型')
    kindSelectEl.addEventListener('change', () => {
      if (!kindSelectEl) return
      kind = kindSelectEl.value
      lastOutputSig = ''
      renderOutput()
    })

    tierGroupEl = element('div', undefined, 'routes-tier-group')
    tierGroupEl.setAttribute('role', 'group')
    tierGroupEl.setAttribute('aria-label', '任务等级')
    tierButtons = TIERS.map((value) => {
      const btn = element('button', value, 'routes-tier-btn')
      btn.type = 'button'
      btn.dataset.tier = value
      btn.setAttribute('aria-pressed', String(value === tier))
      btn.addEventListener('click', () => {
        if (tier === value) return
        tier = value
        syncTierButtons()
        lastOutputSig = ''
        renderOutput()
      })
      tierGroupEl!.append(btn)
      return btn
    })
    kindFieldEl.append(kindLabel, kindSelectEl, tierGroupEl)

    resultHostEl = element('div', undefined, 'routes-result-host')

    simWrapEl = element('div', undefined, 'routes-sim-box')
    const simLabel = element('label', undefined, 'routes-sim-label')
    simCheckboxEl = element('input', undefined, 'routes-sim-checkbox')
    simCheckboxEl.type = 'checkbox'
    simCheckboxEl.checked = simulate
    simCheckboxEl.addEventListener('change', () => {
      if (!simCheckboxEl) return
      simulate = simCheckboxEl.checked
      lastOutputSig = ''
      renderOutput()
    })
    const simText = element('span', undefined, 'routes-sim-title-wrap')
    simText.append(
      element('span', '假设恢复 Pi Gemini', 'routes-sim-title'),
      element('span', '仅预览', 'routes-preview-pill')
    )
    simLabel.append(simCheckboxEl, simText)
    simWrapEl.append(
      simLabel,
      element('p', '仅在面板中模拟推演，不会更改本机开关、账号或任何已派工与历史记录。', 'routes-sim-hint muted')
    )

    controlsCardEl.append(kindFieldEl, resultHostEl, simWrapEl)

    policyHostEl = element('div', undefined, 'routes-policy-host')
    refsHostEl = element('div', undefined, 'routes-refs-host')
    coordinatorDisclosure = createPersistentDisclosure('coordinator', '主控与 PR 监听建议')
    defaultsDisclosure = createPersistentDisclosure('defaults', `查看 ${tier} 各类任务默认分工`)
    legendDisclosure = createPersistentDisclosure('legend', '来源标记与路由差异说明')

    const legendList = element('dl', undefined, 'routes-facts-dl')
    const legendRows: [string, string][] = [
      ['运行回报 / 运行记录', '来自 Orca 实际运行事实；若与启动配置不同会单独标注「启动配置有差异」。'],
      ['已配置', '仅核实了启动配置参数，尚未收到运行回报。'],
      ['仅请求', '派工请求里指定的参数，尚未确认实际生效值。'],
      ['预计', '按本机 Kit 规则推演的下次派工或未启动终审，尚未实际派工。'],
      ['未确认', '缺少足够记录，无法确认真实模型或 effort。']
    ]
    for (const [k, v] of legendRows) {
      legendList.append(element('dt', k), element('dd', v))
    }
    legendDisclosure.body.append(
      legendList,
      element('p', '仓库模型表、显式指定模型、本机池开关与真实启动可用性都会改变默认选择；显式指定已停用池会被拒绝。', 'routes-boundary-note muted')
    )
    refsHostEl.append(coordinatorDisclosure.details, defaultsDisclosure.details, legendDisclosure.details)

    rootEl.append(topbar, headBlock, controlsCardEl, policyHostEl, refsHostEl)
  }

  function syncTierButtons() {
    for (const btn of tierButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.tier === tier))
    }
  }

  function syncKindOptions(kinds: readonly string[]) {
    if (!kindSelectEl) return
    if (!kinds.includes(kind) && kinds.length > 0) kind = kinds[0]!
    reconcileSelectOptions(
      kindSelectEl,
      kinds.map((value) => ({ value, label: KIND_LABELS[value] ?? value })),
      kind
    )
  }

  function renderOutput() {
    if (!rootEl || !controlsCardEl || !kindFieldEl || !resultHostEl || !simWrapEl || !policyHostEl || !refsHostEl) return
    const snapshot = deps.getSnapshot()
    const task = taskId ? snapshot.tasks.find(({ id }) => id === taskId) : undefined
    const isTaskMode = Boolean(taskId && task)

    if (titleEl) {
      titleEl.textContent = isTaskMode && task ? `预计终审 · ${task.title}` : '模型路由'
    }
    if (switchAllBtnEl) {
      if (!isTaskMode) handoffFocus(switchAllBtnEl, backBtnEl)
      switchAllBtnEl.hidden = !isTaskMode
    }
    if (simCheckboxEl && simCheckboxEl.checked !== simulate) {
      simCheckboxEl.checked = simulate
    }

    if (!routesData || loadState === 'unavailable') {
      handoffFocus(controlsCardEl, backBtnEl)
      handoffFocus(refsHostEl, backBtnEl)
    }
    if (loadState === 'loading' && !routesData) {
      if (statusEl) {
        statusEl.textContent = '正在读取本机路由…'
        statusEl.hidden = false
      }
      controlsCardEl.hidden = true
      policyHostEl.replaceChildren()
      refsHostEl.hidden = true
      lastOutputSig = ''
      return
    }

    if (loadState === 'unavailable' || !routesData) {
      if (statusEl) statusEl.hidden = true
      controlsCardEl.hidden = true
      const card = element('section', undefined, 'inspector-card routes-unavailable-card')
      card.append(
        element('h3', '项目路由暂不可用', 'inspector-subheading'),
        element('p', '未能读取本机模型表或 Kit 路由，当前交付进展不受影响。可点击上方「重新读取」检查本机配置。', 'evidence-note')
      )
      policyHostEl.replaceChildren(card)
      refsHostEl.hidden = true
      lastOutputSig = ''
      return
    }

    if (statusEl) {
      if (loadState === 'loading') {
        statusEl.textContent = '正在同步最新路由…'
        statusEl.hidden = false
      } else {
        statusEl.textContent = ''
        statusEl.hidden = true
      }
    }

    controlsCardEl.hidden = false
    if (isTaskMode) handoffFocus(kindFieldEl, backBtnEl)
    kindFieldEl.hidden = isTaskMode
    simWrapEl.hidden = false
    refsHostEl.hidden = false

    const currentScenario: Scenario = routesData.scenarios[0]
    const simulatedScenario: Scenario = routesData.scenarios[1]
    const activeScenario: Scenario = simulate ? simulatedScenario : currentScenario

    if (!isTaskMode) {
      const kinds = [...new Set(currentScenario.tasks.map((row) => row.kind))]
      syncKindOptions(kinds)
      syncTierButtons()
    }

    const outputSig = JSON.stringify({
      isTaskMode,
      taskTitle: task?.title ?? null,
      kind,
      tier,
      simulate,
      routes: routesData
    })
    if (outputSig === lastOutputSig && resultHostEl.childNodes.length > 0) return
    lastOutputSig = outputSig

    resultHostEl.replaceChildren()
    const resultHead = element('div', undefined, 'routes-result-head')
    resultHead.append(
      element('h3', simulate ? '模拟预览 · 假设恢复 Pi Gemini' : '按当前规则预计', 'routes-result-heading')
    )
    if (simulate) {
      resultHead.append(element('span', '仅预览', 'routes-preview-pill'))
    }
    resultHostEl.append(resultHead)

    if (isTaskMode) {
      const activePlan = activeScenario.existingReview
      const currentPlan = currentScenario.existingReview
      const simPlan = simulatedScenario.existingReview
      if (activePlan) {
        const authorLine = [
          '实际执行者',
          cliLabel(activePlan.author),
          activePlan.family ? `家族 ${activePlan.family}` : '家族未确认',
          activePlan.tier
        ].join(' · ')
        resultHostEl.append(element('p', authorLine, 'routes-author-summary'))
        const { active: revPrimary, secondary: revSecondary, secondaryTag } = effectiveReviewCandidate(activePlan)
        resultHostEl.append(renderCandidateBlock('终审', revPrimary, {
          simulated: simulate,
          secondary: revSecondary,
          secondaryTag
        }))
        if (simulate) {
          const diff = renderComparisonNote(currentPlan, simPlan)
          if (diff) resultHostEl.append(diff)
        }
      } else {
        resultHostEl.append(element('p', '当前任务缺少可核实的执行者终审路由。', 'evidence-note'))
      }
    } else {
      const activeRoute: TaskRoute | undefined = activeScenario.tasks.find((row) => row.kind === kind && row.tier === tier)
      const currentRoute: TaskRoute | undefined = currentScenario.tasks.find((row) => row.kind === kind && row.tier === tier)
      const simRoute: TaskRoute | undefined = simulatedScenario.tasks.find((row) => row.kind === kind && row.tier === tier)
      if (activeRoute) {
        resultHostEl.append(renderCandidateBlock('执行', activeRoute.development, { simulated: simulate }))
        if (activeRoute.split.length > 0) {
          const splitText = `建议拆分为 ${activeRoute.split.map((item) => KIND_LABELS[item] ?? item).join(' → ')}`
          const splitBox = element('div', undefined, 'route-split-callout')
          splitBox.append(element('strong', '拆分建议', 'route-diff-title'), element('p', splitText, 'route-diff-body'))
          resultHostEl.append(splitBox)
        }
        if (activeRoute.review) {
          const { active: revPrimary, secondary: revSecondary, secondaryTag } = effectiveReviewCandidate(activeRoute.review)
          resultHostEl.append(renderCandidateBlock('终审', revPrimary, {
            simulated: simulate,
            secondary: revSecondary,
            secondaryTag
          }))
          if (simulate) {
            const diff = renderComparisonNote(currentRoute?.review ?? null, simRoute?.review ?? null)
            if (diff) resultHostEl.append(diff)
          }
        }
      }
    }

    policyHostEl.replaceChildren()
    const policyCard = element('section', undefined, 'inspector-card routes-policy-card')
    policyCard.append(element('h3', '模型表与池开关', 'inspector-subheading'))

    const dl = element('dl', undefined, 'routes-facts-dl')
    const adoptedSheets = routesData.sheets.filter((s) => s.status === 'read')
    const invalidSheets = routesData.sheets.filter((s) => s.status === 'invalid')
    const sheetSummary = routesData.sheets.map(({ source, status }) => `${SHEET_LABEL[source]}·${SHEET_STATUS[status]}`).join(' / ')
    dl.append(element('dt', '模型表'))
    const sheetDd = element('dd')
    if (adoptedSheets.length > 0) {
      sheetDd.append(element('span', adoptedSheets.map((s) => SHEET_LABEL[s.source]).join(' + '), 'routes-fact-strong'))
    }
    if (invalidSheets.length > 0) {
      sheetDd.append(element('p', `异常：${invalidSheets.map((s) => SHEET_LABEL[s.source]).join('、')}`, 'routes-fact-warn'))
    }
    sheetDd.append(element('p', sheetSummary, 'routes-fact-sub muted'))
    dl.append(sheetDd)

    for (const pool of currentScenario.pools) {
      dl.append(element('dt', pool.id, 'mono'))
      const dd = element('dd')
      const simPool = simulatedScenario.pools.find((p) => p.id === pool.id)
      const stateSpan = element('span', POOL_STATUS[pool.state], `routes-pool-state is-${pool.state}`)
      dd.append(stateSpan)
      if (simulate && simPool && simPool.state !== pool.state) {
        dd.append(element('span', ` → 模拟：${POOL_STATUS[simPool.state]}`, 'routes-pool-sim'))
      }
      dl.append(dd)
    }
    if (currentScenario.otherDisabled && currentScenario.otherDisabled > 0) {
      dl.append(element('dt', '其余停用池'), element('dd', `${currentScenario.otherDisabled} 个`))
    }
    policyCard.append(
      dl,
      element('p', '池开关仅决定路由策略，未检查 CLI 启动可用性、认证状态或账号余额。', 'routes-boundary-note muted')
    )
    policyHostEl.append(policyCard)

    if (coordinatorDisclosure) {
      coordinatorDisclosure.details.open = openDetails.has('coordinator')
      coordinatorDisclosure.body.replaceChildren()
      for (const entry of routesData.coordinator) {
        coordinatorDisclosure.body.append(renderCandidateBlock('主控', entry))
      }
      coordinatorDisclosure.body.append(renderCandidateBlock('PR 监听', routesData.watchPr))
    }

    if (defaultsDisclosure) {
      if (isTaskMode) handoffFocus(defaultsDisclosure.details, backBtnEl)
      defaultsDisclosure.details.hidden = isTaskMode
      defaultsDisclosure.details.open = openDetails.has('defaults')
      defaultsDisclosure.summary.textContent = `查看 ${tier} 各类任务默认分工`
      defaultsDisclosure.body.replaceChildren()
      if (!isTaskMode) {
        const list = element('dl', undefined, 'routes-facts-dl routes-defaults-dl')
        const rows = activeScenario.tasks.filter((row) => row.tier === tier)
        for (const row of rows) {
          list.append(element('dt', KIND_LABELS[row.kind] ?? row.kind))
          const devText = row.split.length
            ? `拆分为 ${row.split.map((item) => KIND_LABELS[item] ?? item).join(' → ')}`
            : describeCandidateShort(row.development)
          const revText = row.review ? `终审：${describeCandidateShort(effectiveReviewCandidate(row.review).active)}` : null
          const dd = element('dd')
          dd.append(element('span', devText, 'mono'))
          if (revText) dd.append(element('p', revText, 'routes-fact-sub muted mono'))
          list.append(dd)
        }
        defaultsDisclosure.body.append(list)
      }
    }

    if (legendDisclosure) {
      legendDisclosure.details.open = openDetails.has('legend')
    }
  }

  function syncDom() {
    ensureDom()
    if (backBtnEl && mountOpts) backBtnEl.textContent = mountOpts.backLabel
    if (closeBtnEl && mountOpts) {
      if (!mountOpts.showCloseBtn) handoffFocus(closeBtnEl, backBtnEl)
      closeBtnEl.hidden = !mountOpts.showCloseBtn
    }
    renderOutput()
  }

  async function read(forceFresh: boolean) {
    const snapshot = deps.getSnapshot()
    if (!active || snapshot.availability !== 'ready') return
    const task = taskId ? snapshot.tasks.find(({ id }) => id === taskId) : undefined
    if (taskId && !task?.detail?.canPreviewReview) {
      deps.onScopeInvalidated()
      return
    }
    const serial = ++request
    const reqScope = snapshotScope(snapshot)
    const reqTaskId = taskId
    loadedRevision = snapshot.revision
    if (forceFresh || !routesData) {
      loadState = 'loading'
      syncDom()
    }
    const result = await deps.load(snapshot.revision, reqTaskId).catch(() => null)
    const current = deps.getSnapshot()
    if (!active || request !== serial || reqTaskId !== taskId ||
        current.availability !== 'ready' || current.revision !== snapshot.revision ||
        snapshotScope(current) !== reqScope) {
      return
    }
    routesData = result
    loadState = result ? 'ready' : 'unavailable'
    if (!result) lastOutputSig = ''
    syncDom()
  }

  return {
    isOpen: () => active,
    open(id?: string, preferredTier?: Tier | null) {
      const snapshot = deps.getSnapshot()
      if (snapshot.availability !== 'ready') return
      if (id && !snapshot.tasks.some((task) => task.id === id && task.detail?.canPreviewReview)) return
      const nextScope = snapshotScope(snapshot)
      const sameSession = active && scope === nextScope && taskId === id
      scope = nextScope
      taskId = id
      active = true
      simulate = false
      if (!sameSession) {
        if (!id && preferredTier && TIERS.includes(preferredTier)) tier = preferredTier
        routesData = null
        loadState = 'loading'
        lastOutputSig = ''
      }
      syncDom()
      void read(!sameSession)
    },
    close() {
      if (!active) return
      active = false
      request += 1
      taskId = undefined
      simulate = false
      routesData = null
      loadState = 'idle'
      lastOutputSig = ''
    },
    mount(host: HTMLElement, opts: RoutesMountOptions) {
      mountOpts = opts
      ensureDom()
      if (rootEl && rootEl.parentNode !== host) {
        replaceViewChildren(host, rootEl)
      }
      syncDom()
    },
    update(snapshot: Snapshot) {
      if (!active) return
      if (snapshot.availability !== 'ready' || scope !== snapshotScope(snapshot)) {
        deps.onScopeInvalidated()
        return
      }
      if (taskId && !snapshot.tasks.some((task) => task.id === taskId && task.detail?.canPreviewReview)) {
        deps.onScopeInvalidated()
        return
      }
      if (snapshot.revision !== loadedRevision) {
        void read(false)
      }
    },
    focusInitial() {
      if (backBtnEl && backBtnEl.isConnected) {
        backBtnEl.focus()
      }
    }
  }
}
