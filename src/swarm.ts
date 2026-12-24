import { basename, isAbsolute, normalize } from 'node:path'
import { reviewEvents } from './evidence.ts'
import type { Metrics } from './evidence.ts'
import { INBOX_LIMIT, json } from './local.ts'
import type { DispatchIdentity, ReadCli } from './local.ts'
import { completionEvidence, memberModel, mergeModelEvidence, modelSettings, safeModel } from './model-evidence.ts'
import { detailFor, idOrNull, parsePrRef, sessionUuid, taskTitle } from './orchestration.ts'
import type { MemberObservation, Orchestration, RunObservation, WatchPrHandoff, WorkerDetail, WorkerEvidence } from './orchestration.ts'
import { asRecord, emptySwarm, recordList, sameEmbeddedModel, taskOutcome, timestamp } from './protocol.ts'
import type { BoardPost, ModelEvidence, ModelSettings, Role, RosterMember, RunScope, Slice, SwarmGraph, SwarmTask, SwarmView } from './protocol.ts'
import { publicLabel, redact, redactText } from './redaction.ts'
import { routeAuthor } from './route-query.ts'
import type { RouteAuthor } from './routes.ts'

export type WorktreeView = {
  path: string | null
  label: string
  jump: RosterMember['jump']
  runScope?: RunScope
  events?: ReturnType<typeof reviewEvents>
  roles?: ReadonlyMap<MemberObservation, Role>
  reviewDispatches?: ReadonlyMap<string, { agent?: unknown; model?: unknown; effort?: unknown }>
  reviewDispatchByReviewId?: ReadonlyMap<string, string>
  delivery?: { dispatch: DispatchIdentity; slice: Slice; reviewUnstarted: boolean }
}
type Key = (value: string) => string
type Post = BoardPost & { thread: string; source?: InboxPostSource }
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
  const ambiguous = new Set<string>()
  for (const member of run.members) {
    for (const name of member.handles) {
      if (foreignHandle(run, name) || ambiguous.has(name)) continue
      if (actors.has(name) && actors.get(name) !== member) {
        actors.delete(name)
        ambiguous.add(name)
      } else actors.set(name, member)
    }
  }
  return actors
}

export async function readInbox(cli: ReadCli, run: string, signal: AbortSignal) {
  const page = await cli({ kind: 'inbox', id: run }, signal).catch(() => null)
  return Array.isArray(page?.messages) ? recordList(page.messages).slice(0, INBOX_LIMIT) : null
}

function inboxEnvelope(run: RunObservation, row: Record<string, unknown>) {
  const { sequence } = row
  const at = timestamp(row.created_at)
  const from = idOrNull(row.from_handle)
  const to = idOrNull(row.to_handle)
  if (at === null || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0 ||
      !from || !to || (row.run_id != null && row.run_id !== run.id)) return null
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

type PullRequests = { repository: string | null; slices: readonly Pick<Slice, 'pr' | 'main' | 'key'>[] }

function acceptedReport(run: RunObservation, member: MemberObservation, row: Record<string, unknown>,
  at: number, sender: string, outcome: unknown, detail?: WorkerDetail) {
  const task = run.tasks.find((task) => task.id === member.task)
  if (!task || task.run_id !== run.id ||
      (task.dispatch_id != null && task.dispatch_id !== member.dispatch) ||
      !['completed', 'succeeded', 'failed'].includes(String(task.status))) return false
  const record = typeof task.result === 'string' ? json(task.result) : asRecord(task.result)
  const start = task.created_at == null ? detail?.startedAt : timestamp(task.created_at)
  const end = timestamp(task.completed_at)
  // Orca inbox timestamps may have only whole-second precision.
  const latest = typeof row.created_at === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.created_at)
    ? at + 999 : at
  return start != null && end !== null && start <= end && latest >= Math.max(start, detail?.startedAt ?? start) &&
    at <= Math.min(end, detail?.completedAt ?? end) &&
    (outcome === 'succeeded' || outcome === 'failed') && record.provenance === 'worker_report' &&
    !!idOrNull(row.id) && record.messageId === row.id && record.reportedBy === sender &&
    record.completedBy === sender && record.outcome === outcome
}

