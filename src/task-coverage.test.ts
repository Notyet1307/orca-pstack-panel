import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { reportedVersion } from './delivery-versions.ts'
import { parseMetrics } from './evidence.ts'
import { taskCoverage } from './fixtures/task-coverage.ts'
import { deliveryCatalogFixture, deliveryCircuitFixture, deliveryFollowUpFixture, deliveryResumptionFixture, deliveryRevisionFixture, deliveryTransferFixture } from './fixtures/delivery-catalog.ts'
import { applyDeliveryReceptions, parseTargetHistory, resolveDeliveryReception } from './deliveries.ts'
import { readOrchestration } from './orchestration.ts'
import { readInbox, swarmView } from './swarm.ts'
import type { InboxPostSource, InboxRead } from './swarm.ts'
import { emptyEvidence, emptySnapshot } from './protocol.ts'
import { partitionTaskAttemptChains } from './task-attempts.ts'
import { buildBoardThreads, buildKeyHandoffPlan, headerStatus, openInterventions, pickPrimarySituation, postConflictsWithTaskAttempt, resolveEffectiveTaskState } from './views/format.ts'
import { buildCausalChain, buildProgressLedger } from './views/progress.ts'
import { buildDeliveryEntries, circuitHistory, deliveryIndex, deliveryStage, matchesDeliveryFilter, queryDeliveryEntries } from './views/task-detail.ts'
import { deriveOwnershipCapsules, deriveRootCauseModel, deriveStageRulerModel, personalDecisions } from './views/lg-fusion-model.ts'
import type { Slice } from './protocol.ts'
import type { WorktreeView } from './swarm.ts'

const key = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

function linkedTree(workspace: string, active: { run_id: string; id: string; dispatch_id: string },
  prior: readonly { run_id: string; id: string; dispatch_id: string }[]): WorktreeView {
  const identity = (row: { run_id: string; id: string; dispatch_id: string }) =>
    ({ run: row.run_id, task: row.id, dispatch: row.dispatch_id })
  const slice: Slice = {
    ...emptyEvidence(), key: key(workspace), label: '当前工作树', main: false, head: 'abcde123', pr: null,
    tier: 'L2', stage: 1, verify: 'unknown', crossReview: 'unknown', implementation: 1, review: null,
    failures: null, failuresLowerBound: null, lastRound: null, receiptHead: null, verifyHead: null,
    unlocksUsed: 0, unlockLimit: 2, runScope: 'current', decisions: 0, report: null, unlockable: false
  }
  return { path: null, label: slice.label, jump: null, runScope: 'current',
    delivery: { dispatch: identity(active), history: prior.map(identity), reviewUnstarted: true, slice } }
}
async function project(fixture: ReturnType<typeof taskCoverage>, selected: string | null, archived = false, tree?: WorktreeView) {
  const { cli, workspace } = fixture
  const signal = new AbortController().signal
  const source = await readOrchestration(cli, fixture.project, signal)
  const inbox = new Map<string, InboxRead>()
  for (const id of selected ? [selected] : [fixture.newest, fixture.older]) {
    inbox.set(id, (await readInbox(cli, id, signal))!)
  }
  const details = new Map<string, InboxPostSource>()
  const view = swarmView(source, selected, archived ? new Map() : new Map([[workspace, tree ?? { path: null, label: '当前工作树', jump: null }]]),
    parseMetrics(null), inbox, key, true, details, { repository: 'demo/change', slices: [] })
  return { view, details }
}

test('task 49 keeps the same card, question and evidence with one or all runs selected', async () => {
  const fixture = taskCoverage()
  const selected = await project(fixture, fixture.newest)
  const original = selected.view.tasks.find(({ title }) => title === '当前任务')
  assert.ok(original)
  fixture.input.tasks = [...fixture.history, fixture.active]
  const { view } = await project(fixture, fixture.newest)
  assert.deepEqual(view.tasks.find(({ title }) => title === '当前任务'), original, 'task moved from row 48 to 49')
  assert.equal(view.tasks.length, 48)
  assert.equal(view.board[0].taskId, original.id)

  const { view: all } = await project(fixture, null)
  assert.equal(all.tasks.length, 48)
  const other = all.tasks.find(({ title }) => title === '另一运行待答任务')
  assert.ok(other)
  assert.notEqual(other.id, original.id)
  assert.equal(all.board.find(({ subject }) => subject === '另一运行待答提问')?.taskId, other.id)
  assert.ok(all.tasks.some(({ title }) => title === '当前受阻任务'))
  assert.equal(all.tasks.find(({ title }) => title === '当前待 Gate 任务')?.detail?.gateQuestion, 'Gate 1 确认范围')
  assert.deepEqual((await project(fixture, null)).view.tasks, all.tasks, 'fixed input yields stable selection and order')
})

test('mail and expanded evidence stay scoped after the task cap is reached', async () => {
  const fixture = taskCoverage()
  fixture.input.tasks = [...fixture.history.map((task) => ({ ...task, status: 'running' })), {
    ...fixture.active, status: 'succeeded'
  }]
  const original = { ...fixture.input.mail[0], type: 'message' }
  fixture.input.mail = [original,
    { ...original, sequence: 2, run_id: fixture.older, subject: 'wrong run' },
    { ...original, sequence: 3, payload: { ...original.payload, dispatchId: 'ctx_old' }, subject: 'wrong dispatch' },
    { ...original, sequence: 4, payload: { ...original.payload, taskId: fixture.history[0].id }, subject: 'wrong task' }
  ]
  const { view, details } = await project(fixture, fixture.newest)
  assert.equal(view.tasks.length, 48)
  assert.ok(view.tasks.every(({ title }) => title.startsWith('历史任务')))
  assert.deepEqual(view.board.map(({ sequence, taskId }) => [sequence, taskId]), [[1, null]])
  const [post] = view.board
  const detail = details.get(post.id)
  assert.ok(String(detail?.body).endsWith('正文尾部标记。'))
  assert.equal(detail?.recheck([{ ...original, from_handle: 'another-endpoint' }]), undefined)
  assert.equal(detail?.recheck([{ ...original, run_id: fixture.older }]), undefined)
  const nodes = new Set(view.graph.nodes.map(({ id }) => id))
  assert.ok(view.graph.edges.every(({ from, to }) => nodes.has(from) && nodes.has(to)))
})

test('history and answered questions stay closed when their tasks are omitted', async () => {
  for (const state of ['succeeded', 'cancelled', 'failed']) {
    const fixture = taskCoverage()
    fixture.input.tasks = fixture.history.map((task) => ({ ...task, status: 'running' }))
    fixture.input.mail = []
    fixture.input.olderTasks[0].status = state
    fixture.input.olderTasks.splice(1)
    if (state === 'failed') {
      fixture.input.olderTasks.push({
        ...fixture.active, id: 'task_replacement', run_id: fixture.older, title: '重派后的当前任务',
        dispatch_id: 'ctx_replace', created_at: fixture.at + 100
      })
      const prior = fixture.input.olderTasks[0]
      Object.assign(prior, { created_at: fixture.at - 100, completed_at: fixture.at + 10 })
      const worker = fixture.workers[1]
      worker.dispatchStatus = 'failed'
      fixture.workers.push({ ...worker, dispatchId: 'ctx_replace', taskId: 'task_replacement',
        agentTerminalHandle: 'tty_replace', dispatchStatus: 'dispatched' })
    }
    const [prior, next] = fixture.input.olderTasks
    const tree = state === 'failed' ? linkedTree(fixture.workspace, next, [prior]) : undefined
    const { view, details } = await project(fixture, null, false, tree)
    assert.equal(view.tasks.length, 48)
    const question = view.board.find(({ subject }) => subject === '另一运行待答提问')
    assert.ok(question)
    assert.equal(question.taskId, null, state)
    assert.equal(question.questionState, 'historical', state)
    assert.ok(details.has(question.id), state)
    assert.equal(openInterventions({ ...emptySnapshot(), ...view, availability: 'ready' }).length, 0, state)
  }

  const fixture = taskCoverage()
  fixture.input.tasks = [...fixture.history, fixture.active]
  const [ask] = fixture.input.mail
  fixture.input.mail = [
    { ...ask, thread_id: 'thread_ask' },
    { ...ask, sequence: 2, created_at: fixture.at + 1, from_handle: ask.to_handle, to_handle: ask.from_handle, type: 'reply' },
    ...Array.from({ length: 42 }, (_, i) => ({
      ...ask, sequence: i + 3, created_at: fixture.at + i + 2, subject: '更新', type: 'message'
    }))
  ]
  const { view } = await project(fixture, null)
  assert.equal(view.board.length, 40)
  assert.equal(view.inboxScope.postsLimited, true)
  assert.ok(view.board.some(({ subject, questionState }) => subject === '另一运行待答提问' && questionState === 'open'))
  assert.ok(!view.board.some(({ subject, questionState }) => subject === '当前任务提问' && questionState === 'open'))
  assert.deepEqual(view.taskScope, { limit: 48, total: 52, readFailures: 0 })
  const boardIds = new Set(view.board.map(({ id }) => id))
  assert.ok(view.tasks.every((task) => task.detail?.recentPosts.every((id) => boardIds.has(id))))
})

test('a completed replacement outranks its old failure, and archival stays visible as history', async () => {
  const fixture = taskCoverage()
  const prior = { ...fixture.input.olderTasks[0], title: '旧失败', status: 'failed',
    created_at: fixture.at - 100, completed_at: fixture.at + 10 }
  const latest = { ...fixture.active, id: 'task_replacement', run_id: fixture.older, title: '最近完成',
    dispatch_id: 'ctx_replacement', status: 'succeeded', created_at: fixture.at + 20, completed_at: fixture.at + 40 }
  fixture.workers[1].dispatchStatus = 'failed'
  fixture.workers.push({ ...fixture.workers[1], dispatchId: latest.dispatch_id, taskId: latest.id,
    agentTerminalHandle: 'tty_replacement', dispatchStatus: 'completed' })
  fixture.input.olderTasks = [prior, latest]
  fixture.input.tasks = fixture.history.slice(0, 47).map((task) => ({ ...task, status: 'running' }))
  const all = (await project(fixture, null, false, linkedTree(fixture.workspace, latest, [prior]))).view
  assert.ok(all.tasks.some(({ title }) => title === '最近完成'))
  assert.ok(!all.tasks.some(({ title }) => title === '旧失败'))

  const archived = (await project(fixture, fixture.older, true)).view
  const old = archived.tasks.find(({ title }) => title === '旧失败')!
  assert.equal(resolveEffectiveTaskState(old, [old], archived.roster).kind, 'archived-failed')
  assert.equal(archived.board[0]?.questionState, 'historical')
})

test('task and inbox coverage expose incomplete sources without a precise task total', async () => {
  const fixture = taskCoverage()
  const cli = fixture.cli
  fixture.cli = async (query) => {
    const result = await cli(query)
    if (query.kind === 'tasks' && query.id === fixture.older) return { ...result, nextCursor: 'unread' }
    return result
  }
  const signal = new AbortController().signal
  const source = await readOrchestration(fixture.cli, fixture.project, signal)
  const view = swarmView(source, null, new Map(), parseMetrics(null),
    new Map([[fixture.newest, Array.from({ length: 200 }, () => ({}))], [fixture.older, null]]), key, false)
  assert.equal(view.taskScope?.total, null)
  assert.equal(view.taskScope?.readFailures, 1)
  assert.deepEqual(view.inboxScope, { loadedRuns: 1, totalRuns: 2, truncated: true, failedRuns: 1, limitedRuns: 1 })
  const selected = await project(fixture, fixture.newest)
  assert.deepEqual(selected.view.taskScope, { limit: 48, total: 49, readFailures: 0 })
})

test('a unique current retry wins regardless of the order of two older records', async () => {
  const fixture = taskCoverage()
  const current = { ...fixture.active, worktreeId: fixture.workspace }
  const prior = ['ctx_prior_first', 'ctx_prior_second'].map((dispatch_id) => {
    const member = fixture.workers[0]
    fixture.workers.push({ ...member, dispatchId: dispatch_id, agentTerminalHandle: `tty_${dispatch_id}`, dispatchStatus: 'failed' })
    return { ...current, dispatch_id, title: '失败的旧尝试', status: 'failed' }
  })
  fixture.input.tasks = [...prior, current]
  const first = (await project(fixture, fixture.newest)).view
  fixture.input.tasks.reverse()
  assert.deepEqual((await project(fixture, fixture.newest)).view, first)
  assert.deepEqual(first.tasks.map(({ title }) => title), ['当前任务'])
  assert.equal(first.board[0]?.questionState, 'open')
  fixture.input.tasks = [current, { ...prior[0], worktreeId: 'demo::/fixture/conflicting' }]
  assert.equal((await project(fixture, fixture.newest)).view.tasks.length, 0, 'conflicting worktree')
  fixture.input.tasks = [current, { ...current, title: '另一个当前记录' }]
  assert.equal((await project(fixture, fixture.newest)).view.tasks.length, 0, 'ambiguous current task')
})

function deliverySlice(workspace: string, details: Partial<Slice> = {}): Slice {
  return {
    ...emptyEvidence(), key: key(workspace), label: '已核验工作树', main: false, head: 'abcdef12', tier: 'L2', stage: 1,
    implementation: 1, review: null, failures: 0, failuresLowerBound: null, lastRound: null,
    receiptHead: null, verifyHead: null, unlocksUsed: null, unlockLimit: 2, runScope: 'current',
    verify: 'unknown', crossReview: 'unknown', decisions: 0, report: null, unlockable: false, ...details
  }
}

