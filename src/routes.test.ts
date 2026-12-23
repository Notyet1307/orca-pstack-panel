import { assert, test } from 'orca/testing'
import { routeResponse } from './fixtures/routes.ts'
import { parseRoutes } from './route-query.ts'
import type { RouteAuthor } from './routes.ts'
import { swarmView } from './swarm.ts'
import type { WorktreeView } from './swarm.ts'
import type { MemberObservation, Orchestration, WorkerDetail } from './orchestration.ts'
import { parseMetrics } from './evidence.ts'
import { emptyEvidence } from './protocol.ts'
import type { Slice } from './protocol.ts'
import { resolveTaskSelection } from './views/task-detail.ts'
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
  const model = { engine: 'antigravity', model: 'gemini-4-carbon-high', effort: null }
  const member: MemberObservation = {
    workspace, dispatch, task: taskId, run: runId, session: null, terminal: null, handles: [],
    since: null, role: 'implementer', endpoint: null, owner: dispatch, settled: false, state: 'working',
    modelEvidence: {
      requested: { engine: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' },
      observed: model
    }
  }
  const currentTask = { id: taskId, run_id: runId, dispatch_id: dispatch, title: '实现导航',
    spec: '# 任务目标\n保护 /Users/example/private.txt 的调用边界', status: 'running' }
  const run = { id: runId, goal: null, at: null, coordinator: null, tasks: [currentTask], members: [member],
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
  function view() {
    const authors = new Map<string, RouteAuthor>()
    const result = swarmView(source, runId, trees, parseMetrics(null), new Map(), (id) => id, true,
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

test('all task selection modes respect scope changes and disappearing tasks', () => {
  const task = (id: string) => ({ id, title: id, summary: '', state: 'running',
    members: [], dependsOn: [], at: null, completedAt: null })
  const pending = { task: task('pending'), priority: 0 }
  const active = { task: task('active'), priority: 1 }
  const archived = { task: task('archived'), priority: 2 }
  const auto: TaskSelection = { scope: 'project/run/filter', choice: 'auto' }
  for (const options of [[], [archived], [active], [pending, active, archived], [pending, archived]]) {
    for (const scope of [auto.scope, 'new-project/other-run/other-filter']) {
      const fallback = options.find(({ priority }) => priority < 2)
      assert.equal(resolveTaskSelection(auto, scope, options).selected, fallback)
      for (const target of [active.task.id, archived.task.id]) {
        for (const choice of ['manual', 'closed'] as const) {
          const previous = { ...auto, choice, target }
          const match = options.find(({ task }) => task.id === target)
          const valid = scope === auto.scope && match !== undefined
          const current = resolveTaskSelection(previous, scope, options)
          assert.equal(current.selection.choice, valid ? choice : 'auto')
          assert.equal(current.selected, valid ? (choice === 'closed' ? undefined : match) : fallback)
        }
      }
    }
  }
})
