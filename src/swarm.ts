import { basename, isAbsolute, normalize } from 'node:path'
import { reviewEvents } from './evidence.ts'
import type { Metrics } from './evidence.ts'
import { json } from './local.ts'
import type { DispatchIdentity, ReadCli } from './local.ts'
import { activeMember, activeRun, idOrNull, listIncomplete, parsePrRef, safeModel, sessionUuid, taskTitle } from './orchestration.ts'
import type { MemberObservation, Orchestration, RunObservation, WatchPrHandoff } from './orchestration.ts'
import { asRecord, blockedTaskStatus, emptySnapshot, emptySwarm, recordList, taskOutcome, timestamp } from './protocol.ts'
import type { BoardPost, Role, RosterMember, RunScope, Slice, SwarmGraph, SwarmTask, SwarmView, Tier } from './protocol.ts'
import { publicLabel, redact, redactText } from './redaction.ts'
import { interventionPost, openInterventions, partitionTaskAttemptChains, resolveEffectiveTaskState, taskMembersRetired } from './views/format.ts'

export type ReviewProvider = { engine: unknown; model: unknown }
export type WorktreeView = {
  path: string | null
  label: string
  jump: RosterMember['jump']
  runScope?: RunScope
  events?: ReturnType<typeof reviewEvents>
  roles?: ReadonlyMap<MemberObservation, Role>
  reviewDispatches?: ReadonlyMap<string, ReviewProvider>
  reviewDispatchByReviewId?: ReadonlyMap<string, string>
}
type Key = (value: string) => string
type Post = BoardPost & { thread: string; run?: string; source?: InboxPostSource }
export type InboxPostSource = {
  runId: string
  sequence: number
  body: unknown
  role: (value: string) => string
  rows: Record<string, unknown>[]
  recheck: (rows: Record<string, unknown>[], sequence: number) => InboxPostSource | undefined
}

function effectiveRole(member: MemberObservation, trees: Map<string, WorktreeView>): Role {
  const tree = trees.get(member.workspace)
  if (tree?.reviewDispatches?.has(member.dispatch)) return 'reviewer'
  return tree?.roles?.get(member) ?? member.role
}

const MAX_INBOX_ROWS = 200
const MAX_TASKS = 48
const MAX_POSTS = 40
const MAX_ROSTER = 64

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
  if (!Array.isArray(page?.messages) || (page.runId != null && page.runId !== run) ||
      (page.messages.length < MAX_INBOX_ROWS && listIncomplete(page, page.messages.length))) return null
  return recordList(page.messages).slice(0, MAX_INBOX_ROWS)
}

export function verifiedGates(runs: readonly RunObservation[], trees: readonly {
  id: string; explore?: boolean; tier?: Tier | null; dispatch?: Pick<DispatchIdentity, 'run' | 'task'> | null
}[]) {
  const byTree = new Map(trees.flatMap(({ id, explore, tier, dispatch }) => {
    if (explore || (tier && tier !== 'L3')) return []
    const matched = new Set(runs.filter((run) => (!dispatch?.run || dispatch.run === run.id) &&
      run.waitingGate1.some((g) => g.workspace === id && (!dispatch?.task || dispatch.task === g.task) &&
        (tier === 'L3' || g.explicitL3))).map((run) => run.id))
    return matched.size ? [[id, matched] as const] : []
  }))
  return { byTree, runs: new Set([...byTree.values()].flatMap((set) => [...set])) }
}

export function historyInboxRuns(
  orchestration: Orchestration, selection: string | null | undefined, gateRuns: ReadonlySet<string> = new Set()
) {
  const { runs } = orchestration
  const selected = runs.find(({ id }) => id === selection)
  if (selected) return selected.tasksLoaded && selected.membershipComplete ? [selected] : []
  const verified = runs.filter((run) => gateRuns.has(run.id)).slice(0, 8)
  const preferred = runs.find(activeRun) ?? verified[0] ??
    (selection === undefined ? runs.find((run) => run.membershipComplete) : undefined)
  const ids = new Set([...(orchestration.history?.inboxIds ?? []), ...verified.map((r) => r.id)])
  if (preferred) ids.add(preferred.id)
  return runs.filter((run) => ids.has(run.id) && run.tasksLoaded && run.membershipComplete)
}

