import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { parseMetrics } from './evidence.ts'
import { taskCoverage } from './fixtures/task-coverage.ts'
import { readOrchestration } from './orchestration.ts'
import { readInbox, swarmView } from './swarm.ts'
import type { InboxPostSource } from './swarm.ts'
import { emptyEvidence, emptySnapshot } from './protocol.ts'
import { partitionTaskAttemptChains } from './task-attempts.ts'
import { buildBoardThreads, buildKeyHandoffPlan, openInterventions, postConflictsWithTaskAttempt, resolveEffectiveTaskState } from './views/format.ts'
import { buildCausalChain, buildProgressLedger } from './views/progress.ts'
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
  const inbox = new Map<string, Record<string, unknown>[]>()
  for (const id of selected ? [selected] : [fixture.newest, fixture.older]) {
    inbox.set(id, (await readInbox(cli, id, signal))!)
  }
  const details = new Map<string, InboxPostSource>()
  const view = swarmView(source, selected, archived ? new Map() : new Map([[workspace, tree ?? { path: null, label: '当前工作树', jump: null }]]),
    parseMetrics(null), inbox, key, true, details)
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
