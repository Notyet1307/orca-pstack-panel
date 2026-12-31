import { basename, isAbsolute, normalize } from 'node:path'
import { DELIVERY_TASK_LIMIT, deriveDeliveryRecords, taskResult } from './deliveries.ts'
import type { DeliveryInput, DeliverySources } from './deliveries.ts'
import { atDeliveryHead, currentAttempt, isLinkedToDeliveryPr, prEvent, reportedVersionApplies, sameVersion } from './views/delivery-state.ts'
import { reviewEvents } from './evidence.ts'
import type { Metrics } from './evidence.ts'
import { INBOX_LIMIT, json, listIsIncomplete } from './local.ts'
import type { DispatchIdentity, ReadCli } from './local.ts'
import { completionEvidence, memberModel, mergeModelEvidence, modelSettings, safeModel } from './model-evidence.ts'
import { detailFor, handoffHeads, idOrNull, parsePrRef, sessionUuid, taskTitle, taskWorkspaceIds } from './orchestration.ts'
import type { MemberObservation, Orchestration, RunObservation, WatchPrHandoff, WorkerDetail, WorkerEvidence } from './orchestration.ts'
import { asRecord, emptySwarm, recordList, sameEmbeddedModel, taskOutcome, timestamp } from './protocol.ts'
import type { BoardPost, DeliveryRecord, ModelEvidence, ModelSettings, Role, RosterMember, RunScope, Slice, SwarmGraph, SwarmTask, TaskAttempt, TaskDeliveryEvent, TimelineEvent, SwarmView } from './protocol.ts'
import { publicLabel, redact, redactText } from './redaction.ts'
import { routeAuthor } from './route-query.ts'
import type { RouteAuthor } from './routes.ts'
import { partitionTaskAttemptChains, resolveTaskChildSliceKey, sequentialPriorTasks, taskStateKind } from './task-attempts.ts'
import type { AttemptTask } from './task-attempts.ts'