function inboxPosts(
  run: RunObservation, rows: Record<string, unknown>[], taskIds: Set<string>,
  trees: Map<string, WorktreeView>, key: Key, pullRequests?: PullRequests, workerEvidence?: WorkerEvidence
) {
  const actors = actorsFor(run)
  const dispatches = new Map(run.members.map((member) => [member.dispatch, member]))
  const seen = new Set<number>()
  const models = new Map<MemberObservation, ModelEvidence>()
  const reportedModels = new Map<MemberObservation, ModelEvidence>()
  const actorFor = (value: string) => actors.get(value) ?? actors.get(value.replace(/^structured:/, 'orca_session_id:'))
  const role = (value: string) => {
    const canonical = value.replace(/^structured:/, 'orca_session_id:')
    const actor = actorFor(value)
    return handle(actor ? effectiveRole(actor, trees) :
      (canonical === run.coordinator || value === `run:${run.id}` ? 'main' : 'member'))
  }
  const onRun = (endpoint: string, taskScoped: boolean) => !run.foreignHandles.has(endpoint) &&
    (endpoint === run.coordinator || ((run.exclusive || taskScoped) && endpoint === `run:${run.id}`) ||
      (run.exclusive && (endpoint === 'system' || endpoint === 'orca')))
  const recheck: InboxPostSource['recheck'] = (rows, sequence) =>
    inboxPosts(run, rows, taskIds, trees, key, pullRequests, workerEvidence).posts.find((post) => post.sequence === sequence)?.source

  const ordered = [...rows].sort((a, b) => (timestamp(b.created_at) ?? 0) - (timestamp(a.created_at) ?? 0) ||
    Number(b.sequence) - Number(a.sequence))
  const posts = ordered.flatMap((row): Post[] => {
    const envelope = inboxEnvelope(run, row)
    if (!envelope || seen.has(envelope.sequence)) return []
    const { at, sequence, from, to } = envelope
    const watch = watchPrHandoff(run, row, pullRequests?.repository ?? null)
    const payload = typeof row.payload === 'string' ? json(row.payload) : asRecord(row.payload)
    const task = idOrNull(payload.taskId)
    const dispatch = idOrNull(payload.dispatchId)
    let sender = actorFor(from)
    const recipient = actorFor(to)
    if ((task && !taskIds.has(task)) || (dispatch && (!dispatches.has(dispatch) || run.foreignHandles.has(`dispatch:${dispatch}`)))) return []
    const scoped = Boolean(task || dispatch)
    if (!watch && !(recipient || onRun(to, scoped))) return []
    const completed = row.type === 'worker_done' && dispatch ? dispatches.get(dispatch) : undefined
    if (row.type === 'worker_done' && !completed && sender?.history) return []
    const history = completed?.history
    const session = history ? sessionUuid(history.endpoint) : completed?.session
    const fromWorker = (value: string) => value === (history?.terminal ?? completed?.terminal) ||
      (session != null && sessionUuid(value) === session)
    if (completed) {
      const detail = detailFor(completed, workerEvidence)
      const exact = detail !== null && row.run_id === run.id && task && task === completed.task && completed.settled &&
        !foreignHandle(run, from) && !foreignHandle(run, to)
      if (completed.transferred || history) {
        if (!history || !exact || !fromWorker(from) || (sender && sender.dispatch !== history.owner) ||
            !acceptedReport(run, completed, row, at, from, payload.outcome, detail)) return []
        sender = completed
      }
      if ((task && task !== completed.task) || (sender && sender !== completed)) return []
      if (exact && sender === completed && (!completed.owner || completed.owner === dispatch) &&
          (fromWorker(from) || from === `dispatch:${dispatch}`)) {
        const settings = completionEvidence(payload.workerSettings,
          detail?.settings.runtime?.engine ?? detail?.settings.configured?.engine ?? completed.modelEvidence.observed?.engine ?? null)
        // Rows are newest first. A later record can supersede only the sources it actually contains.
        models.set(completed, mergeModelEvidence(settings, models.get(completed) ?? {}))
        if (!reportedModels.has(completed) && acceptedReport(run, completed, row, at, from, payload.outcome, detail)) {
          reportedModels.set(completed, completionEvidence(payload.workerSettings,
            detail?.settings.runtime?.engine ?? detail?.settings.configured?.engine ?? null))
        }
      }
    }
    if (!watch && !sender && ((!recipient && !scoped) || !onRun(from, scoped))) return []
    seen.add(sequence)
    const type = publicLabel(row.type, 'message')
    const id = key(`mail:${run.id}:${sequence}`)
    const thread = idOrNull(row.thread_id) ?? task ?? String(sequence)
    const relatedTask = task ?? (dispatch ? dispatches.get(dispatch)?.task : sender?.task)
    const postRole = (value: string) => {
      if (watch && value === from) return '@watch-pr'
      return history && sender && fromWorker(value) ? handle(effectiveRole(sender, trees)) : role(value)
    }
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
      thread: key(`thread:${run.id}:${thread}`)
    }]
  })
  return { posts, models, reportedModels }
}

