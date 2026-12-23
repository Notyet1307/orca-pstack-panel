import { assert, test } from 'orca/testing'
import { routeResponse } from './fixtures/routes.ts'
import { parseRoutes } from './route-query.ts'
import type { RouteAuthor } from './routes.ts'
import { swarmView } from './swarm.ts'
import type { WorktreeView } from './swarm.ts'
import type { MemberObservation, Orchestration, RunObservation, WorkerDetail } from './orchestration.ts'
import { parseMetrics } from './evidence.ts'
import { emptyEvidence, emptySnapshot } from './protocol.ts'
import type { Slice } from './protocol.ts'
import { buildProgressLedger } from './views/progress.ts'
import { buildDeliveryEntries, resolveDeliverySelection } from './views/task-detail.ts'
import type { TaskSelection } from './views/task-detail.ts'

test('route projection drops arbitrary diagnostics and rejects a malformed or future envelope', () => {
  const reason = '/Users/example/private/secret'
  const wire = routeResponse()
  const primary = wire.scenarios[0].tasks[0].review!.primary
  primary.status = 'recommended'
  primary.reason = reason
  const parsed = parseRoutes({ ...wire, private: reason })
  assert.ok(parsed)
  assert.doesNotMatch(JSON.stringify(parsed), /secret|Users/)
  assert.equal(parsed.scenarios[0].tasks[0].review?.primary.status, 'refused')
  assert.equal(parseRoutes({ ...wire, schema_version: 2 }), null)
  assert.equal(parseRoutes({ ...wire, scenarios: [wire.scenarios[0]] }), null)
  wire.scenarios[0].tasks[0].development.target = { cli: 'codex', model_id: reason }
  assert.equal(parseRoutes(wire), null)
  const author = { cli: 'pi', model: 'unrecognized', tier: 'L3' } as const
  const unknown = parseRoutes(routeResponse(author), author)
  assert.equal(unknown?.scenarios[0].existingReview?.primary.reason, 'author_family_required')
  assert.equal(unknown?.scenarios[0].existingReview?.fallback, null)
})