async function withDelivery(fixture: ReturnType<typeof taskCoverage>, run: string | null, ownerRun: string,
  ownerTask: string, ownerDispatch: string, slice: Slice) {
  const signal = new AbortController().signal
  const source = await readOrchestration(fixture.cli, fixture.project, signal)
  const inbox = new Map(await Promise.all((run ? [run] : [fixture.newest, fixture.older])
    .map(async (id) => [id, await readInbox(fixture.cli, id, signal)] as const)))
  const details = new Map<string, InboxPostSource>()
  const tree: WorktreeView = { path: null, label: slice.label, jump: null, runScope: 'current',
    delivery: { dispatch: { run: ownerRun, task: ownerTask, dispatch: ownerDispatch }, slice, reviewUnstarted: false } }
  const view = swarmView(source, run, new Map([[fixture.workspace, tree]]), parseMetrics(null), inbox, key, true, details)
  return { snapshot: { ...emptySnapshot(), ...view, availability: 'ready' as const, slices: [slice] }, details }
}

test('projected inbox keeps standalone posts flat and omitted failures below current work', async () => {
  const fixture = taskCoverage()
  const { at, active, history, input, newest, workers } = fixture
  const liveWorkspace = 'demo::/fixture/live'
  const blockedWorkspace = 'demo::/fixture/blocked'
  const inboxWorkspace = 'demo::/fixture/inbox'
  const liveSlice = deliverySlice(liveWorkspace)
  const blockedSlice = deliverySlice(blockedWorkspace)
  const mainSlice = deliverySlice(inboxWorkspace, { label: 'main', main: true, stage: null, tier: null })
  const live = { id: 'task_live', dispatch_id: 'ctx_live', worktreeId: liveWorkspace, status: 'running', title: '实时开发' }
  const blocked = { id: 'task_blocked', dispatch_id: 'ctx_now_blocked', worktreeId: blockedWorkspace, status: 'blocked', title: '当前受阻' }
  for (const [task, terminal, workspace, activity] of [
    [live, 'tty_live', liveWorkspace, 'working'],
    [blocked, 'tty_now_blocked', blockedWorkspace, 'blocked'],
    [{ id: '', dispatch_id: 'ctx_inbox' }, 'tty_inbox', inboxWorkspace, 'working']
  ] as const) {
    const projection = { ...workers[0].projection, workspace: { id: workspace }, stage: { activity } }
    workers.push({ ...workers[0], taskId: task.id, dispatchId: task.dispatch_id, agentTerminalHandle: terminal,
      resource: { worktreeId: workspace }, projection })
  }
  workers[0].dispatchStatus = 'failed'
  input.tasks = [
    { ...live, run_id: newest }, { ...blocked, run_id: newest },
    ...history.slice(0, 46).map((task) => ({ ...task, status: 'blocked' })),
    { ...active, status: 'failed' }
  ]
  const mail = (sequence: number, type: string, subject: string, extra: Record<string, unknown> = {}) => ({
    id: `post-${sequence}`, run_id: newest, created_at: at + sequence, sequence,
    type, subject, body: subject, from_handle: 'tty_inbox', to_handle: `run:${newest}`, payload: {}, ...extra
  })
  const omitted = { from_handle: 'tty_new', payload: { taskId: active.id, outcome: 'failed' } }
  const posts = [
    mail(1, 'worker_done', '独立旧失败', { ...omitted, thread_id: 'old-alone' }),
    mail(2, 'worker_done', '旧线程失败', { ...omitted, thread_id: 'old-pair' }),
    mail(3, 'handoff', '旧线程记录', { ...omitted, thread_id: 'old-pair' }),
    mail(4, 'handoff', '[ready] owner/repo#99 CI passed', { from_handle: 'watch-bot' }),
    mail(5, 'question', '已回答的提问', { thread_id: 'qa' }),
    mail(6, 'reply', '回答', { thread_id: 'qa', from_handle: `run:${newest}`, to_handle: 'tty_inbox' }),
    mail(7, 'question', '仍待回复的独立问题'),
    mail(8, 'handoff', '实时开发中', {
      from_handle: 'tty_live', payload: { taskId: live.id, dispatchId: live.dispatch_id }
    }),
    mail(9, 'escalation', '当前任务确实受阻', {
      from_handle: 'tty_now_blocked', payload: { taskId: blocked.id, dispatchId: blocked.dispatch_id }
    })
  ]
  const source = await readOrchestration(fixture.cli, fixture.project, new AbortController().signal)
  const trees = new Map([liveWorkspace, blockedWorkspace, inboxWorkspace].map((workspace) => [
    workspace, { path: null, label: workspace, jump: null, runScope: 'current' as const }
  ] as const))
  const view = swarmView(source, newest, trees, parseMetrics(null), new Map([[newest, posts]]), key, true, undefined,
    { repository: 'owner/repo', slices: [liveSlice, blockedSlice] })
  const snapshot = { ...emptySnapshot(), ...view, availability: 'ready' as const, slices: [liveSlice, blockedSlice, mainSlice] }
  const threads = buildBoardThreads(snapshot, snapshot.board, snapshot.roster)
  const threadOf = (sequence: number) => threads.find((thread) =>
    thread.nodes.some(({ post }) => post.sequence === sequence))!
  const plan = buildKeyHandoffPlan(snapshot)
  const priority = (sequence: number) => plan.priorityByThreadKey.get(threadOf(sequence).key)

  assert.deepEqual(snapshot.board.filter((post) => post.taskOmitted).map((post) => post.sequence), [3, 2, 1])
  assert.deepEqual([1, 4, 7].map((sequence) => {
    const thread = threadOf(sequence)
    return [thread.key.startsWith('singleton:'), thread.hasSyntheticTrunk, thread.nodes[0]?.depth]
  }), [[true, false, 0], [true, false, 0], [true, false, 0]])
  assert.equal(threadOf(5), threadOf(6))
  assert.equal(threadOf(6).nodes[1]?.parentId, threadOf(5).nodes[0]?.post.id)
  const filtered = buildBoardThreads(snapshot, [threadOf(5).nodes[0]!.post], snapshot.roster)
  assert.deepEqual(filtered.map(({ key, openQuestionIds }) => [key, openQuestionIds]), [[threadOf(5).key, []]])
  assert.deepEqual(openInterventions(snapshot).map(({ post }) => post.sequence), [9, 7])
  assert.equal(threadOf(2), threadOf(3))
  assert.deepEqual([priority(9), priority(7), priority(8), priority(2)], [0, 0, 1, 2])
})

test('showing or omitting a historical card cannot turn its report into current delivery evidence', async () => {
  const fixture = taskCoverage()
  const { at, active, history, input, newest, workspace, workers } = fixture
  const replaced = { ...active, status: 'succeeded', completed_at: at - 2_000, created_at: at - 3_000 }
  const current = { ...active, id: 'task_live', title: '当前派工', dispatch_id: 'ctx_live', created_at: at - 1_000 }
  workers[0].dispatchStatus = 'completed'
  workers.push({ ...workers[0], dispatchStatus: 'dispatched', taskId: current.id, dispatchId: current.dispatch_id,
    agentTerminalHandle: 'tty_live' })
  const [raw] = input.mail
  input.mail = [{ ...raw, type: 'worker_done', created_at: at - 2_000, payload: { ...raw.payload, outcome: 'succeeded' } }]
  const slice = deliverySlice(workspace)
  for (const size of [46, 47, 48]) {
    input.tasks = [current, ...history.slice(0, size).map((task) => ({ ...task, status: 'running' })), replaced]
    const { snapshot, details } = await withDelivery(fixture, newest, newest, current.id, current.dispatch_id, slice)
    const [post] = snapshot.board
    assert.equal(post.taskOmitted, size >= 47 ? true : undefined)
    assert.ok(details.has(post.id), 'the historical report can still be expanded')
    assert.ok(!buildCausalChain(snapshot, slice, snapshot.roster).some((event) => event.post?.id === post.id))
    assert.equal(buildProgressLedger(snapshot).active.find((row) => row.slice.key === slice.key)?.hasReportedEvidence, false)
  }

  input.tasks = [current]
  input.mail = [{ ...input.mail[0], from_handle: 'tty_live', created_at: at, payload: {
    taskId: current.id, dispatchId: current.dispatch_id, outcome: 'succeeded'
  } }]
  const { snapshot } = await withDelivery(fixture, newest, newest, current.id, current.dispatch_id, slice)
  assert.ok(buildCausalChain(snapshot, slice, snapshot.roster).some((event) => event.post?.id === snapshot.board[0].id))
  assert.equal(buildProgressLedger(snapshot).active.find((row) => row.slice.key === slice.key)?.hasReportedEvidence, true)
})

test('a stopped or waiting delivery retains its exact current card ahead of completed history', async () => {
  const fixture = taskCoverage()
  const { active, history, input, newest, older, workspace } = fixture
  input.tasks = [...history, { ...active, status: 'succeeded' }]
  input.olderTasks = [{ ...input.olderTasks[0], status: 'succeeded' }]
  input.mail = input.olderMail = []
  for (const [check, proof] of Object.entries({
    circuit: { circuitOpen: true }, returned: { crossReview: 'fail' }, damaged: { crossReview: 'invalid' },
    verification: { verify: 'fail' }, gate: { ci: { status: 'ready', at: null, armedAt: null } },
    merge: { mergeRestriction: 'BLOCKED' }, waiting: { verify: 'pending' }
  } satisfies Record<string, Partial<Slice>>)) {
    const slice = deliverySlice(workspace, proof)
    const selected = await withDelivery(fixture, newest, newest, active.id, active.dispatch_id, slice)
    const all = await withDelivery(fixture, null, older, active.id, 'ctx_old', slice)
    assert.equal(selected.snapshot.tasks.length, 48)
    assert.ok(selected.snapshot.tasks.some((task) => task.id === key(`task:${newest}:${active.id}`) &&
      task.detail?.sliceKey === slice.key), check)
    assert.equal(all.snapshot.tasks.length, 48)
    assert.ok(all.snapshot.tasks.some((task) => task.id === key(`task:${older}:${active.id}`) &&
      task.detail?.sliceKey === slice.key), check)
  }
  const unbound = await withDelivery(fixture, newest, newest, active.id, 'ctx_wrong', deliverySlice(workspace, { circuitOpen: true }))
  assert.ok(!unbound.snapshot.tasks.some((task) => task.title === active.title))
})

test('retry inference tolerates long unrelated history and requires ordered child attempts', async () => {
  for (const mode of ['unrelated', 'sequential', 'cross-run', 'no-link', 'overlap', 'dependency', 'dependency-outside-cards', 'cancelled', 'main'] as const) {
    const fixture = taskCoverage()
    const { at, active, input, newest, older, workspace, workers } = fixture
    const prior = { ...active, title: '旧失败', status: 'failed', created_at: at - 4_000, completed_at: at - 2_000 }
    const moved = mode === 'cross-run' || mode === 'overlap'
    const next = { ...active, id: 'task_successor', title: '后续尝试', dispatch_id: 'ctx_successor',
      run_id: moved ? older : newest, status: mode === 'cancelled' ? 'cancelled' : 'running',
      created_at: at - (mode === 'overlap' ? 3_000 : 1_000),
      deps: mode === 'dependency' ? [prior.id] : mode === 'dependency-outside-cards' ? ['task_bridge'] : [] }
    workers.splice(1)
    workers[0].dispatchStatus = 'failed'
    if (mode === 'main') Object.assign(workers[0].projection, { role: 'coordinator' })
    workers.push({ ...workers[0], runId: next.run_id, dispatchId: next.dispatch_id, taskId: next.id,
      agentTerminalHandle: 'tty_successor', dispatchStatus: mode === 'cancelled' ? 'cancelled' : 'dispatched' })
    input.olderTasks = moved ? [next] : []
    input.olderMail = []
    input.tasks = moved ? [prior] : [prior, next]
    if (mode === 'dependency-outside-cards') {
      input.tasks.push(...fixture.history.slice(0, 46), { ...active, id: 'task_bridge',
        worktreeId: 'demo::/fixture/unrelated', status: 'succeeded', deps: [prior.id] })
    }
    if (mode === 'unrelated' || mode === 'sequential') {
      const historyWorkspace = mode === 'unrelated' ? 'demo::/fixture/unrelated' : workspace
      for (let i = 0; i < 80; i++) {
        const row = { ...active, id: `task_past_${i}`, dispatch_id: `ctx_past_${i}`, worktreeId: historyWorkspace,
          status: mode === 'unrelated' && i === 0 ? 'failed' : 'succeeded', title: `历史 ${i}`,
          created_at: at - 30_000 + i * 100, completed_at: at - 29_950 + i * 100 }
        workers.push({ ...workers[0], taskId: row.id, dispatchId: row.dispatch_id, agentTerminalHandle: `tty_past_${i}`,
          dispatchStatus: row.status, resource: { worktreeId: historyWorkspace }, projection: {
            ...workers[0].projection, workspace: { id: historyWorkspace }
          } })
        input.tasks.unshift(row)
      }
    }
    const source = await readOrchestration(fixture.cli, fixture.project, new AbortController().signal)
    const tree: WorktreeView = { path: null, label: '工作树', jump: null }
    const explicit = ['unrelated', 'sequential', 'cross-run'].includes(mode)
    const deliveryTree = explicit ? linkedTree(workspace, next, [prior]) : tree
    const view = swarmView(source, moved ? null : newest,
      new Map([[workspace, deliveryTree], ['demo::/fixture/unrelated', tree]]), parseMetrics(null),
      new Map([[newest, input.mail]]), key, true)
    const snapshot = { ...emptySnapshot(), ...view, availability: 'ready' as const }
    const [question] = view.board
    const superseded = mode === 'unrelated' || mode === 'sequential' || mode === 'cross-run'
    assert.equal(question.questionState, superseded ? 'historical' : 'open', mode)
    if (mode !== 'main') assert.equal(openInterventions(snapshot).length, superseded ? 0 : 1, mode)
    if (mode === 'dependency-outside-cards') {
      assert.ok(!view.tasks.some(({ id }) => id === key(`task:${newest}:task_bridge`)))
      assert.deepEqual(view.tasks.find(({ title }) => title === next.title)?.dependsOn, [])
    }
    if (superseded && question.taskId) {
      const old = view.tasks.find(({ id }) => id === question.taskId)!
      assert.equal(resolveEffectiveTaskState(old, [old], view.roster).kind, 'superseded', mode)
      question.questionState = 'open'
      const threads = buildBoardThreads(snapshot, snapshot.board, snapshot.roster)
      assert.ok(!threads.some((thread) => thread.openQuestionIds.includes(question.id)), mode)
    }
  }
})

