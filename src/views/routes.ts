import { element } from '../frame.ts'
import { ROUTE_REASONS } from '../routes.ts'
import type { Candidate, ReviewPlan, Routes } from '../routes.ts'
import type { Snapshot, Tier } from '../protocol.ts'

const KIND_LABELS: Record<string, string> = {
  backend: '后端', 'backend-hard': '复杂后端', 'frontend-polish': '前端完善', 'visual-frontend': '视觉前端',
  'stateful-frontend': '有状态前端', mixed: '混合任务', architecture: '架构', rescue: '救援'
}
const STATUS = {
  recommended: '策略建议', conditional: '有条件', fallback: '备选', refused: '已拒绝', indeterminate: '无法确定'
} as const
const POOL_STATUS = { enabled: '开启', disabled: '关闭', unknown: '未知' } as const
const SHEET_LABEL = { project: '项目模型表', project_pi_home: '项目 Pi home 模型表', global: '全局模型表' } as const
const SHEET_STATUS = { missing: '缺失', read: '已读取', invalid: '异常' } as const

function candidateLine(label: string, candidate: Candidate) {
  const { target, status, reason } = candidate
  const identity = target && [
    target.cli, target.provider, target.model, target.family,
    target.effort ? `effort ${target.effort}` : null, target.embeddedEffort ? `内嵌 effort ${target.embeddedEffort}` : null
  ].filter(Boolean).join(' · ')
  return element('li', [label, STATUS[status], identity, ROUTE_REASONS[reason]].filter(Boolean).join(' · '))
}

function reviewLines(list: HTMLElement, plan: ReviewPlan) {
  list.append(candidateLine('终审首选', plan.primary))
  if (plan.fallback) list.append(candidateLine('终审备选', plan.fallback))
}

function select(values: readonly string[], label: string, labels: Record<string, string>) {
  const field = element('select')
  field.setAttribute('aria-label', label)
  for (const value of values) {
    const option = element('option', labels[value] ?? value)
    option.value = value
    field.append(option)
  }
  return field
}