test('task preview requires a bound effective author and a worktree with no review history', () => {
  const runId = 'run_preview'
  const workspace = 'repo-a::/Users/example/project'
  const taskId = 'task_implement'
  const dispatch = 'ctx_implement'
  const sender = `dispatch:${dispatch}`
  const now = Date.now()
  const model = { engine: 'antigravity', model: 'gemini-4-carbon-high', effort: null }
  const member: MemberObservation = {
    workspace, dispatch, task: taskId, run: runId, session: null, terminal: sender, handles: [sender],
    since: null, role: 'implementer', endpoint: null, owner: dispatch, settled: false, state: 'working',
    modelEvidence: {
      requested: { engine: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' },
      observed: model
    }
  }
  const currentTask = { id: taskId, run_id: runId, dispatch_id: dispatch, title: '实现导航',
    spec: '# 任务目标\n保护 /Users/example/private.txt 的调用边界', status: 'running', created_at: now - 2000 }
  const run: RunObservation = { id: runId, goal: null, at: null, coordinator: null, tasks: [currentTask], members: [member],
    waitingGate1: [], foreignHandles: new Set<string>(), taskWorkspaces: new Set([workspace]), exclusive: true }
  const source: Orchestration = { runs: [run], runCount: 1, members: [member], state: 'available' }
  const slice: Slice = {
    ...emptyEvidence(), key: 'implementation', label: '演示工作树', main: false, head: 'aaaabbbb',
    tier: 'L3', stage: 1, implementation: 1, review: null, failures: null, failuresLowerBound: null, lastRound: null,
    receiptHead: null, verifyHead: null, unlocksUsed: null, unlockLimit: 2, runScope: 'current',
    verify: 'unknown', crossReview: 'unknown', decisions: 0, report: null, unlockable: false
  }
  const delivery = { dispatch: { run: runId, task: taskId, dispatch }, slice, reviewUnstarted: true }
  const trees = new Map<string, WorktreeView>([[workspace, { path: '/Users/example/project', label: '演示工作树',
    jump: 'workspace', runScope: 'current', delivery }]])
  const details = new Map<MemberObservation, WorkerDetail | null>()
  function view(report?: Record<string, unknown>) {
    const authors = new Map<string, RouteAuthor>()
    member.settled = Boolean(report)
    run.tasks = [report ? {
      ...currentTask, status: 'completed', completed_at: now,
      result: { provenance: 'worker_report', messageId: 'msg_completed', reportedBy: sender, completedBy: sender, outcome: 'succeeded' }
    } : currentTask]
    const inbox = new Map([[runId, report ? [{
      id: 'msg_completed', run_id: runId, sequence: 1, created_at: now - 1000, type: 'worker_done',
      from_handle: sender, to_handle: `run:${runId}`, subject: '已交卷', body: '本次执行结束',
      payload: { taskId, dispatchId: dispatch, outcome: 'succeeded', workerSettings: report }
    }] : []]])
    const result = swarmView(source, runId, trees, parseMetrics(null), inbox, (id) => id, true,
      undefined, undefined, details, authors)
    const task = result.tasks[0]
    assert.doesNotMatch(task.detail!.goal, /Users\/example/)
    return { task: task.detail!, author: authors.get(task.id) }
  }
  assert.equal(view().author, undefined, 'request and projection alone')
  details.set(member, { settings: { configured: model } })
  assert.deepEqual(view().author, { cli: 'antigravity', model: 'gemini-4-carbon-high', tier: 'L3' })
  details.set(member, { settings: {
    configured: model, runtime: { ...model, engine: 'codex', reported: true }
  } })
  assert.equal(view().author, undefined, 'conflicting effective sources')

  const google = { engine: 'pi', model: 'google-ai-ultra/gemini-4-carbon', effort: 'high' }
  const openai = { engine: 'pi', model: 'baizhi-responses/gpt-6.3-astra', effort: 'max' }
  member.modelEvidence.observed = { ...google, model: null }
  details.set(member, { settings: { configured: google } })
  const conflict = view({ configured: openai })
  assert.equal(conflict.task.report, '本次执行结束')
  assert.equal(conflict.author, undefined, 'completion cannot overwrite a conflicting launch configuration')
  details.set(member, { settings: { runtime: { ...google, reported: false } } })
  assert.equal(view({ runtime: openai }).author, undefined, 'runtime reports from different families conflict')
  member.modelEvidence.observed = google
  details.set(member, { settings: { configured: openai } })
  assert.equal(view().author, undefined, 'projection contradicts the configured family')
  member.modelEvidence.observed = { ...google, model: 'gemini-4-carbon' }
  details.set(member, { settings: { configured: google } })
  assert.equal(view().author?.model, google.model, 'a matching bare Pi model agrees with its provider-qualified record')
  member.modelEvidence.observed = { ...model, model: null }
  const claude = { ...model, model: 'claude-opus-5-5-high' }
  details.set(member, { settings: { configured: claude } })
  assert.deepEqual(view({ runtime: { engine: 'antigravity' } }).author,
    { cli: 'antigravity', model: claude.model, tier: 'L3' }, 'omitting the model leaves the known Anthropic identity intact')
  details.set(member, { settings: { runtime: { ...model, model: null, reported: false } } })
  assert.equal(view().author, undefined, 'multi-family CLI without a known model')

  member.modelEvidence.observed = model
  details.set(member, { settings: { configured: model } })
  delivery.reviewUnstarted = false
  assert.equal(view().author, undefined, 'previous review')
  delivery.reviewUnstarted = true
  currentTask.dispatch_id = 'ctx_retry'
  assert.equal(view().task.sliceKey, null, 'other attempt')
  assert.equal(view().author, undefined)
  currentTask.dispatch_id = dispatch
  trees.clear()
  assert.equal(view().task.sliceKey, null)
  assert.equal(view().author, undefined, 'retired run')
})

test('a queued task without worktree evidence remains in the active filter', () => {
  const snapshot = emptySnapshot()
  snapshot.tasks.push({
    id: 'queued', title: '等派工', summary: '', state: 'pending', members: [], dependsOn: [], at: null, completedAt: null,
    detail: { sliceKey: null, attemptMember: null, goal: '核对路由', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const { primary } = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'active')
  assert.equal(primary[0]?.task?.id, 'queued')
  assert.equal(primary[0]?.slice, null)
})

test('all task selection modes respect scope changes and disappearing tasks', () => {
  const snapshot = emptySnapshot()
  snapshot.tasks = ['blocked', 'running', 'cancelled'].map((state) => ({
    id: state, title: state, summary: '', state, members: [], dependsOn: [], at: null, completedAt: null,
    detail: { sliceKey: null, attemptMember: null, goal: state, report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  }))
  const { all } = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all')
  assert.deepEqual(all.map((entry) => entry.lane), ['pending', 'active', 'archived'])
  const [pending, active, archived] = all
  const auto: TaskSelection = { scope: 'project/run/filter', choice: 'auto' }
  for (const options of [[], [archived], [active], [pending, active, archived], [pending, archived]]) {
    for (const scope of [auto.scope, 'new-project/other-run/other-filter']) {
      const fallback = options[0]
      assert.equal(resolveDeliverySelection(auto, scope, options).selected, fallback)
      for (const target of [active.id, archived.id]) {
        for (const choice of ['manual', 'closed'] as const) {
          const previous = { ...auto, choice, target }
          const match = options.find(({ id }) => id === target)
          const valid = scope === auto.scope && match !== undefined
          const current = resolveDeliverySelection(previous, scope, options)
          assert.equal(current.collapsedTarget, valid && choice === 'closed' ? match : undefined)
          assert.equal(current.selection.choice, valid ? choice : 'auto')
          assert.equal(current.selected, valid ? (choice === 'closed' ? undefined : match) : fallback)
        }
      }
    }
  }
})