test('same-worktree re-dispatch retains explicit previous failure and binds only the current attempt’s events', async () => {
  const fixture = taskCoverage()
  const { at, active, newest, workspace, workers } = fixture
  const prior = { ...active, status: 'failed', created_at: at - 70_000, completed_at: at - 30_000 }
  const latest = { ...active, dispatch_id: 'ctx_new_slice', created_at: at - 80_000, completed_at: at + 40_000, status: 'succeeded' }
  fixture.input.tasks = [prior, latest]
  fixture.input.mail = []
  workers.splice(1)
  workers[0].dispatchStatus = 'failed'
  workers.push({ ...workers[0], dispatchId: latest.dispatch_id, agentTerminalHandle: 'tty_new_slice', dispatchStatus: 'completed' })

  const slice = deliverySlice(workspace, { head: '1234abcd', stage: 5, pr: 2, verify: 'pass', crossReview: 'pass',
    ci: { status: 'closed', at: at + 50_000, armedAt: at + 41_000, merged: true } })
  const projectAttempt = async (linked: boolean, recycled = false, startKnown = true) => {
    if (startKnown) Object.assign(workers[1], { dispatchedAt: at })
    else Reflect.deleteProperty(workers[1], 'dispatchedAt')
    const tree = linkedTree(workspace, latest, linked ? [prior] : [])
    Object.assign(tree.delivery!, { exclusiveAttempt: linked, slice,
      timeline: [
        { kind: 'commit', at: at - 60_000, head: slice.head, slice: slice.key, round: null },
        { kind: 'verify-fail', at: at - 40_000, head: slice.head, slice: slice.key, round: null },
        { kind: 'commit', at: at + 1_000, head: slice.head, slice: slice.key, round: null },
        { kind: 'verify-pass', at: at + 5_000, head: slice.head, slice: slice.key, round: null },
        { kind: 'review-pass', at: at + 31_000, head: slice.head, slice: slice.key, round: 3 }
      ] satisfies ReturnType<typeof emptySnapshot>['timeline'] })
    fixture.input.tasks = recycled ? [latest] : [prior, latest]
    return (await project(fixture, newest, recycled, tree)).view
  }
  const positive = await projectAttempt(true)
  const actual = positive.tasks.find(({ id }) => id === key(`task:${newest}:${active.id}`))?.detail?.attempt
  assert.equal(actual?.dispatchId, key(`dispatch:${newest}:${latest.dispatch_id}`))
  assert.deepEqual(actual?.events.map(({ kind }) => kind), ['merged', 'review-pass', 'verify-pass', 'commit', 'dispatch'])
  assert.deepEqual(actual?.previous.map(({ dispatchId, outcome, completedAt }) => [dispatchId, outcome, completedAt]),
    [[key(`dispatch:${newest}:${prior.dispatch_id}`), 'failed', at - 30_000]])
  const negative = (await projectAttempt(false)).tasks.find(({ id }) => id === key(`task:${newest}:${active.id}`))?.detail?.attempt
  assert.deepEqual(negative?.previous, [])
  assert.deepEqual(negative?.events.map(({ kind }) => kind), ['dispatch'])
  const noStart = (await projectAttempt(true, false, false)).tasks
    .find(({ id }) => id === key(`task:${newest}:${active.id}`))?.detail?.attempt
  assert.deepEqual(noStart?.events, [], 'a task created before the prior failure does not prove the new attempt start')
  assert.equal(noStart?.previous[0]?.outcome, 'failed')
  const gone = (await projectAttempt(false, true)).tasks.find(({ id }) => id === key(`task:${newest}:${active.id}`))?.detail?.attempt
  assert.equal(gone?.worktreeRecycled, true)
  assert.doesNotMatch(JSON.stringify(gone), /merged|verify-pass/)
})

test('ordered dispatch history groups every explicitly related attempt and leaves other same-worktree tasks separate', async () => {
  const fixture = taskCoverage()
  const { at, active, input, newest, workers, workspace } = fixture
  const settled = [1, 2, 3].map((number) => ({
    ...active, id: `task-${number}`, dispatch_id: `dispatch-${number}`, status: 'failed',
    created_at: at - 50_000 + number * 10_000, completed_at: at - 45_000 + number * 10_000
  }))
  const [first, unrelated, second] = settled
  input.tasks = [...settled, { ...active, created_at: at }]
  input.mail = []
  workers.splice(1, workers.length - 1, ...settled.map((row) => ({
    ...workers[0], taskId: row.id, dispatchId: row.dispatch_id,
    agentTerminalHandle: `tty_${row.id}`, dispatchStatus: 'failed'
  })))
  Object.assign(workers[0], { dispatchedAt: at })

  const { view } = await project(fixture, newest, false, linkedTree(workspace, active, [first, second]))
  const ids = [first, second, active].map(({ id }) => key(`task:${newest}:${id}`))
  const { chains } = partitionTaskAttemptChains(view.tasks, view.roster)
  assert.ok(chains.some((chain) => chain.tasks.map(({ id }) => id).join(',') === ids.join(',')))
  assert.ok(chains.some((chain) => chain.tasks.length === 1 && chain.tasks[0].id === key(`task:${newest}:${unrelated.id}`)))
  for (const id of ids.slice(0, -1)) {
    const prior = view.tasks.find((task) => task.id === id)
    assert.equal(prior?.detail?.history, 'superseded')
    assert.equal(prior.detail.sliceKey, null)
    assert.ok(prior.detail.attempt?.events.every((event) => event.kind === 'dispatch'))
  }
})

test('whole-second inbox records retain exact attempt ownership at millisecond dispatch boundaries', async () => {
  const fixture = taskCoverage()
  const { at, active, input, newest, workers, workspace } = fixture
  const second = Math.floor(at / 1_000) * 1_000
  const sqliteTime = (time: number) => new Date(time).toISOString().slice(0, 19).replace('T', ' ')
  const dispatchedAt = second + 500
  Object.assign(workers[0], { dispatchedAt })
  input.tasks = [{ ...active, created_at: dispatchedAt }]
  const mail = { ...input.mail[0], type: 'message' }
  const source = await readOrchestration(fixture.cli, fixture.project, new AbortController().signal)
  const projected = swarmView(source, newest, new Map([[workspace, linkedTree(workspace, active, [])]]),
    parseMetrics(null), new Map([[newest, [
      { ...mail, created_at: sqliteTime(second) },
      { ...mail, id: 'message-before', sequence: 2, created_at: sqliteTime(second - 1_000) },
      { ...mail, id: 'message-exact', sequence: 3, created_at: second + 250 }
    ]]]), key, true)
  const task = projected.tasks.find(({ id }) => id === key(`task:${newest}:${active.id}`))!
  const snapshot = { ...emptySnapshot(), ...projected }
  const sameSecond = projected.board.find((post) => post.sequence === 1)!
  assert.equal(sameSecond.at, second)
  assert.equal(sameSecond.atLatest, second + 999)
  assert.ok(task.detail?.recentPosts.includes(sameSecond.id))
  assert.equal(postConflictsWithTaskAttempt(snapshot, sameSecond, task), false)
  assert.equal(postConflictsWithTaskAttempt(snapshot, { ...sameSecond, dispatchId: 'foreign-attempt' }, task), true)
  for (const sequence of [2, 3]) {
    const post = projected.board.find((post) => post.sequence === sequence)!
    assert.equal(postConflictsWithTaskAttempt(snapshot, post, task), true)
  }
})

test('delivery ownership precedes the raw activity window for either order and Run scope', async () => {
  const fixture = deliveryCatalogFixture()
  let deliveryId: string | undefined
  for (const selected of [true, false]) {
    for (const swapped of [true, false]) {
      fixture.input.rows.splice(-2, 2, ...(swapped ? [fixture.review, fixture.parent] : [fixture.parent, fixture.review]))
      const { view } = await fixture.projectView(selected)
      const catalog = view.deliveryCatalog!
      assert.equal(catalog.scope.raw, 49)
      assert.equal(view.tasks.length, 48)
      assert.equal(catalog.records.length, 48)
      const delivery = catalog.records.find(({ reviews }) => reviews.length)!
      assert.ok(delivery)
      deliveryId ??= delivery.id
      assert.equal(delivery.id, deliveryId)
      assert.deepEqual(delivery.reviews.map(({ id, round, status }) => [id, round, status]), [[fixture.reviewId, 1, 'pass']])
      assert.equal(delivery.attempts[0]?.report.state, 'delivered')
      const snapshot = { ...emptySnapshot(), ...view, availability: 'ready' as const }
      const index = deliveryIndex(snapshot)
      const review = delivery.reviews[0]!
      assert.equal(index.tasks.get(review.taskId)?.parentId, delivery.taskId)
      assert.deepEqual(index.tasks.get(review.taskId)?.dependsOn, [])
      assert.deepEqual(index.byMember.get(review.member), [{ deliveryId, reviewId: fixture.reviewId }])
      assert.equal(snapshot.board.find(({ id }) => id === review.postId)?.deliveryId, deliveryId)
      const list = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all')
      assert.equal(list.all.length, 48)
      assert.equal(queryDeliveryEntries(list, { query: fixture.reviewId, page: 0, filter: 'all' }).rows[0]?.id, deliveryId)
    }
  }
})

test('delivery pages preserve selection and search archived versions across the raw window', async () => {
  const fixture = deliveryCatalogFixture(55)
  const { view, sources } = await fixture.projectView(false)
  const catalog = view.deliveryCatalog!
  const target = 'refs/remotes/origin/main'
  const accepted = 'ae'.repeat(20)
  const history = parseTargetHistory(target, [accepted, fixture.base + ' ' + fixture.head,
    String(fixture.at / 1000 + 40), 'Merge pull request #101 from demo/topic'].join('\t'))
  applyDeliveryReceptions(catalog.records, sources.prClaims!, history)
  const snapshot = { ...emptySnapshot(), ...view, availability: 'ready' as const }
  const list = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all')
  assert.equal(list.all.length, 56)
  const found = queryDeliveryEntries(list, { query: fixture.head.slice(0, 8), filter: 'merged', page: 0 })
  assert.equal(found.total, 1)
  const selected = found.rows[0]!
  assert.equal(selected.title, fixture.title)
  assert.equal(selected.result, 'merged')
  assert.equal(deliveryStage(snapshot, selected).label, '已合并')
  const other = queryDeliveryEntries(list, { query: '普通归档', filter: 'all', page: 5, selectedId: selected.id, locateId: selected.id })
  assert.equal(other.rows.length, 5)
  assert.equal(other.selected, selected)
  assert.equal(other.locate, 'filtered')
  const locate = queryDeliveryEntries(list, { query: '', filter: 'all', page: 0, locateId: selected.id })
  assert.ok(locate.rows.includes(selected))
  assert.equal(queryDeliveryEntries(list, { query: '查无此项', filter: 'all', page: 50 }).total, 0)
  const live = await fixture.projectView(true, true)
  assert.deepEqual(live.view.deliveryCatalog!.records.find(({ id }) => id === selected.id)?.reviews.map(({ id, status }) => [id, status]),
    [[fixture.reviewId, 'pass']])
})

test('ambiguous attribution and unverified delivery reports are retained without changing delivery conclusions', async () => {
  const fixture = deliveryCatalogFixture(0)
  fixture.input.wrongCreator = true
  let { view } = await fixture.projectView(true)
  assert.equal(view.deliveryCatalog?.records.length, 2)
  assert.equal(view.deliveryCatalog?.records.find(({ kind }) => kind === 'unresolved')?.unresolvedReview?.id, fixture.reviewId)
  fixture.input.wrongCreator = false
  const original = fixture.input.mail[1]!
  fixture.input.mail.push({ ...original, id: 'fixture-late-report', sequence: 3, created_at: fixture.at + 20_000 })
  ;({ view } = await fixture.projectView(true))
  assert.equal(view.deliveryCatalog?.records[0]?.reviews[0]?.status, 'pass')
  fixture.input.mail.push({ ...original, body: '冲突回报' })
  ;({ view } = await fixture.projectView(true))
  assert.equal(view.deliveryCatalog?.records[0]?.reviews[0]?.status, 'unconfirmed')
  assert.equal(view.deliveryCatalog?.records[0]?.reviews[0]?.postId, null)
  fixture.input.mail.pop()
  fixture.review.parent_id = null
  ;({ view } = await fixture.projectView(true))
  assert.ok(view.deliveryCatalog?.records.some(({ gaps }) => gaps.includes('审查派工、父任务或送审版本待核实')))
  fixture.parent.spec = '[Explore] 只读排查'
  ;({ view } = await fixture.projectView(true))
  assert.ok(view.deliveryCatalog?.records.some(({ kind }) => kind === 'explore'))
})