function reviewPosts(
  paths: Map<string, string>, orchestration: Orchestration, selectedRun: RunObservation | undefined,
  metrics: Metrics, trees: Map<string, WorktreeView>, roster: Map<string, RosterMember>, key: Key, completeInventory: boolean
): Post[] {
  const recent = [...paths].flatMap(([path, workspace]) => {
    const tree = trees.get(workspace)
    const members = orchestration.members.filter((member) => member.workspace === workspace)
    const inSelectedRun = selectedRun && members.every((member) => member.run === selectedRun.id) &&
      !orchestration.runs.some((run) => run.id !== selectedRun.id && run.taskWorkspaces.has(workspace))
    const retiredSince = inSelectedRun && !tree && completeInventory && orchestration.state === 'available' &&
      selectedRun.exclusive && members.length > 0 ? selectedRun.at : null
    return (tree?.events ?? reviewEvents(metrics, path)).flatMap((event) => {
      const dispatch = event.dispatch ?? (event.id && tree?.reviewDispatchByReviewId?.get(event.id))
      const owners = dispatch ? members.filter((member) => member.dispatch === dispatch) : []
      if (selectedRun && (dispatch ? owners.length !== 1 || owners[0].run !== selectedRun.id
        : !(inSelectedRun && tree) && !(retiredSince !== null && event.at >= retiredSince))) return []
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
      const requested = modelSettings({ agent: engine, model })
      if (requested) Object.assign(member, memberModel(mergeModelEvidence({ requested }, member.modelEvidence ?? {})))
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

function actualAuthor(tier: RouteAuthor['tier'], launch: ModelEvidence | undefined,
  report: ModelEvidence | undefined, observed: ModelSettings | undefined): RouteAuthor | null {
  const effective = [report?.runtime, launch?.runtime, report?.configured, launch?.configured]
    .filter((source) => source !== undefined)
  const engine = effective.find((source) => source.engine)?.engine
  const sources = observed ? [...effective, observed] : effective
  if (!engine || sources.some((source) => source.engine && source.engine !== engine)) return null

  const models = sources.filter((source): source is ModelSettings & { model: string } => source.model !== null)
  const agree = (first: typeof models[number], second: typeof models[number]) =>
    first.model === second.model || sameEmbeddedModel(first, second) ||
    (engine === 'pi' && (first.model.split('/')[1] === second.model || second.model.split('/')[1] === first.model))
  if (models.some((source, index) => models.slice(index + 1).some((other) => !agree(source, other)))) return null

  const known = effective.flatMap((source) => source.model ? [source.model] : [])
  return routeAuthor(engine, known.find((model) => model.includes('/')) ?? known[0] ?? null, tier)
}

export function swarmView(
  orchestration: Orchestration, selected: string | null, trees: Map<string, WorktreeView>, metrics: Metrics,
  inbox: Map<string, Record<string, unknown>[]>, key: Key, completeInventory: boolean,
  detailSources?: Map<string, InboxPostSource>, pullRequests?: PullRequests,
  workerEvidence?: WorkerEvidence, reviewAuthors?: Map<string, RouteAuthor>
): SwarmView {
  const view = emptySwarm()
  const runs = orchestration.runs
  view.runCount = orchestration.runCount
  view.runs = runs.map((run, index) => ({
    id: key(run.id), label: redact(run.goal, 100) || `运行 ${runs.length - index}`, at: run.at,
    retired: completeInventory && !run.members.some((member) => trees.has(member.workspace))
  }))
  const selectedRun = runs.find((run) => run.id === selected)
  view.selectedRun = selectedRun ? key(selectedRun.id) : null
  view.goal = redact(selectedRun?.goal, 512) || null
  const totalRuns = selectedRun ? 1 : view.runCount
  view.inboxScope = { loadedRuns: inbox.size, totalRuns, truncated: inbox.size < totalRuns }
  const visible = selectedRun ? [selectedRun] : runs
  const members = visible.flatMap((run) => run.members)
  const dispatchCounts = new Map<string, number>()
  for (const member of orchestration.members) dispatchCounts.set(member.dispatch, (dispatchCounts.get(member.dispatch) ?? 0) + 1)
  const paths = new Map<string, string>()
  for (const [id, tree] of trees) {
    if (tree.path && (!selectedRun || tree.runScope === 'current' ||
      (tree.runScope === undefined && selectedRun.members.some((member) => member.workspace === id)))) paths.set(tree.path, id)
  }
  const roster = new Map<string, RosterMember>()
  for (const member of members) {
    const tree = trees.get(member.workspace)
    const shared = selectedRun && orchestration.members.some((other) =>
      other.workspace === member.workspace && other.run !== selectedRun.id && other.state !== 'done')
    const historical = tree?.runScope === 'other' || (member.state === 'done' && Boolean(shared))
    const path = !tree && !shared ? workspacePath(member.workspace) : null
    if (path) paths.set(path, member.workspace)
    const id = rosterKey(key, member)
    const requested = dispatchCounts.get(member.dispatch) === 1
      ? modelSettings(tree?.reviewDispatches?.get(member.dispatch)) : undefined
    const recorded = { ...(requested && { requested }), ...member.modelEvidence }
    const role = effectiveRole(member, trees)
    roster.set(id, {
      key: id, slice: key(member.workspace), role, label: workspaceLabel(member.workspace, trees),
      ...memberModel(mergeModelEvidence(recorded, detailFor(member, workerEvidence)?.settings ?? {})),
      state: member.state, since: member.since,
      retired: historical || (completeInventory && !tree), jump: historical ? null : tree?.jump ?? null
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
    const { posts: runPosts, models, reportedModels } = inboxPosts(run, inbox.get(run.id) ?? [], allowed, trees, key, pullRequests, workerEvidence)
    for (const [member, evidence] of models) {
      const entry = roster.get(rosterKey(key, member))
      if (entry) Object.assign(entry, memberModel(mergeModelEvidence(entry.modelEvidence ?? {}, evidence)))
    }
    const byTask = new Map<string, MemberObservation[]>()
    for (const member of run.members) {
      if (!member.task) continue
      const assigned = byTask.get(member.task) ?? []
      assigned.push(member)
      byTask.set(member.task, assigned)
    }
    for (const task of run.tasks.slice(0, MAX_TASKS)) {
      if (typeof task.id !== 'string' || tasks.length >= MAX_TASKS) continue
      const id = taskKey(key, run.id, task.id)
      const state = publicLabel(task.status, 'unknown')
      const completedAt = timestamp(task.completed_at)
      const action = taskAction(task.spec) || taskAction(task.summary)
      const title = taskAction(taskTitle(task)) || firstSentence(action)
      const complete = taskOutcome({ state, completedAt }) !== 'active'
      const attempt = idOrNull(task.dispatch_id)
      const assigned = byTask.get(task.id) ?? []
      const currentDispatch = attempt ? key(`dispatch:${run.id}:${attempt}`) : null
      const message = runPosts.find((post) => post.taskId === id &&
        (currentDispatch ? post.dispatchId === currentDispatch : assigned.length <= 1) &&
        (complete ? post.type === 'worker_done' : !/^(?:dispatch|worker_start(?:ed)?|worker_done|assignment)$/i.test(post.type)))
      const summary = firstSentence(message?.body) || (complete ? taskResultSummary(task.result) : '') ||
        firstSentence(message?.subject) || action || title
      const current = attempt ? assigned.find((member) => member.dispatch === attempt) :
        assigned.length === 1 ? assigned[0] : undefined
      const unambiguous = current && dispatchCounts.get(current.dispatch) === 1 &&
        !run.foreignHandles.has(`dispatch:${current.dispatch}`)
      const memberKey = unambiguous ? rosterKey(key, current) : null
      const tree = unambiguous ? trees.get(current.workspace) : undefined
      const delivery = tree?.delivery
      const bound = delivery && current && (!selectedRun || tree?.runScope === 'current') &&
        delivery.dispatch.run === run.id && delivery.dispatch.task === task.id &&
        delivery.dispatch.dispatch === current.dispatch
      const member = memberKey ? roster.get(memberKey) : undefined
      const sameAttemptPosts = unambiguous ? runPosts.filter((post) => post.taskId === id &&
        (post.dispatchId === key(`dispatch:${run.id}:${current.dispatch}`) ||
          (!post.dispatchId && assigned.length === 1 && post.type !== 'worker_done'))) : []
      const report = complete ? sameAttemptPosts.find((post) =>
        post.type === 'worker_done' && post.member === memberKey && (post.outcome === 'succeeded' || post.outcome === 'failed')) : undefined
      const tier = delivery?.slice.tier
      const launch = current ? detailFor(current, workerEvidence) : undefined
      const reported = current ? reportedModels.get(current) : undefined
      const author = reviewAuthors && tier && bound && delivery.reviewUnstarted && current &&
        member?.role === 'implementer' && !member.retired && !current.transferred &&
        (!current.owner || current.owner === current.dispatch) && launch !== null && (launch || reported) &&
        (current.endpoint || current.owner === current.dispatch || launch?.settings.runtime || reported) &&
        taskOutcome({ state, completedAt }) !== 'failed' &&
        !orchestration.members.some((other) => other.workspace === current.workspace && effectiveRole(other, trees) === 'reviewer')
        ? actualAuthor(tier, launch?.settings, reported, current.modelEvidence.observed) : null
      if (author) reviewAuthors?.set(id, author)
      tasks.push({
        id, title: redact(title, 144, role) || '任务', summary: redact(summary, 256, role), state,
        members: [...assigned].sort((a, b) => Number(b.dispatch === attempt) - Number(a.dispatch === attempt))
          .slice(0, 4).map((member) => rosterKey(key, member)),
        dependsOn: deps(task.deps).filter((id) => allowed.has(id)).map((id) => taskKey(key, run.id, id)).slice(0, 6),
        at: timestamp(task.created_at), completedAt,
        detail: {
          sliceKey: bound ? delivery.slice.key : null, attemptMember: memberKey,
          goal: redact(action || title, 384, role), report: report?.body || null,
          gateQuestion: redact(run.waitingGate1.find((gate) => gate.task === task.id)?.question, 384, role) || null,
          canPreviewReview: Boolean(author),
          recentPosts: sameAttemptPosts.slice(0, 3).map((post) => post.id)
        }
      })
    }
    posts.push(...runPosts)
  }
  posts.push(...reviewPosts(paths, orchestration, selectedRun, metrics, trees, roster, key, completeInventory))
  const recent = posts.sort((a, b) => b.at - a.at || (b.sequence ?? 0) - (a.sequence ?? 0)).slice(0, MAX_POSTS)
  const threads = new Map<string, SwarmView['threads'][number]>()
  for (const { thread, source, ...post } of recent) {
    const grouped = threads.get(thread) ?? { id: thread, subject: post.subject, posts: [] }
    grouped.posts.push(post.id)
    threads.set(thread, grouped)
    view.board.push(post)
    if (source && post.truncated) detailSources?.set(post.id, source)
  }
  const important = new Set(recent.flatMap(({ member, recipient }) => [member, recipient]).filter(Boolean))
  view.roster = [...roster.values()].sort((a, b) => Number(important.has(b.key)) - Number(important.has(a.key))).slice(0, MAX_ROSTER)
  const memberIds = new Set(view.roster.map(({ key }) => key))
  view.tasks = tasks.slice(0, MAX_TASKS)
  const taskIds = new Set(view.tasks.map(({ id }) => id))
  for (const task of view.tasks) {
    task.members = task.members.filter((id) => memberIds.has(id))
    if (task.detail?.attemptMember && !memberIds.has(task.detail.attemptMember)) {
      task.detail.attemptMember = null
      task.detail.canPreviewReview = false
      reviewAuthors?.delete(task.id)
    }
    task.dependsOn = task.dependsOn.filter((id) => id !== task.id && taskIds.has(id))
  }
  for (const post of view.board) {
    if (post.taskId && !taskIds.has(post.taskId)) post.taskId = null
  }
  view.threads = [...threads.values()]
  view.graph = graphOf(view.roster, view.tasks, view.board)
  return view
}
