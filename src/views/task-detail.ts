import { element } from '../frame.ts'
import { normalizedRoster } from '../graph-state.ts'
import type { Snapshot, SwarmTask } from '../protocol.ts'
import type { ProgressFilter, SwarmViewContext } from './context.ts'
import {
  EVENT_LABELS, formatClock, formatEngineModel, formatModelEvidence, formatSliceStageSummary,
  nextStepSuggestion, openInterventions, renderReviewExcerpts, renderVerifySummary, resolveEffectiveTaskState,
  resolveSliceReviewJudgment, verifyBadgeLabel
} from './format.ts'
import type { OpenIntervention } from './format.ts'
import type { ProgressItem, ProgressLedger } from './progress.ts'

export type TaskSelection = { scope: string; choice: 'auto' } |
  { scope: string; choice: 'manual' | 'closed'; target: string }
type TaskOption = { task: SwarmTask; progress?: ProgressItem; intervention?: OpenIntervention; priority: number }
type TaskDetail = NonNullable<SwarmTask['detail']>

export function resolveTaskSelection(previous: TaskSelection, scope: string, options: readonly TaskOption[]) {
  if (previous.scope === scope && previous.choice !== 'auto') {
    const match = options.find((item) => item.task.id === previous.target)
    if (match) return { selection: previous, selected: previous.choice === 'closed' ? undefined : match }
  }
  return { selection: { scope, choice: 'auto' } as const, selected: options.find(({ priority }) => priority < 2) }
}

export function taskOptions(snapshot: Snapshot, ledger: ProgressLedger, filter: ProgressFilter): TaskOption[] {
  const rows = [...ledger.pending, ...ledger.active, ...ledger.passed, ...ledger.archived]
  const progress = new Map(rows.flatMap((row) => row.slice ? [[row.slice.key, row] as const] : []))
  const interventions = openInterventions(snapshot)
  const roster = normalizedRoster(snapshot)
  const archived = snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)
  return snapshot.tasks.flatMap((task): TaskOption[] => {
    if (!task.detail) return []
    const item = task.detail.sliceKey ? progress.get(task.detail.sliceKey) : undefined
    const intervention = interventions.find((entry) => entry.task ? entry.task.id === task.id :
      item !== undefined && entry.slice?.key === item.slice.key)
    const state = resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices).kind
    const ongoing = state === 'active' || state === 'waiting' || state === 'pending'
    const lane = archived ? 'archived' : intervention || task.detail.gateQuestion || state === 'blocked'
      ? 'pending' : item?.tier ?? (state === 'reported' ? 'passed' : ongoing ? 'active' : 'archived')
    if (filter !== 'all' && filter !== lane) return []
    return [{ task, progress: item, intervention, priority: lane === 'pending' ? 0 : lane === 'active' ? 1 : 2 }]
  }).sort((a, b) => a.priority - b.priority || Number(Boolean(b.progress)) - Number(Boolean(a.progress)) ||
    (b.progress?.latestAt ?? b.task.at ?? -1) - (a.progress?.latestAt ?? a.task.at ?? -1))
}

function appendLine(host: HTMLElement, label: string, value: string) {
  if (value) host.append(element('p', `${label} · ${value}`, 'evidence-note'))
}