test('reception verifies the task, dispatch, target transition and exact rewritten range for each method', async () => {
  const id = (token: string) => token.repeat(40)
  const before = id('1'), orig1 = id('2'), orig2 = id('3'), out1 = id('4'), out2 = id('5')
  const f = deliveryCatalogFixture(0)
  f.input.mail[0]!.body = '基线 ' + before + '。候选提交 ' + orig2 + '。' + String(f.input.mail[0]!.body).split('。')[1]
  const entry = (await f.projectView(true)).view.deliveryCatalog!.records[0]!
  const [attempt] = entry.attempts
  assert.equal(entry.reportedHead, orig2)
  const at = attempt!.completedAt! + 1000
  const target = 'refs/remotes/origin/main'
  const row = (head: string, ...parents: string[]) => ({ head, parents, at, subject: '合入' })
  const original = { target: 'refs/heads/topic', rows: [row(orig2, orig1), row(orig1, before)] }
  const proof = { taskId: entry.taskId, dispatchId: attempt!.dispatchId, target, before, after: out2,
    sourceHead: orig2, sourceBase: before, pr: 101, at }
  const mergeHistory = { target, rows: [row(out2, before, orig2)] }
  const squashHistory = { target, rows: [row(out2, before)] }
  const rebaseHistory = { target, rows: [row(out2, out1), row(out1, before)] }
  const rebase = { ...proof, method: 'rebase' as const, original,
    commits: [{ from: orig1, to: out1 }, { from: orig2, to: out2 }] }
  assert.equal(resolveDeliveryReception(entry, { ...proof, method: 'merge' }, mergeHistory)?.sourceHead, orig2)
  assert.equal(resolveDeliveryReception(entry, { ...proof, method: 'merge', dispatchId: 'wrong' }, mergeHistory), null)
  assert.equal(resolveDeliveryReception(entry, { ...proof, method: 'squash', original }, squashHistory)?.acceptedHead, out2)
  assert.equal(resolveDeliveryReception(entry, { ...proof, method: 'squash', original, sourceHead: out2 }, squashHistory), null)
  assert.equal(resolveDeliveryReception(entry, rebase, rebaseHistory)?.sourceBase, before)
  assert.equal(resolveDeliveryReception(entry, { ...rebase, commits: rebase.commits.slice(1) }, rebaseHistory), null)
  const local = 'refs/heads/main'
  const ff = { ...proof, method: 'fast-forward' as const, pr: null, target: local, after: orig2 }
  assert.equal(resolveDeliveryReception({ ...entry, pr: null }, ff, { ...original, target: local })?.targetHead, orig2)
  assert.equal(resolveDeliveryReception({ ...entry, pr: null }, { ...ff, taskId: 'wrong' }, { ...original, target: local }), null)
  assert.equal(resolveDeliveryReception({ ...entry, pr: null }, ff, original), null)
  const wrong = { ...entry, reportedHead: f.head }
  assert.equal(resolveDeliveryReception(wrong, { ...proof, method: 'merge' }, mergeHistory), null)
  assert.equal(resolveDeliveryReception(wrong, { ...proof, method: 'squash', original }, squashHistory), null)
  assert.equal(resolveDeliveryReception(wrong, rebase, rebaseHistory), null)
  assert.equal(resolveDeliveryReception({ ...wrong, pr: null }, ff, { ...original, target: local }), null)
})

test('archive replay keeps two deliveries, three attempts and five reviews before and after reclamation', async () => {
  const f = deliveryResumptionFixture()
  const target = 'refs/remotes/origin/main'
  const receivedFirst = 'aa'.repeat(20)
  const receivedSecond = 'bb'.repeat(20)
  const time = f.at / 1000 + 100
  const history = parseTargetHistory(target, [
    [receivedSecond, `${receivedFirst} ${f.final.head}`, time + 20, 'Merge pull request #102 from demo/second'],
    [receivedFirst, `${f.base} ${f.firstPass.head}`, time, 'Merge pull request #101 from demo/first']
  ].map((line) => line.join('\t')).join('\n'))
  for (const live of [true, false]) {
    const { view, sources } = await f.projectView(!live, live, f.proofs)
    const catalog = view.deliveryCatalog!
    applyDeliveryReceptions(catalog.records, sources.prClaims!, history)
    assert.equal(catalog.scope.raw, 8)
    assert.equal(catalog.records.length, 2)
    const records = [...catalog.records].sort((a, b) => a.pr! - b.pr!)
    assert.deepEqual(records.map(({ acceptance, attempts, reviews }) => [acceptance?.pr, attempts.length,
      reviews.map(({ status, round }) => [status, round])]), [
      [101, 1, [['pass', 2], ['fail', 1]]],
      [102, 2, [['pass', 3], ['fail', 2], ['fail', 1]]]
    ])
    assert.equal(records[1]!.attempts[0]?.outcome, 'failed')
    assert.deepEqual(records[1]!.reviews.map(({ applicability }) => applicability), ['current', 'historical', 'historical'])
  }
  f.rescue.spec = '同一工作树上的独立派工'
  const { view } = await f.projectView(true, false, f.proofs)
  assert.equal(view.deliveryCatalog!.records.length, 3, 'same-tree redispatch is not a takeover')
  const snapshot = { ...emptySnapshot(), ...view, availability: 'ready' as const }
  const failed = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all.find(({ title }) => title === '第二项交付')!
  assert.equal(failed.delivery?.attempts[0]?.report.state, 'delivered')
  assert.equal(failed.result, 'unfinished')
  assert.equal(matchesDeliveryFilter(failed, 'reported', true), false)
  assert.equal(matchesDeliveryFilter(failed, 'unfinished', true), true)
})

test('terminal transfer preserves reviews created by the prior owner within its dispatch window', async () => {
  const f = deliveryTransferFixture()
  for (const selected of [false, true]) {
    for (const omitWorkerDetails of [false, true]) {
      f.input.omitWorkerDetails = omitWorkerDetails
      const records = (await f.projectView(selected)).view.deliveryCatalog!.records
      assert.equal(records.length, 1)
      const [record] = records
      assert.equal(record!.attempts.length, 2)
      assert.equal(record!.reviews[0]?.id, f.reviewId)
      assert.equal(record!.reviews[0]?.attemptId, record!.attempts[0]?.dispatchId)
      assert.equal(record!.reviews[0]?.applicability, 'historical')
    }
  }
  f.input.omitWorkerDetails = false
  f.input.wrongCreator = true
  assert.ok((await f.projectView(true)).view.deliveryCatalog!.records.some(({ kind }) => kind === 'unresolved'))
  f.input.wrongCreator = false
  f.input.disputedTransfer = true
  assert.ok((await f.projectView(true)).view.deliveryCatalog!.records.some(({ kind }) => kind === 'unresolved'))
  f.input.disputedTransfer = false
  f.parent.completed_at = f.at + 500
  assert.ok((await f.projectView(true)).view.deliveryCatalog!.records.some(({ kind }) => kind === 'unresolved'))
  f.parent.created_at = f.at + 300
  Object.assign(f.review, { created_at: '2025-01-01 00:00:00' })
  assert.equal((await f.projectView(true)).view.deliveryCatalog!.records[0]!.reviews[0]?.id, f.reviewId)
  f.review.created_at = f.at
  assert.ok((await f.projectView(true)).view.deliveryCatalog!.records.some(({ kind }) => kind === 'unresolved'))
})

test('open review questions stay on the current delivery exactly once', async () => {
  const fixture = deliveryCatalogFixture(0)
  fixture.input.incompleteInventory = true
  fixture.review.status = 'running'
  fixture.metrics.rows.splice(1)
  fixture.input.mail.splice(1)
  for (const i of [2, 3]) fixture.input.mail.push({
    id: `question_${i}`, run_id: fixture.run, created_at: fixture.at + i * 1000, sequence: i,
    from_handle: 'tty_review', to_handle: `run:${fixture.run}`, type: 'question', subject: `范围确认 ${i}`,
    body: '请确认审查范围', payload: { taskId: fixture.review.id, dispatchId: 'ctx_review' }
  })
  const { view } = await fixture.projectView(true)
  assert.equal(view.board.filter(({ questionState }) => questionState === 'open').length, 2)
  const snapshot = { ...emptySnapshot(), ...view, availability: 'ready' as const }
  const { all } = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all')
  assert.equal(all.length, 1)
  assert.equal(all[0]?.id, all[0]?.delivery?.id)
  assert.equal(all[0]?.task?.title, fixture.title)
  assert.equal(all[0]?.lane, 'pending')
  const live = deliveryList(await fixture.projectView(true, true))
  assert.equal(live.entries.all[0]?.waitingSince, fixture.at + 3000)
  const moved = deliveryList(await fixture.projectView(true, true, undefined, fixture.parent, 'b'.repeat(8)))
  assert.equal(moved.entries.all[0]?.intervention, null)
  assert.deepEqual(all[0]?.linkedInterventions?.map(({ post }) => post.subject), ['范围确认 3', '范围确认 2'])
  fixture.metrics.rows.push({
    ...fixture.metrics.rows[0], status: 'REJECTED', verdict: 'FAIL', verified_at: fixture.at + 6000
  })
  const late = (await fixture.projectView(true)).view
  assert.deepEqual(late.board.filter(({ type }) => type === 'question').map(({ questionState }) => questionState),
    ['historical', 'historical'])
})

test('merged delivery and review applicability are independent when the received version is newer', async () => {
  const f = deliveryCatalogFixture(0)
  const target = 'refs/remotes/origin/main'
  const newHead = 'cf'.repeat(20)
  const received = 'be'.repeat(20)
  const history = parseTargetHistory(target,
    [received, `${f.base} ${newHead}`, f.at / 1000 + 60, 'Merge pull request #101 from demo/topic'].join('\t'))
  let { view, sources } = await f.projectView(true)
  applyDeliveryReceptions(view.deliveryCatalog!.records, sources.prClaims!, history)
  assert.equal(view.deliveryCatalog!.records[0]?.acceptance, null, 'wrong received version')
  f.input.mail[0]!.body = String(f.input.mail[0]!.body).replace(f.head.slice(0, 8), newHead.slice(0, 8))
  ;({ view, sources } = await f.projectView(true))
  applyDeliveryReceptions(view.deliveryCatalog!.records, sources.prClaims!, history)
  assert.equal(view.deliveryCatalog!.records[0]?.acceptance?.sourceHead, newHead)
  assert.equal(view.deliveryCatalog!.records[0]?.reviews[0]?.status, 'pass')
  assert.equal(view.deliveryCatalog!.records[0]?.reviews[0]?.applicability, 'historical')
})

function deliveryList({ view, slices }: Awaited<ReturnType<ReturnType<typeof deliveryCatalogFixture>['projectView']>>) {
  const snapshot = { ...emptySnapshot(), ...view, slices, availability: 'ready' as const }
  const ledger = buildProgressLedger(snapshot)
  const entries = buildDeliveryEntries(snapshot, ledger, 'all')
  return { snapshot, ledger, entries }
}

test('formal PR attribution controls receipt, CI and search across the activity window', async () => {
  for (const selected of [true, false]) for (const active of [true, false]) {
    const f = deliveryCatalogFixture(49)
    const other = f.input.rows[0]!
    const url = (repo: string, number: number) => ['https:', '', 'github.com', repo, 'pull', number].join('/')
    for (const [body, owned, duplicate = false] of [
      ['已开增量 PR #102 并关联工作树。相关任务见 ' + url('demo/change', 101), 102],
      ['已提交 PR #101 的审查意见。', null],
      ['已开增量 PR #102 并关联工作树。已提交 PR #101 的评论。', 102],
      ['Opened **PR** [#102](' + url('demo/change', 102) + ')；基线为 demo/change#101', 102],
      ['已开增量 PR #102，目标 [#101](' + url('demo/change', 101) + ')。', 102],
      ['Opened PR #102 targeting [#101](' + url('demo/change', 101) + ').', 102],
      ['已开增量 PR #102。\n#101 保持不变。PR #101 已合并。', 102],
      ['已开增量 PR #102，PR #101 已合并。', 102],
      ['已开增量 PR #102。仅在本地模拟验证，未在真实宿主加载。仅本地复测。', 102],
      ['已开增量 PR #102。仅保留本地的验证结果。', 102],
      ['Opened PR #102. Verification ran local only.', 102],
      ['本次 PR：demo/change#102；已开 PR #102。', 102],
      ['向 #99 的冻结基线提交 ' + url('demo/change', 102), 102],
      ['上一轮未开 PR。已开增量 PR #102。旧任务：已开 PR #101。', 102],
      ['已开 PR #102、#103。', null],
      ['已开 PR #102，#103。', null],
      ['本次仅交付本地，未开 PR。旧 PR ' + url('demo/change', 101) + ' 供参考。', null],
      ['相关任务见 ' + url('demo/change', 101), null],
      ['详见 [#101](' + url('demo/change', 101) + ')。', null],
      ['详见 [#101](' + url('demo/change', 101) + ' "基线")。', null],
      ['目标分支 [#101](' + url('demo/change', 101) + ')。', null],
      ['已开 PR [#101](' + url('demo/change', 101) + ') 供参考。', null],
      ['已开 PR [#101](' + url('demo/change', 101) + ')' + ' '.repeat(200) + '供参考。', null],
      ['参考链接：\n[#101](' + url('demo/change', 101) + ')。', null],
      ['示例：已开 PR ' + url('demo/change', 101), null],
      ['示例：\n已开 PR ' + url('demo/change', 101), null],
      ['下面仅是历史记录：\n已开 PR #101。已开增量 PR #102。', 102],
      ['示例：' + ' '.repeat(1500) + '已开 PR ' + url('demo/change', 101), null],
      ['Prior delivery opened PR #101.', null],
      ['已开 PR demo/other#101。Issue #101 已更新。', null],
      ['Issue #101 已更新，详见 #101。', null],
      ['已开 PR #102。' + ' '.repeat(16 * 1024) + '已开 PR #103。', null],
      ['已开增量 PR #101 并关联工作树。', null, true],
      ['Opened PR [#102](' + url('demo/change', 101) + ')', null, true]
    ] as const) {
      f.input.mail[0]!.body = '候选 ' + f.head + '。已开增量 PR #101 并关联工作树。'
      f.input.mail.splice(2)
      f.report(other, '候选 ' + f.head + '。' + body)
      const blocked = f.handoff('ci-blocked', f.head, null)
      f.input.livePr = 101
      f.input.liveCi = { status: 'closed', merged: true, at: f.at + 12_000, armedAt: f.at + 2_000 }
      f.input.timeline = [{ kind: 'ci-ready', at: f.at + 2_000, head: f.head.slice(0, 8),
        slice: key(`${f.project}::${f.root}`), round: null }]
      const projection = await f.projectView(selected, active, undefined, other)
      const history = parseTargetHistory('refs/remotes/origin/main',
        ['ae'.repeat(20), f.base + ' ' + f.head, f.at / 1000 + 60, 'Merge pull request #101 from demo/topic'].join('\t'))
      applyDeliveryReceptions(projection.view.deliveryCatalog!.records, projection.sources.prClaims!, history)
      const { entries, snapshot } = deliveryList(projection)
      const search = (query: string, filter: 'merged' | 'all' = 'all') =>
        queryDeliveryEntries(entries, { query, filter, page: 0 }).matches.map(({ title }) => title)
      const maintenance = entries.all.find(({ title }) => title === other.task_title)!
      assert.equal(maintenance.delivery?.pr, owned, body)
      assert.notEqual(maintenance.result, 'merged', body)
      assert.equal(maintenance.slice?.ci, undefined, body)
      assert.ok(!maintenance.task?.detail?.attempt?.events.some(({ kind }) => kind === 'merged' || kind === 'ci-ready'), body)
      assert.deepEqual(search('', 'merged'), duplicate ? [] : [f.title], body)
      assert.deepEqual(search('#101'), duplicate ? [] : [f.title], body)
      assert.deepEqual(search('#102'), owned ? [other.task_title] : [], body)
      assert.deepEqual(new Set(search(f.head)), new Set([f.title, other.task_title]), body)
      assert.equal(maintenance.intervention, null, body)
      assert.equal(snapshot.board.find(({ sequence }) => sequence === blocked.sequence)?.ciState,
        duplicate ? 'unconfirmed' : 'blocked', body)
    }
  }
})

