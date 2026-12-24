import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { parseMetrics } from './evidence.ts'
import { taskCoverage } from './fixtures/task-coverage.ts'
import { readOrchestration } from './orchestration.ts'
import { readInbox, swarmView } from './swarm.ts'
import type { InboxPostSource } from './swarm.ts'
import { emptySnapshot } from './protocol.ts'
import { openInterventions, resolveEffectiveTaskState } from './views/format.ts'

const key = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

async function project(fixture: ReturnType<typeof taskCoverage>, selected: string | null, archived = false) {
  const { cli, workspace } = fixture
  const signal = new AbortController().signal
  const source = await readOrchestration(cli, fixture.project, signal)
  const inbox = new Map<string, Record<string, unknown>[]>()
  for (const id of selected ? [selected] : [fixture.newest, fixture.older]) {
    inbox.set(id, (await readInbox(cli, id, signal))!)
  }
  const details = new Map<string, InboxPostSource>()
  const view = swarmView(source, selected, archived ? new Map() : new Map([[workspace, { path: null, label: '当前工作树', jump: null }]]),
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
    const { view, details } = await project(fixture, null)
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
    ask, { ...ask, sequence: 2, created_at: fixture.at + 1, from_handle: ask.to_handle, to_handle: ask.from_handle, type: 'reply' },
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
  const all = (await project(fixture, null)).view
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
