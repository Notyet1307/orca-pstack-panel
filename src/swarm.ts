import { basename, isAbsolute, normalize } from 'node:path'
import type { Metrics } from './evidence.ts'
import { json } from './local.ts'
import type { ReadCli } from './local.ts'
import { idOrNull, safeModel, taskTitle } from './orchestration.ts'
import type { MemberObservation, Orchestration, RunObservation } from './orchestration.ts'
import { asRecord, emptySwarm, recordList, timestamp } from './protocol.ts'
import type { BoardPost, Role, RosterMember, SwarmGraph, SwarmTask, SwarmView } from './protocol.ts'
import { publicLabel, redact } from './redaction.ts'

export type ReviewProvider = { engine: unknown; model: unknown }
export type WorktreeView = {
  path: string | null
  label: string
  jump: RosterMember['jump']
  reviewDispatches?: ReadonlyMap<string, ReviewProvider>
  reviewDispatchByReviewId?: ReadonlyMap<string, string>
}
type Key = (value: string) => string
type Post = BoardPost & { thread: string }

function effectiveRole(member: MemberObservation, trees: Map<string, WorktreeView>): Role {
  if (trees.get(member.workspace)?.reviewDispatches?.has(member.dispatch)) return 'reviewer'
  return member.role
}

const MAX_TASKS = 48
const MAX_POSTS = 40
const MAX_ROSTER = 64
const reviews = new Map([
  ['STARTED', '终审发起'], ['REJECTED', '终审未通过'], ['VERIFIED', '终审核验通过'], ['CIRCUIT_UNLOCK', '已记录解除熔断']
])

export const rosterKey = (key: Key, member: MemberObservation) => key(`roster:${member.run}:${member.dispatch}`)
const taskKey = (key: Key, run: string, task: string) => key(`task:${run}:${task}`)
const handle = (role: Role) => `@${role}`

export function workspacePath(id: string): string | null {
  const path = id.slice(id.indexOf('::') + 2)
  return id.includes('::') && isAbsolute(path) && normalize(path) === path && !/[\x00-\x1f]/.test(path) ? path : null
}

function workspaceLabel(id: string, trees: Map<string, WorktreeView>) {
  const path = workspacePath(id)
  return trees.get(id)?.label ?? publicLabel(path && basename(path), '历史工作树')
}

function deps(input: unknown): string[] {
  if (typeof input === 'string') {
    try { input = JSON.parse(input) } catch { return [] }
  }
  return Array.isArray(input) ? input.slice(0, MAX_TASKS).filter((value) => typeof value === 'string') : []
}

function actorsFor(run: RunObservation) {
  const actors = new Map<string, MemberObservation>()
  for (const member of run.members) {
    for (const name of member.handles) if (!run.foreignHandles.has(name) && !actors.has(name)) actors.set(name, member)
  }
  return actors
}

export async function readInbox(cli: ReadCli, run: string, signal: AbortSignal) {
  const page = await cli({ kind: 'inbox', id: run }, signal).catch(() => null)
  return recordList(page?.messages).slice(0, 200)
}