test('a Markdown reference alone cannot restore a receipt for the same commit', async () => {
  const f = deliveryCatalogFixture(0)
  const history = parseTargetHistory('refs/remotes/origin/main',
    ['ae'.repeat(20), f.base + ' ' + f.head, f.at / 1000 + 60, 'Merge pull request #101 from demo/topic'].join('\t'))
  const link = '[#101](https://github.com/demo/change/pull/101)'
  for (const [statement, received] of [
    ['目标分支 ' + link, false],
    ['详见 ' + link, false],
    ['已开 PR ' + link + ' 供参考', false],
    ['已开 PR ' + link, true]
  ] as const) {
    f.input.mail[0]!.body = `候选 ${f.head}。${statement}。`
    const projection = await f.projectView(true)
    const records = projection.view.deliveryCatalog!.records
    applyDeliveryReceptions(records, projection.sources.prClaims!, history)
    const { entries } = deliveryList(projection)
    assert.equal(queryDeliveryEntries(entries, { query: '#101', filter: 'merged', page: 0 }).total, Number(received), statement)
    assert.equal(queryDeliveryEntries(entries, { query: '#101', filter: 'all', page: 0 }).total, Number(received), statement)
  }
})

test('only completed deliveries enter both PR search and ownership conflicts', async () => {
  for (const [repo, pr] of [['samples/editor', 37], ['test-tools/cli.v2', 812]] as const) {
    const next = pr + 1
    const url = (n: number, project: string = repo) => `https://github.com/${project}/pull/${n}`
    const link = `[#${pr}](${url(pr)})`
    const foreign = url(pr, repo + '-docs')
    const cases: [string, number | null][] = [
      [`已开 PR [#${pr}](${foreign})`, null],
      [`Opened [PR #${pr}](${foreign})`, null],
      [`已开 PR [PR #${next}](${foreign})。已开 PR #${next}`, next],
      [`待开 PR #${pr}`, null],
      [`本次 PR #${pr} 尚未提交`, null],
      [`已开始核对 PR #${pr}`, null],
      [`已开始审查的 PR #${pr}`, null],
      [`已开 PR ${link}，仅供参考`, null],
      [`已开 PR #${pr} 是上一轮的`, null],
      [`已开 PR [#${pr}](docs/guide(v2).md#${pr})`, null],
      [`已提交说明，其中引用 PR #${pr}`, null],
      [`同事已开 PR #${pr}`, null],
      [`候选文件中提到 ${url(pr)}`, null],
      [`计划提交 PR ${url(pr)}`, null],
      [`本次尚未创建 PR ${link}`, null],
      [`本次仅本地交付。\n${url(pr)}`, null],
      [`${url(pr)}。本次仅交付本地`, null],
      [`${url(next)}\n${url(next + 1)}`, null],
      [`${url(next)}\n${repo}#${next}`, next],
      [`基于 PR #${pr} 已开增量 PR #${next}`, next],
      [`已开 PR #${next}。参考链接：\n${link}\n${url(pr)}`, next],
      [`已开 PR #${next}，参考 ${link}`, next],
      [`已开 PR #${next}（参考 PR #${pr}）`, next],
      [`基于已提交的 PR #${pr}`, null],
      [`对照已开 PR ${repo}#${pr}`, null],
      [`Another task opened PR #${pr}.`, null],
      [`We have not yet submitted PR ${link}.`, null],
      [`Planned: open PR ${url(pr)}`, null],
      [`Based on the submitted PR #${pr}.`, null],
      [`Previously a worker created PR #${pr}.`, null],
      [`参考链接：\n[PR #${next}](${url(next)})\n${link}`, null],
      [`## 参考链接\n${link}`, null],
      [`### References:\n${url(pr)}`, null],
      [`## References\n\n- Opened PR #${pr}`, null],
      [`## 其他任务\n已开 PR #${pr}\n## 本次交付\n已开 PR #${next}`, next],
      [`> 已开 PR #${pr}`, null],
      [`示例：\n已开 PR #${next}。\n已开 PR #${pr}。`, null],
      [`Opened PR #${next} and created PR #${next + 1}.`, null],
      [`Submitted PR #${next} and PR #${next + 1}.`, null],
      [`已开 PR #${next} 并提交 PR #${next + 1}`, null],
      [`参考 [已开 PR #${pr}](${url(pr)})`, null],
      [`已开增量 PR #${next}，另一项已开 PR ${link}`, next],
      [`本次 PR：${repo}#${next}。其他任务已提交 PR #${pr}`, next],
      [`Opened PR #${next}. Another task submitted PR #${pr}.`, next],
      [`冻结基线 ${'da'.repeat(6)}。${url(next)}`, next],
      [`向 #${pr} 的冻结基线 ${'da'.repeat(5)} 提交 ${url(next)}`, next],
      [`已开 PR #${next}。## 参考链接：\n${link}`, next]
    ]
    for (const label of ['说明', `[说明](docs/plan.md#${pr})`, 'docs/plan.md', '[docs/plan.md](docs/plan.md)']) {
      cases.push([`之前的 ${label} 已开 PR #${pr}`, null], [`参考 ${label} 中的已开 PR #${pr}`, null],
        [`已提交 ${label} 的 PR #${next}`, next])
    }
    for (const paired of [false, true]) {
      const f = deliveryCatalogFixture(0, { repository: repo })
      const history = parseTargetHistory('refs/remotes/origin/main', ['ae'.repeat(20), f.base + ' ' + f.head,
        f.at / 1000 + 60, `Merge pull request #${pr} from demo/topic`].join('\t'))
      const body = (statement: string) => `候选 ${f.head}。${statement}`
      f.input.mail[0]!.body = body(`已开 PR #${pr}`)
      const other = paired ? f.task('task_extra', '维护任务', f.at + 15_000) : f.parent
      if (paired) f.input.rows.push(other)
      for (const [statement, expected] of cases) {
        if (paired) {
          f.input.mail.splice(2)
          f.report(other, body(statement))
        } else f.input.mail[0]!.body = body(statement)
        const projection = await f.projectView(true)
        applyDeliveryReceptions(projection.view.deliveryCatalog!.records, projection.sources.prClaims!, history)
        const { entries } = deliveryList(projection)
        const find = (query: string, filter: 'all' | 'merged' = 'all') =>
          queryDeliveryEntries(entries, { query, filter, page: 0 }).matches.map(({ title }) => title)
        const owners = paired ? [f.title] : []
        const delivery = entries.all.find(({ title }) => title === other.task_title)!.delivery!
        const observed = [delivery.pr, find('', 'merged'), find('#' + pr), find('#' + next)]
        const wanted = [expected, owners, owners, expected === next ? [other.task_title] : []]
        assert.deepEqual(observed, wanted, JSON.stringify({ statement, paired }))
      }
    }
  }
})

test('submitting work on a PR cannot claim it or displace its same-commit owner', async () => {
  const repository = 'sample/writer'
  const number = 83
  const pr = `PR #${number}`
  const link = `https://github.com/${repository}/pull/${number}`
  const other = `已开增量 PR #${number + 1} 并关联工作树`
  const statements: [string, number | null][] = [
    [`已提交 ${pr}`, number],
    [`已提交 ${pr}，等待审查`, number],
    [`已提交 [${pr}](${link}) 供审查`, number],
    [`已提交 ${pr}（基于 PR #${number + 1}）`, number],
    [`已提交 ${pr}（与 #${number + 1} 无关）`, number],
    [`已提交 ${pr}，评论已处理`, number],
    [`已开 ${pr}。已提交 ${pr} 的评论`, number],
    [`已提交 ${pr} 的评论`, null],
    [`已提交 ${pr}的审查意见`, null],
    [`已提交 ${pr} 的验证报告`, null],
    [`已提交 ${pr}（主线）的验证报告`, null],
    [`已提交 ${pr} (${pr}) 的评论`, null],
    [`已提交 ${repository}#${number} 的复测记录`, null],
    [`已提交 ${link} 的评审摘要`, null],
    [`已提交 [${pr}](${link}) 的评论`, null],
    [`已提交 [${pr} 的验证报告](${link})`, null],
    [`已提交 ${pr} 审查意见`, null],
    [`Submitted ${pr}'s review.`, null],
    [`已提交 ${pr} 和 PR #${number + 1} 的审查意见`, null],
    [`已提交 ${pr}、#${number + 1} 的验证报告`, null],
    [`${other}。已提交 ${pr} 的评论`, number + 1],
    [`已提交 ${pr} 的审查意见。${other}`, number + 1],
    [`已开 PR #${number + 1}（与 #${number} 无关）`, number + 1],
    [`已开 PR #${number + 1} 并提交 ${pr} 的验证报告`, number + 1]
  ]
  for (const paired of [false, true]) {
    const f = deliveryCatalogFixture(0, { repository })
    f.input.rows.splice(1)
    const history = parseTargetHistory('refs/remotes/origin/main', ['ae'.repeat(20), f.base + ' ' + f.head,
      f.at / 1000 + 60, `Merge pull request #${number} from sample/topic`].join('\t'))
    const task = paired ? f.task('task_notes', '跟进工作', f.at + 15_000) : f.parent
    if (paired) f.input.rows.push(task)
    for (const [statement, submitted] of statements) {
      f.input.mail.length = 0
      if (paired) f.report(f.parent, `候选 ${f.head}。已开 PR ${link}`)
      f.report(task, `候选 ${f.head}。${statement}`)
      const projection = await f.projectView(true)
      applyDeliveryReceptions(projection.view.deliveryCatalog!.records, projection.sources.prClaims!, history)
      const { entries } = deliveryList(projection)
      const duplicate = paired && submitted === number
      const claimed = duplicate ? null : submitted
      const owners = !duplicate && (paired || claimed === number) ? [f.title] : []
      const delivery = entries.all.find(entry => entry.title === task.task_title)!.delivery!
      const find = (query: string, filter: 'all' | 'merged' = 'all') =>
        queryDeliveryEntries(entries, { query, filter, page: 0 }).matches.map(entry => entry.title)
      const context = JSON.stringify({ statement, paired })
      assert.equal(delivery.pr, claimed, context)
      assert.equal(delivery.acceptance?.pr ?? null, claimed === number ? number : null, context)
      assert.deepEqual(find('', 'merged'), owners, context)
      assert.deepEqual(find('#' + number), owners, context)
      assert.deepEqual(find('#' + (number + 1)), claimed === number + 1 ? [task.task_title] : [], context)
    }
  }
})

test('a live PR link cannot replace a failed or unconfirmed final report', async () => {
  for (const state of ['running', 'failed', 'completed']) {
    const f = deliveryCatalogFixture(0)
    const number = 83
    f.input.livePr = number
    f.input.timeline = []
    f.parent.status = state
    f.input.mail[0]!.body = `候选 ${f.head}。已开 PR #${number}`
    if (state === 'completed') f.parent.result.messageId = 'missing-report'
    if (state === 'running') Object.assign(f.parent, { completed_at: null })
    const projection = await f.projectView(true, true)
    const { entries } = deliveryList(projection)
    const delivery = entries.all.find(({ title }) => title === f.title)!.delivery!
    assert.equal(delivery.pr, state === 'running' ? number : null, state)
    assert.equal(projection.sources.prClaims!.size, 0, state)
  }
})