export function automaticRun(orchestration: Orchestration, gates: ReadonlySet<string>, pending: ReadonlySet<string>) {
  const { runs } = orchestration
  const preferred = runs.find(activeRun) ?? runs.find((run) => gates.has(run.id))
  const attention = runs.filter((run) => gates.has(run.id) || pending.has(run.id))
  if (attention.length > 1 || (preferred && attention.some((run) => run !== preferred))) return undefined
  return preferred ?? attention[0] ?? runs.find((run) => run.membershipComplete !== false) ?? runs[0]
}

function inboxEnvelope(run: RunObservation, row: Record<string, unknown>) {
  const { sequence } = row
  const at = timestamp(row.created_at)
  const from = idOrNull(row.from_handle)
  const to = idOrNull(row.to_handle)
  if (at === null || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0 ||
      !from || !to || (row.run_id != null && row.run_id !== run.id) || (row.runId != null && row.runId !== run.id)) return null
  return { at, sequence, from, to }
}

function foreignHandle(run: RunObservation, handle: string) {
  const session = sessionUuid(handle)
  return run.foreignHandles.has(handle) || (session !== null &&
    (run.foreignHandles.has(session) || run.foreignHandles.has(`orca_session_id:${session}`)))
}

function watchPrMarker(value: unknown) {
  const prefix = typeof value === 'string' && /^\s*\[(ready|ready-no-ci|ci-blocked|watch-timeout)\]\s+(\S+)/i.exec(value)
  const ref = prefix && parsePrRef(prefix[2])
  return prefix && ref ? { ...ref, tag: prefix[1].toLowerCase() } : null
}

export function watchPrHandoff(run: RunObservation, row: Record<string, unknown>, repository: string | null): WatchPrHandoff | null {
  if (!run.exclusive || repository === null || typeof row.type !== 'string' || row.type.toLowerCase() !== 'handoff') return null
  const envelope = inboxEnvelope(run, row)
  if (!envelope || foreignHandle(run, envelope.from) || foreignHandle(run, envelope.to) ||
      (envelope.to !== `run:${run.id}` && envelope.to !== run.coordinator)) return null
  const { subject, body } = row
  const inSubject = watchPrMarker(subject)
  const inBody = watchPrMarker(body)
  const marker = inSubject ?? inBody
  if (!marker || marker.repo !== repository || (inSubject && inBody &&
      (inSubject.repo !== inBody.repo || inSubject.number !== inBody.number))) return null
  const blocked = inSubject?.tag === 'ci-blocked' || inBody?.tag === 'ci-blocked'
  const timedOut = inSubject?.tag === 'watch-timeout' || inBody?.tag === 'watch-timeout'
  return { ...marker, tag: blocked ? 'ci-blocked' : timedOut ? 'watch-timeout' : marker.tag,
    at: envelope.at, sequence: envelope.sequence, subject, body }
}

type PullRequests = { repository: string | null; slices: readonly (Pick<Slice, 'pr' | 'main' | 'key'> & Partial<Slice>)[] }