function inboxPosts(
  run: RunObservation, rows: Record<string, unknown>[], taskIds: Set<string>,
  trees: Map<string, WorktreeView>, key: Key
): Post[] {
  const actors = actorsFor(run)
  const dispatches = new Map(run.members.map((member) => [member.dispatch, member]))
  const seen = new Set<number>()
  const role = (value: string) => {
    const canonical = value.replace(/^structured:/, 'orca_session_id:')
    const actor = actors.get(value) ?? actors.get(canonical)
    return handle(actor ? effectiveRole(actor, trees) :
      (canonical === run.coordinator || value === `run:${run.id}` ? 'main' : 'member'))
  }
  const onRun = (endpoint: string, taskScoped: boolean) => !run.foreignHandles.has(endpoint) &&
    (endpoint === run.coordinator || ((run.exclusive || taskScoped) && endpoint === `run:${run.id}`) ||
      (run.exclusive && (endpoint === 'system' || endpoint === 'orca')))

  return rows.flatMap((row) => {
    const { sequence } = row
    const at = timestamp(row.created_at)
    const from = idOrNull(row.from_handle)
    const to = idOrNull(row.to_handle)
    if (at === null || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0 ||
        seen.has(sequence) || !from || !to || (row.run_id != null && row.run_id !== run.id)) return []
    const payload = typeof row.payload === 'string' ? json(row.payload) : asRecord(row.payload)
    const task = idOrNull(payload.taskId)
    const dispatch = idOrNull(payload.dispatchId)
    const sender = actors.get(from)
    const recipient = actors.get(to)
    if ((task && !taskIds.has(task)) || (dispatch && (!dispatches.has(dispatch) || run.foreignHandles.has(`dispatch:${dispatch}`)))) return []
    const scoped = Boolean(task || dispatch)
    if ((!sender && !recipient && !scoped) || !(sender || onRun(from, scoped)) || !(recipient || onRun(to, scoped))) return []
    seen.add(sequence)
    const type = publicLabel(row.type, 'message')
    const id = key(`mail:${run.id}:${sequence}`)
    const thread = idOrNull(row.thread_id) ?? task ?? String(sequence)
    return [{
      id, sequence, at, type, subject: redact(row.subject, 144, role) || type, body: redact(row.body, 384, role),
      from: role(from), to: role(to), member: sender ? rosterKey(key, sender) : null,
      recipient: recipient ? rosterKey(key, recipient) : null, taskId: task ? taskKey(key, run.id, task) : null,
      dispatchId: dispatch ? key(`dispatch:${run.id}:${dispatch}`) : null,
      outcome: publicLabel(payload.outcome, '') || null,
      thread: key(`thread:${run.id}:${thread}`)
    }]
  })
}

function addReviewEvents(
  paths: Map<string, string>, members: MemberObservation[], allMembers: MemberObservation[], selectedRunId: string | null,
  metrics: Metrics, trees: Map<string, WorktreeView>, roster: Map<string, RosterMember>,
  tasks: SwarmTask[], posts: Post[], key: Key, completeInventory: boolean
) {
  const matched = metrics.rows.flatMap((row, index) => {
    const workspace = typeof row.repo === 'string' ? paths.get(row.repo) : undefined
    const type = typeof row.status === 'string' ? row.status : ''
    const at = timestamp(row.verified_at)
    return workspace && at !== null && reviews.has(type) ? [{ row, workspace, index, type, at }] : []
  }).sort((a, b) => a.at - b.at).slice(-MAX_POSTS)
  const reviewTasks = new Map<string, SwarmTask>()
  for (const { row, workspace, index, type, at } of matched) {
    const circuit = type === 'CIRCUIT_UNLOCK'
    const validReviewId = typeof row.review_id === 'string' && /^[a-f0-9]{12}$/.test(row.review_id) ? row.review_id : null
    const review = validReviewId ?? String(index)
    const mappedDispatch = (typeof row.dispatch_id === 'string' && row.dispatch_id) ||
      (validReviewId ? trees.get(workspace)?.reviewDispatchByReviewId?.get(validReviewId) ?? null : null)
    if (selectedRunId && mappedDispatch) {
      const owner = allMembers.find((member) => member.workspace === workspace && member.dispatch === mappedDispatch)
      if (owner && owner.run !== selectedRunId) continue
    }
    const id = key(`review:${workspace}:${review}`)
    const engine = publicLabel(row.reviewer_agent, '') || null
    const model = safeModel(row.model ?? row.reviewer_model)
    const candidate = mappedDispatch
      ? members.find((member) => member.workspace === workspace && member.dispatch === mappedDispatch)
      : undefined
    const actor = candidate ? rosterKey(key, candidate) : key(`reviewer:${workspace}:${engine}:${model}`)
    const slice = key(workspace)
    const label = workspaceLabel(workspace, trees)
    const member = roster.get(actor)
    if (!circuit) {
      roster.set(actor, {
        key: actor, slice, label, role: 'reviewer', retired: completeInventory && !trees.has(workspace),
        engine: engine ?? member?.engine ?? null, model: model ?? member?.model ?? null,
        since: member?.since ?? at, state: candidate?.state ?? (type === 'STARTED' ? 'working' : 'done'),
        jump: member?.jump ?? null
      })
    }
    const subject = reviews.get(type) ?? type
    const attribution = [circuit ? null : engine, circuit ? null : model].filter(Boolean).join(' · ')
    const body = circuit ? redact(row.reason, 384) : attribution
    const existing = reviewTasks.get(id)
    reviewTasks.set(id, {
      id, title: circuit ? subject : `${label} · 跨家族终审`, summary: body, state: type,
      at: existing?.at ?? at, completedAt: type === 'STARTED' ? null : at, members: circuit ? [] : [actor], dependsOn: []
    })
    posts.push({
      id: key(`metric:${workspace}:${review}:${type}:${at}:${index}`), sequence: null, at, type,
      subject, body, from: circuit ? '@main' : '@reviewer', to: '@project', member: circuit ? null : actor,
      recipient: null, taskId: id, dispatchId: candidate ? key(`dispatch:${candidate.run}:${candidate.dispatch}`) : null,
      outcome: publicLabel(row.verdict, '') || null, thread: id
    })
  }
  tasks.unshift(...[...reviewTasks.values()].reverse())
}