test('a PR claim from a loaded but unselected run can prevent false acceptance without appearing in the view', async () => {
  const f = taskCoverage()
  const head = 'be'.repeat(20)
  const base = 'ac'.repeat(20)
  const history = parseTargetHistory('refs/remotes/origin/main',
    ['fa'.repeat(20), base + ' ' + head, Math.floor(f.at / 1000) + 60, 'Merge pull request #101 from demo/topic'].join('\t'))
  f.workers[0]!.dispatchStatus = f.workers[1]!.dispatchStatus = 'completed'
  const [current, hidden] = [f.input.mail[0]!, f.input.olderMail[0]!]
  const finish = (task: typeof f.active, mail: typeof current) => Object.assign(task, {
    status: 'succeeded', created_at: f.at - 1000, completed_at: f.at + 1000,
    result: { provenance: 'worker_report', messageId: mail.id, reportedBy: mail.from_handle,
      completedBy: mail.from_handle, outcome: 'succeeded' }
  })
  f.input.tasks = [finish(f.active, current)]
  const other = finish({ ...f.active, run_id: f.older, title: '较早运行的交付', dispatch_id: 'ctx_old' }, hidden)
  f.input.olderTasks.splice(0, f.input.olderTasks.length, other)
  for (const mail of [current, hidden]) Object.assign(mail, {
    type: 'worker_done', body: '候选 ' + head + '。已开增量 PR #101。', payload: { ...mail.payload, outcome: 'succeeded' }
  })
  const signal = new AbortController().signal
  const source = await readOrchestration(f.cli, f.project, signal)
  for (const duplicate of [true, false]) {
    if (!duplicate) hidden.body = '候选 ' + head + '。已开 PR #102，旧任务见 demo/change#101。另一项已开 PR #101。'
    const inbox = new Map(await Promise.all([f.newest, f.older].map(async (id) => [id, await readInbox(f.cli, id, signal)] as const)))
    const sources = { reports: new Map(), prClaims: new Map() }
    const view = swarmView(source, f.newest, new Map(), parseMetrics(null), inbox, key, true,
      undefined, { repository: 'demo/change', slices: [] }, undefined, undefined, sources)
    assert.equal(view.deliveryCatalog?.records.length, 1)
    const records = view.deliveryCatalog!.records
    applyDeliveryReceptions(records, sources.prClaims, history)
    assert.equal(records[0]?.pr, duplicate ? null : 101, records[0]?.gaps.join(', '))
    assert.equal(records[0]?.acceptance?.pr ?? null, duplicate ? null : 101)
    assert.equal(view.board.length, 1)
  }
})

test('post-report CI follows one delivery across the activity limit, both orders and run scopes', async () => {
  for (const selected of [true, false]) for (const unrelated of [46, 47, 48, 55]) for (const swapped of [true, false]) {
    const f = deliveryCatalogFixture(unrelated)
    f.input.incompleteInventory = true
    for (const item of f.input.rows.slice(0, unrelated)) Object.assign(item, { status: 'running', completed_at: null })
    if (swapped) f.input.rows.splice(unrelated, 2, f.review, f.parent)
    f.handoff('ci-blocked')
    const latest = f.handoff('ci-blocked')
    const { snapshot, ledger, entries } = deliveryList(await f.projectView(selected))
    const matches = entries.all.filter((entry) => entry.title === f.title)
    assert.equal(matches.length, 1)
    const [entry] = matches
    assert.equal(entry!.delivery?.reviews.length, 1)
    assert.equal(ledger.pending.filter((row) => !row.slice && row.label === 'CI 受阻').length, 1)
    assert.equal(entry!.intervention?.post.sequence, latest.sequence)
    assert.equal(entry!.intervention?.post.taskId, entry!.task?.id)
    assert.equal(entry!.linkedInterventions?.length, 1)
    assert.equal(deliveryStage(snapshot, entry!).label, 'CI 受阻')
    assert.deepEqual([entry!.lane, entry!.attention, entry!.guidance.isWaitingOnHuman], ['pending', 'exception', false])
    assert.equal(entries.all.length, unrelated + 1)
  }
})

test('watch handoffs bind a unique run, PR and version without task IDs and retain unresolved mail', async () => {
  for (const selected of [true, false]) for (const active of [true, false]) {
    const f = deliveryCatalogFixture(0)
    const mail = f.handoff('ci-blocked', f.head, null)
    const inspect = async () => deliveryList(await f.projectView(selected, active))
    const first = await inspect()
    assert.equal(first.entries.all.length, 1)
    const [blocked] = first.entries.all
    assert.equal(blocked?.intervention?.post.sequence, mail.sequence)
    assert.equal(blocked?.attention, 'exception')
    f.handoff('ready', 'f'.repeat(40), null)
    f.handoff('ready', f.head, null, 102)
    assert.equal((await inspect()).entries.all[0]?.intervention?.post.sequence, mail.sequence)
    f.handoff('ready', f.head, null)
    assert.equal((await inspect()).entries.all[0]?.intervention, null)
    f.handoff('ci-blocked', 'f'.repeat(40), null)
    const unknown = f.handoff('ci-blocked', undefined, null)
    const last = await inspect()
    assert.equal(last.entries.all[0]?.intervention, null)
    assert.equal(last.entries.all.length, 1)
    assert.equal(last.snapshot.board.find((p) => p.sequence === unknown.sequence)?.ciState, 'unconfirmed')
  }
})

test('a late CI handoff survives the board window without reviving settled questions or unrelated work', async () => {
  const f = deliveryCatalogFixture(55)
  const closed = f.handoff('ci-blocked')
  Object.assign(closed, { created_at: f.at + 3_000, type: 'question', subject: '早前提问' })
  const blocked = f.handoff('ci-blocked', f.head, null)
  const other = f.input.rows[0]!
  f.handoff('ready', f.head, other)
  for (let i = 0; i < 45; i++) Object.assign(f.handoff('ready', undefined, other), { type: 'message', subject: '执行中' })
  const { snapshot, entries } = deliveryList(await f.projectView(true))
  assert.equal(snapshot.inboxScope.postsLimited, true)
  assert.equal(entries.all.filter((item) => item.intervention).length, 1)
  const [entry] = entries.all
  assert.equal(entry?.title, f.title)
  assert.deepEqual(entry?.linkedInterventions?.map(({ post }) => post.sequence), [blocked.sequence])
  assert.equal(entry?.delivery?.attempts[0]?.ended, true)
  assert.equal(entry?.delivery?.attempts[0]?.report.state, 'delivered')
})

test('concurrent current CI failures are not trimmed as ordinary activity', async () => {
  const f = deliveryCatalogFixture(41)
  for (const [i, owner] of f.input.rows.slice(0, 41).entries()) {
    const number = 200 + i
    f.report(owner, '交付提交 ' + f.head + ' ' + ['https:', '', 'github.com', 'demo/change', 'pull', number].join('/'))
    f.handoff('ci-blocked', f.head, null, number)
  }
  const { entries } = deliveryList(await f.projectView(true))
  const pending = entries.all.filter((entry) => entry.intervention)
  assert.equal(pending.length, 41)
  assert.equal(new Set(pending.map((entry) => entry.intervention?.post.id)).size, 41)
  assert.ok(pending.every((entry) => !entry.guidance.isWaitingOnHuman))
})

test('multiple rounds on one version retain applicability and the most recent verdict', async () => {
  const f = deliveryResumptionFixture()
  f.addReview(f.parent, 3, 6, 'fail', undefined, f.firstPass.head)
  const { entries } = deliveryList(await f.projectView(true, false, f.proofs))
  const entry = entries.all.find((item) => item.title === f.title)!
  assert.equal(entry.delivery?.currentHead, f.firstPass.head)
  assert.deepEqual(entry.delivery?.reviews.map((r) => [r.status, r.applicability]),
    [['fail', 'current'], ['pass', 'current'], ['fail', 'historical']])
  assert.notEqual(entry.result, 'reviewed')
  assert.equal(entry.guidance.isWaitingOnHuman, false)
})

test('a live dispatch can report a blocker before its first known commit without proving a version', async () => {
  const f = deliveryCatalogFixture(0)
  f.input.incompleteInventory = true
  Object.assign(f.parent, { status: 'running', completed_at: null })
  const mail = f.handoff('ci-blocked')
  mail.subject = '[ci-blocked] CI check failed on PR #101'
  const { entries } = deliveryList(await f.projectView(true))
  assert.equal(entries.all[0]?.intervention?.post.sequence, mail.sequence)
  assert.equal(entries.all[0]?.intervention?.post.head, null)
  assert.equal(entries.all[0]?.guidance.isWaitingOnHuman, false)
})

test('two tasks claiming one PR and commit leave the watcher message unassigned', async () => {
  const f = deliveryCatalogFixture(0)
  const other = f.task('task_other', '另一次派工')
  f.input.rows.push(other)
  f.report(other, String(f.input.mail[0]!.body))
  const blocked = f.handoff('ci-blocked', f.head, null)
  const { entries, snapshot } = deliveryList(await f.projectView(true))
  const post = snapshot.board.find((item) => item.sequence === blocked.sequence)
  assert.equal(entries.all.length, 2)
  assert.equal(queryDeliveryEntries(entries, { query: f.head.slice(0, 8), filter: 'all', page: 0 }).total, 2)
  assert.ok(entries.all.every((entry) => !entry.intervention))
  assert.equal(post?.ciState, 'unconfirmed')
  assert.equal(post?.taskId, null)
  assert.match(post!.body, /build failed/)
})

test('inline candidate labels disambiguate a base but conflicting declarations stay unknown', async () => {
  const f = deliveryCatalogFixture(0)
  const prefix = f.head.slice(0, 7)
  for (const [body, known] of [
    ['已回报，候选 ' + f.head + '，冻结基线 ' + f.base, true],
    ['已在冻结基线' + f.base + '上提交候选`' + prefix + '`。', true],
    ['修复完成，从候选' + prefix + '向目标基线' + f.base + '提交。', true],
    ['Candidate HEAD: `' + prefix.toUpperCase() + '`\nDelivered commit: ' + f.head, true],
    ['以旧候选 ' + f.base + ' 为基线，交付提交 ' + prefix, true],
    ['完成交付并推送提交 ' + prefix + '。', true],
    ['已推送 ' + prefix + '，提交 PR。', true],
    ['候选 ' + f.base + '，候选提交 ' + f.head, false],
    ['候选：`' + f.head + '`、`' + f.base + '`', false],
    ['Candidate HEAD: ' + f.head + ' or ' + f.base, false],
    ['比较 ' + f.base + ' 与 ' + f.head, false],
    ['冻结基线是 ' + f.head, false],
    ['基于候选 ' + f.head + '开展排查，未实施。', false],
    ['以候选' + f.head + '作为冻结基线。', false],
    ['Prior Candidate HEAD: ' + f.head, false],
    ['回报记录号 ' + f.head, false],
    ['报告已送达', false]
  ] as const) {
    f.input.mail[0]!.body = body
    const record = (await f.projectView(true)).view.deliveryCatalog!.records[0]!
    assert.equal(record.currentHead, known ? f.head : null, body)
    assert.equal(record.reviews[0]?.applicability, known ? 'current' : 'unknown', body)
  }
})

test('report wording changes review applicability and reception only when the delivered version is clear', async (t) => {
  const f = deliveryRevisionFixture()
  const candidate = f.final.head.slice(0, 7)
  const base = f.firstPass.head.slice(0, 7)
  const rejected = f.rejected
  const history = parseTargetHistory('refs/remotes/origin/main', [
    'bb'.repeat(20), `${f.firstPass.head} ${f.final.head}`, f.at / 1000 + 100, 'Merge pull request #102 from demo/topic'
  ].join('\t'))
  assert.equal(reportedVersion(`候选 ${candidate}，已推送 ${f.final.head}。`), f.final.head)
  for (const [body, known] of [
    [`候选 ${candidate}，已推送 ${rejected}。`, false],
    [`候选 ${rejected} 退回，现已推送提交 ${candidate}。`, false],
    [`以候选 ${candidate} 作为目标基线。`, false],
    [`以候选 ${base} 作为目标基线，交付提交 ${candidate}。`, true],
    [`候选 ${candidate} 仅作基线，未实施。`, false],
    [`非候选 ${candidate}，待确认。`, false],
    [`并非当前候选 ${candidate}。`, false],
    [`Candidate HEAD: ${candidate} / ${rejected}.`, false],
    [`候选：${candidate}/${rejected}。`, false],
    [`候选：${candidate}；${rejected}。`, false],
    [`Slice 1 候选提交为 ${candidate}，冻结基线为 ${base}。`, true],
    [`**Candidate HEAD:** \`${candidate}\` (base ${base})`, true],
    [`Candidate HEAD = ${candidate}, base = ${base}.`, true],
    [`候选提交为：${candidate}。`, true],
    [`以“候选 ${candidate}”作为目标分支的基线。`, false],
    [`候选是（\`${candidate}\`）。此前已推送 ${rejected}。`, true],
    [`候选 ${candidate}，20261226 已验证。`, true],
    [`候选 ${candidate}，${base} 为参考基线。`, true],
    [`候选 ${candidate}，已推送 ${f.final.head}。`, true],
    [`附件列出此前所有候选\n${candidate} 为测试记录编号。`, false],
    [`Candidate\nHEAD: ${candidate}`, false],
    [`候选 ${candidate}，\n${rejected}。`, true]
  ] as const) {
    await t.test(body, async () => {
      f.reportBody(f.rescue, `${body}\n已开 PR ${f.pr(102)}`)
      const projection = await f.projectView(true, false, f.proofs)
      const records = projection.view.deliveryCatalog!.records
      const record = records.find(({ pr }) => pr === 102)!
      assert.equal(record.reportedHead, known ? f.final.head : null)
      assert.equal(record.reviews[0]?.applicability, known ? 'current' : 'unknown')
      applyDeliveryReceptions(records, projection.sources.prClaims!, history)
      assert.equal(record.acceptance?.sourceHead ?? null, known ? f.final.head : null)
      const delivery = deliveryList(projection).entries.all.find((item) => item.delivery?.pr === 102)!
      assert.equal(delivery.result, known ? 'merged' : 'reported')
      assert.equal(delivery.guidance.isWaitingOnHuman, false)
    })
  }
})

