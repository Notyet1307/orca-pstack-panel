import { element, renderRuns, snapshotOrder } from './frame.ts'
import { emptySnapshot } from './protocol.ts'
import type { Snapshot } from './protocol.ts'
import { unlockConfirmation } from './unlock-ui.ts'

const project = document.querySelector<HTMLElement>('#canvas-project')!
const run = document.querySelector<HTMLSelectElement>('#run')!
const refresh = document.querySelector<HTMLButtonElement>('#refresh')!
const main = document.querySelector<HTMLElement>('#canvas')!
const notices = document.querySelector<HTMLElement>('#alerts')!
const feedback = document.querySelector<HTMLElement>('#feedback')!
const accept = snapshotOrder()
let snapshot = emptySnapshot()
let pending = false

function status(text: string) {
  feedback.textContent = text
  feedback.hidden = !text
}

const unlock = unlockConfirmation(() => snapshot, redraw, status)

function section(title: string, children: HTMLElement[], fallback: string) {
  const section = element('section', undefined, 'canvas-section')
  section.append(element('h2', title), ...(children.length ? children : [element('p', fallback, 'muted')]))
  return section
}

function item(title: string, detail: string, body?: string) {
  const article = element('article', undefined, 'canvas-item')
  article.append(element('strong', title), element('p', detail, 'meta muted'))
  if (body) article.append(element('p', body, 'post-body'))
  return article
}

function redraw(next: Snapshot) {
  if (!accept(snapshot, next)) return
  unlock.update(next)
  snapshot = next
  renderRuns(run, next)
  run.disabled = pending || !next.runs.length
  const label = next.projects.find(({ key }) => key === next.project)?.label
  project.textContent = label ?? '未选择本机 Git 项目'
  notices.replaceChildren(...next.alerts.map(({ kind, slice }) => {
    const tree = next.slices.find(({ key }) => key === slice)
    const title = tree?.label ?? '工作树'
    const message = { gate1: 'Gate 1 待确认', gate2: 'Gate 2 待放行', circuit: '终审熔断' }[kind]
    const notice = element('div', `${title} · ${message}`, `alert ${kind}`)
    if (kind === 'circuit' && tree?.unlockable) notice.append(unlock.offer(slice, title))
    return notice
  }))
  notices.hidden = !next.alerts.length
  main.replaceChildren()
  if (next.availability !== 'ready') {
    const text = { loading: '正在读取项目…', 'no-project': '请从侧栏选择本机 Git 项目。', unavailable: '项目来源不可用或清单不完整。' }
    main.append(element('p', text[next.availability], 'muted'))
    if (!next.project) return
  }
  if (next.goal) main.append(section('运行目标', [element('p', next.goal)], ''))
  const columns = element('div', undefined, 'canvas-columns')
  const roster = next.roster.map((member) => {
    const details = [member.label, member.engine, member.model, member.retired ? 'RETIRED' : member.state].filter(Boolean).join(' · ')
    const card = item(`@${member.role}`, details)
    if (member.jump && !member.retired) {
      const button = element('button', member.jump === 'terminal' ? '定位终端' : '打开工作区')
      button.type = 'button'
      button.addEventListener('click', async () => {
        try {
          const result = await orca.plugin.request('swarm.focus', { revision: next.revision, key: member.key })
          status(result.result === 'unavailable' ? '终端或工作区已不可用。' : '')
        } catch {
          status('定位失败。')
        }
      })
      card.append(button)
    }
    return card
  })
  const tasks = next.tasks.map((task) => item(task.title, task.state, task.summary))
  columns.append(section('任务', tasks, '暂无已归属的任务。'), section('成员', roster, '暂无成员。'))
  main.append(columns)
  const posts = new Map(next.board.map((post) => [post.id, post]))
  const threads = next.threads.map((thread) => {
    const details = element('details', undefined, 'card')
    details.open = next.threads.length === 1
    details.append(element('summary', `${thread.subject} · ${thread.posts.length}`))
    for (const id of thread.posts) {
      const post = posts.get(id)
      if (!post) continue
      const time = new Date(post.at).toLocaleString('zh-CN', { hour12: false })
      const meta = [`${post.from} → ${post.to}`, time, post.outcome].filter(Boolean).join(' · ')
      details.append(item(post.subject, meta, post.body))
    }
    return details
  })
  main.append(section('消息与审阅', threads, '暂无可显示的消息或审阅事件。'))
  const nodes = new Map(next.graph.nodes.map(({ id, label }) => [id, label]))
  const names = { assignment: '分派', dependency: '依赖', message: '消息' }
  const relations = element('ul', undefined, 'list')
  for (const edge of next.graph.edges) {
    relations.append(element('li', `${nodes.get(edge.from)} → ${nodes.get(edge.to)} · ${names[edge.kind]}`))
  }
  const graphInfo = element('p', `${nodes.size} 个节点 · ${next.graph.edges.length} 条关系 · ${Math.round(next.graph.spanMs / 1000)} 秒`, 'meta muted')
  main.append(section('运行关系', nodes.size ? [graphInfo, relations] : [], '暂无关系数据。'))
}

async function request(load: () => Promise<Snapshot>) {
  if (pending) return
  pending = true
  run.disabled = true
  refresh.disabled = true
  status('')
  try {
    redraw(await load())
  } catch {
    status('无法读取运行。请刷新后重试。')
    run.value = snapshot.selectedRun ?? ''
  } finally {
    pending = false
    run.disabled = !snapshot.runs.length
    refresh.disabled = false
  }
}

run.addEventListener('change', () => void request(() => orca.plugin.request('swarm.selectRun', { runId: run.value || null })))
refresh.addEventListener('click', () => void request(() => orca.plugin.request('swarm.refresh')))
orca.plugin.on('swarm.snapshot', redraw)
redraw(snapshot)
void request(() => orca.plugin.request('swarm.get'))