function inboxPosts(
  run: RunObservation, rows: Record<string, unknown>[], taskIds: Set<string>,
  trees: Map<string, WorktreeView>, key: Key, pullRequests?: PullRequests
) {
  const actors = actorsFor(run)
  const dispatches = new Map(run.members.map((member) => [member.dispatch, member]))
  const seen = new Set<number>()
  const models = new Map<MemberObservation, { at: number; sequence: number; model: string }>()
  const role = (value: string) => {
    const canonical = value.replace(/^structured:/, 'orca_session_id:')
    const actor = actors.get(value) ?? actors.get(canonical)
    return handle(actor ? effectiveRole(actor, trees) :
      (canonical === run.coordinator || value === `run:${run.id}` ? 'main' : 'member'))
  }
  const onRun = (endpoint: string, taskScoped: boolean) => !run.foreignHandles.has(endpoint) &&
    (endpoint === run.coordinator || ((run.exclusive || taskScoped) && endpoint === `run:${run.id}`) ||
      (run.exclusive && (endpoint === 'system' || endpoint === 'orca')))
  const recheck: InboxPostSource['recheck'] = (rows, sequence) =>
    inboxPosts(run, rows, taskIds, trees, key, pullRequests).posts.find((post) => post.sequence === sequence)?.source

  const posts = rows.flatMap((row): Post[] => {
    const envelope = inboxEnvelope(run, row)
    if (!envelope || seen.has(envelope.sequence) || run.membershipComplete === false || run.tasksLoaded === false) return []
    const { at, sequence, from, to } = envelope
    const watch = watchPrHandoff(run, row, pullRequests?.repository ?? null)
    const payload = typeof row.payload === 'string' ? json(row.payload) : asRecord(row.payload)
    const task = idOrNull(payload.taskId)
    const dispatch = idOrNull(payload.dispatchId)
    const sender = actors.get(from)
    const recipient = actors.get(to)
    const forDispatch = dispatch ? dispatches.get(dispatch) : undefined
    if (foreignHandle(run, from) || foreignHandle(run, to) || (task && !taskIds.has(task)) ||
        (dispatch && (!forDispatch || run.foreignHandles.has(`dispatch:${dispatch}`) ||
          (task && forDispatch.task && task !== forDispatch.task)))) return []
    const scoped = Boolean(task || dispatch)
    if (row.type === 'worker_done' && forDispatch && (!task || task === forDispatch.task) && (recipient || onRun(to, scoped)) &&
        (sender === forDispatch || (!sender && run.exclusive && forDispatch.state === 'done' && task && task === forDispatch.task))) {
      const settings = asRecord(payload.workerSettings)
      const model = safeModel(asRecord(settings.runtime).model) ?? safeModel(asRecord(settings.configured).model) ??
        safeModel(asRecord(settings.requested).model)
      const prior = models.get(forDispatch)
      if (model && (!prior || at > prior.at || (at === prior.at && sequence > prior.sequence))) {
        models.set(forDispatch, { model, at, sequence })
      }
    }
    if (!watch && ((!sender && !recipient && !scoped) || !(sender || onRun(from, scoped)) ||
        !(recipient || onRun(to, scoped)))) return []
    seen.add(sequence)
    const type = publicLabel(row.type, 'message')
    const id = key(`mail:${run.id}:${sequence}`)
    const thread = idOrNull(row.thread_id) ?? task ?? String(sequence)
    const relatedTask = task ?? (dispatch ? dispatches.get(dispatch)?.task : sender?.task)
    const postRole = watch ? (value: string) => value === from ? '@watch-pr' : role(value) : role
    const subject = redactText(row.subject, 144, postRole)
    const body = redactText(row.body, 384, postRole)
    const detail = body.text ? row.body : row.subject
    const slices = watch ? pullRequests?.slices.filter((slice) => !slice.main && slice.pr === watch.number) : null
    return [{
      id, sequence, at, type, subject: subject.text || type, body: body.text,
      from: postRole(from), to: role(to), member: sender ? rosterKey(key, sender) : null,
      recipient: recipient ? rosterKey(key, recipient) : null, taskId: relatedTask && taskIds.has(relatedTask)
        ? taskKey(key, run.id, relatedTask) : null,
      dispatchId: dispatch ? key(`dispatch:${run.id}:${dispatch}`) : null,
      outcome: publicLabel(payload.outcome, '') || null,
      kind: 'inbox', truncated: subject.truncated || body.truncated, reasonCode: null,
      round: null, sliceKey: slices?.length === 1 ? slices[0].key : null, head: null, tamperKind: null, unlock: null,
      source: typeof detail === 'string' ? { runId: run.id, sequence, body: detail, role: postRole, rows, recheck } : undefined,
      run: run.id,
      thread: key(`thread:${run.id}:${thread}`)
    }]
  })
  return { posts, models }
}