test('report table padding is ignored up to the report length limit', () => {
  const padding = ' '.repeat(16_000)
  assert.equal(reportedVersion(`| 候选${padding}| 见说明 |\n其他记录`), null)
  assert.equal(reportedVersion(`Candidate HEAD:${padding}`), null)
})

test('an abbreviated report cannot cover two commits even when one of the reviews passed', async () => {
  const f = deliveryRevisionFixture()
  const prefix = f.final.head.slice(0, 7)
  const other = prefix + 'f'.repeat(33)
  f.addReview(f.rescue, 4, 6, 'fail', undefined, other)
  const read = async () => (await f.projectView(true, false, f.proofs)).view.deliveryCatalog!.records.find(({ pr }) => pr === 102)!
  const ambiguous = await read()
  assert.equal(ambiguous.reportedHead, null)
  assert.equal(ambiguous.currentHead, null)
  assert.deepEqual(ambiguous.reviews.map(({ applicability }) => applicability), ['unknown', 'unknown', 'historical', 'historical'])
  f.reportBody(f.rescue, `Candidate HEAD: ${prefix}. Delivered commit: ${f.final.head}. ${f.pr(102)}`)
  const exact = await read()
  assert.equal(exact.reportedHead, f.final.head)
  assert.deepEqual(exact.reviews.map(({ applicability }) => applicability), ['historical', 'current', 'historical', 'historical'])
  const live = (await f.projectView(true, true, f.proofs, f.rescue, other)).view.deliveryCatalog!.records.find(({ pr }) => pr === 102)!
  assert.equal(live.reportedHead, f.final.head)
  assert.equal(live.currentHead, other)
  assert.deepEqual(live.reviews.map(({ applicability }) => applicability), ['current', 'historical', 'historical', 'historical'])
})

test('a recycled delivery keeps its own reported version, searchable history and reception scope', async () => {
  const f = deliveryRevisionFixture()
  const target = 'refs/remotes/origin/main'
  const received = 'bb'.repeat(20)
  const history = parseTargetHistory(target, [
    received, `${f.firstPass.head} ${f.final.head}`, f.at / 1000 + 100, 'Merge pull request #102 from demo/topic'
  ].join('\t'))
  for (const mode of ['archived', 'live', 'reversed']) {
    const live = mode !== 'archived'
    if (mode === 'reversed') f.input.timeline?.reverse()
    const projection = await f.projectView(true, live, f.proofs, f.rescue, f.final.head)
    const { records } = projection.view.deliveryCatalog!
    const second = records.find(({ pr }) => pr === 102)!
    assert.equal(second.currentHead, f.final.head)
    assert.deepEqual(second.reviews.map(({ status, applicability }) => [status, applicability]),
      [['pass', 'current'], ['fail', 'historical'], ['fail', 'historical']])
    assert.equal(second.acceptance?.method ?? null, null)
    const { entries } = deliveryList(projection)
    const search = (query: string) => queryDeliveryEntries(entries, { query, filter: 'all', page: 0 })
      .matches.map((entry) => entry.delivery?.pr)
    assert.deepEqual(search(f.base.slice(0, 7)), [])
    assert.deepEqual(search(f.firstPass.head.slice(0, 7)), [101])
    assert.deepEqual(search(f.rejected), [102])
    assert.deepEqual(search(f.final.head.slice(0, 7)), [102])
    assert.deepEqual(search(f.intermediate.slice(0, 7)), live ? [102] : [])
    assert.deepEqual(search(f.final.id), [102])
    assert.deepEqual(search('#102'), [102])
    applyDeliveryReceptions(records, projection.sources.prClaims!, history)
    assert.equal(second.acceptance?.sourceHead, f.final.head)
    assert.equal(records.find(({ pr }) => pr === 101)?.acceptance, null)
  }
  f.reportBody(f.rescue, `以冻结基线 ${f.final.head} 作为参照。已开 PR ${f.pr(102)}`)
  const projection = await f.projectView(true, false, f.proofs)
  const second = projection.view.deliveryCatalog!.records.find(({ pr }) => pr === 102)!
  applyDeliveryReceptions(projection.view.deliveryCatalog!.records, projection.sources.prClaims!, history)
  assert.equal(second.acceptance, null)
  assert.equal(second.currentHead, null)
  assert.equal(second.reviews[0]?.applicability, 'unknown')
  assert.equal(deliveryList(projection).entries.all.find((item) => item.delivery?.pr === 102)?.guidance.isWaitingOnHuman, false)
})

for (const same of [true, false]) test(`confirmed circuit handoff before review (same tree: ${same})`, async () => {
  const f = deliveryCircuitFixture(same)
  assert.deepEqual(f.circuit, { circuitOpen: true, failures: 2 })
  const { entries, snapshot } = deliveryList(await f.projectCircuit())
  const entry = entries.all.find((item) => item.title === f.prior.task_title)!
  assert.equal(entries.all.length, 2)
  assert.deepEqual(entry.delivery?.reviews.map(({ applicability }) => applicability), ['historical', 'historical'])
  const history = circuitHistory(snapshot, entry)!
  assert.match(history.title, /前提存疑.*熔断.*codex 已接手，执行中。无需你操作/)
  assert.match(history.rows.join('\n'), /运行记录 · codex \/ astra · high\n仅请求 · codex \/ astra · max/)
  assert.equal(entry.guidance.isWaitingOnHuman, false)
  assert.equal(deriveStageRulerModel(snapshot, entry).currentStageIndex, 1)
  assert.deepEqual(deriveOwnershipCapsules(snapshot, entry).map(({ summary }) => summary),
    ['codex · astra · high', '暂无本次独审记录'])
  const done = deliveryList(await deliveryCircuitFixture(same, true).projectCircuit())
  const result = done.entries.all.find((item) => item.id === entry.id)!
  assert.match(circuitHistory(done.snapshot, result)!.title, /熔断.*接手，已回报完成/)
  assert.deepEqual(result.delivery?.reviews.map(({ applicability }) => applicability), ['current', 'historical', 'historical'])
  assert.equal(result.delivery?.pr, 102)
  const ruler = deriveStageRulerModel(done.snapshot, result)
  assert.equal(ruler.stages[3]!.state, 'pass')
  assert.equal(ruler.currentStageIndex, 2)
  for (const state of [snapshot, done.snapshot]) {
    assert.notEqual(pickPrimarySituation(state).kind, 'circuit')
    assert.notEqual(headerStatus(state).tone, 'danger')
  }
})

test('circuit handoff uses complete run evidence, issue-scoped assignments and ignores ordinary field names', async () => {
  for (const done of [false, true]) {
    const f = deliveryCircuitFixture(false, done)
    f.input.emptyRun = true
    f.rescue.spec = f.rescue.spec.replace('`tier=L2`.', '`tier=L2`, issue=`#42`.') + '\n核对 task_id、task_kind 和 ctx_key。'
    const { entries, snapshot } = deliveryList(await f.projectCircuit())
    assert.equal(snapshot.runCoverage?.identifiedComplete, false)
    assert.equal(entries.all.length, 2)
    const entry = entries.all.find((item) => item.title === f.prior.task_title)!
    assert.match(circuitHistory(snapshot, entry)!.title, /已接手/)
  }
})

test('circuit handoff survives waiting on a bound review, not a stale or unrelated request', async () => {
  const f = deliveryCircuitFixture(false, true)
  const review = f.input.rows.find(({ id }) => id === 'task_review_5')!
  Object.assign(review, { status: 'running', completed_at: null, result: {} })
  Object.assign(f.rescue, { status: 'dispatched', completed_at: null, result: {} })
  f.input.activity = 'waiting'
  f.input.mail = f.input.mail.filter(({ from_handle }) => !['tty_review_5', 'tty_second_rescue'].includes(String(from_handle)))
  f.metrics.rows.pop()
  f.proofs.reports.delete(`${f.final.head}:${f.final.id}`)
  const { entries, snapshot } = deliveryList(await f.projectCircuit())
  assert.equal(entries.all.length, 2)
  const entry = entries.all.find((item) => item.title === f.prior.task_title)!
  assert.match(circuitHistory(snapshot, entry)!.title, /已接手，等待独审/)
  assert.notEqual(entry.guidance.decisionKind, 'circuit')
  const moved = await f.projectView(true, true, f.proofs, f.rescue, '7'.repeat(40))
  assert.equal(deliveryList(moved).entries.all.length, 3)
  review.spec = review.spec.replace('b4b4b4', 'b3b3b3')
  const conflicting = await f.projectCircuit()
  assert.equal(deliveryList(conflicting).entries.all.length, 3)
  review.spec = review.spec.replace('b3b3b3', 'b4b4b4')
  review.status = 'failed'
  assert.equal(deliveryList(await f.projectCircuit()).entries.all.length, 3)
})

test('circuit handoff starts in development despite previous receipts or missing required checks', async () => {
  for (const same of [true, false]) {
    const f = deliveryCircuitFixture(same)
    const projection = await f.projectCircuit()
    const slice = projection.slices.find((item) => !item.circuitOpen)!
    if (same) Object.assign(slice, { verify: 'pass', verifyHead: '44444444', verifiedAt: f.prior.completed_at - 1000 })
    else slice.deliveryGaps = ['缺失检查 · doctor、drive']
    const { entries, snapshot } = deliveryList(projection)
    const entry = entries.all.find((item) => item.title === f.prior.task_title)!
    assert.equal(deliveryStage(snapshot, entry).label, '实现中')
    assert.equal(deriveStageRulerModel(snapshot, entry).currentStageIndex, 1)
    assert.notEqual(deriveRootCauseModel(snapshot, entry).kind, 'verify-issue')
    assert.match(entry.guidance.action, /完成修改后/)
    assert.notEqual(entry.slice?.verify, 'pass')
    const failed = deliveryList({ ...projection, slices: [{ ...slice, verify: 'fail', verifiedAt: f.rescue.created_at + 1000 }] })
    assert.notEqual(deliveryStage(failed.snapshot, failed.entries.all.find((item) => item.id === entry.id)!).label, '实现中')
  }
})

test('same-engine executors stay distinct, and a requested model is not runtime evidence', async () => {
  const f = deliveryCircuitFixture()
  f.input.launches.set(f.prior.id, { runtime: { source: 'admitted', agent: 'codex', model: 'astra', effort: 'high' } })
  const { snapshot, entries } = deliveryList(await f.projectCircuit())
  const entry = entries.all.find((item) => item.title === f.prior.task_title)!
  const history = circuitHistory(snapshot, entry)!
  assert.match(history.title, /原执行者（派工 1） codex.*新执行者（派工 2） codex/)
  assert.match(history.rows.join('\n'), /派工 1 · 原执行结束 · 原实施树[\s\S]*派工 2 · 接手派工 · 救援树/)
  f.input.launches.set(f.rescue.id, { launch: { requested: { agent: 'codex', model: 'astra', effort: 'max' } } })
  const requested = deliveryList(await f.projectCircuit())
  const summary = circuitHistory(requested.snapshot, requested.entries.all.find((item) => item.id === entry.id)!)!
  assert.doesNotMatch(summary.title, /新执行者.*codex|max/)
  assert.match(summary.rows.join('\n'), /仅请求 · codex \/ astra · max/)
})

test('circuit handoff needs a direct instruction, matching dispatch evidence and execution, not plans or proximity', async () => {
  const cases: Record<string, (f: ReturnType<typeof deliveryCircuitFixture>) => void> = {
    planned: ({ rescue }) => { rescue.spec = rescue.spec.replace('接手', '计划接手') },
    quoted: ({ rescue }) => { rescue.spec = rescue.spec.replace('接手', '仅引用下列背景：\n接手') },
    reference: ({ rescue }) => { rescue.spec = rescue.spec.replace(/接手 .+\n/, '') },
    competing: ({ rescue }) => { rescue.spec += '\n接手 task_another (ctx_another)' },
    report: ({ rescue }) => { rescue.spec = rescue.spec.replace('b4b4b4', 'b3b3b3') },
    context: ({ input }) => { input.rescue = false },
    oldContext: ({ input }) => { input.circuitOwner = null },
    dispatch: ({ rescue }) => { Object.assign(rescue, { dispatch_id: 'ctx_wrong' }) },
    workspace: ({ prior }) => { Object.assign(prior, { workspaceId: 'other' }) },
    dispatchConflict: ({ input, rescue }) => { input.rows.push({ ...rescue }) },
    wrongParent: ({ rescue, parent }) => { rescue.parent_id = parent.id },
    partial: ({ metrics }) => { metrics.state = 'partial' },
    beforeStop: ({ prior }) => { prior.completed_at -= 5000 },
    incompleteInventory: ({ input }) => { input.incompleteInventory = true },
    followUp: ({ input, rescue }) => { input.followUps.set(rescue.id, 'ctx_other') },
    waiting: ({ input }) => { input.activity = 'waiting' },
    idle: ({ input }) => { input.activity = 'idle' },
    starting: ({ input }) => { input.activity = 'starting' },
    noReport: ({ input, prior }) => { input.mail = input.mail.filter((row) => row.id !== prior.result.messageId) },
    noReview: ({ proofs }) => { proofs.reports.delete(`${'3'.repeat(40)}:${'b3'.repeat(6)}`) },
    noPremise: ({ metrics }) => { delete metrics.rows[7]!.premise_suspect },
    differentIssue: ({ metrics }) => { metrics.rows[5]!.issue_ref = '#401' },
    reset: ({ metrics, root, at }) => { metrics.rows.splice(6, 0, { repo: root, status: 'CIRCUIT_UNLOCK', verdict: '', verified_at: at + 36_500 }) }
  }
  for (const [name, change] of Object.entries(cases)) {
    const f = deliveryCircuitFixture()
    change(f)
    const { entries, snapshot } = deliveryList(await f.projectCircuit())
    assert.ok(entries.all.every((entry) => !circuitHistory(snapshot, entry)?.title.includes('已接手')), name)
    assert.ok(entries.all.some((entry) => entry.title === f.title), name)
  }
})