export function createRoutesDialog(
  getSnapshot: () => Snapshot,
  load: (revision: number, taskId?: string) => Promise<Routes | null>,
  refresh: () => Promise<void>
) {
  let dialog: HTMLDialogElement | undefined
  let request = 0
  let scope: string | undefined
  let revision = -1
  let taskId: string | undefined
  let kind = 'stateful-frontend'
  let tier: Tier = 'L3'

  const snapshotScope = (snapshot: Snapshot) => JSON.stringify([snapshot.stream, snapshot.project, snapshot.selectedRun])

  function initialize() {
    const modal = element('dialog', undefined, 'post-detail-dialog routes-dialog')
    modal.setAttribute('aria-label', '项目路由预览')
    const title = element('h2')
    const body = element('div')
    body.setAttribute('aria-live', 'polite')
    const actions = element('div', undefined, 'dialog-actions')
    const reload = element('button', '重新读取')
    reload.type = 'button'
    reload.addEventListener('click', async () => {
      reload.disabled = true
      const previous = revision
      try {
        await refresh()
        if (modal.open && previous === revision) void read()
      } finally {
        reload.disabled = false
      }
    })
    const close = element('button', '关闭')
    close.type = 'button'
    close.addEventListener('click', () => modal.close())
    modal.addEventListener('close', () => { if (!modal.open) request += 1 })
    actions.append(reload, close)
    modal.append(title, actions, body)
    document.body.append(modal)
    return modal
  }

  function render(body: HTMLElement, routes: Routes | null, actual: boolean) {
    body.replaceChildren()
    if (!routes) {
      body.append(element('p', '项目路由暂不可用。可重新读取本机配置。', 'evidence-note'))
      return
    }
    const source = routes.sheets.map(({ source, status }) => `${SHEET_LABEL[source]} · ${SHEET_STATUS[status]}`)
    body.append(element('p', source.join(' / '), 'evidence-note'),
      element('p', '池开关用于策略判断。启动、认证和剩余额度均未经检查。恢复 Pi Gemini 仅用于预览。', 'evidence-note'))
    if (!actual) {
      const current = element('ul')
      for (const entry of routes.coordinator) current.append(candidateLine('当前主控候选', entry))
      current.append(candidateLine('PR 监听', routes.watchPr))
      body.append(current)
    }

    const comparison = element('div')
    function update() {
      comparison.replaceChildren()
      for (const scenario of routes!.scenarios) {
        const section = element('section')
        section.append(element('h3', scenario.name === 'current' ? '当前配置' : '假设恢复 Pi Gemini'))
        const pools = scenario.pools.map(({ id, state }) => `${id} · ${POOL_STATUS[state]}`)
        if (scenario.otherDisabled) pools.push(`其余关闭的池 ${scenario.otherDisabled} 个`)
        section.append(element('p', pools.join(' / '), 'evidence-note'))
        const lines = element('ul')
        if (actual) {
          const plan = scenario.existingReview
          if (plan) {
            section.append(element('p', [plan.author, plan.family, plan.tier].filter(Boolean).join(' · ')))
            reviewLines(lines, plan)
          }
        } else {
          const route = scenario.tasks.find((row) => row.tier === tier && row.kind === kind)
          if (route) {
            lines.append(candidateLine('开发', route.development))
            if (route.split.length) lines.append(element('li', `建议拆分为 ${route.split.map((item) => KIND_LABELS[item]).join(' → ')}`))
            if (route.review) reviewLines(lines, route.review)
          }
        }
        section.append(lines)
        comparison.append(section)
      }
    }
    if (!actual) {
      const kinds = [...new Set(routes.scenarios[0].tasks.map((row) => row.kind))]
      if (!kinds.some((entry) => entry === kind)) kind = kinds[0]
      const kindSelect = select(kinds, '任务类型', KIND_LABELS)
      kindSelect.value = kind
      kindSelect.addEventListener('change', () => { kind = kindSelect.value; update() })
      const tierSelect = select(['L1', 'L2', 'L3'], '任务等级', {})
      tierSelect.value = tier
      tierSelect.addEventListener('change', () => { tier = tierSelect.value as Tier; update() })
      const controls = element('div', undefined, 'inspector-actions')
      controls.append(kindSelect, tierSelect)
      body.append(controls)
    }
    body.append(comparison)
    update()
  }

  async function read() {
    const snapshot = getSnapshot()
    const modal = dialog
    if (!modal?.open || snapshot.availability !== 'ready') return
    const task = snapshot.tasks.find(({ id }) => id === taskId)
    if (taskId && !task?.detail?.canPreviewReview) {
      modal.close()
      return
    }
    const serial = ++request
    revision = snapshot.revision
    const title = modal.querySelector('h2')!
    const body = modal.querySelector<HTMLElement>('[aria-live]')!
    title.textContent = task ? `预计终审 · ${task.title}` : '项目路由预览'
    body.replaceChildren(element('p', '正在读取本机路由…'))
    const routes = await load(snapshot.revision, taskId).catch(() => null)
    const current = getSnapshot()
    if (modal.open && request === serial && current.revision === snapshot.revision &&
        snapshotScope(current) === snapshotScope(snapshot)) render(body, routes, Boolean(task))
  }

  return {
    open(id?: string) {
      const snapshot = getSnapshot()
      if (snapshot.availability !== 'ready' ||
          (id && !snapshot.tasks.some((task) => task.id === id && task.detail?.canPreviewReview))) return
      scope = snapshotScope(snapshot)
      taskId = id
      dialog ??= initialize()
      if (!dialog.open) dialog.showModal()
      void read()
    },
    update(snapshot: Snapshot) {
      if (!dialog?.open) return
      if (snapshot.availability !== 'ready' || scope !== snapshotScope(snapshot)) dialog.close()
      else if (snapshot.revision !== revision) void read()
    }
  }
}