function reviewPosts(
  paths: Map<string, string>, orchestration: Orchestration, selectedRunId: string | null,
  metrics: Metrics, trees: Map<string, WorktreeView>, roster: Map<string, RosterMember>, key: Key
): Post[] {
  const recent = [...paths].flatMap(([path, workspace]) => {
    const tree = trees.get(workspace)
    const members = orchestration.members.filter((member) => member.workspace === workspace)
    return (tree?.events ?? reviewEvents(metrics, path)).flatMap((event) => {
      const dispatch = event.dispatch ?? (event.id && tree?.reviewDispatchByReviewId?.get(event.id))
      const owners = dispatch ? members.filter((member) => member.dispatch === dispatch) : []
      if (selectedRunId && owners.some((member) => member.run !== selectedRunId)) return []
      return [{ event, workspace, candidate: owners.length === 1 ? owners[0] : null }]
    })
  }).sort((a, b) => b.event.at - a.event.at || b.event.index - a.event.index).slice(0, MAX_POSTS)
  return recent.map(({ event, workspace, candidate }) => {
    const { id, index, at, details, subject, engine, unlock, tamperKind, truncated } = event
    const { status: type, verdict: outcome, reasonCode, round, head, attribution } = details
    const circuit = event.effect === 'reset'
    const model = safeModel(event.model)
    const actor = candidate && !circuit ? rosterKey(key, candidate) : null
    const member = actor ? roster.get(actor) : undefined
    if (member) {
      member.role = 'reviewer'
      member.engine ??= engine
      member.model ??= model
    }
    return {
      id: key(`metric:${workspace}:${id}:${type}:${at}:${index}`), sequence: null, at, type,
      subject, body: circuit ? unlock?.reason ?? '' : [engine, model].filter(Boolean).join(' · '),
      from: circuit ? '@main' : '@reviewer', to: '@project', member: member?.key ?? null, recipient: null,
      taskId: null, dispatchId: candidate && member ? key(`dispatch:${candidate.run}:${candidate.dispatch}`) : null,
      outcome, kind: circuit ? 'unlock' : 'review', round, head, reasonCode, tamperKind, unlock, attribution,
      truncated, sliceKey: key(workspace), thread: key(`review:${workspace}:${id ?? index}`)
    }
  })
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

const PREAMBLE_LINE = /^(?:\[Task\]|={3}\s*TASK\s*={3}|---+|Read\s+.*(?:\.agents\/|AGENTS\.md|CLAUDE\.md|worker\.md|SKILL\.md|before anything else)|(?:请)?先(?:阅读|读|查看).*?(?:AGENTS\.md|CLAUDE\.md|\.agents\/|worker\.md|SKILL\.md))/i

function cleanTaskLine(line: string): string {
  return line
    .trim()
    .replace(/^(?:#{1,6}\s*|[-*>]\s+)/, '')
    .replace(/^\[Task\]\s*/i, '')
    .trim()
}

function taskAction(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.replace(/^\s*(?:\[Task\]|={3}\s*TASK\s*={3})\s*/i, '')
  const goal = /^#{1,6}\s*(?:任务目标|Task objective)(.*)$/im.exec(text)
  if (goal) {
    const inlineGoal = goal[1].trim().replace(/^[（(:：\-—\s]+/, '').replace(/[）)\s]+$/, '').trim()
    if (inlineGoal && !PREAMBLE_LINE.test(inlineGoal)) return inlineGoal
  }
  const lines = (goal ? text.slice(goal.index + goal[0].length) : text).split(/\r?\n/)
  return lines.map(cleanTaskLine).find((line) => line && !PREAMBLE_LINE.test(line)) ?? ''
}

function firstSentence(value: unknown) {
  const line = taskAction(value)
  return line.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/)?.[0] ?? line
}

function taskResultSummary(value: unknown): string {
  if (typeof value === 'string') {
    const text = value.trim()
    try {
      value = JSON.parse(text)
    } catch {
      return text.startsWith('{') ? '' : firstSentence(text)
    }
  }
  const result = asRecord(value)
  return firstSentence(result.body) || firstSentence(result.subject)
}

function threadsOf(rows: Post[]) {
  const threads = new Map<string, SwarmView['threads'][number]>()
  for (const { thread, id, subject } of rows) {
    threads.set(thread, { id: thread, subject: threads.get(thread)?.subject ?? subject, posts: [...(threads.get(thread)?.posts ?? []), id] })
  }
  return [...threads.values()]
}

export function swarmView(
  orchestration: Orchestration, selected: string | null, trees: Map<string, WorktreeView>, metrics: Metrics,
  inbox: Map<string, Record<string, unknown>[]>, key: Key, completeInventory: boolean,
  detailSources?: Map<string, InboxPostSource>, pullRequests?: PullRequests, pendingRuns?: Set<string>, pendingSlices?: Set<string>
): SwarmView {
  const view = emptySwarm()
  const runs = orchestration.runs
  view.runCount = orchestration.runCount
  view.runs = runs.map((run) => ({
    id: key(run.id), label: redact(run.goal, 100) || (run.at === null ? `运行 ${key(run.id).slice(-8)}`
      : `运行 ${new Date(run.at).toLocaleString('zh-CN', { hour12: false })}`), at: run.at,
    retired: completeInventory && run.membershipComplete !== false && !run.members.some((member) => trees.has(member.workspace))
  }))
  const retiredIds = new Set(view.runs.filter((run) => run.retired).map((run) => run.id))
  const selectedRun = runs.find((run) => run.id === selected)
  view.selectedRun = selectedRun ? key(selectedRun.id) : null
  view.goal = redact(selectedRun?.goal, 512) || null
  const totalRuns = selectedRun ? 1 : view.runCount
  const visible = selectedRun ? [selectedRun] : runs
  const loaded = visible.flatMap(({ id }) => inbox.has(id) ? [inbox.get(id)!] : [])
  const limitedRuns = [...inbox.values()].filter((rows) => rows.length >= MAX_INBOX_ROWS).length
  view.inboxScope = { loadedRuns: loaded.length, totalRuns,
    truncated: loaded.length < totalRuns || loaded.some((rows) => rows.length >= MAX_INBOX_ROWS),
    ...(limitedRuns ? { limitedRuns } : {}) }
  const members = runs.flatMap((run) => run.members)
  const paths = new Map<string, string>()
  for (const [id, tree] of trees) {
    if (tree.path && (!selectedRun || tree.runScope === 'current' ||
      (tree.runScope === undefined && selectedRun.members.some((member) => member.workspace === id)))) paths.set(tree.path, id)
  }
  const roster = new Map<string, RosterMember>()
  const liveMembers = new Set<string>()
  const currentTasks = new Set<string>()
  for (const member of members) {
    const tree = trees.get(member.workspace)
    const shared = selectedRun && orchestration.members.some((other) =>
      other.workspace === member.workspace && other.run !== selectedRun.id && other.state !== 'done')
    const path = !tree && !shared ? workspacePath(member.workspace) : null
    if (path && (!selectedRun || member.run === selectedRun.id)) paths.set(path, member.workspace)
    const id = rosterKey(key, member)
    if ((!completeInventory || tree) && activeMember(member.state)) liveMembers.add(id)
    if (member.currentFailure && member.task) currentTasks.add(taskKey(key, member.run, member.task))
    const reviewProvider = tree?.reviewDispatches?.get(member.dispatch)
    const role = effectiveRole(member, trees)
    roster.set(id, {
      key: id, slice: key(member.workspace), role, label: workspaceLabel(member.workspace, trees),
      engine: member.engine || (reviewProvider ? publicLabel(reviewProvider.engine, '') || null : null),
      model: member.model ?? safeModel(reviewProvider?.model), state: member.state, since: member.since,
      retired: completeInventory && !tree, jump: tree?.jump ?? null
    })
  }

  const allTasks: SwarmTask[] = []
  const allPosts: Post[] = []
  const taskRuns = new Map<string, RunObservation>()
  for (const run of runs) {
    const actors = actorsFor(run)
    const role = (value: string) => {
      const actor = actors.get(value)
      return handle(actor ? effectiveRole(actor, trees) : 'member')
    }
    const allowed = new Set<string>()
    for (const task of run.tasks) if (typeof task.id === 'string') allowed.add(task.id)
    const { posts: runPosts, models } = inboxPosts(run, inbox.get(run.id) ?? [], allowed, trees, key, pullRequests)
    runPosts.sort((a, b) => b.at - a.at || (b.sequence ?? 0) - (a.sequence ?? 0))
    for (const [member, { model }] of models) {
      const entry = roster.get(rosterKey(key, member))
      if (entry) entry.model ??= model
    }
    const byTask = new Map<string, string[]>()
    for (const member of run.members) {
      if (!member.task) continue
      const assigned = byTask.get(member.task) ?? []
      assigned.push(rosterKey(key, member))
      byTask.set(member.task, assigned)
    }
    for (const task of run.tasks) {
      if (typeof task.id !== 'string') continue
      const id = taskKey(key, run.id, task.id)
      const state = publicLabel(task.status, 'unknown')
      const completedAt = timestamp(task.completed_at)
      const action = taskAction(task.spec) || taskAction(task.summary)
      const title = taskAction(taskTitle(task)) || firstSentence(action)
      const complete = taskOutcome({ state, completedAt }) !== 'active'
      const message = runPosts.find((post) => post.taskId === id && (complete ? post.type === 'worker_done'
        : !/^(?:dispatch|worker_start(?:ed)?|worker_done|assignment)$/i.test(post.type)))
      const summary = firstSentence(message?.body) || (complete ? taskResultSummary(task.result) : '') ||
        firstSentence(message?.subject) || action || title
      const assigned = byTask.get(task.id) ?? []
      const live = assigned.some((member) => liveMembers.has(member))
      if (live || (completedAt === null && state.trim().toLowerCase() === 'blocked')) currentTasks.add(id)
      taskRuns.set(id, run)
      allTasks.push({
        id, title: redact(title, 144, role) || '任务', summary: redact(summary, 256, role), state,
        members: assigned, dependsOn: deps(task.deps).filter((id) => allowed.has(id)).map((id) => taskKey(key, run.id, id)),
        at: timestamp(task.created_at), completedAt,
        ...(live && completedAt === null && blockedTaskStatus(state) ? { superseded: false } : {})
      })
    }
    allPosts.push(...runPosts)
  }
  const slices = (pullRequests?.slices ?? []) as Slice[]
  const allRoster = [...roster.values()]
  const blocked = new Set<string>()
  if (allTasks.some((task) => blockedTaskStatus(task.state))) {
    const { chains, priorTaskIds } = partitionTaskAttemptChains(allTasks, allRoster, slices)
    for (const { tasks, sliceKey } of chains) for (const task of tasks) {
      if (!blockedTaskStatus(task.state)) continue
      const owner = taskRuns.get(task.id)!
      task.archived = retiredIds.has(key(owner.id)) || taskMembersRetired(task, roster)
      const uncertain = sliceKey && orchestration.tasksComplete === false && !task.archived && !currentTasks.has(task.id)
      task.superseded ??= priorTaskIds.has(task.id) ? true : uncertain ? null : false
      if (resolveEffectiveTaskState(task, allTasks, allRoster, slices).kind !== 'blocked') continue
      blocked.add(task.id)
      pendingRuns?.add(owner.id)
      if (sliceKey) pendingSlices?.add(sliceKey)
    }
  }
  if (allPosts.some(interventionPost)) {
    const open = new Map(openInterventions({
      ...emptySnapshot(), tasks: allTasks, board: allPosts, threads: threadsOf(allPosts), roster: allRoster, slices
    }).map(({ post, slice }) => [post.id, slice]))
    for (const post of allPosts) if (interventionPost(post) && post.run) {
      post.pending = open.has(post.id) && !retiredIds.has(key(post.run))
      if (!post.pending) continue
      pendingRuns?.add(post.run)
      const slice = open.get(post.id)
      if (slice) pendingSlices?.add(slice.key)
    }
  }
  const selectedKeys = selectedRun && new Set(selectedRun.members.map((member) => rosterKey(key, member)))
  const visibleRoster = selectedKeys ? new Map([...roster].filter(([id]) => selectedKeys.has(id))) : roster
  const tasks = selectedRun ? allTasks.filter((task) => taskRuns.get(task.id) === selectedRun) : allTasks
  const posts = allPosts.filter((post) => !selectedRun || selectedRun.id === post.run)
  posts.push(...reviewPosts(paths, orchestration, selectedRun?.id ?? null, metrics, trees, visibleRoster, key))
  const byTime = (a: Post, b: Post) => b.at - a.at || (b.sequence ?? 0) - (a.sequence ?? 0)
  const recent = posts.sort((a, b) => Number(b.pending === true) - Number(a.pending === true) || byTime(a, b))
    .slice(0, MAX_POSTS).sort(byTime)
  const attentionTasks = new Set(recent.filter((post) => post.pending).map((post) => post.taskId))
  const priority = (task: SwarmTask) => attentionTasks.has(task.id) ? 2 :
    taskOutcome(task) === 'active' || blocked.has(task.id) ? 1 : 0
  for (const { source, thread: _thread, run: _run, ...post } of recent) {
    view.board.push(post)
    if (source && post.truncated) detailSources?.set(post.id, source)
  }
  const retainedTasks = new Set([...tasks].sort((a, b) => priority(b) - priority(a)).slice(0, MAX_TASKS))
  view.tasks = tasks.filter((task) => retainedTasks.has(task))
  const important = new Set(recent.flatMap(({ member, recipient }) => [member, recipient]))
  const assigned = new Set(view.tasks.flatMap(({ members }) => members))
  const attention = new Set(recent.filter((post) => post.pending).flatMap(({ member, recipient }) => [member, recipient]))
  const blockers = new Set(view.tasks.filter((task) => blocked.has(task.id)).flatMap((task) => task.members))
  const rank = (m: RosterMember) => attention.has(m.key) ? 5 : liveMembers.has(m.key) ? 4 : !m.retired && blockers.has(m.key) ? 3 :
    important.has(m.key) ? 2 : Number(assigned.has(m.key))
  view.roster = [...visibleRoster.values()].sort((a, b) => rank(b) - rank(a)).slice(0, MAX_ROSTER)
  const memberIds = new Set(view.roster.map(({ key }) => key))
  if (orchestration.history) view.historyScope = {
    gatesChecked: orchestration.history.gatesChecked, messagesChecked: inbox.size - limitedRuns,
    displayLimited: tasks.length > MAX_TASKS || posts.length > MAX_POSTS || visibleRoster.size > MAX_ROSTER ||
      view.tasks.some((task) => task.members.length > 4 || task.dependsOn.length > 6),
    batch: { index: orchestration.history.page, total: orchestration.history.pages }
  }
  const taskIds = new Set(view.tasks.map(({ id }) => id))
  for (const task of view.tasks) {
    task.members = task.members.filter((id) => memberIds.has(id))
    if (task.members.length > 4) task.members = task.members.sort((a, b) => rank(roster.get(b)!) - rank(roster.get(a)!)).slice(0, 4)
    task.dependsOn = task.dependsOn.filter((id) => id !== task.id && taskIds.has(id)).slice(0, 6)
  }
  for (const post of view.board) {
    if (post.taskId && !taskIds.has(post.taskId)) post.taskId = null
  }
  view.threads = threadsOf(recent)
  view.graph = graphOf(view.roster, view.tasks, view.board)
  return view
}