export type WorktreeView = {
  path: string | null
  label: string
  jump: RosterMember['jump']
  runScope?: RunScope
  events?: ReturnType<typeof reviewEvents>
  roles?: ReadonlyMap<MemberObservation, Role>
  reviewDispatches?: ReadonlyMap<string, { agent?: unknown; model?: unknown; effort?: unknown }>
  reviewDispatchByReviewId?: ReadonlyMap<string, string>
  delivery?: {
    dispatch: DispatchIdentity; head?: string | null; history?: readonly DispatchIdentity[]; circuitMetrics?: Metrics
    slice: Slice; reviewUnstarted: boolean
    timeline?: readonly TimelineEvent[]; exclusiveAttempt?: boolean
  }
}
type Key = (value: string) => string
type Post = BoardPost & {
  thread: string; endpoints?: readonly [string, string]; row?: Record<string, unknown>; source?: InboxPostSource
  acceptedReport?: true
  watch?: WatchPrHandoff
  conflicting?: true
}
export type InboxPostSource = {
  runId: string
  sequence: number
  body: unknown
  role: (value: string) => string
  rows: Record<string, unknown>[]
  recheck: (rows: Record<string, unknown>[]) => InboxPostSource | undefined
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
export const taskKey = (key: Key, run: string, task: string) => key(`task:${run}:${task}`)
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

export type InboxRead = { rows: Record<string, unknown>[]; limited: boolean; incomplete: boolean }

export async function readInbox(cli: ReadCli, run: string, signal: AbortSignal): Promise<InboxRead | null> {
  const page = await cli({ kind: 'inbox', id: run }, signal).catch(() => null)
  if (!Array.isArray(page?.messages) || (page.runId != null && page.runId !== run) ||
      (page.run_id != null && page.run_id !== run)) return null
  const rows = recordList(page.messages).slice(0, INBOX_LIMIT)
    .filter((row) => Object.keys(row).length && [row.run_id, row.runId].every((value) => value == null || value === run))
  const sequences = new Map<number, string>()
  let disputed = false
  for (const row of rows) {
    if (typeof row.sequence !== 'number') continue
    const identity = JSON.stringify([row.id, row.from_handle, row.to_handle, row.type, row.created_at, row.subject, row.body])
    const previous = sequences.get(row.sequence)
    if (previous && previous !== identity) disputed = true
    sequences.set(row.sequence, identity)
  }
  const incomplete = disputed || rows.length !== page.messages.length || listIsIncomplete(page, rows.length)
  return { rows, limited: incomplete || page.messages.length >= INBOX_LIMIT, incomplete }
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

type PullRequests = {
  repository: string | null; slices: readonly Pick<Slice, 'pr' | 'main' | 'key'>[]
  blocked?: ReadonlyMap<string, string>
}

function latestInboxTime(row: Record<string, unknown> | undefined, at: number) {
  // Orca inbox timestamps may have only whole-second precision.
  return typeof row?.created_at === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.created_at) ? at + 999 : at
}

function acceptedReport(run: RunObservation, member: MemberObservation, row: Record<string, unknown>,
  task: Record<string, unknown> | null | undefined, at: number, sender: string, outcome: unknown, detail?: WorkerDetail) {
  if (!task || task.run_id !== run.id || !idOrNull(row.id) || (outcome !== 'succeeded' && outcome !== 'failed') ||
      (task.dispatch_id != null && task.dispatch_id !== member.dispatch) ||
      taskWorkspaceIds(task).some((workspace) => workspace !== member.workspace) ||
      (task.status !== 'completed' && task.status !== outcome) ||
      (member.outcome !== undefined && member.outcome !== outcome)) return false
  const record = taskResult(task)
  const start = task.created_at == null ? detail?.startedAt : timestamp(task.created_at)
  const end = timestamp(task.completed_at)
  return start != null && end !== null && start <= end &&
    latestInboxTime(row, at) >= Math.max(start, member.dispatchedAt ?? start, detail?.startedAt ?? start) &&
    at <= Math.min(end, detail?.completedAt ?? end) &&
    record.provenance === 'worker_report' && record.messageId === row.id && record.reportedBy === sender &&
    record.completedBy === sender && record.outcome === outcome &&
    (Boolean(member.history) || ((record.subject == null || record.subject === row.subject) &&
      (record.body == null || record.body === row.body)))
}

function inboxPosts(
  run: RunObservation, rows: Record<string, unknown>[], taskIds: Set<string>,
  trees: Map<string, WorktreeView>, key: Key, pullRequests?: PullRequests, workerEvidence?: WorkerEvidence
) {
  const actors = actorsFor(run)
  const dispatches = new Map<string, MemberObservation | null>()
  for (const member of run.members) dispatches.set(member.dispatch, dispatches.has(member.dispatch) ? null : member)
  const taskRows = new Map<string, Record<string, unknown> | null>()
  const messageOwners = new Map<string, Record<string, unknown> | null>()
  for (const row of run.tasks) {
    const id = idOrNull(row.id)
    if (id) taskRows.set(id, taskRows.has(id) ? null : row)
    const message = idOrNull(taskResult(row).messageId)
    if (message) messageOwners.set(message, messageOwners.has(message) ? null : row)
  }
  const seen = new Set<number>()
  const claims = new Map<number, string>()
  const conflicts = new Set<number>()
  const messages = new Map<string, number>()
  const conflictingMessages = new Set<string>()
  for (const row of rows) {
    if (typeof row.sequence !== 'number') continue
    const claim = JSON.stringify([row.id, row.run_id, row.type, row.from_handle, row.to_handle, row.created_at, row.payload, row.subject, row.body])
    if (claims.has(row.sequence) && claims.get(row.sequence) !== claim) conflicts.add(row.sequence)
    claims.set(row.sequence, claim)
    const id = idOrNull(row.id)
    if (id) {
      if (messages.has(id) && messages.get(id) !== row.sequence) conflictingMessages.add(id)
      messages.set(id, row.sequence)
    }
  }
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

  const ordered = [...rows].sort((a, b) => (timestamp(b.created_at) ?? 0) - (timestamp(a.created_at) ?? 0) ||
    Number(b.sequence) - Number(a.sequence))
  const posts = ordered.flatMap((row): Post[] => {
    const envelope = inboxEnvelope(run, row)
    if (!envelope || seen.has(envelope.sequence)) return []
    const { at, sequence, from, to } = envelope
    if (foreignHandle(run, from) || foreignHandle(run, to)) return []
    const watch = watchPrHandoff(run, row, pullRequests?.repository ?? null)
    const payload = typeof row.payload === 'string' ? json(row.payload) : asRecord(row.payload)
    const task = idOrNull(payload.taskId)
    const dispatch = idOrNull(payload.dispatchId)
    let sender = actorFor(from)
    const recipient = actorFor(to)
    const assignee = dispatch ? dispatches.get(dispatch) : undefined
    if ((payload.taskId != null && (!task || !taskIds.has(task))) ||
        (payload.dispatchId != null && (!assignee || run.foreignHandles.has(`dispatch:${dispatch}`))) ||
        (task && assignee && assignee.task !== task)) return []
    const scoped = Boolean(task || dispatch)
    if (!watch && !(recipient || onRun(to, scoped))) return []
    const completed = row.type === 'worker_done' ? assignee ?? undefined : undefined
    if (assignee && !completed && sender !== assignee && recipient !== assignee && !onRun(from, scoped)) return []
    if (row.type === 'worker_done' && !completed && sender?.history) return []
    const history = completed?.history
    const session = history ? sessionUuid(history.endpoint) : completed?.session
    const fromWorker = (value: string) => value === (history?.terminal ?? completed?.terminal) ||
      (session != null && sessionUuid(value) === session)
    let accepted = false
    if (completed) {
      const detail = detailFor(completed, workerEvidence)
      const exact = detail !== null && row.run_id === run.id && (row.runId == null || row.runId === run.id) &&
        task && task === completed.task && completed.settled
      const taskRow = task ? taskRows.get(task) : null
      const messageId = idOrNull(row.id)
      const formal = Boolean(exact && messageId && !conflicts.has(sequence) && !conflictingMessages.has(messageId) &&
        (to === run.coordinator || to === `run:${run.id}` ||
          (recipient?.task && recipient.task === taskRow?.parent_id && to === `dispatch:${recipient.dispatch}`)) &&
        (payload.delivery_contract == null || payload.delivery_contract === 'current_delivery') &&
        messageOwners.get(messageId) === taskRow &&
        acceptedReport(run, completed, row, taskRow, at, from, payload.outcome, detail ?? undefined))
      if (completed.transferred || history) {
        if (!history || !formal || !fromWorker(from) || (sender && sender.dispatch !== history.owner)) return []
        sender = completed
      } else if (!sender && formal && detail?.reportOwner && detail.startedAt != null && detail.completedAt != null &&
          fromWorker(from)) {
        sender = completed
      }
      if ((task && task !== completed.task) || (sender && sender !== completed)) return []
      accepted = Boolean(formal && sender === completed &&
        (history || !completed.owner || completed.owner === dispatch) &&
        (fromWorker(from) || completed.handles.includes(from)))
      if (exact && sender === completed && (!completed.owner || completed.owner === dispatch) &&
          (fromWorker(from) || from === `dispatch:${dispatch}`)) {
        const settings = completionEvidence(payload.workerSettings,
          detail?.settings.runtime?.engine ?? detail?.settings.configured?.engine ?? completed.modelEvidence.observed?.engine ?? null)
        // Rows are newest first. A later record can supersede only the sources it actually contains.
        models.set(completed, mergeModelEvidence(settings, models.get(completed) ?? {}))
        if (!reportedModels.has(completed) && accepted) {
          reportedModels.set(completed, completionEvidence(payload.workerSettings,
            detail?.settings.runtime?.engine ?? detail?.settings.configured?.engine ?? null))
        }
      }
    }
    if (!watch && !sender && ((!recipient && !scoped) || !onRun(from, scoped))) return []
    seen.add(sequence)
    const type = publicLabel(row.type, 'message')
    const id = key(`mail:${run.id}:${sequence}`)
    const fromReply = /^reply$/i.test(type) ? recipient?.task : undefined
    const relatedTask = task ?? assignee?.task ?? (watch ? null : fromReply ?? sender?.task ?? recipient?.task)
    const thread = key(`thread:${run.id}:${idOrNull(row.thread_id) ?? relatedTask ?? sequence}`)
    const taskId = relatedTask && taskIds.has(relatedTask) ? taskKey(key, run.id, relatedTask) : null
    const dispatchId = dispatch ? key(`dispatch:${run.id}:${dispatch}`) : null
    const endpoints = [sender ? rosterKey(key, sender) : sessionUuid(from) ?? from,
      recipient ? rosterKey(key, recipient) : sessionUuid(to) ?? to] as const
    const postRole = (value: string) => {
      if (watch && value === from) return '@watch-pr'
      return completed && sender === completed && fromWorker(value) ? handle(effectiveRole(sender, trees)) : role(value)
    }
    const subject = redactText(row.subject, 144, postRole)
    const body = redactText(row.body, 384, postRole)
    const detail = body.text ? row.body : row.subject
    const atLatest = latestInboxTime(row, at)
    const slices = watch ? pullRequests?.slices.filter((slice) => !slice.main && slice.pr === watch.number) : null
    const recheck: InboxPostSource['recheck'] = (rows) => {
      // A sequence is run-local. Keep the envelope and ownership of the row offered by the frame.
      const checked = inboxPosts(run, rows, taskIds, trees, key, pullRequests, workerEvidence).posts.find((post) => post.id === id)
      return checked?.at === at && checked.type === type && checked.thread === thread &&
        checked.taskId === taskId && checked.dispatchId === dispatchId &&
        checked.endpoints?.[0] === endpoints[0] && checked.endpoints[1] === endpoints[1] &&
        checked.row?.id === row.id && checked.row?.from_handle === from && checked.row?.to_handle === to
        ? checked.source : undefined
    }
    return [{
      id, sequence, at, ...(atLatest > at && { atLatest }), type, subject: subject.text || type, body: body.text,
      from: postRole(from), to: role(to), member: sender ? rosterKey(key, sender) : null,
      recipient: recipient ? rosterKey(key, recipient) : null, taskId, dispatchId, endpoints,
      outcome: publicLabel(payload.outcome, '') || null,
      kind: 'inbox', truncated: subject.truncated || body.truncated, reasonCode: null,
      round: null, sliceKey: slices?.length === 1 ? slices[0].key : null, head: null, tamperKind: null, unlock: null,
      source: typeof detail === 'string' ? { runId: run.id, sequence, body: detail, role: postRole, rows, recheck } : undefined,
      thread, row, ...(watch && { watch }), ...(conflicts.has(sequence) && { conflicting: true }), ...(accepted && { acceptedReport: true })
    }]
  })
  return { posts, models, reportedModels }
}

function bindCiHandoffs(
  posts: Post[], records: DeliveryRecord[], inputs: DeliveryInput[], trees: Map<string, WorktreeView>, key: Key, pullRequests?: PullRequests
) {
  const tasks = new Map(inputs.map((input) => [input.task.id, input]))
  const current = new Map(records.filter((record) => record.kind === 'implementation' && record.currentAttemptId)
    .map((record) => [record.taskId, record]))
  const prOwner = new Map<string, DeliveryRecord | null>()
  const live = new Map<string, Slice>()
  for (const record of current.values()) {
    const input = tasks.get(record.taskId)!
    const slice = input.task.detail?.sliceKey && input.member && trees.get(input.member.workspace)?.delivery?.slice
    if (slice) live.set(record.taskId, slice)
    const number = record.pr
    if (number === null) continue
    const id = record.runId + ':' + number
    prOwner.set(id, prOwner.has(id) ? null : record)
  }
  const deliverySlices = new Set([...live.values()].map(({ key }) => key))
  const latest = new Set<string>()
  for (const post of posts) {
    if (post.kind !== 'inbox' || !/^handoff$/i.test(post.type)) continue
    const raw = [post.row?.subject, post.row?.body].filter((text): text is string => typeof text === 'string')
    const markers = raw.map((text) => /^\s*\[(ci-blocked|ready|ready-no-ci)\]\s*(.*)/i.exec(text)).filter((m) => m !== null)
    if (!markers.length) continue
    post.ciState = 'unconfirmed'
    const watch = post.watch
    const hintedSlice = post.sliceKey
    const deliverySlice = hintedSlice !== null && deliverySlices.has(hintedSlice)
    const armed = !!watch && hintedSlice !== null && pullRequests?.blocked?.get(post.id) === hintedSlice
    const explicit = post.taskId && current.get(post.taskId)
    const watched = watch && post.source && prOwner.get(key(post.source.runId) + ':' + watch.number)
    const record = explicit || (!post.taskId && watched)
    if (post.conflicting) continue
    if (!record && !post.taskId && armed && watched === undefined && !deliverySlice) post.ciState = 'blocked'
    if (watch && (record || watched !== undefined || deliverySlice)) post.sliceKey = null
    if (!record || (watch && record !== watched)) continue
    const attempt = currentAttempt(record)
    const slice = live.get(record.taskId)
    const ci = slice && isLinkedToDeliveryPr(record, slice) ? slice.ci : undefined
    if (!attempt || (post.atLatest ?? post.at) < (attempt.startedAt ?? Infinity) ||
        (post.dispatchId ? post.dispatchId !== attempt.dispatchId : !watch && post.member !== attempt.member)) continue
    const beforeFirstCommit = !record.currentHead && !attempt.ended && post.dispatchId === attempt.dispatchId
    if (!watch && markers.some((marker) => watchPrMarker(marker[0]) ||
        (!beforeFirstCommit && [...marker[2]!.matchAll(/\bPR\s*#(\d+)/gi)].some((match) => Number(match[1]) !== record.pr)))) continue
    if (watch && ci?.armedAt && post.at < Math.floor(ci.armedAt / 1000) * 1000) continue
    const heads = handoffHeads({ subject: post.row?.subject, body: post.row?.body })
    if (!heads.length && !(armed && slice?.key === hintedSlice && ci) && (!explicit || !reportedVersionApplies(record))) continue
    if (!record.currentHead && (heads.length || attempt.ended || !post.dispatchId)) continue
    if (heads.some((head) => !sameVersion(head, record.currentHead))) {
      post.ciState = 'historical'
      continue
    }
    post.taskId = record.taskId
    post.deliveryId = record.id
    post.sliceKey = slice?.key ?? null
    post.head = record.currentHead?.slice(0, 8) ?? null
    const status = markers.some((m) => m[1].toLowerCase() === 'ci-blocked') ? 'blocked' : 'ready'
    const ready = ci?.status === 'ready' && ci.at != null && ci.at > (post.atLatest ?? post.at)
    post.ciState = latest.has(record.id) || ready ? 'historical' : status
    latest.add(record.id)
  }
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
    const { status: type, verdict: outcome, reasonCode, round, head, attribution, processViolation, rejectionReason } = details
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
      outcome, kind: circuit ? 'unlock' : 'review', round, head, reasonCode, tamperKind, unlock, attribution, ...(processViolation && { processViolation }), ...(rejectionReason && { rejectionReason }),
      ...(!circuit && id && { reviewId: id }),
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

type TaskCandidate = AttemptTask & {
  input: Record<string, unknown>
  detail: { attemptMember: string | null; runId: string }
  previous: MemberObservation[]
  recycled: boolean
  current?: MemberObservation
  archived: boolean
  handedOff: boolean
  gate?: string
  delivery?: WorktreeView['delivery']
}

function ownedTasks(run: RunObservation, trees: ReadonlyMap<string, WorktreeView>) {
  const groups = new Map<string, Record<string, unknown>[]>()
  for (const task of run.tasks) {
    const id = idOrNull(task.id)
    if (!id || (task.run_id != null && task.run_id !== run.id)) continue
    const rows = groups.get(id) ?? []
    rows.push(task)
    groups.set(id, rows)
  }
  const current = new Map(run.members.filter((member) => member.task && !member.settled &&
    (!member.owner || member.owner === member.dispatch)).map((member) => [member.dispatch, member.task]))
  const rank = (task: Record<string, unknown>) => current.get(idOrNull(task.dispatch_id) ?? '') === task.id ? 2 :
    taskOutcome({ state: String(task.status ?? ''), completedAt: timestamp(task.completed_at) }) === 'active' ? 1 : 0
  const owned = new Map<string, Record<string, unknown>>()
  for (const [id, rows] of groups) {
    if (rows.length === 1) {
      owned.set(id, rows[0])
      continue
    }
    if (new Set(rows.flatMap(taskWorkspaceIds)).size > 1) continue
    const linked = rows.filter((row) => run.members.some((member) => {
      const delivery = trees.get(member.workspace)?.delivery?.dispatch
      return member.task === id && member.dispatch === row.dispatch_id &&
        delivery?.run === run.id && delivery.task === id && delivery.dispatch === member.dispatch
    }))
    if (linked.length === 1) {
      owned.set(id, linked[0]!)
      continue
    }
    if (linked.length > 1) continue
    const [first, second] = rows.sort((a, b) => rank(b) - rank(a))
    if (rank(first) > rank(second)) owned.set(id, first)
  }
  return owned
}

function taskCandidates(run: RunObservation, byId: ReadonlyMap<string, Record<string, unknown>>, trees: Map<string, WorktreeView>,
  roster: Map<string, RosterMember>, dispatchCounts: ReadonlyMap<string, number>, completeInventory: boolean,
  selected: boolean, key: Key, byDispatch: ReadonlyMap<string, MemberObservation>,
  transferredFrom: ReadonlyMap<MemberObservation, readonly MemberObservation[]>): TaskCandidate[] {
  const membersByTask = new Map<string, MemberObservation[]>()
  for (const member of run.members) {
    if (!member.task) continue
    const members = membersByTask.get(member.task) ?? []
    members.push(member)
    membersByTask.set(member.task, members)
  }
  const gates = new Map(run.waitingGate1.map(({ task, question }) => [task, question]))
  return [...byId].map(([task, input]) => {
    const assigned = membersByTask.get(task) ?? []
    const attempt = idOrNull(input.dispatch_id)
    const active = assigned.filter((member) => !member.settled)
    const matching = attempt ? assigned.find((member) => member.dispatch === attempt)
      : assigned.length === 1 ? assigned[0] : active.length === 1 ? active[0] : undefined
    const current = matching && (!matching.owner || matching.owner === matching.dispatch || matching.transferred) &&
      dispatchCounts.get(matching.dispatch) === 1 &&
      !run.foreignHandles.has(`dispatch:${matching.dispatch}`) &&
      taskWorkspaceIds(input).every((workspace) => workspace === matching.workspace) ? matching : undefined
    const memberKey = current ? rosterKey(key, current) : null
    const tree = current && trees.get(current.workspace)
    const delivery = tree ? tree.delivery : undefined
    const bound = delivery && current && (!selected || tree?.runScope === 'current') &&
      delivery.dispatch.run === run.id && delivery.dispatch.task === task && delivery.dispatch.dispatch === current.dispatch
    const archived = memberKey ? roster.get(memberKey)?.retired === true
      : completeInventory && ![...taskWorkspaceIds(input), ...assigned.map(({ workspace }) => workspace)]
        .some((workspace) => typeof workspace === 'string' && trees.has(workspace))
    const chain = delivery ? [...(delivery.history ?? []), delivery.dispatch] : []
    const chainIndex = current ? chain.findIndex((item) =>
      item.run === run.id && item.task === task && item.dispatch === current.dispatch) : -1
    const history = chainIndex > 0 ? chain.slice(0, chainIndex) : []
    const predecessors = history.flatMap((past) => {
      if (!past.dispatch) return []
      const old = byDispatch.get(past.dispatch)
      return old && past.run === old.run && past.task === old.task ? [old] : []
    })
    const previous = current ? [...new Set([...transferredFrom.get(current) ?? [], ...predecessors])]
      .filter((old) => old !== current && old.task && old.settled &&
        old.workspace === current.workspace && dispatchCounts.get(old.dispatch) === 1) : []
    const handedOff = !!(current?.settled && (current.history?.next || (chainIndex >= 0 && chainIndex < chain.length - 1)))
    return {
      id: taskKey(key, run.id, task), input, current, archived, handedOff, previous,
      recycled: !!(current && completeInventory && !tree), gate: gates.get(task),
      delivery: bound ? delivery : undefined,
      state: publicLabel(input.status, 'unknown'), at: timestamp(input.created_at), completedAt: timestamp(input.completed_at),
      members: assigned.map((member) => rosterKey(key, member)),
      dependsOn: deps(input.deps).filter((dep) => dep !== task && byId.has(dep)).map((dep) => taskKey(key, run.id, dep)),
      priorTaskIds: [...new Set(previous.map((old) => taskKey(key, old.run, old.task!)))].filter((id) => id !== taskKey(key, run.id, task)),
      detail: { attemptMember: memberKey, runId: key(run.id) }
    }
  })
}

function sameAttempt(post: Post, task: TaskCandidate, key: Key) {
  if (task.at !== null && latestInboxTime(post.row, post.at) < task.at) return false
  if (!task.current) return task.members.length === 0 && task.input.dispatch_id == null && post.dispatchId === null
  const { run, dispatch } = task.current
  if (post.dispatchId) return post.dispatchId === key(`dispatch:${run}:${dispatch}`)
  const old = task.members.filter((member) => member !== task.detail.attemptMember)
  return !old.some((member) => member === post.member || member === post.recipient) &&
    (task.members.length === 1 || post.member === task.detail.attemptMember || post.recipient === task.detail.attemptMember)
}

function taskAttempt(task: TaskCandidate, current: MemberObservation, launch: WorkerDetail | null | undefined,
  posts: readonly Post[], key: Key, evidence: WorkerEvidence | undefined, runs: readonly RunObservation[]): TaskAttempt {
  const { delivery } = task
  const dispatchId = key(`dispatch:${current.run}:${current.dispatch}`)
  const worktreeKey = key(current.workspace)
  const dispatched = posts.find((post) => post.dispatchId === dispatchId &&
    /^(?:dispatch|assignment|worker_start(?:ed)?)$/i.test(post.type))
  const startedAt = launch?.startedAt ?? current.dispatchedAt ?? dispatched?.at ?? null
  const events: TaskDeliveryEvent[] = startedAt === null ? [] : [{ kind: 'dispatch', at: startedAt }]
  if (startedAt !== null && delivery?.exclusiveAttempt) {
    const endedAt = launch?.completedAt ?? task.completedAt ?? Infinity
    for (const event of delivery.timeline ?? []) {
      const { kind, at, head, round } = event
      if (event.slice === worktreeKey && at !== null && at > startedAt && at <= endedAt) {
        events.push({ kind, at, head, round })
      }
    }
    const { slice } = delivery
    for (const check of slice.verifyChecks) {
      if (check.status === 'RUNNING' && check.head === slice.head && check.startedAt != null &&
          check.startedAt > startedAt && check.startedAt <= endedAt) {
        events.push({ kind: 'verify-start', at: check.startedAt, head: check.head })
      }
    }
    const mergeAt = slice.ci?.at
    if (slice.ci?.merged && mergeAt != null && mergeAt > startedAt &&
        !delivery.timeline?.some((event) => event.kind === 'commit' && event.at !== null && event.at > mergeAt)) {
      events.push({ kind: 'merged', at: mergeAt, head: slice.head })
    }
  }
  for (const post of posts) {
    if (post.type === 'worker_done' && post.member === task.detail.attemptMember && post.dispatchId === dispatchId &&
        (post.outcome === 'succeeded' || post.outcome === 'failed')) {
      events.push({ kind: 'report', at: post.at, outcome: post.outcome })
    }
  }
  const previous = task.previous.map((old): TaskAttempt['previous'][number] => {
    const dispatch = detailFor(old, evidence)
    const row = runs.find(({ id }) => id === old.run)?.tasks.find((row) =>
      row.id === old.task && taskWorkspaceIds(row).every((workspace) => workspace === old.workspace) &&
      (row.dispatch_id === old.dispatch || (old.task !== current.task && row.dispatch_id == null)))
    const result = row ? taskOutcome({ state: String(row.status), completedAt: null }) : 'active'
    return {
      taskId: taskKey(key, old.run, old.task!),
      dispatchId: key(`dispatch:${old.run}:${old.dispatch}`),
      completedAt: dispatch?.completedAt ?? timestamp(row?.completed_at),
      outcome: old.outcome ?? (result === 'passed' ? 'succeeded' : result === 'failed' ? 'failed' : 'unknown')
    }
  })
  return { dispatchId, worktreeKey, previous,
    events: events.sort((a, b) => b.at - a.at).slice(0, 24),
    ...(startedAt !== null && { dispatchedAt: startedAt }),
    ...(task.recycled && { worktreeRecycled: true })
  }
}

function priorAttempts(tasks: TaskCandidate[], roster: Map<string, RosterMember>, slices?: PullRequests['slices']) {
  const prior = new Set(tasks.filter(({ handedOff }) => handedOff).map(({ id }) => id))
  const sliceByKey = new Map(slices?.map((slice) => [slice.key, slice]))
  const groups = new Map<string, TaskCandidate[]>()
  for (const task of tasks) {
    const slice = resolveTaskChildSliceKey(task, roster, sliceByKey)
    if (!slice) continue
    const group = groups.get(slice) ?? []
    group.push(task)
    groups.set(slice, group)
  }
  const relevant = [...groups.values()].filter((group) => group.length > 1 &&
    group.some((task) => taskStateKind(task) === 'blocked'))
  if (!relevant.length) return prior

  const byId = new Map(tasks.map((task) => [task.id, task]))
  const dependents = new Map<string, string[]>()
  for (const task of tasks) for (const dep of task.dependsOn) {
    const list = dependents.get(dep) ?? []
    list.push(task.id)
    dependents.set(dep, list)
  }
  for (const group of relevant) {
    if (group.length > MAX_TASKS) {
      if (!group.some((task) => task.dependsOn.length || dependents.has(task.id))) {
        for (const task of sequentialPriorTasks(group)) prior.add(task.id)
      }
      continue
    }
    const ids = new Set(group.map(({ id }) => id))
    const reachable = new Set(ids)
    // Dependencies on other worktrees can prove that two attempts are separate.
    for (const id of reachable) {
      for (const neighbors of [byId.get(id)?.dependsOn ?? [], dependents.get(id) ?? []]) {
        for (const neighbor of neighbors) {
          reachable.add(neighbor)
          if (reachable.size > MAX_TASKS) break
        }
        if (reachable.size > MAX_TASKS) break
      }
      if (reachable.size > MAX_TASKS) break
    }
    if (reachable.size > MAX_TASKS) continue
    const nearby = [...reachable].map((id) => byId.get(id)!)
    const nearbyRoster = nearby.flatMap(({ detail }) => roster.get(detail.attemptMember ?? '') ?? [])
    const inferred = partitionTaskAttemptChains(nearby, nearbyRoster, slices).priorTaskIds
    for (const id of inferred) if (ids.has(id)) prior.add(id)
  }
  return prior
}

function pendingQuestions(posts: Post[], tasks: ReadonlyMap<string, TaskCandidate>, prior: ReadonlySet<string>,
  roster: Map<string, RosterMember>, retired: boolean, key: Key) {
  const open: Post[] = []
  for (const post of [...posts].reverse()) {
    if (/^(question|ask|escalation)$/i.test(post.type)) {
      post.questionState = 'historical'
      const task = post.taskId ? tasks.get(post.taskId) : undefined
      const stillRelevant = task && !task.archived && !prior.has(task.id) && taskOutcome(task) !== 'passed' &&
        taskStateKind(task) !== 'cancelled' && sameAttempt(post, task, key)
      if (!retired && (task ? stillRelevant : post.member && !roster.get(post.member)?.retired &&
          roster.get(post.member)?.state !== 'done')) open.push(post)
      continue
    }
    const compatible = (question: Post) => !(post.taskId && question.taskId && post.taskId !== question.taskId) &&
      !(post.dispatchId && question.dispatchId && post.dispatchId !== question.dispatchId)
    if (/^reply$/i.test(post.type)) {
      const addressed = (question: Post) => compatible(question) && post.endpoints?.[1] === question.endpoints?.[0]
      const thread = idOrNull(post.row?.thread_id)
      const exact = thread ? open.findLastIndex((question) => addressed(question) && idOrNull(question.row?.thread_id) === thread) : -1
      const match = exact >= 0 ? exact : open.findLastIndex((question) => addressed(question) &&
        (!thread || !idOrNull(question.row?.thread_id)) &&
        (post.endpoints?.[0] === question.endpoints?.[1] || (post.from === '@main' && question.to === '@main')))
      if (match >= 0) {
        open[match].questionState = 'answered'
        open.splice(match, 1)
      }
      continue
    }
    const finished = /^worker_done$/i.test(post.type) && post.outcome?.toLowerCase() === 'succeeded'
    const handoff = /^handoff$/i.test(post.type) && !/^\s*\[ci-blocked\]/i.test(post.subject) &&
      !/^\s*\[ci-blocked\]/i.test(post.body)
    if (!post.member || (!finished && !handoff)) continue
    for (let i = open.length - 1; i >= 0; i--) {
      const question = open[i]
      if (post.member === question.member && compatible(question) && (finished || /^escalation$/i.test(question.type))) {
        open.splice(i, 1)
      }
    }
  }
  for (const post of open) post.questionState = 'open'
}

function deliveryPriority(slice: Slice | undefined): number {
  if (!slice || slice.explore || slice.ci?.status === 'closed') return 0
  if (slice.circuitOpen) return 4
  if (slice.crossReview === 'fail' || slice.crossReview === 'invalid' ||
      slice.verify === 'fail' || slice.verify === 'invalid' || slice.mergeRestriction ||
      slice.ci?.status === 'unconfirmed' || slice.ci?.status === 'restricted') return 3
  if (slice.ci?.status === 'ready' || slice.verify === 'stale' || slice.crossReview === 'stale' ||
      slice.reviewRestartRequired || slice.deliveryGaps.length) return 2
  return slice.verify === 'pending' || slice.crossReview === 'pending' || slice.ci?.status === 'waiting' ? 1 : 0
}

function taskPriority(task: TaskCandidate, prior: ReadonlySet<string>, awaitingReply: ReadonlySet<string | null>): number {
  if (task.archived || task.handedOff) return -1
  const delivery = deliveryPriority(task.delivery?.slice)
  if (delivery >= 2) return delivery
  if (awaitingReply.has(task.id)) return 3
  const kind = taskStateKind(task)
  if (prior.has(task.id)) return -1
  if (kind === 'cancelled') return 0
  if (task.gate || kind === 'blocked') return 2
  if (taskOutcome(task) !== 'active') return delivery
  return kind !== 'unknown' || (task.current && !task.current.settled) ||
    /^(dispatched|circuit_unlock|circuit_ack)$/i.test(task.state) ? 1 : 0
}

export function swarmView(
  orchestration: Orchestration, selected: string | null, trees: Map<string, WorktreeView>, metrics: Metrics,
  inbox: ReadonlyMap<string, InboxRead | Record<string, unknown>[] | null>, key: Key, completeInventory: boolean,
  detailSources?: Map<string, InboxPostSource>, pullRequests?: PullRequests,
  workerEvidence?: WorkerEvidence, reviewAuthors?: Map<string, RouteAuthor>, deliverySources?: DeliverySources
): SwarmView {
  const view = emptySwarm()
  const runs = orchestration.runs
  view.runCount = orchestration.runCount
  if (orchestration.gateScope) {
    view.runCoverage = {
      identified: view.runCount, identifiedComplete: orchestration.membersKnown === true,
      recent: orchestration.recentRuns ?? runs.length, gatesChecked: orchestration.gateScope.checked.size,
      gatesComplete: orchestration.gateScope.complete
    }
  }
  view.runs = runs.map((run, index) => ({
    id: key(run.id), label: redact(run.goal, 100) || `运行 ${runs.length - index}`, at: run.at,
    ...(run.coordinator && { coordinatorKnown: true as const }),
    retired: completeInventory && !run.members.some((member) => trees.has(member.workspace)) &&
      ![...run.taskWorkspaces].some((workspace) => trees.has(workspace))
  }))
  const selectedRun = runs.find((run) => run.id === selected)
  view.selectedRun = selectedRun ? key(selectedRun.id) : null
  view.goal = redact(selectedRun?.goal, 512) || null
  const totalRuns = selectedRun ? 1 : view.runCount
  const visible = selectedRun ? [selectedRun] : runs
  const loadedRuns = visible.filter(({ id }) => !!inbox.get(id)).length
  const failedRuns = visible.filter(({ id }) => inbox.get(id) === null).length
  const limitedRuns = visible.filter(({ id }) => {
    const source = inbox.get(id)
    return Array.isArray(source) ? source.length === INBOX_LIMIT : source?.limited
  }).length
  const inboxTotalKnown = !!selectedRun || orchestration.membersKnown !== false
  view.inboxScope = { loadedRuns, totalRuns, truncated: loadedRuns < totalRuns || !inboxTotalKnown || limitedRuns > 0,
    ...(!inboxTotalKnown && { totalKnown: false as const }),
    ...(failedRuns && { failedRuns }), ...(limitedRuns && { limitedRuns }) }
  const members = visible.flatMap((run) => run.members)
  const dispatchCounts = new Map<string, number>()
  const byDispatch = new Map<string, MemberObservation>()
  const transferredFrom = new Map<MemberObservation, MemberObservation[]>()
  for (const member of orchestration.members) {
    dispatchCounts.set(member.dispatch, (dispatchCounts.get(member.dispatch) ?? 0) + 1)
    byDispatch.set(member.dispatch, member)
    if (!member.history?.next) continue
    const previous = transferredFrom.get(member.history.next) ?? []
    previous.push(member)
    transferredFrom.set(member.history.next, previous)
  }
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
      ...(member.activityUnverified && { activityUnverified: true as const }),
      ...(member.observedAt !== undefined && { observedAt: member.observedAt }), ...(member.offline && { offline: true as const }),
      retired: historical || (completeInventory && !tree), jump: historical ? null : tree?.jump ?? null
    })
  }

  const posts: Post[] = []
  const projectPosts: Post[] = []
  const candidates: {
    run: RunObservation; task: TaskCandidate; rank: number; history: NonNullable<SwarmTask['detail']>['history']
  }[] = []
  const postsByTask = new Map<string, Post[]>()
  const rolesByRun = new Map<RunObservation, (value: string) => string>()
  const reportedByMember = new Map<MemberObservation, ModelEvidence>()
  const visibleRuns = new Set(visible)
  const projections = runs.filter((run) => visibleRuns.has(run) || inbox.has(run.id)).map((run) => {
    const owned = ownedTasks(run, trees)
    const tasks = taskCandidates(run, owned, trees, roster, dispatchCounts, completeInventory, selectedRun === run, key, byDispatch, transferredFrom)
    return { run, owned, tasks }
  })
  const prior = priorAttempts(projections.filter(({ run }) => visibleRuns.has(run)).flatMap(({ tasks }) => tasks),
    roster, pullRequests?.slices)
  for (const { run, owned, tasks } of projections) {
    const byId = new Map(tasks.map((task) => [task.id, task]))
    const retired = completeInventory && !run.members.some((member) => trees.has(member.workspace)) && tasks.every((task) => task.archived)
    const source = inbox.get(run.id)
    const { posts: runPosts, models, reportedModels } = inboxPosts(run, Array.isArray(source) ? source : source?.rows ?? [], new Set(owned.keys()),
      trees, key, pullRequests, workerEvidence)
    const shown = visibleRuns.has(run)
    if (shown) pendingQuestions(runPosts, byId, prior, roster, retired, key)
    const actors = actorsFor(run)
    rolesByRun.set(run, (value) => {
      const actor = actors.get(value)
      return handle(actor ? effectiveRole(actor, trees) : 'member')
    })
    for (const post of runPosts) {
      if (!post.taskId) continue
      const related = postsByTask.get(post.taskId) ?? []
      related.push(post)
      postsByTask.set(post.taskId, related)
    }
    projectPosts.push(...runPosts)
    if (shown) posts.push(...runPosts)
    const awaitingReply = new Set(runPosts.filter((post) => post.questionState === 'open').map((post) => post.taskId))
    for (const task of tasks) {
      const rank = taskPriority(task, prior, awaitingReply)
      const history = rank < 0 ? task.archived ? 'archived' : 'superseded' :
        taskStateKind(task) === 'blocked' ? 'unlinked' : undefined
      candidates.push({ run, task, rank, history })
    }
    for (const [member, evidence] of models) {
      const entry = roster.get(rosterKey(key, member))
      if (entry) Object.assign(entry, memberModel(mergeModelEvidence(entry.modelEvidence ?? {}, evidence)))
    }
    for (const [member, evidence] of reportedModels) reportedByMember.set(member, evidence)
  }

  const readFailures = visible.filter((run) => run.tasksKnown === false).length
  const taskTotalKnown = readFailures === 0 && (selectedRun || (orchestration.membersKnown !== false && runs.length === totalRuns))
  const ordered = candidates.filter(({ run }) => visibleRuns.has(run)).sort((a, b) => b.rank - a.rank)
  view.taskScope = { limit: MAX_TASKS, total: taskTotalKnown ? ordered.length : null, readFailures }
  const retained = new Set(ordered.slice(0, MAX_TASKS))
  const candidatesById = new Map(candidates.map((candidate) => [candidate.task.id, candidate]))
  const priorities = new Map(candidates.map(({ task, rank }) => [task.id, rank]))
  const observationsByTask = new Map<string, MemberObservation[]>()
  for (const { run } of projections) for (const member of run.members) {
    if (!member.task) continue
    const id = taskKey(key, member.run, member.task)
    const assigned = observationsByTask.get(id) ?? []
    assigned.push(member)
    observationsByTask.set(id, assigned)
  }
  const deliveryInputs: DeliveryInput[] = []
  for (const { run, task, history } of candidates) {
    const { input, current, delivery, id, state, at, completedAt, members } = task
    const role = rolesByRun.get(run)
    const { attemptMember } = task.detail
    const member = attemptMember ? roster.get(attemptMember) : undefined
    const scoped = postsByTask.get(id) ?? []
    const related = scoped.filter((post) => sameAttempt(post, task, key))
    const complete = taskOutcome(task) !== 'active'
    const message = related.find((post) => complete ? post.type === 'worker_done' :
      !/^(?:dispatch|worker_start(?:ed)?|worker_done|assignment)$/i.test(post.type))
    const report = complete ? related.find((post) =>
      post.type === 'worker_done' && post.dispatchId && post.member === attemptMember && (post.outcome === 'succeeded' || post.outcome === 'failed')) : undefined
    const action = taskAction(input.spec) || taskAction(input.summary)
    const title = taskAction(taskTitle(input)) || firstSentence(action)
    const summary = firstSentence(message?.body) || (complete ? taskResultSummary(input.result) : '') ||
      firstSentence(message?.subject) || action || title
    const tier = delivery?.slice.tier
    const launch = current ? detailFor(current, workerEvidence) : undefined
    const reported = current ? reportedByMember.get(current) : undefined
    const attempt = current ? taskAttempt(task, current, launch, related, key, workerEvidence, orchestration.runs) : undefined
    const author = reviewAuthors && tier && delivery.reviewUnstarted && current &&
      member?.role === 'implementer' && !member.retired && !current.transferred &&
      (!current.owner || current.owner === current.dispatch) && launch !== null && (launch || reported) &&
      (current.endpoint || current.owner === current.dispatch || launch?.settings.runtime || reported) &&
      taskOutcome(task) !== 'failed' &&
      !orchestration.members.some((other) => other.workspace === current.workspace && effectiveRole(other, trees) === 'reviewer')
      ? actualAuthor(tier, launch?.settings, reported, current.modelEvidence.observed) : null
    if (author) reviewAuthors?.set(id, author)
    const parent = idOrNull(input.parent_id)
    const projected: SwarmTask = {
      id, title: redact(title, 144, role) || '任务', summary: redact(summary, 256, role), state,
      members: attemptMember ? [attemptMember, ...members.filter((id) => id !== attemptMember)].slice(0, 4) : members.slice(0, 4),
      dependsOn: task.dependsOn, priorTaskIds: task.priorTaskIds, at, completedAt,
      ...(parent && { parentId: taskKey(key, run.id, parent) }),
      detail: {
        sliceKey: delivery?.slice.key ?? null, attemptMember, runId: task.detail.runId,
        ...(attempt && { attempt }), goal: redact(action || title, 384, role),
        report: report?.body || null, gateQuestion: redact(task.gate, 384, role) || null,
        canPreviewReview: Boolean(author), recentPosts: current ? related.slice(0, 3).map((post) => post.id) : [],
        ...(history && { history })
      }
    }
    const assigned = observationsByTask.get(id) ?? []
    const valid = assigned.filter((member) => dispatchCounts.get(member.dispatch) === 1 &&
      !run.foreignHandles.has(`dispatch:${member.dispatch}`) &&
      taskWorkspaceIds(input).every((workspace) => workspace === member.workspace))
    const disk = current ? trees.get(current.workspace) : undefined
    const reports = new Map<string, { post: BoardPost; body: unknown }>()
    const byDispatch = new Map(valid.map((member) => [key(`dispatch:${member.run}:${member.dispatch}`), member.dispatch]))
    for (const post of scoped) {
      const dispatch = post.dispatchId && byDispatch.get(post.dispatchId)
      if (dispatch && post.acceptedReport && !reports.has(dispatch)) reports.set(dispatch, { post, body: post.row?.body })
    }
    const reportedBody = current ? reports.get(current.dispatch)?.body : null
    const readOnlyExercise = /只读.{0,8}演练\s*$/.test(title) && typeof reportedBody === 'string' &&
      /^\s*仅作(?:纸面推演|只读演练)/.test(reportedBody.slice(0, 256))
    const freshWatch = delivery?.exclusiveAttempt && attempt?.dispatchedAt != null &&
      (delivery.slice.ci?.armedAt ?? 0) >= attempt.dispatchedAt
    deliveryInputs.push({ run, row: input, task: projected, member: current, members: valid,
      root: current ? workspacePath(current.workspace) : null, currentHead: delivery?.head ?? delivery?.slice.head ?? null,
      creatorDispatch: launch?.creatorDispatch,
      linkedPr: freshWatch || (!complete && delivery?.exclusiveAttempt !== false && !task.previous.length && !delivery?.history?.length)
        ? delivery?.slice.pr : null,
      circuitMetrics: disk?.delivery?.circuitMetrics,
      rescueHistory: delivery?.dispatch.rescue ? delivery.history : undefined,
      ambiguousAssignment: !completeInventory || !orchestration.membersKnown || assigned.length !== 1 || !current ||
        (input.dispatch_id != null && input.dispatch_id !== current.dispatch) ||
        run.tasks.some((row) => row !== input && (row.id === input.id || row.dispatch_id === current.dispatch)),
      workerEvidence,
      identityDisputed: launch === null || (current === undefined && assigned.length > 0 && valid.length === 0),
      explore: readOnlyExercise || delivery?.slice.explore === true || (disk?.delivery?.dispatch.task === input.id && disk?.delivery?.slice.explore === true) ||
        (typeof input.spec === 'string' && /^\s*(?:\[Explore\]|kind\s*=\s*explore\b)/im.test(input.spec.slice(0, 8192))),
      reports })
    if (retained.has(candidatesById.get(id)!)) view.tasks.push(projected)
  }
  for (const { run, owned } of projections) {
    const disputed = new Set<string>()
    for (const input of run.tasks) {
      const task = idOrNull(input.id)
      if (!task || owned.has(task) || disputed.has(task)) continue
      disputed.add(task)
      const titled = run.tasks.filter((row) => row.id === task).map((row) => redact(taskTitle(row), 144)).filter(Boolean)
      const title = [...new Set(titled)].sort().slice(0, 2).join(' / ') || '任务归属冲突'
      deliveryInputs.push({ run, row: {}, task: {
        id: taskKey(key, run.id, task), title, summary: '同一任务有冲突记录', state: 'unknown',
        dependsOn: [], members: [], at: null, completedAt: null,
        detail: { sliceKey: null, attemptMember: null, runId: key(run.id), goal: title,
          report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
      }, members: [], root: null, explore: false, identityDisputed: true, currentHead: null, reports: new Map() })
    }
  }
  const allRecords = deriveDeliveryRecords(deliveryInputs, deliverySources, metrics, pullRequests?.repository ?? null, key)
  const inputsById = new Map(deliveryInputs.map((input) => [input.task.id, input]))
  const implementations = new Map<string, DeliveryInput[]>()
  const uncertainSlices = new Set<string>()
  for (const record of allRecords) {
    const input = inputsById.get(record.taskId)!
    if (record.unresolvedReview || !input.member) continue
    const peers = implementations.get(input.member.workspace) ?? []
    peers.push(input)
    implementations.set(input.member.workspace, peers)
  }
  for (const record of allRecords) {
    for (const attempt of record.attempts) {
      const previous = attempt.followUpOf && record.attempts.find(({ dispatchId }) => dispatchId === attempt.followUpOf)
      const task = inputsById.get(attempt.taskId)?.task
      if (!previous || !task?.detail?.attempt) continue
      task.priorTaskIds = [...new Set([...(task.priorTaskIds ?? []), previous.taskId])]
      if (!task.detail.attempt.previous.some(({ dispatchId }) => dispatchId === previous.dispatchId)) {
        const { taskId, dispatchId, completedAt, outcome } = previous
        task.detail.attempt.previous.push({ taskId, dispatchId, completedAt, outcome })
      }
    }
    const input = inputsById.get(record.taskId)!
    const prior = currentAttempt(record)?.followUpOf
      ? record.attempts.map(({ taskId }) => inputsById.get(taskId)!).find((part) => part.task.detail?.sliceKey)
      : undefined
    const original = prior ?? input
    const owner = candidatesById.get(original.task.id)?.task
    const binding = owner?.delivery
    const bound = binding?.slice
    if (!bound) continue
    const moved = original !== input
    const predecessors = moved ? [input, original] : [original]
    const peers = original.member ? implementations.get(original.member.workspace) ?? [] : []
    const reused = peers.some((other) => {
      const { member: successor } = other
      const started = other.task.at
      if (other === input || other.run !== input.run || !successor || started === null) return false
      const followUpOf = detailFor(successor, workerEvidence)?.followUpOf
      return predecessors.some(({ member, task }) => member?.settled &&
        task.completedAt !== null && started >= task.completedAt &&
        (followUpOf === member.dispatch || (member.terminal !== null && successor.terminal === member.terminal) ||
          (member.session !== null && successor.session === member.session)))
    })
    const head = binding.head ?? bound.head
    if (moved || reused) {
      original.task.detail!.sliceKey = null
      if (moved && !reused && sameVersion(head, record.reportedHead)) {
        input.task.detail!.sliceKey = bound.key
        Object.assign(record, atDeliveryHead(record, head))
      } else {
        Object.assign(record, atDeliveryHead(record, record.reportedHead ?? null))
        deliverySources?.slicePrs?.set(bound.key, { pr: null, prScoped: true })
        uncertainSlices.add(bound.key)
        continue
      }
    }
    deliverySources?.slicePrs?.set(bound.key, record)
    const attempt = input.task.detail?.attempt
    if (attempt && !isLinkedToDeliveryPr(record, bound)) {
      attempt.events = attempt.events.filter(({ kind }) => !prEvent(kind))
    }
  }
  bindCiHandoffs(projectPosts, allRecords, deliveryInputs, trees, key, pullRequests)
  if (deliverySources) deliverySources.project = {
    records: allRecords, tasks: deliveryInputs.map(({ task }) => task),
    blockers: projectPosts.filter(({ ciState }) => ciState === 'blocked'), uncertainSlices
  }
  const records = allRecords.filter(({ taskId }) => visibleRuns.has(inputsById.get(taskId)!.run))
  const covered = new Set<string>()
  const links = new Map<string, { deliveryId: string; reviewId?: string }>()
  const historicalTasks = new Set<string>()
  const reviewLinks = new Map<string, { deliveryId: string; reviewId: string; head: string; sliceKey: string; taskId: string }>()
  const deliveryReports = new Set<string>()
  const rankedRecords = [...records].sort((a, b) => (priorities.get(b.taskId) ?? 0) - (priorities.get(a.taskId) ?? 0) ||
    a.id.localeCompare(b.id))
  const retainedRecords = rankedRecords.filter((record) => {
    const ids = new Set([record.taskId, ...record.reviews.map((item) => item.taskId), ...record.attempts.map((item) => item.taskId)])
    if (covered.size + ids.size > DELIVERY_TASK_LIMIT) return false
    for (const id of ids) {
      covered.add(id)
      links.set(id, { deliveryId: record.id })
      if (id !== record.taskId) historicalTasks.add(id)
    }
    for (const review of record.reviews) {
      links.set(review.taskId, { deliveryId: record.id, reviewId: review.id })
      if (review.postId) deliveryReports.add(review.postId)
      if (review.attemptId === record.currentAttemptId && review.applicability !== 'historical' && review.status === 'pending') historicalTasks.delete(review.taskId)
      const workspace = candidatesById.get(review.taskId)?.task.current?.workspace
      if (workspace) reviewLinks.set(review.id, { deliveryId: record.id, reviewId: review.id, head: review.head,
        sliceKey: key(workspace), taskId: review.taskId })
    }
    if (record.attempts.some((attempt) => attempt.followUpOf)) {
      for (const { report } of record.attempts) {
        if (report.state === 'delivered') deliveryReports.add(report.postId)
      }
    }
    return true
  })
  view.deliveryCatalog = {
    extraTasks: deliveryInputs.filter(({ task }) => covered.has(task.id) && !retained.has(candidatesById.get(task.id)!)).map(({ task }) => task),
    records: retainedRecords,
    scope: { raw: visible.reduce((sum, run) => sum + (run.rawTaskCount ?? run.tasks.length), 0), known: Boolean(taskTotalKnown),
      limited: retainedRecords.length < records.length }
  }
  posts.push(...reviewPosts(paths, orchestration, selectedRun, metrics, trees, roster, key, completeInventory))
  for (const post of posts) {
    if (post.questionState === 'open' && post.taskId && historicalTasks.has(post.taskId)) post.questionState = 'historical'
  }
  const byTime = (a: Post, b: Post) => b.at - a.at || (b.sequence ?? 0) - (a.sequence ?? 0)
  const priority = (post: Post) => post.ciState === 'blocked' ? 2 : Number(post.questionState === 'open')
  const recent = posts.sort((a, b) => priority(b) - priority(a) || byTime(a, b))
    .filter((post, i) => i < MAX_POSTS || post.ciState === 'blocked' && i < DELIVERY_TASK_LIMIT || deliveryReports.has(post.id))
    .slice(0, DELIVERY_TASK_LIMIT).sort(byTime)
  if (posts.length > recent.length) view.inboxScope.postsLimited = true
  const postIds = new Set(recent.map(({ id }) => id))
  const threads = new Map<string, SwarmView['threads'][number]>()
  for (const { thread, source, endpoints: _endpoints, row: _row, acceptedReport: _accepted, watch: _watch, conflicting: _conflict, ...post } of recent) {
    Object.assign(post, post.taskId ? links.get(post.taskId) : undefined)
    const match = post.kind === 'review' && post.reviewId ? reviewLinks.get(post.reviewId) : undefined
    if (match && post.head && match.head.startsWith(post.head) && match.sliceKey === post.sliceKey) {
      post.deliveryId = match.deliveryId
      post.taskId = match.taskId
    }
    const grouped = threads.get(thread) ?? { id: thread, subject: post.subject, posts: [] }
    grouped.posts.push(post.id)
    threads.set(thread, grouped)
    view.board.push(post)
    if (source && post.truncated) detailSources?.set(post.id, source)
  }
  const important = new Set(recent.flatMap(({ member, recipient }) => [member, recipient]).filter(Boolean))
  const attempts = new Set(view.tasks.flatMap(({ detail }) => detail?.attemptMember ?? []))
  const deliveryMembers = new Set(retainedRecords.flatMap(({ attempts, reviews }) => reviews.length
    ? [...attempts, ...reviews].map(({ member }) => member) : []))
  const rosterRank = (member: RosterMember) => !member.retired && attempts.has(member.key) ? 4
    : deliveryMembers.has(member.key) ? 3 : attempts.has(member.key) ? 2 : Number(important.has(member.key))
  view.roster = [...roster.values()].sort((a, b) => rosterRank(b) - rosterRank(a)).slice(0, MAX_ROSTER)
  const memberIds = new Set(view.roster.map(({ key }) => key))
  const taskIds = new Set(view.tasks.map(({ id }) => id))
  for (const task of [...view.tasks, ...view.deliveryCatalog.extraTasks]) {
    task.members = task.members.filter((id) => memberIds.has(id))
    if (task.detail?.attemptMember && !memberIds.has(task.detail.attemptMember)) {
      task.detail.attemptMember = null
      task.detail.canPreviewReview = false
      reviewAuthors?.delete(task.id)
    }
    const dependencyIds = taskIds.has(task.id) ? taskIds : covered
    task.dependsOn = task.dependsOn.filter((id) => dependencyIds.has(id)).slice(0, 6)
    if (task.detail) task.detail.recentPosts = task.detail.recentPosts.filter((id) => postIds.has(id))
  }
  for (const post of view.board) {
    const linked = post.taskId && covered.has(post.taskId) && post.deliveryId && (post.reviewId || post.questionState === 'open' || post.ciState === 'blocked')
    if (post.taskId && !taskIds.has(post.taskId) && !linked) {
      post.taskId = null
      post.taskOmitted = true
    }
    if (post.member && !memberIds.has(post.member)) post.member = null
    if (post.recipient && !memberIds.has(post.recipient)) post.recipient = null
  }
  view.threads = [...threads.values()]
  view.graph = graphOf(view.roster, view.tasks, view.board)
  return view
}