function displayTask(ctx: SwarmViewContext, option: TaskOption, host: HTMLElement) {
  const { task, progress, intervention } = option
  const detail: TaskDetail | undefined = task.detail
  const snapshot = ctx.snapshot
  const roster = normalizedRoster(snapshot)
  const member = roster.find(({ key }) => key === detail?.attemptMember)
  const slice = progress?.slice
  const state = resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices)
  const title = element('strong', task.title)
  host.append(title)
  appendLine(host, '目标', detail?.goal ?? task.summary)
  if (detail?.report) appendLine(host, '任务回报', detail.report)
  else if (task.summary !== detail?.goal) appendLine(host, '最近记录', task.summary)
  if (detail?.gateQuestion || intervention) appendLine(host, '待决定', detail?.gateQuestion || intervention?.detail || '')
  if (intervention?.post) {
    const open = element('button', '查看交接原文', 'link-btn')
    open.type = 'button'
    open.addEventListener('click', () => void ctx.openPostDetail(intervention.post))
    host.append(open)
  }

  const reviewPost = slice?.reviewMessageId ? snapshot.board.find((post) => post.id === slice.reviewMessageId) : null
  const reviewer = roster.find((person) => person.role === 'reviewer' && person.key === reviewPost?.member)
  const related = [member, reviewer].filter((person) => person !== undefined)
  for (const person of related.slice(0, 4)) {
    const model = person.modelEvidence ? formatModelEvidence(person.modelEvidence).join(' / ') : formatEngineModel(person)
    const role = person.role === 'reviewer' ? '独立终审' : person.role === 'watch-pr' ? 'PR 监听' : '任务成员'
    appendLine(host, role, `${person.label} · ${model}`)
  }
  if (!related.length) appendLine(host, '任务成员', '归属未确认')

  if (slice) {
    appendLine(host, '阶段', slice.ci?.merged ? 'PR 已合并' : formatSliceStageSummary(slice))
    if (slice.diffScope && slice.crossReview !== 'pass') appendLine(host, '改动', `${slice.diffScope.files} 个文件 · 新增 ${slice.diffScope.added} 行`)
    appendLine(host, '本地验证', slice.explore ? '不适用' : verifyBadgeLabel(slice))
    if (!slice.explore) renderVerifySummary(host, slice)
    const judgment = resolveSliceReviewJudgment(slice)
    appendLine(host, '终审', slice.explore ? '不适用' : judgment.badgeLabel)
    if (judgment.note && !slice.explore) appendLine(host, '终审依据', judgment.note)
    renderReviewExcerpts(host, snapshot, slice)
    const next = slice.ci?.merged ? '按已有交付流程收口' : nextStepSuggestion(slice)
    const owner = intervention || detail?.gateQuestion || slice.stage === 0 || slice.stage === 5 || slice.circuitOpen ? '负责人' :
      judgment.kind === 'in-progress' ? '终审成员' :
        slice.ci?.status === 'waiting' ? 'PR 监听' :
          slice.stage === 1 || slice.verify === 'fail' ? '工作树执行者' : '主控'
    appendLine(host, `下一步 · ${owner}`, intervention?.detail || next)
    const proof = element('button', '核对完整证据', 'link-btn')
    proof.type = 'button'
    proof.addEventListener('click', () => ctx.inspectSliceEvidence(slice.key, proof))
    host.append(proof)
  } else {
    appendLine(host, '阶段', state.label)
    appendLine(host, '交付证据', '暂无可归属到本次派工的工作树证据')
    if (state.kind === 'reported') appendLine(host, '下一步', '主控核对本次回报及交付证据')
  }

  const events = [
    ...snapshot.board.filter((post) => detail?.recentPosts.includes(post.id))
      .map((post) => ({ at: post.at, label: post.subject })),
    ...snapshot.timeline.filter((entry) => entry.slice === slice?.key && entry.at !== null && task.at !== null && entry.at >= task.at)
      .map((entry) => ({ at: entry.at, label: EVENT_LABELS[entry.kind] }))
  ].sort((a, b) => (b.at ?? -1) - (a.at ?? -1)).slice(0, 3)
  if (events.length) {
    const list = element('ul')
    for (const { at, label } of events) list.append(element('li', at === null ? label : `${formatClock(at)} · ${label}`))
    host.append(element('strong', '最近事件'), list)
  }
  if (detail?.canPreviewReview) {
    const preview = element('button', '预览预计终审', 'link-btn')
    preview.type = 'button'
    preview.addEventListener('click', () => ctx.openRoutes(task.id))
    host.append(preview)
  }
}

export function renderTaskDetail(ctx: SwarmViewContext, ledger: ProgressLedger, rerender: () => void): HTMLElement | null {
  const snapshot = ctx.snapshot
  const scope = JSON.stringify([snapshot.stream, snapshot.project, snapshot.selectedRun, ctx.progressFilter])
  const options = snapshot.availability === 'ready' ? taskOptions(snapshot, ledger, ctx.progressFilter) : []
  const { selection, selected } = resolveTaskSelection(ctx.taskSelection, scope, options)
  ctx.taskSelection = selection
  if (!options.length) return null
  const host = element('section', undefined, 'surface-card task-detail')
  host.setAttribute('aria-label', '任务详情')
  const controls = element('div', undefined, 'inspector-actions')
  const picker = element('select')
  picker.setAttribute('aria-label', '选择任务详情')
  const placeholder = element('option', '查看任务详情')
  placeholder.value = ''
  picker.append(placeholder)
  for (const option of options) {
    const row = element('option', option.task.title)
    row.value = option.task.id
    picker.append(row)
  }
  picker.value = selected ? selected.task.id : ''
  picker.addEventListener('change', () => {
    ctx.taskSelection = picker.value ? { scope, choice: 'manual', target: picker.value } :
      selected ? { scope, choice: 'closed', target: selected.task.id } : { scope, choice: 'auto' }
    rerender()
    document.querySelector<HTMLSelectElement>('.task-detail select')?.focus()
  })
  controls.append(picker)
  if (selected) {
    const close = element('button', '收起任务详情', 'link-btn')
    close.type = 'button'
    close.addEventListener('click', () => {
      ctx.taskSelection = { scope, choice: 'closed', target: selected.task.id }
      rerender()
      document.querySelector<HTMLSelectElement>('.task-detail select')?.focus()
    })
    controls.append(close)
  }
  host.append(controls)
  if (selected) displayTask(ctx, selected, host)
  return host
}