test('unconfirmed takeover retains the live circuit; confirmed takeover preserves independent decisions and current blockers', async () => {
  const f = deliveryCircuitFixture()
  f.input.activity = 'idle'
  const waiting = deliveryList(await f.projectCircuit())
  const stopped = waiting.entries.all.find((entry) => entry.title === f.prior.task_title)!
  assert.match(circuitHistory(waiting.snapshot, stopped)!.title, /熔断停工。接手待核实/)
  assert.equal(stopped.guidance.decisionKind, 'circuit')
  assert.ok(waiting.entries.all.some((entry) => entry.delivery?.gaps.some((gap) => gap.includes('交接待核实'))))
  f.input.activity = 'working'
  const { snapshot } = deliveryList(await f.projectCircuit())
  const old = snapshot.slices.find((slice) => slice.circuitOpen)!
  const active = snapshot.slices.find((slice) => slice !== old)!
  const gate = { kind: 'gate1' as const, id: 'independent', sliceKey: old.key, label: old.label,
    question: '另一项规划需要确认', runId: 'run', taskId: 'another-task' }
  const blocked = { ...snapshot, projectDecisions: [gate], slices: [old, { ...active, circuitOpen: true, unlockable: false }] }
  const targets = buildDeliveryEntries(blocked, buildProgressLedger(blocked), 'all').all
  assert.equal(personalDecisions(blocked).length, 1)
  assert.equal(targets.filter((entry) => entry.id === stopped.id).length, 1)
  const current = targets.find((entry) => entry.id === stopped.id)!
  assert.equal(deriveRootCauseModel(blocked, current).kind, 'circuit')
  assert.doesNotMatch(circuitHistory(blocked, current)!.title, /无需你操作/)
  assert.equal(current.slice?.unlockable, false)
  const independent = { ...snapshot, alerts: [...snapshot.alerts, { kind: 'gate1' as const, slice: old.key }] }
  assert.equal(pickPrimarySituation(independent).kind, 'gate1')
  const planning = buildDeliveryEntries(independent, buildProgressLedger(independent), 'all').all
  assert.equal(planning.find((entry) => entry.slice?.key === old.key)?.guidance.decisionKind, 'gate')
  const stageGate = { ...snapshot, slices: [{ ...old, tier: 'L3' as const, stage: 0 as const }, active] }
  const staged = buildDeliveryEntries(stageGate, buildProgressLedger(stageGate), 'all').all
  assert.equal(staged.find((entry) => entry.slice?.key === old.key)?.guidance.decisionKind, 'gate')
  const partial = { ...snapshot, slices: [{ ...old, lastRound: null }, active] }
  assert.equal(pickPrimarySituation(partial).kind, 'circuit')
  assert.ok(buildDeliveryEntries(partial, buildProgressLedger(partial), 'all').all.some((entry) => entry.slice?.key === old.key))
  const other = { ...old, lastRound: { round: 4, head: '77777777', status: 'REJECTED', verdict: 'FAIL',
    reasonCode: null, at: snapshot.at! + 1 } }
  const reopened = { ...snapshot, slices: [other, active] }
  const distinct = buildDeliveryEntries(reopened, buildProgressLedger(reopened), 'all').all
  assert.equal(distinct.filter((entry) => entry.id === stopped.id).length, 1)
  assert.equal(distinct.find((entry) => entry.slice?.key === other.key)?.guidance.decisionKind, 'circuit')
})

test('a later formal review can corroborate an existing rescue without a short handoff instruction', async () => {
  const f = deliveryCircuitFixture(false, true)
  f.rescue.spec = f.rescue.spec.replace(/接手 .+\n/, '保留原交付边界，核对 task_id 完成剩余修复。\n')
  const { snapshot, entries } = deliveryList(await f.projectCircuit())
  const entry = entries.all.find((item) => item.title === f.prior.task_title)!
  assert.match(circuitHistory(snapshot, entry)!.title, /已接手，已回报完成/)
  assert.equal(entry.delivery?.pr, 102)
})

test('a bound rescue can name the failed attempt before requesting a new review', async () => {
  const f = deliveryResumptionFixture()
  const prior = f.input.rows.find((item) => item.id === 'task_second_initial')!
  f.input.rows = f.input.rows.filter((row) => row.id !== 'task_review_5')
  f.input.mail = f.input.mail.filter((row) => !['tty_review_5', 'tty_second_rescue'].includes(String(row.from_handle)))
  Object.assign(f.rescue, { status: 'running', completed_at: null, result: {} })
  const spec = f.rescue.spec
  const inspect = async () => deliveryList(await f.projectView(true, true, f.proofs, f.rescue))
  f.rescue.spec = spec + '\n接手 ' + prior.id + ' (ctx_second_initial)'
  assert.equal((await inspect()).entries.all.length, 3)
  f.input.priorOwner = prior
  assert.equal((await inspect()).entries.all.length, 3)
  f.input.rescue = true
  const { entries } = await inspect()
  assert.equal(entries.all.length, 2)
  const entry = entries.all.find((item) => item.title === prior.task_title)!
  assert.deepEqual(entry.delivery?.attempts.map(({ ended }) => ended), [true, false])
  assert.deepEqual(entry.delivery?.reviews.map(({ applicability }) => applicability), ['historical', 'historical'])
  f.rescue.spec = spec + '\n接手 ' + prior.id + ' (ctx_second_initial_other)'
  assert.equal((await inspect()).entries.all.length, 3)
})

test('a later formal follow-up retains the circuit stop and names the actual rescue separately', async () => {
  const f = deliveryFollowUpFixture()
  f.initial.completed_at += 5000
  f.input.mail.find((mail) => mail.id === f.initial.result.messageId)!.created_at = f.initial.completed_at - 100
  f.metrics.rows[7]!.premise_suspect = '共享前提'
  const { entries, snapshot } = deliveryList(await f.projectView(true, true, f.proofs, f.rescue, f.latest.head))
  const entry = entries.all.find((item) => item.title === f.initial.task_title)!
  const history = circuitHistory(snapshot, entry)!
  assert.match(history.title, /熔断停工.*派工 2.*已接手.*派工 3.*已回报完成/)
  assert.match(history.rows.join('\n'), /接手派工[\s\S]*后续派工[\s\S]*第 1 轮 · 通过/)
})

test('a formally reported follow-up reusing a terminal retains one PR, three attempts and four review rounds', async () => {
  const f = deliveryFollowUpFixture()
  for (let i = 0; i < 6; i++) {
    f.input.rows.push(f.task('task_later_' + i, '后来已结算派工', f.next.completed_at + 1000 + i))
  }
  for (let i = 0; i < 45; i++) {
    Object.assign(f.handoff('ready'), { type: 'message', subject: '刷新后的普通消息' })
  }
  for (const selected of [true, false]) for (const live of [true, false]) {
    const projection = await f.projectView(selected, live, f.proofs, f.rescue, f.latest.head)
    const { entries } = deliveryList(projection)
    const search = (query: string) => queryDeliveryEntries(entries, { query, filter: 'all', page: 0 }).matches
    const [entry] = search('#102')
    assert.ok(entry?.delivery, 'the PR is owned by the completed delivery')
    const delivery = entry.delivery
    assert.equal(search('#102').length, 1)
    assert.equal(delivery.currentHead, f.latest.head)
    assert.equal(delivery.reportedHead, f.latest.head)
    assert.equal(delivery.acceptance, null)
    assert.deepEqual(delivery.attempts.map(({ report }) => report.state), ['delivered', 'delivered', 'delivered'])
    for (const { report } of delivery.attempts) {
      assert.ok(report.state === 'delivered' && projection.view.board.some(({ id, deliveryId }) =>
        id === report.postId && deliveryId === delivery.id))
    }
    assert.deepEqual(delivery.attempts.slice(1).map(({ version }) => version?.reported), [f.final.head, f.latest.head])
    assert.equal(delivery.attempts[2]?.followUpOf, delivery.attempts[1]?.dispatchId)
    assert.ok(entry.task?.priorTaskIds?.includes(delivery.attempts[1]!.taskId))
    assert.deepEqual(delivery.reviews.map(({ round, status, applicability }) => [round, status, applicability]),
      [[1, 'pass', 'current'], [3, 'pass', 'historical'], [2, 'fail', 'historical'], [1, 'fail', 'historical']])
    for (const query of [f.latest.head.slice(0, 7), f.final.head.slice(0, 7), f.final.id, f.latest.id]) {
      assert.deepEqual(search(query).map(({ id }) => id), [entry.id])
    }
    assert.equal(entry.slice !== null, live)
  }
})

test('a shared terminal and PR cannot settle a conflicting or unread follow-up relation', async () => {
  for (const mode of ['no pointer', 'invalid pointer', 'self', 'cycle', 'fork', 'different PR', 'other repository', 'old version',
    'exercise', 'late', 'impostor', 'wrong recipient', 'changed body', 'duplicate message ID', 'wrong dispatch', 'detail budget']) {
    const f = deliveryFollowUpFixture()
    const mail = f.input.mail.find(({ id }) => id === f.next.result.messageId)!
    const edges = f.input.followUps
    switch (mode) {
      case 'no pointer': edges.delete(f.next.id); break
      case 'invalid pointer': edges.set(f.next.id, 'unrecognized predecessor'); break
      case 'self': edges.set(f.next.id, 'ctx_followup'); break
      case 'cycle': edges.set(f.rescue.id, 'ctx_followup'); break
      case 'fork': {
        const fork = f.task('task_fork', '并行续派', f.at + 95_000)
        edges.set(fork.id, 'ctx_second_rescue')
        f.input.rows.push(fork)
        break
      }
      case 'different PR': mail.body = `已推送 ${f.latest.head}，${f.pr(103)}`; break
      case 'other repository': mail.body = `已推送 ${f.latest.head}，https://github.com/example/other/pull/102`; break
      case 'old version': mail.body = `已推送 ${f.final.head}，${f.pr(102)}`; break
      case 'exercise': f.next.spec = '[Explore]\n纸面推演'; break
      case 'late': mail.created_at = f.next.completed_at + 1000; break
      case 'impostor': mail.from_handle = 'tty_candidate'; break
      case 'wrong recipient': mail.to_handle = 'tty_candidate'; break
      case 'changed body': f.next.result.body = '实际收件的正文'; break
      case 'duplicate message ID': f.input.mail.push({ ...mail, sequence: 100 }); break
      case 'wrong dispatch': Object.assign(mail.payload as object, { dispatchId: 'ctx_second_rescue' }); break
      case 'detail budget':
        for (let i = 0; i < 8; i++) {
          f.input.rows.push({ ...f.task('task_extra_' + i, '其他执行'), status: 'running' })
        }
        break
    }
    const { view } = await f.projectView(true, true, f.proofs, f.rescue, f.latest.head)
    const records = view.deliveryCatalog!.records
    const previous = records.find(({ reviews }) => reviews.some(({ id }) => id === f.final.id))!
    assert.ok(previous, mode)
    assert.equal(previous.currentHead, previous.reportedHead ?? null, mode)
    assert.equal(previous.acceptance, null, mode)
    assert.ok(!previous.reviews.some(({ id }) => id === f.latest.id), mode)
    assert.ok(!records.some(({ attempts }) => attempts.some(({ followUpOf }) => followUpOf)), mode)
    if (['no pointer', 'self', 'cycle', 'fork', 'old version'].includes(mode)) {
      assert.equal(previous.pr, null, mode)
      assert.ok(previous.gaps.some((gap) => gap.includes('冲突')), mode)
    }
    if (mode === 'different PR') {
      assert.equal(previous.pr, 102)
      assert.ok(records.some(({ pr }) => pr === 103))
    }
  }
})

test('a new follow-up on another terminal suspends the previous live binding before its first commit', async () => {
  const f = deliveryFollowUpFixture()
  const next = f.task('task_later_followup', '再次续派', f.next.completed_at + 1000)
  next.status = 'running'
  f.input.rows.push(next)
  f.input.followUps.set(next.id, 'ctx_followup')
  const projection = await f.projectView(true, true, f.proofs, f.rescue, f.latest.head)
  const prior = projection.view.deliveryCatalog!.records.find(({ pr }) => pr === 102)!
  assert.equal(prior.currentHead, f.latest.head)
  assert.equal(prior.attempts.length, 3)
  const task = [...projection.view.tasks, ...projection.view.deliveryCatalog!.extraTasks].find(({ id }) => id === prior.taskId)
  assert.equal(task?.detail?.sliceKey, null)
  assert.ok(projection.sources.project?.uncertainSlices.has(projection.slices[0]!.key))
})