function graphOf(roster: RosterMember[], tasks: SwarmTask[], posts: BoardPost[]): SwarmGraph {
  const nodes: SwarmGraph['nodes'] = [
    ...roster.map((row) => ({ id: row.key, label: `${handle(row.role)} · ${row.label}`, kind: 'member' as const })),
    ...tasks.map((row) => ({ id: row.id, label: row.title, kind: 'task' as const }))
  ]
  const ids = new Set(nodes.map(({ id }) => id))
  const edges = new Map<string, SwarmGraph['edges'][number]>()
  function connect(from: string | null, to: string | null, kind: SwarmGraph['edges'][number]['kind']) {
    if (!from || !to || from === to || !ids.has(from) || !ids.has(to) || edges.size >= 128) return
    edges.set(`${kind}:${from}:${to}`, { from, to, kind })
  }
  for (const task of tasks) {
    for (const id of task.members) connect(id, task.id, 'assignment')
    for (const id of task.dependsOn) connect(id, task.id, 'dependency')
  }
  const times = [...posts.map(({ at }) => at), ...tasks.flatMap(({ at, completedAt }) => [at, completedAt])]
    .filter((at): at is number => at !== null)
  const start = times.length ? Math.min(...times) : 0
  for (const post of posts) connect(post.member, post.recipient, 'message')
  return {
    nodes, edges: [...edges.values()],
    posts: [...posts].reverse().map(({ id, at }) => ({ id, offsetMs: at - start })),
    spanMs: times.length ? Math.max(...times) - start : 0
  }
}

export function swarmView(
  orchestration: Orchestration, selected: string | null, trees: Map<string, WorktreeView>, metrics: Metrics,
  inbox: Map<string, Record<string, unknown>[]>, key: Key, completeInventory: boolean
): SwarmView {
  const view = emptySwarm()
  const runs = orchestration.runs
  view.runs = runs.map((run, index) => ({
    id: key(run.id), label: redact(run.goal, 100) || `运行 ${runs.length - index}`, at: run.at,
    retired: completeInventory && !run.members.some((member) => trees.has(member.workspace))
  }))
  const selectedRun = runs.find((run) => run.id === selected)
  view.selectedRun = selectedRun ? key(selectedRun.id) : null
  view.goal = redact(selectedRun?.goal, 512) || null
  const visible = selectedRun ? [selectedRun] : runs
  const members = visible.flatMap((run) => run.members)
  const paths = new Map<string, string>()
  if (!selectedRun) {
    for (const [id, tree] of trees) if (tree.path) paths.set(tree.path, id)
  }
  const roster = new Map<string, RosterMember>()
  for (const member of members) {
    const tree = trees.get(member.workspace)
    const path = tree ? tree.path : workspacePath(member.workspace)
    if (path) paths.set(path, member.workspace)
    const id = rosterKey(key, member)
    const reviewProvider = tree?.reviewDispatches?.get(member.dispatch)
    const role: Role = reviewProvider ? 'reviewer' : member.role
    roster.set(id, {
      key: id, slice: key(member.workspace), role, label: workspaceLabel(member.workspace, trees),
      engine: member.engine || (reviewProvider ? publicLabel(reviewProvider.engine, '') || null : null),
      model: member.model ?? safeModel(reviewProvider?.model), state: member.state, since: member.since,
      retired: completeInventory && !tree, jump: tree?.jump ?? null
    })
  }

  const tasks: SwarmTask[] = []
  const posts: Post[] = []
  for (const run of visible) {
    const actors = actorsFor(run)
    const role = (value: string) => {
      const actor = actors.get(value)
      return handle(actor ? effectiveRole(actor, trees) : 'member')
    }
    const allowed = new Set<string>()
    for (const task of run.tasks.slice(0, MAX_TASKS)) if (typeof task.id === 'string') allowed.add(task.id)
    const byTask = new Map<string, string[]>()
    for (const member of run.members) {
      if (!member.task) continue
      const assigned = byTask.get(member.task) ?? []
      assigned.push(rosterKey(key, member))
      byTask.set(member.task, assigned)
    }
    for (const task of run.tasks.slice(0, MAX_TASKS)) {
      if (typeof task.id !== 'string' || tasks.length >= MAX_TASKS) continue
      tasks.push({
        id: taskKey(key, run.id, task.id), title: redact(taskTitle(task), 144, role) || '任务',
        summary: redact(task.spec ?? task.summary ?? task.result, 256, role), state: publicLabel(task.status, 'unknown'),
        members: (byTask.get(task.id) ?? []).slice(0, 4),
        dependsOn: deps(task.deps).filter((id) => allowed.has(id)).map((id) => taskKey(key, run.id, id)).slice(0, 6),
        at: timestamp(task.created_at), completedAt: timestamp(task.completed_at)
      })
    }
    posts.push(...inboxPosts(run, inbox.get(run.id) ?? [], allowed, trees, key))
  }
  addReviewEvents(paths, members, orchestration.members, selectedRun?.id ?? null, metrics, trees, roster, tasks, posts, key, completeInventory)
  const recent = posts.sort((a, b) => b.at - a.at || (b.sequence ?? 0) - (a.sequence ?? 0)).slice(0, MAX_POSTS)
  const threads = new Map<string, SwarmView['threads'][number]>()
  for (const { thread, ...post } of recent) {
    const grouped = threads.get(thread) ?? { id: thread, subject: post.subject, posts: [] }
    grouped.posts.push(post.id)
    threads.set(thread, grouped)
    view.board.push(post)
  }
  const important = new Set(recent.flatMap(({ member, recipient }) => [member, recipient]).filter(Boolean))
  view.roster = [...roster.values()].sort((a, b) => Number(important.has(b.key)) - Number(important.has(a.key))).slice(0, MAX_ROSTER)
  const memberIds = new Set(view.roster.map(({ key }) => key))
  view.tasks = tasks.slice(0, MAX_TASKS)
  const taskIds = new Set(view.tasks.map(({ id }) => id))
  for (const task of view.tasks) {
    task.members = task.members.filter((id) => memberIds.has(id))
    task.dependsOn = task.dependsOn.filter((id) => id !== task.id && taskIds.has(id))
  }
  for (const post of view.board) {
    if (post.taskId && !taskIds.has(post.taskId)) post.taskId = null
  }
  view.threads = [...threads.values()]
  view.graph = graphOf(view.roster, view.tasks, view.board)
  return view
}
