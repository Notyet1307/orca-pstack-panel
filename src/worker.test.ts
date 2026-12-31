import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { MockHost } from 'orca/testing'
import type { PanelRequestContext } from 'orca/worker'
import { activateWorker } from './worker.ts'
import { readEvidence } from './evidence.ts'
import { createApplicabilityReader, createRouteReader, SANDBOX } from './kit.ts'
import type { KitProcess } from './kit.ts'
import { attachedMainMembers, normalizedRoster } from './graph-state.ts'
import { asRecord, CANVAS, CANVAS_INTENT_TTL, OPEN_CANVAS, PANEL, recordList } from './protocol.ts'
import { attachWatchers, ignoreReposPath } from './local.ts'
import type { CliQuery, WatchTarget } from './local.ts'
import type { Snapshot } from './protocol.ts'
import { buildDispatchGroups, formatSliceStageSummary, headerStatus, openInterventions, pickPrimarySituation, visibleSlices } from './views/format.ts'
import { buildProgressLedger, formatProgressTime } from './views/progress.ts'
import { buildDeliveryEntries, circuitHistory, deliveryIndex, deliveryStage, queryDeliveryEntries } from './views/task-detail.ts'
import { personalDecisions } from './views/lg-fusion-model.ts'
import { runHistory } from './fixtures/run-history.ts'
import { deliveryCatalogFixture, deliveryCircuitFixture, deliveryFollowUpFixture } from './fixtures/delivery-catalog.ts'
import { transferHistory } from './fixtures/terminal-transfer.ts'
import { routeResponse } from './fixtures/routes.ts'
import { parseRoutes } from './route-query.ts'
import type { HistoryFault } from './fixtures/run-history.ts'

const local = 'local'
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'storage:own', 'settings:own', 'notifications:show']
const caller = { panel: PANEL }
const head = 'a'.repeat(40)

async function fixture(run: (home: string, a: string, b: string) => Promise<void>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'swarm-worker-')))
  try {
    const roots = [join(home, 'alpha'), join(home, 'bravo')]
    for (const root of roots) {
      await mkdir(join(root, '.git'), { recursive: true })
      await writeFile(join(root, '.git/HEAD'), head + '\n')
      await writeFile(join(root, 'AGENTS.md'), '# Orca + pstack\n')
    }
    await run(home, roots[0], roots[1])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

function project(id: string, path: string, name: string) {
  return { id, path, name, hostId: local, kind: 'git' }
}

function workspace(id: string, repo: ReturnType<typeof project>) {
  return { id, projectId: repo.id, name: 'main', path: repo.path, branch: 'main', hostId: local, kind: 'worktree' }
}

function cliWorktree(ws: ReturnType<typeof workspace>) {
  const identity = ws.id.slice('identity:'.length)
  return { ...ws, id: `${ws.projectId}::${ws.path}`, projectId: `repo:${ws.projectId}`, repoId: ws.projectId, identity: { key: identity } }
}

function context(workspaceId: string) {
  return { workspaceId, branch: 'main', displayName: 'main', terminals: [] }
}

function reply(trees: unknown[]) {
  return { hostScope: { hostIds: [local] }, worktrees: trees, truncated: false }
}

test('route requests use the admitted project, discard late results and leave snapshots usable', () =>
  fixture(async (home, alpha, bravo) => {
    const projects = [project('project-a', alpha, '甲'), project('project-b', bravo, '乙')]
    const workspaces = projects.map((repo) => workspace(`identity:${repo.id}`, repo))
    let focused = workspaces[0]
    const host = mockHost({ capabilities, results: {
      'project.list': { projects, truncated: false },
      'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': () => context(focused.id),
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    } })
    const routes = parseRoutes(routeResponse())
    const calls: string[] = []
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    const background = Promise.withResolvers<void>()
    let holdBackground = false
    let rejectKit = false
    let stop: (() => void) | undefined
    const worker = await mountWorker({
      default: (api) => {
        stop = activateWorker(api, {
          home, watch: async () => { if (holdBackground) await background.promise },
          cli: async (query) => query.kind === 'trees' ? reply([
            { ...cliWorktree(workspaces.find((item) => item.path === query.projectPath)!), isMainWorktree: true }
          ]) : { workers: [], scope: { source: 'all' }, page: { total: 0 } },
          readRoutes: Object.assign(async (root: string) => {
            calls.push(root)
            if (root === alpha) { started.resolve(); await late.promise }
            if (rejectKit) throw new Error('/Users/private/credentials')
            return routes
          }, { invalidate() {} })
        })
      },
      deactivate: () => stop?.()
    }, { host })
    try {
      const first = await worker.request('swarm.refresh', undefined, caller)
      assert.deepEqual(calls, [])
      await assert.rejects(worker.request('swarm.routes', { revision: first.revision, repo: bravo } as never, caller))
      await assert.rejects(worker.request('swarm.routes', { revision: first.revision, model: 'injected' } as never, caller))
      assert.equal(await worker.request('swarm.routes', { revision: first.revision, taskId: '0'.repeat(24) }, caller), null)
      const stale = worker.request('swarm.routes', { revision: first.revision }, caller)
      await started.promise
      focused = workspaces[1]
      await worker.emit('workspace.changed', { context: context(focused.id) })
      const second = await worker.request('swarm.refresh', undefined, caller)
      assert.deepEqual(await worker.request('swarm.routes', { revision: second.revision }, caller), routes)
      late.resolve()
      assert.equal(await stale, null)
      assert.deepEqual(calls, [alpha, bravo])
      holdBackground = true
      await worker.emit('workspace.changed', { context: context(focused.id) })
      assert.deepEqual(await worker.request('swarm.routes', { revision: second.revision }, caller), routes,
        'same-project background activity alone does not invalidate the published snapshot')
      rejectKit = true
      assert.equal(await worker.request('swarm.routes', { revision: second.revision }, caller), null)
      assert.deepEqual(await worker.request('swarm.get', undefined, caller), second)
    } finally {
      late.resolve()
      background.resolve()
      await worker.deactivate()
    }
  }))

test('the route reader bounds calls, caches by project and author, and degrades on process errors', () =>
  fixture(async (home, alpha, bravo) => {
    const bin = join(home, 'ops/orca-pstack-kit/bin')
    const kit = join(bin, 'orca-kit')
    await mkdir(bin, { recursive: true })
    await writeFile(kit, '', { mode: 0o700 })
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await symlink(kit, join(home, '.local/bin/orca-kit'))
    const started = Array.from({ length: 4 }, () => Promise.withResolvers<void>())
    const callbacks: Parameters<KitProcess>[3][] = []
    const read = createRouteReader(home, (file, args, options, callback) => {
      assert.equal(file, SANDBOX)
      assert.match(args[1], /deny network\*/)
      assert.match(args[1], /deny file-write\*/)
      assert.deepEqual(args.slice(2, 8), [kit, 'models', 'routes', '--repo', options.cwd, '--assume-pi-gemini-enabled'])
      assert.equal(options.shell, false)
      assert.equal(options.timeout, 3000)
      assert.equal(options.maxBuffer, 128 * 1024)
      assert.equal(options.env?.HOME, home)
      assert.equal(options.env?.ORCA_MODEL_POOLS_FILE, undefined)
      callbacks.push(callback)
      started[callbacks.length - 1]?.resolve()
    })
    const projectQuery = read(alpha)
    assert.equal(read(alpha), projectQuery)
    const author = { cli: 'antigravity', model: 'gemini-4-carbon-high', tier: 'L3' } as const
    const actualQuery = read(alpha, author)
    await started[1].promise
    assert.equal(await read(bravo), null, 'third simultaneous request is bounded')
    read.invalidate()
    callbacks[0](null, JSON.stringify(routeResponse()), '')
    callbacks[1](Object.assign(new Error('private local diagnostics'), { killed: true }), '', '/Users/private')
    assert.equal(await projectQuery, null, 'a late answer cannot restore an invalidated entry')
    assert.equal(await actualQuery, null)
    assert.equal(callbacks.length, 2)
    const failed = read(bravo)
    await started[2].promise
    callbacks[2](Object.assign(new Error('private local diagnostics'), { killed: true }), '', '/Users/private')
    assert.equal(await failed, null)
    const retry = read(bravo)
    assert.notEqual(retry, failed, 'failed reads are evicted')
    await started[3].promise
    callbacks[3](null, JSON.stringify(routeResponse()), '')
    assert.ok(await retry, 'a failed process does not poison the cache')
  }))

test('a focus change fences a delayed old project, filters foreign rows and rejects forged frame messages', () =>
  fixture(async (home, alpha, bravo) => {
    const a = project('project-alpha', alpha, '甲')
    const b = project('project-bravo', bravo, '乙')
    const first = workspace('identity:wt2:local:alpha-main', a)
    const second = workspace('identity:wt2:local:bravo-main', b)
    let focused = first.id
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [a, b], truncated: false },
      'workspace.list': { workspaces: [first, second], truncated: false },
      'workspace.readContext': () => context(focused),
      'agents.list': { agents: [{ terminalId: 'terminal-private', agent: 'codex', title: 'secret title', state: 'working', stateStartedAt: Date.now() }] },
      'terminal.list': { terminals: [{ id: 'terminal-private' }], truncated: false },
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true },
      'statusBar.update': { ok: true }
    } })
    let released = false
    const signals: AbortSignal[] = []
    let alphaStarted!: () => void
    let releaseAlpha!: () => void
    const started = new Promise<void>((resolve) => { alphaStarted = resolve })
    const unblock = new Promise<void>((resolve) => { releaseAlpha = resolve })
    const cli = async (query: CliQuery) => {
      if (query.kind === 'workers') return { workers: [], scope: { source: 'all' }, page: { total: 0 } }
      if (query.kind !== 'trees') throw new Error('unexpected query')
      if (query.projectPath === alpha && !released) {
        alphaStarted()
        await unblock
      }
      const selected = query.projectPath === alpha ? first : second
      return reply([
        { ...cliWorktree(selected), displayName: 'main', isMainWorktree: true },
        { ...cliWorktree(first), id: 'foreign-id', displayName: 'foreign-SECRET', repoId: 'other' },
        { ...cliWorktree(selected), id: 'remote-id', displayName: 'remote-SECRET', hostId: 'ssh:other' }
      ])
    }
    const worker = await mountWorker({
      default: (api) => {
        const stop = activateWorker(api, {
          cli, home, watch: async (_targets, _change, signal) => { signals.push(signal) }
        })
        stopWorker = stop
      },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const oldRequest = worker.request('swarm.refresh', undefined, caller)
      await started
      focused = second.id
      await worker.emit('workspace.changed', { context: context(focused) })
      const fresh = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(fresh.projects.find((option) => option.key === fresh.project)?.label, '乙')
      assert.equal(fresh.slices.length, 1)
      assert.equal(fresh.slices[0].head, head.slice(0, 8))
      assert.equal(fresh.health, 'unknown')
      assert.equal(fresh.slices[0].failures, null)
      assert.ok(!JSON.stringify(fresh).match(/terminal-private|secret title|foreign-SECRET|remote-SECRET|swarm-worker-/))
      released = true
      releaseAlpha()
      assert.deepEqual(await oldRequest, fresh)
      assert.equal((await worker.request('swarm.focus', { revision: fresh.revision - 1, key: fresh.members[0].key }, caller)).result, 'unavailable')
      await assert.rejects(worker.request('swarm.select', { key: alpha }, caller))
      await assert.rejects(worker.request('swarm.focus', { revision: fresh.revision, key: 'terminal-private', terminalId: 'injected' } as never, caller))
      await assert.rejects(worker.request('swarm.get', undefined, { panel: 'wrong-panel' }))
      assert.deepEqual(host.callsOf('terminal.focus'), [])
      assert.equal((await worker.request('swarm.focus', { revision: fresh.revision, key: fresh.members[0].key }, caller)).result, 'terminal')
      assert.deepEqual(host.callsOf('terminal.list'), [{ workspaceId: second.id }])
      assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'terminal-private' }])
      assert.ok(fresh.members[0].workspaceJumpKey)
      assert.equal((await worker.request('swarm.focus', { revision: fresh.revision, key: fresh.members[0].workspaceJumpKey }, caller)).result, 'workspace')
      assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: second.id }])
      assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'terminal-private' }])
      const pinned: Snapshot = await worker.request('swarm.select', { key: fresh.projects[0].key }, caller)
      assert.equal(pinned.project, pinned.pinned)
      assert.deepEqual(host.data().storage, { pinnedProject: a.id })
      assert.equal((await worker.request('swarm.select', { key: null }, caller)).project, fresh.project)
      assert.ok(signals.slice(0, -1).every((signal) => signal.aborted))
      assert.deepEqual(worker.refusals, [])
    } finally {
      releaseAlpha()
      await worker.deactivate()
      assert.ok(signals.every((signal) => signal.aborted))
    }
  }))

let stopWorker: (() => void) | undefined

test('missing focus and an Orca refusal do not invent a healthy project', () => fixture(async (home) => {
  const host = mockHost({ capabilities: ['storage:own'], results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({
    default: (api) => { stopWorker = activateWorker(api, { home, cli: async () => { throw new Error('unexpected CLI') }, watch: async () => {} }) },
    deactivate: () => stopWorker?.()
  }, { host })
  try {
    await delay(10)
    const snapshot = await worker.request('swarm.refresh', undefined, caller)
    assert.equal(snapshot.availability, 'unavailable')
    assert.equal(snapshot.health, 'unknown')
    assert.deepEqual(snapshot.alerts, [])
    assert.equal(snapshot.project, null)
  } finally {
    await worker.deactivate()
  }
}))

test('project-bound Gate 1, PR readiness and an early premise-conflict breaker produce alerts', () => fixture(async (home, alpha) => {
  const repo = project('github:demo/alpha', alpha, '甲')
  const main = workspace('identity:wt2:local:alpha-main', repo)
  const cache = join(home, '.cache/orca-pstack-kit')
  const run = 'run_fixture'
  const session = 'f6f8786c-fd8e-4e69-8be8-65e87bb83081'
  const at = new Date().toISOString()
  await mkdir(cache, { recursive: true })
  await mkdir(join(alpha, '.audit'))
  await writeFile(join(alpha, '.audit/watch-pr-receipt.json'), JSON.stringify({
    generation: 1, status: 'armed', pr_ref: 'demo/alpha#2', head_sha: head
  }))
  const metric = (id: string, path: string) => ({
    id, repo: path, head, status: 'REJECTED', verdict: 'FAIL',
    review_id: id.padStart(12, '0'), tree_unchanged: true, verified_at: at
  })
  await writeFile(join(cache, 'review-metrics.jsonl'),
    [metric('1', alpha), { ...metric('2', alpha), premise_suspect: 'The receipt assumes a clean checkout.' }, metric('4', join(home, 'bravo'))].map((row) => JSON.stringify(row)).join('\n'))
  const host = mockHost({ capabilities, results: {
    'project.list': { projects: [repo], truncated: false },
    'workspace.list': { workspaces: [main], truncated: false },
    'workspace.readContext': context(main.id),
    'agents.list': { agents: [{
      terminalId: 'tty-synthetic', sessionId: session, title: null, agent: 'codex',
      state: 'working', stateStartedAt: Date.now(), task: { title: '实现演示' }
    }] },
    'statusBar.update': { ok: true }
  } })
  const worker = await mountWorker({
    default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
      if (query.kind === 'trees') return reply([{
        ...cliWorktree(main), isMainWorktree: true, linkedPR: 2, workspaceStatus: 'in-review',
        comment: '[ready] demo/alpha#2 CI green; awaiting Gate 2'
      }])
      if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [{
        runId: run, dispatchId: 'ctx_synthetic', taskId: 'task_synthetic',
        agentTerminalHandle: 'structworker_d74fa956-20db-413f-b8b8-b79868568de5',
        resource: { worktreeId: cliWorktree(main).id, endpointIncarnation: `structured:${session}` },
        projection: {
          host: { id: local }, workspace: { id: cliWorktree(main).id },
          stage: { activity: 'working' }, provider: { id: 'codex', model: 'gpt-6' }
        }
      }], page: { total: 1 } }
      if (query.kind === 'runs') return { runs: [{ id: run }] }
      if (query.kind === 'run') return { run: { id: run } }
      if (query.kind === 'tasks') return { runId: run, tasks: [{ id: 'task_synthetic', title: '实现演示' }] }
      return { runId: run, gates: [
        { id: 'gate1', task_id: 'task_synthetic', status: 'pending', question: '[L3] Gate 1 等待确认' },
        { id: 'other', task_id: 'task_other', status: 'pending', question: '[L3] Gate 1 foreign' },
        { id: 'scope', task_id: 'task_synthetic', status: 'pending', question: 'Other approval' }
      ] }
    } }) },
    deactivate: () => stopWorker?.()
  }, { host })
  try {
    const snapshot = await worker.request('swarm.refresh', undefined, caller)
    assert.deepEqual(snapshot.alerts.map((alert) => alert.kind).sort(), ['circuit', 'gate1', 'gate2'])
    assert.equal(snapshot.slices[0].tier, 'L3')
    assert.equal(snapshot.slices[0].pr, 2)
    assert.equal(snapshot.slices[0].implementation, 1)
    assert.equal(snapshot.slices[0].failures, 2)
    assert.equal(snapshot.slices[0].circuitOpen, true)
    assert.equal(snapshot.members.length, 1)
    assert.equal(snapshot.roster.find((m) => m.role === 'implementer')?.key, snapshot.members[0].key)
    assert.equal(normalizedRoster(snapshot).filter((m) => m.role === 'implementer').length, 1)
    assert.equal(snapshot.members[0].model, 'gpt-6')
    assert.equal(snapshot.members[0].role, 'implementer')
    assert.equal(snapshot.members[0].jump, 'terminal')
    assert.ok(snapshot.members[0].since !== null)
    assert.deepEqual(snapshot.timeline.map((event) => event.kind), ['pr', 'ci-ready'])
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /待 Gate ≥2 · 自动重试已暂停 · 主机未知/)
    assert.ok(!JSON.stringify(snapshot).includes(session))
    assert.ok(!JSON.stringify(snapshot).match(/task_synthetic|run_fixture|demo\/alpha/))
    assert.deepEqual(worker.refusals, [])
    await writeFile(join(cache, 'review-metrics.jsonl'), JSON.stringify(metric('4', join(home, 'bravo'))))
    const cleared = await worker.request('swarm.refresh', undefined, caller)
    assert.equal(cleared.slices[0].failures, 0)
    assert.ok(!cleared.alerts.some((alert) => alert.kind === 'circuit'))
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /未熔断/)
  } finally {
    await worker.deactivate()
  }
}))

test('the canvas command and sidebar can open only the fresh local gitignored pointer', () => fixture(async (home, alpha, bravo) => {
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: alpha })
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: bravo })
  await writeFile(join(alpha, '.gitignore'), '.orca/\n')
  const a = project('project-alpha', alpha, '甲')
  const b = project('project-bravo', bravo, '乙')
  const first = workspace('identity:wt2:local:alpha-main', a)
  const second = workspace('identity:wt2:local:bravo-main', b)
  let focused = first.id
  const host = mockHost({ capabilities, results: {
    'project.list': { projects: [a, b], truncated: false },
    'workspace.list': { workspaces: [first, second], truncated: false },
    'workspace.readContext': () => context(focused),
    'editor.open': { opened: true },
    'agents.list': { agents: [] },
    'statusBar.update': { ok: true }
  } })
  const cli = async (query: CliQuery) => {
    const id = 'run_on_project'
    if (query.kind === 'trees') return reply([{ ...cliWorktree(first), isMainWorktree: true }])
    if (query.kind === 'workers') return { workers: [{
      runId: id, taskId: 'task_on_project', dispatchId: 'ctx_on_project',
      resource: { worktreeId: cliWorktree(first).id },
      projection: { host: { id: local }, workspace: { id: cliWorktree(first).id } }
    }], scope: { source: 'all' }, page: { total: 1 } }
    if (query.kind === 'runs') return { runs: [{ id }] }
    if (query.kind === 'run') return { run: { id, objective: '本机项目演示' } }
    if (query.kind === 'gates') return { runId: id, gates: [] }
    if (query.kind === 'tasks') return { runId: id, tasks: [{ id: 'task_on_project', task_title: '演示任务' }] }
    return { messages: [] }
  }
  const worker = await mountWorker({
    default(api) {
      const handle = (method: string, handler: (value: unknown, request: PanelRequestContext) => unknown) =>
        api.panels.handle(method, (value, request) => handler(value, request.panel.contributionId === CANVAS
          ? { ...request, panel: { ...request.panel, surface: 'editor' } } : request))
      const panels = { ...api.panels, handle: handle as typeof api.panels.handle }
      stopWorker = activateWorker({ ...api, panels }, { home, cli, watch: async () => {} })
    },
    deactivate: () => stopWorker?.()
  }, { host })
  try {
    const snapshot = await worker.request('swarm.refresh', undefined, caller)
    assert.equal(snapshot.runs.length, 1)
    await assert.rejects(worker.request('swarm.selectRun', { runId: 'run_on_project' }, caller))
    const selected = await worker.request('swarm.selectRun', { runId: snapshot.runs[0].id }, caller)
    assert.equal(selected.selectedRun, snapshot.runs[0].id)
    assert.equal(selected.goal, '本机项目演示')
    assert.equal((await worker.request('swarm.selectRun', { runId: null }, caller)).selectedRun, null)
    await assert.rejects(worker.request('swarm.openCanvas', { path: bravo } as never, caller))
    await assert.rejects(worker.request('swarm.openCanvas', {}, { panel: 'foreign' }))
    assert.deepEqual(await worker.request('swarm.openCanvas', {}, caller), { opened: true })
    assert.equal(await readFile(join(alpha, '.orca/pstack-swarm.json'), 'utf8'), '{"version":1}\n')
    const current = await worker.request('swarm.get', undefined, caller)
    const intent = { sliceKey: current.slices[0].key, taskId: current.tasks[0].id, tab: 'progress', detail: false } as const
    await assert.rejects(worker.request('swarm.openCanvas', { tab: 'graph' } as never, caller))
    const consume = () => worker.request('swarm.consumeIntent', undefined, { panel: CANVAS })
    const openIntent = async () => assert.deepEqual(await worker.request('swarm.openCanvas', intent, caller), { opened: true })
    assert.deepEqual(await worker.request('swarm.openCanvas', { ...intent, taskId: '0'.repeat(24) }, caller), { opened: false })
    await openIntent()
    await assert.rejects(worker.request('swarm.consumeIntent', undefined, caller))
    const refreshed = await worker.request('swarm.refresh', undefined, caller)
    const navigation = await consume()
    assert.deepEqual(navigation?.intent, intent)
    assert.ok(refreshed.revision > current.revision)
    assert.equal(navigation?.revision, refreshed.revision)
    assert.equal(navigation?.project, current.project)
    assert.equal(await consume(), null)
    assert.equal((await worker.request('swarm.get', undefined, caller)).selectedRun, current.selectedRun)
    await openIntent()
    const clock = Date.now
    try {
      Date.now = () => clock() + CANVAS_INTENT_TTL
      assert.equal(await consume(), null)
    } finally { Date.now = clock }
    await openIntent()
    await worker.request('swarm.selectRun', { runId: current.runs[0].id }, caller)
    assert.equal(await consume(), null)
    await worker.command(OPEN_CANVAS, { workspaceId: second.id, path: bravo })
    await openIntent()
    focused = second.id
    await worker.emit('workspace.changed', { context: context(second.id) })
    assert.equal(await consume(), null)
    assert.deepEqual(await worker.request('swarm.openCanvas', intent, caller), { opened: false })
    assert.deepEqual(await worker.request('swarm.openCanvas', {}, caller), { opened: false })
    assert.equal(await readFile(join(alpha, '.orca/pstack-swarm.json'), 'utf8'), '{"version":1}\n')
    assert.equal(worker.posts.filter((event) => event.event === 'swarm.intent').length, 4)
    assert.deepEqual(host.callsOf('editor.open'), Array.from({ length: 6 }, () =>
      ({ workspaceId: first.id, path: '.orca/pstack-swarm.json' })))
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
  }
}))

test('pre-receipt verified reviewer without metric dispatch_id keeps reviewer role, terminal jump and single Hive node', () =>
  fixture(async (home, alpha) => {
    const child = join(home, 'issue-1b')
    const gitdir = join(alpha, '.git/worktrees/issue-1b')
    const audit = join(child, '.audit')
    const cache = join(home, '.cache/orca-pstack-kit')
    await mkdir(gitdir, { recursive: true })
    await mkdir(audit, { recursive: true })
    await mkdir(cache, { recursive: true })
    await writeFile(join(child, '.git'), `gitdir: ${gitdir}\n`)
    await writeFile(join(gitdir, 'gitdir'), `${join(child, '.git')}\n`)
    await writeFile(join(gitdir, 'commondir'), '../..\n')
    await writeFile(join(gitdir, 'HEAD'), `${head}\n`)

    const repo = project('project-alpha', alpha, '甲')
    const main = workspace('identity:wt2:local:alpha-main', repo)
    const branch = { ...workspace('identity:wt2:local:alpha-1b', repo), name: 'issue-1b', path: child, branch: 'issue-1b' }
    const branchTree = { ...cliWorktree(branch), displayName: 'issue-1b', isMainWorktree: false }
    const run = 'run_review'
    const dispatchId = 'ctx_review'
    const taskId = 'task_review'
    const session = 'f6f8786c-fd8e-4e69-8be8-65e87bb83081'
    const reviewId = '0123456789ab'
    const slug = `${head.slice(0, 12)}-${reviewId}`
    const now = Date.now() - 10_000

    const meta = {
      repo: child, head, tier: 'L3', review_id: reviewId,
      reviewer_agent: 'codex', author_agent: 'antigravity', model: 'gpt-6.3-astra'
    }
    const reportName = 'cross-review-report-' + slug + '.md'
    const reportPath = join(audit, reportName)
    const prePath = join(audit, 'cross-review-pre-' + slug + '.json')
    const pre = JSON.stringify({
      ...meta,
      created_at: now,
      report_path: reportPath,
      dispatch: { ok: true, result: { dispatchId, taskId, runId: run, workspace: branchTree.id } }
    })
    await writeFile(prePath, pre)
    const finding = '路径 /Users/alice 下的 src/evidence.ts（第 42 行）有变更。'
    const safeFinding = '路径 [本机路径] 下的 src/evidence.ts（第 42 行）有变更。'
    await writeFile(reportPath, [
      '## BLOCKING',
      '- 核对 /private/fixture/path ghp_example ya29.fixture-evidence。',
      '- Blocked in /Users/alice because src/evidence.ts:42 failed.',
      '- ' + finding,
      'CROSS_REVIEW_VERDICT: FAIL'
    ].join('\n'))
    await writeFile(join(cache, 'review-metrics.jsonl'), `${JSON.stringify({
      ...meta, verified_at: now, status: 'STARTED', verdict: 'PENDING'
    })}\n`)

    const reviewTask = { id: taskId, title: 'Fresh Cross-Family Read-Only Review (L3)', spec: '独立复审', created_at: now, status: 'dispatched' }
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': { workspaces: [main, branch], truncated: false },
      'workspace.readContext': context(branch.id),
      'agents.list': (args: { workspaceId?: string }) => ({
        agents: args?.workspaceId === main.id ? [] : [{
          terminalId: 'tty-review', sessionId: session, title: null, agent: 'codex',
          state: 'working', stateStartedAt: now, task: { title: reviewTask.title }
        }]
      }),
      'editor.open': { opened: true },
      'terminal.list': { terminals: [{ id: 'tty-review' }], truncated: false },
      'terminal.focus': { focused: true },
      'statusBar.update': { ok: true }
    } })

    const subjectLead = 'Review ' + 'x'.repeat(115) + ' '
    const subject = subjectLead + 'ORCA_AGENT_SESSION_SPAWN_TOKEN="fixture spawn value" done'
    const fullBody = [
      'Checking diff.',
      'Blocked in /Users/alice because src/evidence.ts:42 failed (ya29.fixture-inbox).',
      'ORCA_AGENT_SESSION_SPAWN_TOKEN: "fixture body value" removed.',
      finding,
      '- 中文交接很长。'.repeat(80),
      '- 核对 /Users/fixture/repo /private/fixture/data /tmp/fixture /var/fixture /Volumes/fixture /opt/fixture ghp_fixture',
      '<script>fixture text</script>',
      'structworker_review ' + '甲'.repeat(3000)
    ].join('\n')
    const longSubject = '仅有标题的审查交接。'.repeat(30)
    const bin = join(home, 'ops/orca-pstack-kit/bin')
    const installed = join(home, '.local/bin')
    const executable = join(bin, 'orca-kit')
    await Promise.all([mkdir(bin, { recursive: true }), mkdir(installed, { recursive: true })])
    await writeFile(executable, 'fixture')
    await chmod(executable, 0o755)
    await symlink(executable, join(installed, 'orca-kit'))
    let applicabilityReads = 0
    let dirty = false
    let managed = false
    const readApplicability = createApplicabilityReader(home, (_file, args, options, callback) => {
      if (args[2] === '/usr/bin/git') {
        callback(null, dirty ? ' M README.md\0' : '', '')
        return
      }
      applicabilityReads += 1
      assert.equal(options.cwd, child)
      callback(null, JSON.stringify({
        applicability: { schema_version: 1, product_head: args[args.indexOf('--head') + 1],
          verify: 'tree_reused', cross_review: 'tree_reused', ancestor_status: 'remote_unverified' }
      }), '')
    })
    let inboxReads = 0
    let inboxAvailable = true
    let inboxFailure = false
    const worker = await mountWorker({
      default: (api) => {
        stopWorker = activateWorker(api, {
          home, watch: async () => {},
          readApplicability,
          cli: async (query) => {
            if (query.kind === 'trees') return reply([
              { ...cliWorktree(main), displayName: 'main', isMainWorktree: true },
              { ...branchTree, lineage: managed ? { origin: 'orchestration' } : undefined }
            ])
            if (query.kind === 'workers') return {
              scope: { source: 'all' },
              workers: [{
                runId: run, dispatchId, taskId, dispatchStatus: 'dispatched',
                agentTerminalHandle: 'structworker_review',
                resource: { worktreeId: branchTree.id, endpointIncarnation: `structured:${session}` },
                projection: {
                  role: 'worker', host: { id: local }, workspace: { id: branchTree.id },
                  stage: { activity: 'working' }, provider: { id: 'codex', model: 'gpt-6.3-astra' }
                }
              }],
              page: { total: 1 }
            }
            if (query.kind === 'runs') return { runs: [{ id: run }] }
            if (query.kind === 'run') return { run: { id: run, objective: 'Verify reviewer identity' } }
            if (query.kind === 'gates') return { runId: run, gates: [] }
            if (query.kind === 'tasks') return { runId: run, tasks: [reviewTask] }
            inboxReads += 1
            if (inboxFailure) throw new Error('temporary inbox failure')
            return {
              messages: inboxAvailable ? [{
                sequence: 1, created_at: now + 500, from_handle: 'structworker_review', to_handle: `run:${run}`,
                type: 'message', subject, body: fullBody, payload: { taskId, dispatchId }
              }, {
                sequence: 2, created_at: now + 250, from_handle: 'structworker_review', to_handle: `run:${run}`,
                type: 'message', subject: longSubject, body: '', payload: { taskId, dispatchId }
              }] : []
            }
          }
        })
      },
      deactivate: () => stopWorker?.()
    }, { host })

    try {
      const selected = await worker.request('swarm.refresh', undefined, caller)
      const all = await worker.request('swarm.selectRun', { runId: null }, caller)
      for (const snap of [all, selected]) {
        const rows = normalizedRoster(snap)
        const reviewers = rows.filter((m) => m.role === 'reviewer')
        const reviewersWithTerminal = reviewers.filter((m) => m.jump === 'terminal')
        assert.equal(reviewers.length, 1)
        assert.equal(reviewersWithTerminal.length, 1)
        const reviewerKey = reviewersWithTerminal[0].key
        if (!snap.selectedRun) {
          assert.equal(snap.members.find((m) => m.key === reviewerKey)?.role, 'reviewer')
        }
        const dispatched = snap.tasks.find((t) => t.state === 'dispatched')
        const started = snap.board.find((post) => post.type === 'STARTED')
        assert.deepEqual(dispatched?.members, [reviewerKey])
        assert.equal(snap.tasks.length, 1)
        assert.equal(started?.member, reviewerKey)
        assert.equal(started?.taskId, null)
        assert.ok(snap.board.length >= 2)
        assert.ok(snap.board.every((p) => p.member === reviewerKey && p.from === '@reviewer'))
      }
      const focusKey = normalizedRoster(all).find((m) => m.role === 'reviewer')!.key
      assert.equal((await worker.request('swarm.focus', { revision: all.revision, key: focusKey }, caller)).result, 'terminal')
      assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'tty-review' }])
      const slice = all.slices.find((row) => row.label === 'issue-1b')!
      assert.equal(slice.implementation, null)
      const post = all.board.find((row) => row.kind === 'inbox')!
      assert.equal(post.truncated, true)
      assert.equal(post.subject, subjectLead + '[已脱敏] done')
      assert.equal(slice.reviewMessageId, post.id)
      assert.deepEqual(slice.blockingFindings, [
        '核对 [本机路径] [已脱敏] [已脱敏]。',
        'Blocked in [本机路径] because src/evidence.ts:42 failed.',
        safeFinding
      ])
      const safeExcerpt = `Blocked in [本机路径] because src/evidence.ts:42 failed ([已脱敏]).\n[已脱敏] removed.\n${safeFinding}`
      assert.ok(post.body.includes(safeExcerpt))
      assert.ok(!JSON.stringify(all).includes(reportPath))
      const requestDetail = (revision = all.revision, postId = post.id) =>
        worker.request('swarm.post.detail', { revision, postId }, caller)
      const reads = inboxReads
      const detail = await requestDetail()
      assert.equal(detail.available, true)
      assert.equal(detail.truncated, true)
      assert.ok(detail.body && Buffer.byteLength(detail.body) <= 8192)
      assert.ok(detail.body!.startsWith(`Checking diff.\n${safeExcerpt}\n- 中文`))
      assert.match(detail.body!, /<script>fixture text<\/script>\n@reviewer/)
      assert.ok(!/\/(?:Users|private|tmp|var|Volumes|opt)\/|ghp_|structworker_/.test(detail.body!))
      const subjectPost = all.board.find((row) => row.sequence === 2)!
      assert.equal(subjectPost.truncated, true)
      assert.deepEqual(await requestDetail(all.revision, subjectPost.id), { available: true, body: longSubject, truncated: false })
      assert.equal(inboxReads, reads)
      assert.equal((await requestDetail(selected.revision)).available, false)
      assert.equal((await requestDetail(all.revision, '0'.repeat(24))).available, false)
      await assert.rejects(worker.request('swarm.post.detail', { revision: all.revision, postId: post.id, runId: run } as never, caller))
      const clock = Date.now
      try {
        inboxFailure = true
        Date.now = () => clock() + 21_000
        const failed = await Promise.all([requestDetail(), requestDetail()])
        assert.ok(failed.every((item) => !item.available))
        assert.equal(inboxReads, reads + 1)
        inboxFailure = false
        assert.equal((await requestDetail()).available, true, 'temporary failure must not cache an empty inbox')
        assert.equal(inboxReads, reads + 2)

        inboxAvailable = false
        Date.now = () => clock() + 42_000
        const results = await Promise.all([requestDetail(), requestDetail()])
        for (const item of results) assert.deepEqual(item, { available: false, body: null, truncated: false })
        assert.equal(inboxReads, reads + 3)
        assert.equal((await requestDetail()).available, false)
        assert.equal(inboxReads, reads + 3)
      } finally { Date.now = clock }

      const open = { revision: all.revision, key: slice.key }
      await assert.rejects(worker.request('swarm.openReport', { ...open, path: reportPath } as never, caller))
      await assert.rejects(worker.request('swarm.openReport', open, { panel: 'foreign' }))
      assert.deepEqual(await worker.request('swarm.openReport', { ...open, revision: selected.revision }, caller), { opened: false })
      assert.deepEqual(await worker.request('swarm.openReport', open, caller), { opened: true })
      await writeFile(prePath, JSON.stringify({ ...JSON.parse(pre), report_path: join(audit, '..', reportName) }))
      assert.deepEqual(await worker.request('swarm.openReport', open, caller), { opened: false })
      await rm(prePath)
      assert.deepEqual(await worker.request('swarm.openReport', open, caller), { opened: false })
      await writeFile(prePath, pre)
      await rm(reportPath)
      await symlink(prePath, reportPath)
      assert.deepEqual(await worker.request('swarm.openReport', open, caller), { opened: false })
      await rm(reportPath)
      const amendedHead = 'b'.repeat(40)
      const tree = 'e'.repeat(40)
      const verify = JSON.stringify({
        product_head: head, product_tree: tree, verified_at: now, status: 'PASS', generator: 'orca-kit verify',
        checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }, { name: 'drive', status: 'PASS', exit_code: 0 }]
      })
      const bound = { ...JSON.parse(pre), git_tree: tree, tree_sha256: 'd'.repeat(64),
        verify_receipt_sha256: createHash('sha256').update(verify).digest('hex') }
      await Promise.all([
        writeFile(join(gitdir, 'HEAD'), amendedHead),
        writeFile(prePath, JSON.stringify(bound)),
        writeFile(join(audit, 'verify-receipt.json'), verify),
        writeFile(join(audit, 'cross-review-receipt.json'), JSON.stringify({
          ...bound, verified_at: now, tree_unchanged: true, verdict: 'PASS',
          independent_execution: 'EXECUTED', independent_result: 'PASS'
        })),
        writeFile(reportPath, 'IMPLICIT_DECISIONS: bounded\nNOT_COVERED_BY_TESTS: remote\nCROSS_REVIEW_VERDICT: PASS\n')
      ])
      const afterAmend = await worker.request('swarm.refresh', undefined, caller)
      const reused = afterAmend.slices.find(({ key }) => key === slice.key)!
      assert.equal(reused.verify, 'pass')
      assert.equal(reused.crossReview, 'pass')
      assert.equal(reused.reportRef?.anchorHead, head)
      assert.equal(applicabilityReads, 1)
      const openReused = { key: slice.key, revision: afterAmend.revision }
      assert.deepEqual(await worker.request('swarm.openReport', openReused, caller), { opened: true })
      dirty = true
      const dirtyView = await worker.request('swarm.refresh', undefined, caller)
      const dirtySlice = dirtyView.slices.find(({ key }) => key === slice.key)
      assert.equal(dirtySlice?.verify, 'invalid')
      assert.equal(dirtySlice?.crossReview, 'invalid')
      dirty = false
      const cleanView = await worker.request('swarm.refresh', undefined, caller)
      const cleanSlice = cleanView.slices.find(({ key }) => key === slice.key)
      assert.equal(cleanSlice?.verify, 'pass')
      assert.equal(cleanSlice?.crossReview, 'pass')
      assert.equal(applicabilityReads, 2)
      managed = true
      const missingContext = await worker.request('swarm.refresh', undefined, caller)
      const blocked = missingContext.slices.find(({ key }) => key === slice.key)
      assert.deepEqual([blocked?.verify, blocked?.crossReview], ['invalid', 'invalid'])
      assert.match(blocked?.deliveryGaps.join(' ') ?? '', /DISPATCH_AUTHORIZATION_MISSING/)
      assert.equal(applicabilityReads, 2)
      await writeFile(join(audit, 'dispatch-context.json'), '{"tier":"L3","issue_ref":null}')
      const restored = await worker.request('swarm.refresh', undefined, caller)
      const restoredSlice = restored.slices.find(({ key }) => key === slice.key)
      assert.deepEqual([restoredSlice?.verify, restoredSlice?.crossReview], ['pass', 'pass'])
      assert.equal(applicabilityReads, 3)
      await writeFile(join(alpha, 'AGENTS.md'), 'ordinary project')
      assert.deepEqual(await worker.request('swarm.openReport', { key: slice.key, revision: restored.revision }, caller), { opened: false })
      assert.deepEqual(host.callsOf('editor.open'), Array.from({ length: 2 }, () =>
        ({ workspaceId: branch.id, path: '.audit/' + reportName })))
    } finally {
      await worker.deactivate()
    }
  }))

test('non-pstack and canonically ignored projects never reach CLI, audit reads, repository watches or canvas writes', () =>
  fixture(async (home, alpha, bravo) => {
    const learning = join(home, 'learning')
    for (const root of [alpha, bravo, learning]) {
      await mkdir(root, { recursive: true })
      execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root })
      await writeFile(join(root, '.gitignore'), '.orca/\n')
      await mkdir(join(root, '.audit'))
      await writeFile(join(root, '.audit/verify-receipt.json'), '{"sentinel": "private evidence"}')
    }
    await writeFile(join(learning, 'AGENTS.md'), '# Ordinary upstream instructions\nUse the language formatter.\n')
    const ignore = ignoreReposPath(home)
    await mkdir(join(home, '.config/orca-pstack-kit'), { recursive: true })
    const alias = join(home, 'ignored-alias')
    await symlink(bravo, alias)
    await writeFile(ignore, '# Local exclusions\n\n  ~/ignored-alias  \n')
    const repos = [project('alpha', alpha, '甲'), project('bravo', bravo, '乙'), project('learning', learning, '丙')]
    const spaces = repos.map((repo) => workspace(`identity:${repo.id}`, repo))
    let focused = spaces[2].id
    let onChange = () => {}
    let activeTargets: WatchTarget[] = []
    const queries: CliQuery[] = []
    const reads: string[] = []
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: repos, truncated: false },
      'workspace.list': { workspaces: spaces, truncated: false },
      'workspace.readContext': () => context(focused),
      'statusBar.update': { ok: true },
      'agents.list': { agents: [] }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, {
        home,
        cli: async (query) => {
          queries.push(query)
          if (query.kind === 'trees') return reply([{ ...cliWorktree(spaces[0]), isMainWorktree: true }])
          return query.kind === 'runs' ? { runs: [] } : { scope: { source: 'all' }, workers: [], page: { total: 0 } }
        },
        evidence: (...args) => {
          reads.push(args[0])
          return readEvidence(...args)
        },
        watch: async (targets, change) => { activeTargets = targets; onChange = change }
      }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      for (const index of [2, 1]) {
        focused = spaces[index].id
        const state = await worker.request('swarm.refresh', undefined, caller)
        assert.equal(state.availability, 'non-pstack')
        assert.equal(state.project, null)
        assert.deepEqual(state.projects.map(({ label }) => label), ['甲'])
        assert.deepEqual(state.slices, [])
        assert.ok(activeTargets.every(({ root, audit }) => root === home && !audit))
        assert.ok(activeTargets.some(({ path }) => path === ignore))
        assert.deepEqual(await worker.request('swarm.openCanvas', {}, caller), { opened: false })
        await worker.command(OPEN_CANVAS)
        await assert.rejects(readFile(join(repos[index].path, '.orca/pstack-swarm.json')), (error) => asRecord(error).code === 'ENOENT')
        assert.deepEqual(host.callsOf('statusBar.update').at(-1), {
          id: 'pstack', text: 'Pstack · 非工作流项目', tone: 'neutral', tooltip: '当前项目未启用 pstack 工作流'
        })
      }
      assert.equal(queries.length, 0)
      assert.equal(reads.length, 0)
      assert.deepEqual(host.callsOf('editor.open'), [])

      const state = await worker.request('swarm.get', undefined, caller)
      const pinned = await worker.request('swarm.select', { key: state.projects[0].key }, caller)
      assert.equal(pinned.availability, 'ready')
      assert.equal(pinned.project, pinned.pinned)
      assert.deepEqual(reads, [alpha])
      assert.ok(queries.some((query) => query.kind === 'trees' && query.projectPath === alpha))
      const before = queries.length
      await writeFile(ignore, `~/ignored-alias\n${alpha} # Exclude the pinned project\n`)
      onChange()
      for (let tryCount = 0; tryCount < 80 && !worker.posts.some(({ payload }) =>
        (payload as Snapshot).availability === 'unavailable'); tryCount++) await delay(20)
      const revoked = await worker.request('swarm.get', undefined, caller)
      assert.equal(revoked.availability, 'unavailable')
      assert.equal(revoked.project, null)
      assert.deepEqual(revoked.projects, [])
      assert.deepEqual(await worker.request('swarm.openCanvas', {}, caller), { opened: false })
      await assert.rejects(readFile(join(alpha, '.orca/pstack-swarm.json')), (error) => asRecord(error).code === 'ENOENT')
      assert.equal(queries.length, before)
      assert.deepEqual(reads, [alpha])
      assert.ok(activeTargets.every(({ root }) => root === home))
      assert.equal((await worker.request('swarm.select', { key: null }, caller)).availability, 'non-pstack')
    } finally {
      await worker.deactivate()
    }
  }))

test('run history coverage is project-wide and independent of orchestration read failures', () =>
  fixture(async (home, alpha, bravo) => {
    const repos = [project('alpha', alpha, '甲'), project('bravo', bravo, '乙')]
    const spaces = repos.map((repo) => workspace(`identity:main-${repo.id}`, repo))
    const trees = spaces.map((space) => ({ ...cliWorktree(space), isMainWorktree: true }))
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: repos, truncated: false },
      'workspace.list': { workspaces: spaces, truncated: false },
      'workspace.readContext': context(spaces[0].id),
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    } })
    let input = runHistory(18, trees[0].id, trees[1].id)
    const calls: CliQuery[] = []
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, {
        home, watch: async () => {}, cli: async (query) => {
          if (query.kind === 'trees') return reply(trees.filter(({ path }) => path === query.projectPath))
          calls.push(query)
          return input.cli(query)
        }
      }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const capped: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(capped.orchestration, 'available', '18 runs with complete reads')
      for (const count of [16, 17, 18]) {
        input = runHistory(count, trees[0].id, trees[1].id)
        const snapshot: Snapshot = await worker.request('swarm.refresh', undefined, caller)
        assert.equal(snapshot.orchestration, 'available', `${count} runs with complete reads`)
        assert.equal(snapshot.runCount, count)
        assert.equal(snapshot.runs.length, 16)
        assert.deepEqual(snapshot.inboxScope, { loadedRuns: 1, totalRuns: 1, truncated: false })
        assert.match(lastStatus(host).text, /待 Gate 0/)
        assert.deepEqual(snapshot.runCoverage, { identified: count, identifiedComplete: true, recent: 16,
          gatesChecked: count, gatesComplete: true })
      }

      calls.length = 0
      const latest: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      for (const kind of ['run', 'tasks'] as const) {
        assert.deepEqual(calls.flatMap((query) => query.kind === kind ? [query.id] : []), input.newest.slice(0, 16))
      }
      assert.deepEqual(new Set(calls.flatMap((query) => query.kind === 'gates' ? [query.id] : [])), new Set(input.newest))
      assert.equal(calls.filter((query) => query.kind === 'workers').length, 1)
      const selected: Snapshot = await worker.request('swarm.selectRun', { runId: latest.runs[1].id }, caller)
      assert.equal(selected.selectedRun, latest.runs[1].id)
      assert.equal(selected.runCount, 18)
      assert.match(lastStatus(host).text, /待 Gate 0/)
      const all: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.equal(all.runCount, 18)
      assert.deepEqual(all.inboxScope, { loadedRuns: 4, totalRuns: 18, truncated: true })

      for (const fault of ['worker-page', 'run-page', 'run-list', 'run-order', 'run-detail', 'tasks', 'gates'] satisfies HistoryFault[]) {
        input = runHistory(18, trees[0].id, trees[1].id, fault)
        calls.length = 0
        const snapshot: Snapshot = await worker.request('swarm.refresh', undefined, caller)
        assert.equal(snapshot.orchestration, 'partial', fault)
        assert.equal(snapshot.runCount, 18, fault)
        assert.equal(snapshot.runs.length, 16, fault)
        assert.match(lastStatus(host).text, fault === 'run-detail' || fault === 'run-order' ? /待 Gate 0/ : /待 Gate 未知/, fault)
        assert.equal(snapshot.runCoverage?.gatesComplete, fault === 'run-detail' || fault === 'run-order', fault)
      }

      input = runHistory(18, trees[0].id, trees[1].id)
      const other: Snapshot = await worker.request('swarm.select', { key: latest.projects[1].key }, caller)
      assert.equal(other.runCount, 1)
      assert.equal(other.runs.length, 1)
      await worker.request('swarm.select', { key: latest.projects[0].key }, caller)
      input = runHistory(16, trees[0].id, trees[1].id)
      const complete: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(complete.runCount, 16)
      assert.equal(complete.runs.length, 16)
      assert.equal(complete.orchestration, 'available')
    } finally {
      await worker.deactivate()
    }
  }))

function lastStatus(host: MockHost) {
  const { text, tone } = asRecord(host.callsOf('statusBar.update').at(-1))
  assert.ok(typeof text === 'string')
  return { text, tone }
}

test('a waiting Gate 1 survives a seventeenth run and worktree removal', () =>
  fixture(async (home, alpha, bravo) => {
    const repo = project('old-gate', alpha, '甲')
    const main = workspace('identity:main', repo)
    const archived = `${repo.id}::${join(home, 'retired')}`
    const oldest = 'run_history_0'
    let count = 16
    let pending = true
    let gateId = 'gate_old'
    let readFailure = false
    let retired = false
    let noWorker = false
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': { workspaces: [main], truncated: false },
      'workspace.readContext': context(main.id), 'agents.list': { agents: [] },
      'statusBar.update': { ok: true }, 'notifications.show': { ok: true },
      'settings.get': { settings: { notifyOnAlert: true } }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        const tree = { ...cliWorktree(main), isMainWorktree: true }
        if (query.kind === 'trees') return reply([tree])
        const rows = runHistory(count, tree.id, bravo)
        if (query.kind === 'workers') {
          const page = await rows.cli(query)
          return { ...page, workers: recordList(page.workers).filter((row) => !noWorker || row.runId !== oldest).map((row) => row.runId === oldest ? {
            ...row, taskId: 'task_old', dispatchStatus: retired ? 'released' : 'waiting',
            resource: { worktreeId: retired ? archived : tree.id },
            projection: { host: { id: local }, workspace: { id: retired ? archived : tree.id } }
          } : row) }
        }
        if (query.kind === 'tasks' && query.id === oldest) return { runId: oldest, tasks: [
          { id: 'task_old', worktreeId: retired ? archived : tree.id, title: '旧交付' }
        ] }
        if (query.kind === 'gates' && query.id === oldest) {
          if (readFailure) throw new Error('temporary')
          return { runId: oldest, gates: pending ? [{ id: gateId, task_id: 'task_old',
            question: '[L3] Gate 1 等待确认', status: 'pending' }] : [] }
        }
        return rows.cli(query)
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const refresh = (): Promise<Snapshot> => worker.request('swarm.refresh', undefined, caller)
      const first = await refresh()
      assert.match(lastStatus(host).text, /待 Gate 1/)
      count++
      const next = await refresh()
      assert.match(lastStatus(host).text, /待 Gate 1/, 'new settled run cannot displace the pending gate')
      assert.equal(next.runCount, 17)
      await worker.request('swarm.selectRun', { runId: first.runs[0].id }, caller)
      assert.match(lastStatus(host).text, /待 Gate 1/, 'current run does not hide a project decision')
      retired = true
      await refresh()
      assert.match(lastStatus(host).text, /待 Gate 1/, 'the retired worktree does not resolve the gate')
      const detached = await refresh()
      assert.equal(detached.projectDecisions?.[0]?.id, first.projectDecisions?.[0]?.id)
      assert.equal(detached.projectDecisions?.[0]?.sliceKey, null)
      assert.ok(detached.projectDecisions?.[0]?.taskId)
      noWorker = true
      assert.equal((await refresh()).projectDecisions?.[0]?.id, detached.projectDecisions?.[0]?.id,
        'a scoped task workspace can prove the old gate without any member row')
      readFailure = true
      await refresh()
      assert.match(lastStatus(host).text, /待 Gate 未知/)
      readFailure = false
      await refresh()
      assert.match(lastStatus(host).text, /待 Gate 1/)
      assert.equal(host.callsOf('notifications.show').length, 0)
      pending = false
      await refresh()
      assert.match(lastStatus(host).text, /待 Gate 0/)
      readFailure = true
      assert.equal((await refresh()).runCoverage?.gatesComplete, false)
      readFailure = false
      pending = true
      gateId = 'gate_after_read_failure'
      const reopened = await refresh()
      assert.equal(reopened.projectDecisions?.length, 1)
      assert.equal(host.callsOf('notifications.show').length, 1, 'a known run can notify about a new gate after a read gap')
      await refresh()
      assert.equal(host.callsOf('notifications.show').length, 1)
    } finally {
      await worker.deactivate()
    }
  }))

test('complete six-page discovery keeps history, task and message coverage independent', () =>
  fixture(async (home, alpha, bravo) => {
    const repos = [project('paged-alpha', alpha, '甲'), project('paged-bravo', bravo, '乙')]
    const spaces = repos.map((repo) => workspace(`identity:paged-${repo.id}`, repo))
    const trees = spaces.map((space) => ({ ...cliWorktree(space), isMainWorktree: true }))
    const now = Date.now() - 30_000
    const runs = Array.from({ length: 20 }, (_, i) => ({ id: `run_paged_${i}`, created_at: now + i * 1000 }))
    const foreignRun = { id: 'run_foreign_page', created_at: now }
    const oldest = runs[0].id
    const latest = runs.at(-1)!.id
    const sizes = [108, 100, 100, 100, 100, 83]
    const toWorker = (runId: string, i: number, projectIndex: number) => {
      const id = trees[projectIndex].id
      return {
        runId, taskId: `task_${i}`, dispatchId: `ctx_${runId}_${i}`, dispatchStatus: 'released',
        resource: { worktreeId: id }, projection: { host: { id: local }, workspace: { id },
          role: runId === latest && i === 0 ? 'coordinator' : 'worker', stage: { activity: 'done' } }
      }
    }
    const own = runs.flatMap(({ id }, i) =>
      Array.from({ length: i < 4 ? [6, 6, 6, 5][i] : id === latest ? 4 : 1 }, (_, n) => toWorker(id, n, 0)))
    assert.equal(own.filter(({ runId }) => runs.slice(0, 4).some(({ id }) => id === runId)).length, 23)
    let late = false
    let cutPage = false
    let oldGate = false
    let anotherGate = false
    let failGate = false
    let clippedInbox = false
    let count = 0
    let peak = 0
    const calls: CliQuery[] = []
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: repos, truncated: false },
      'workspace.list': { workspaces: spaces, truncated: false },
      'workspace.readContext': context(spaces[0].id), 'agents.list': { agents: [] },
      'statusBar.update': { ok: true }, 'notifications.show': { ok: true },
      'settings.get': { settings: { notifyOnAlert: true } }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        calls.push(query)
        peak = Math.max(peak, ++count)
        try {
          await Promise.resolve()
          if (query.kind === 'trees') return reply(trees.filter(({ path }) => path === query.projectPath))
          if (query.kind === 'runs') return query.cursor ? { runs: [...runs.slice(0, 7), foreignRun] }
            : { runs: [...runs.slice(7)].reverse(), nextCursor: 'earlier' }
          if (query.kind === 'workers') {
            if (query.id) return { scope: { source: 'flag', run: query.id },
              workers: own.filter(({ runId }) => runId === query.id && (!late || runId !== oldest)) }
            const pageIndex = Number(query.cursor ?? 0)
            const firstIndex = sizes.slice(0, pageIndex).reduce((sum, size) => sum + size, 0)
            if (pageIndex === 5 && cutPage) return { scope: { source: 'all' }, workers: [],
              page: { total: 591, hasMore: true } }
            const workers = Array.from({ length: sizes[pageIndex] }, (_, i) => toWorker(foreignRun.id, i + firstIndex, 1))
            const atStart = late ? own.filter(({ runId }) => runId !== oldest) : own
            if (pageIndex === 0) workers.splice(0, atStart.length, ...atStart)
            if (pageIndex === 5 && late) workers.splice(0, 6, ...own.filter(({ runId }) => runId === oldest))
            return { scope: { source: 'all' }, workers, page: { total: 591, hasMore: pageIndex < 5,
              nextCursor: pageIndex < 5 ? String(pageIndex + 1) : null } }
          }
          if (query.kind === 'run') return { run: runs.find(({ id }) => id === query.id) ?? foreignRun }
          if (query.kind === 'tasks') return { runId: query.id,
            tasks: Array.from({ length: query.id === latest ? 3 : 1 }, (_, i) => ({
              id: `task_${i}`, ...(query.id !== oldest && { worktreeId: query.id === foreignRun.id ? trees[1].id : trees[0].id }),
              status: 'done'
            })) }
          if (query.kind === 'gates') {
            if (failGate && query.id === oldest) throw new Error('gate read failed')
            const open = oldGate && query.id === oldest || anotherGate && query.id === latest || query.id === foreignRun.id
            return { runId: query.id, gates: open ? [{ id: 'gate_fixture', task_id: 'task_0',
              status: 'pending', question: '[L3] Gate 1 待确认' }] : [] }
          }
          if (query.kind === 'inbox') {
            const message = { sequence: 1, run_id: query.id, created_at: now, type: 'message',
              from_handle: `run:${query.id}`, to_handle: `dispatch:ctx_${query.id}_0`, body: '当前消息' }
            return clippedInbox ? { count: 2, messages: [message], truncated: true } : { count: 2, messages: [
              message, { ...message, sequence: 2 }
            ] }
          }
          return {}
        } finally {
          count--
        }
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const refresh = (): Promise<Snapshot> => worker.request('swarm.refresh', undefined, caller)
      const initial = await refresh()
      const coldCalls = calls.splice(0)
      assert.deepEqual(coldCalls.filter((q) => q.kind === 'workers').map((q) => q.cursor),
        [undefined, '1', '2', '3', '4', '5'])
      assert.equal(coldCalls.filter((q) => q.kind === 'run').length, 16)
      assert.equal(coldCalls.filter((q) => q.kind === 'gates').length, 20)
      assert.equal(coldCalls.filter((q) => q.kind === 'inbox').length, 1)
      assert.ok(peak <= 4)
      assert.deepEqual(initial.runCoverage, { identified: 20, identifiedComplete: true, recent: 16,
        gatesChecked: 20, gatesComplete: true })
      assert.deepEqual(initial.taskScope, { limit: 48, total: 3, readFailures: 0 })
      assert.equal(initial.tasks.length, 3)
      assert.equal(initial.board.length, 2)
      assert.deepEqual(initial.inboxScope, { loadedRuns: 1, totalRuns: 1, truncated: false })
      assert.equal(initial.roster.length, 4)
      assert.ok(initial.roster.every(({ state }) => state === 'done'))
      assert.deepEqual(initial.projectDecisions, [])
      await worker.request('swarm.refresh', { force: false }, caller)
      assert.deepEqual(calls, [], 'hot read makes no CLI calls')

      late = cutPage = oldGate = true
      const partial = await refresh()
      assert.equal(partial.runCount, 19)
      assert.equal(partial.runCoverage?.identifiedComplete, false)
      assert.equal(partial.runCoverage?.gatesComplete, false)
      assert.match(lastStatus(host).text, /待 Gate 未知/)
      assert.deepEqual(partial.projectDecisions, [])
      cutPage = false
      const recovered = await refresh()
      assert.equal(recovered.runCount, 20)
      assert.equal(recovered.runCoverage?.recent, 16)
      assert.equal(recovered.projectDecisions?.length, 1)
      assert.match(lastStatus(host).text, /待 Gate 1/)
      assert.equal(host.callsOf('notifications.show').length, 1, 'previously checked old run has a new gate after the page recovers')
      await worker.request('swarm.selectRun', { runId: initial.runs[0].id }, caller)
      assert.match(lastStatus(host).text, /待 Gate 1/)
      clippedInbox = failGate = anotherGate = true
      const withKnown = await refresh()
      assert.deepEqual(withKnown.inboxScope, { loadedRuns: 1, totalRuns: 1, truncated: true, limitedRuns: 1 })
      assert.equal(withKnown.projectDecisions?.length, 1)
      assert.match(lastStatus(host).text, /待 Gate ≥1/)
      assert.equal(host.callsOf('notifications.show').length, 2, 'another, previously checked gate can notify')
      clippedInbox = failGate = false
      assert.equal((await refresh()).projectDecisions?.length, 2)
      assert.equal(host.callsOf('notifications.show').length, 2)
      oldGate = anotherGate = false
      assert.deepEqual((await refresh()).projectDecisions, [])
      assert.match(lastStatus(host).text, /待 Gate 0/)

      await worker.request('swarm.select', { key: initial.projects[1].key }, caller)
      assert.match(lastStatus(host).text, /待 Gate 1/)
      assert.equal(host.callsOf('notifications.show').length, 2, 'first observation in the other project is quiet')
    } finally {
      await worker.deactivate()
    }
  }))

test('project alerts and notifications use the same facts across run and project selections', () =>
  fixture(async (home, alpha, bravo) => {
    const repos = [project('github:demo/alpha', alpha, '甲'), project('github:demo/bravo', bravo, '乙')]
    const main = workspace('identity:alpha', repos[0])
    const other = workspace('identity:bravo', repos[1])
    const paths = ['run-b', 'standalone'].map((name) => join(home, name))
    const spaces = paths.map((path, i) => workspace(`identity:alert-${i}`, { ...repos[0], path }))
    const trees = spaces.map((item, i) => ({
      ...cliWorktree(item), displayName: ['B 工作树', '独立工作树'][i], linkedPR: 30 + i, workspaceStatus: 'in-review',
      comment: `[ready] demo/alpha#${30 + i} CI green; awaiting Gate 2`
    }))
    for (const [i, root] of paths.entries()) {
      const git = join(alpha, '.git/worktrees', `alert-${i}`)
      await mkdir(git, { recursive: true })
      await mkdir(join(root, '.audit'), { recursive: true })
      await writeFile(join(git, 'HEAD'), head)
      await writeFile(join(git, 'gitdir'), join(root, '.git'))
      await writeFile(join(git, 'commondir'), '../..')
      await writeFile(join(root, '.git'), `gitdir: ${git}\n`)
    }
    const at = Math.floor(Date.now() / 1000) * 1000 - 5000
    const runIds = ['run_a', 'run_c', 'run_d', 'run_e', 'run_b']
    const runB = runIds[4]
    const ref = 'demo/alpha#30'
    const receipt = (i: number, fields: object) => writeFile(join(paths[i], '.audit/watch-pr-receipt.json'),
      JSON.stringify({ generation: 1, pr_ref: `demo/alpha#${30 + i}`, worktree: paths[i], armed_at: at, ...fields }))
    const mail = (sequence: number, tag: string, pr = ref, body = `HEAD: ${head} · B 交接正文`, run = runB) => ({
      sequence, run_id: run, created_at: at + sequence * 1000, type: 'handoff',
      from_handle: 'orca_session_id:abc00001-0000-0000-0000-000000000001', to_handle: `run:${run}`,
      subject: `[${tag}] ${pr}`, body
    })
    let messages: ReturnType<typeof mail>[] = []
    let otherMessages: ReturnType<typeof mail>[] = []
    let sharedOwner = false
    let taskOnlyOwner = false
    let missingB = false
    let workersUnavailable = false
    let additionalGateRun: string | null = null
    let additionalGateOpen = false
    let focused = main
    let inboxFailure = false
    let listFailure = false
    let partial = false
    let duplicateOwner = false
    let gate1Open = false
    let enabled = true
    const inboxReads: string[] = []
    const metrics = join(home, '.cache/orca-pstack-kit/review-metrics.jsonl')
    await mkdir(join(home, '.cache/orca-pstack-kit'), { recursive: true })
    const circuits = (open: boolean) => writeFile(metrics, open ? paths.flatMap((repo) => [1, 2, 3].map((i) =>
      JSON.stringify({ repo, head, review_id: String(i).padStart(12, '0'), status: 'REJECTED', verdict: 'FAIL',
        verified_at: at + i }))).join('\n') : '')
    await circuits(false)
    await mkdir(join(bravo, '.audit'))
    await writeFile(join(bravo, '.audit/watch-pr-receipt.json'), JSON.stringify({
      pr_ref: 'demo/bravo#30', generation: 1, head_sha: head, status: 'armed'
    }))

    const host = mockHost({ capabilities, results: {
      'project.list': { projects: repos, truncated: false },
      'workspace.list': { workspaces: [main, other, ...spaces], truncated: false },
      'workspace.readContext': () => context(focused.id), 'agents.list': { agents: [] },
      'statusBar.update': { ok: true }, 'notifications.show': { ok: true },
      'settings.get': () => ({ settings: { notifyOnAlert: enabled } })
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        if (query.kind === 'trees') {
          if (query.projectPath === bravo) return reply([{
            ...cliWorktree(other), isMainWorktree: true, linkedPR: 30, workspaceStatus: 'in-review',
            comment: '[ready] demo/bravo#30 CI green; awaiting Gate 2'
          }])
          if (listFailure) throw new Error('inventory unavailable')
          const independent = duplicateOwner ? { ...trees[1], linkedPR: 30 } : trees[1]
          return { ...reply([{ ...cliWorktree(main), isMainWorktree: true }, trees[0], independent]), truncated: partial }
        }
        if (query.kind === 'runs') return { runs: runIds.map((id, i) => ({ id, created_at: at - i })) }
        if (query.kind === 'workers') {
          if (workersUnavailable) throw new Error('workers unavailable')
          const workers = runIds.map((runId, i) => {
            const ownsTree = (runId === runB && !taskOnlyOwner) || (sharedOwner && runId === 'run_c') || runId === additionalGateRun
            const id = ownsTree ? trees[0].id : cliWorktree(main).id
            return { runId, taskId: `task_${i}`, dispatchId: `ctx_alert_${i}`, dispatchStatus: i ? 'released' : 'active',
              resource: { worktreeId: id }, projection: { host: { id: local }, workspace: { id }, stage: { activity: 'working' } } }
          })
          if (query.id) return { scope: { source: 'flag', run: query.id }, page: { total: 1 },
            workers: workers.filter(({ runId }) => runId === query.id && (!missingB || runId !== runB)) }
          return { scope: { source: 'all' }, page: { total: workers.length },
            workers: missingB ? workers.filter(({ runId }) => runId !== runB) : workers }
        }
        if (query.kind === 'run') return { run: { id: query.id, created_at: at - runIds.indexOf(query.id) } }
        if (query.kind === 'tasks') {
          if (missingB && query.id === runB) throw new Error('B ownership unavailable')
          return { runId: query.id, tasks: query.id === runB || query.id === additionalGateRun
            ? [{ id: `task_${runIds.indexOf(query.id)}`, worktreeId: trees[0].id, title: '实现' }] : [] }
        }
        if (query.kind === 'gates') return { runId: query.id, gates: (query.id === runB && gate1Open) ||
          (query.id === additionalGateRun && additionalGateOpen)
          ? [{ task_id: `task_${runIds.indexOf(query.id)}`, status: 'pending', question: '[L3] Gate 1 等待确认' }] : [] }
        if (query.kind === 'worker') return {}
        inboxReads.push(query.id)
        if (query.id === runB && inboxFailure) throw new Error('inbox unavailable')
        return { messages: query.id === runB ? messages : query.id === 'run_c' ? otherMessages : [] }
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const refresh = (): Promise<Snapshot> => worker.request('swarm.refresh', undefined, caller)
      const selectRun = (runId: string | null): Promise<Snapshot> => worker.request('swarm.selectRun', { runId }, caller)
      const selectProject = (key: string): Promise<Snapshot> => worker.request('swarm.select', { key }, caller)
      const status = () => lastStatus(host).text
      const notices = () => host.callsOf('notifications.show')
      const auto = await refresh()
      const [a, , , , b] = auto.runs
      assert.equal(auto.selectedRun, a.id)
      assert.equal(notices().length, 0)

      await receipt(0, { status: 'armed', notify_target: `run:${runB}` })
      await receipt(1, { status: 'armed', head_sha: head })
      messages = [mail(1, 'ready')]
      inboxReads.length = 0
      const scoped = await refresh()
      assert.match(status(), /待 Gate 2 · 未熔断/)
      assert.deepEqual(inboxReads.sort(), [runIds[0], runB])
      assert.deepEqual(scoped.alerts, [])
      assert.deepEqual(scoped.externalAlerts.map(({ reason, kind }) => [reason, kind]), [['other-run', 'gate2'], ['unassigned-worktree', 'gate2']])
      assert.ok(scoped.timeline.every(({ slice }) => slice === scoped.slices[0].key))
      assert.ok(!JSON.stringify(scoped).includes('B 交接正文'))
      assert.deepEqual(notices(), [{ title: 'Pstack Swarm', body: '当前项目有新的关卡或熔断记录。' }])
      const updates = host.callsOf('statusBar.update').length
      const selected = await selectRun(b.id)
      const post = selected.board.find(({ from }) => from === '@watch-pr')!
      assert.match(post.body, /B 交接正文/)
      const all = await selectRun(null)
      assert.equal(all.inboxScope.loadedRuns, 4)
      assert.ok(!JSON.stringify(all.board).includes('B 交接正文'))
      assert.equal(all.alerts.length, 2)
      const backToA = await selectRun(a.id)
      assert.equal((await worker.request('swarm.post.detail', { revision: backToA.revision, postId: post.id }, caller)).available, false)
      assert.equal(host.callsOf('statusBar.update').length, updates)
      assert.equal(notices().length, 1)

      inboxFailure = true
      assert.equal((await refresh()).externalAlerts.length, 1)
      assert.match(status(), /待 Gate ≥1/)
      listFailure = true
      assert.equal((await refresh()).availability, 'unavailable')
      assert.match(status(), /待 Gate 未知/)
      inboxFailure = listFailure = false
      partial = true
      await refresh()
      assert.match(status(), /待 Gate ≥2/)
      partial = false
      await refresh()
      assert.equal((await selectProject(auto.projects[1].key)).alerts.length, 1)
      assert.match(status(), /待 Gate 1 ·/)
      assert.equal(notices().length, 1, 'first observation of a project with an active alert is silent')
      await selectProject(auto.projects[0].key)
      assert.match(status(), /待 Gate 2/)
      assert.equal(notices().length, 1)

      inboxFailure = true
      await receipt(1, { status: 'closed' })
      await refresh()
      assert.match(status(), /待 Gate 未知/)
      await receipt(1, { status: 'armed', head_sha: head })
      await refresh()
      assert.match(status(), /待 Gate ≥1/)
      assert.equal(notices().length, 2, 'A 恢复独立树的 Gate 2 通知，B 仍未读到')
      inboxFailure = false
      await refresh()
      assert.equal(notices().length, 2, '恢复 B 的读取没有新增告警')

      messages = Array.from({ length: 200 }, (_, i) => ({ ...mail(i + 2, 'ready'), type: 'message' }))
      assert.equal((await refresh()).externalAlerts.length, 1)
      assert.match(status(), /待 Gate ≥1/, 'capped inbox without the relevant handoff')
      messages = [mail(1, 'ready')]
      await refresh()
      assert.equal(notices().length, 2, 'same handoff after an incomplete inbox')

      await writeFile(join(paths[1], '.audit/watch-pr-receipt.json'), '{')
      assert.equal((await refresh()).externalAlerts.length, 1)
      assert.match(status(), /待 Gate ≥1/)
      await receipt(1, { status: 'armed', head_sha: head })
      await refresh()
      assert.match(status(), /待 Gate 2/)
      assert.equal(notices().length, 2, '恢复同一份回执没有新增告警')

      const expectUnconfirmed = async (gates: number | string = 1) => {
        assert.equal((await refresh()).slices.find(({ pr }) => pr === 30)?.ci?.status, 'unconfirmed')
        assert.ok(status().startsWith(`待 Gate ${gates} ·`), status())
      }
      messages = [mail(1, 'ready'), mail(2, 'ci-blocked')]
      await expectUnconfirmed()
      messages[1] = mail(2, 'watch-timeout')
      await expectUnconfirmed()
      messages = [mail(1, 'ready', 'demo/bravo#30'), mail(2, 'ready', ref, `HEAD: ${head}`, 'run_a')]
      await expectUnconfirmed('≥1')
      messages = [mail(1, 'ready')]
      await writeFile(join(alpha, '.git/worktrees/alert-0/HEAD'), 'b'.repeat(40))
      await expectUnconfirmed()
      await writeFile(join(alpha, '.git/worktrees/alert-0/HEAD'), head)
      duplicateOwner = true
      await expectUnconfirmed(0)
      duplicateOwner = false
      await receipt(0, { status: 'cancelled', notify_target: `run:${runB}` })
      await refresh()
      assert.match(status(), /待 Gate 2/)
      assert.equal(notices().length, 3)

      enabled = false
      await circuits(true)
      await refresh()
      assert.match(status(), /自动重试已暂停/)
      assert.equal(notices().length, 3)
      enabled = true
      await refresh()
      assert.equal(notices().length, 3)
      await circuits(false)
      await receipt(0, { status: 'cancelled', head_sha: 'b'.repeat(40) })
      await receipt(1, { status: 'cancelled', head_sha: 'b'.repeat(40) })
      await refresh()
      assert.match(status(), /待 Gate 0 · 未熔断/)
      await circuits(true)
      assert.equal((await refresh()).externalAlerts.filter(({ kind }) => kind === 'circuit').length, 2)
      assert.match(status(), /待 Gate 0 · 自动重试已暂停/)
      assert.equal(notices().length, 4)

      runIds.push(...Array.from({ length: 23 }, (_, i) => `run_older_${i}`))
      const capped = await refresh()
      assert.equal(capped.runCount, 28)
      assert.equal(capped.runs.length, 16)
      for (const [open, noticesExpected] of [[true, 5], [false, 5], [true, 6]] as const) {
        gate1Open = open
        const snapshot = await refresh()
        assert.equal(snapshot.externalAlerts.some(({ kind }) => kind === 'gate1'), open)
        const known = snapshot.runCoverage?.gatesComplete
        assert.match(status(), open ? /待 Gate ≥?1/ : known ? /待 Gate 0/ : /待 Gate 未知/)
        assert.equal(notices().length, noticesExpected)
      }

      gate1Open = false
      await circuits(false)
      await receipt(0, { status: 'armed' })
      messages = [mail(1, 'ready')]
      const bCi = (snapshot: Snapshot) => snapshot.slices.find(({ pr }) => pr === 30)?.ci?.status
      assert.equal(bCi(await refresh()), 'unconfirmed', 'a legacy watch has no run binding in capped history')
      assert.equal(notices().length, 6)
      await receipt(0, { status: 'armed', notify_target: `run:${runB}` })
      assert.equal(bCi(await refresh()), 'ready')
      assert.equal(notices().length, 7)
      runIds.splice(4, 1)
      runIds.push(runB)
      assert.equal(bCi(await refresh()), 'unconfirmed', 'a known owner is outside the run detail limit')
      runIds.pop()
      runIds.splice(4, 0, runB)
      assert.equal(bCi(await refresh()), 'ready')
      assert.equal(notices().length, 7, 'the recovered alert is unchanged')

      runIds.splice(5)
      sharedOwner = true
      await receipt(0, { status: 'armed' })
      assert.equal(bCi(await refresh()), 'ready')
      missingB = true
      assert.equal(bCi(await refresh()), 'unconfirmed', 'membership is incomplete')
      assert.match(status(), /待 Gate 未知/)
      missingB = false
      assert.equal(bCi(await refresh()), 'ready')
      assert.equal(notices().length, 7)
      otherMessages = [mail(2, 'ready', ref, `HEAD: ${head}`, 'run_c')]
      messages.push(mail(3, 'ci-blocked'))
      assert.equal(bCi(await refresh()), 'unconfirmed')
      missingB = true
      assert.equal(bCi(await refresh()), 'unconfirmed', 'the remaining older handoff cannot undo a block')
      assert.equal(notices().length, 7)
      missingB = false
      assert.equal(bCi(await refresh()), 'unconfirmed')
      gate1Open = true
      assert.ok((await refresh()).externalAlerts.some(({ kind }) => kind === 'gate1'))
      assert.equal(notices().length, 8)
      missingB = true
      assert.ok(!(await refresh()).externalAlerts.some(({ kind }) => kind === 'gate1'))
      missingB = false
      assert.ok((await refresh()).externalAlerts.some(({ kind }) => kind === 'gate1'))
      assert.equal(notices().length, 8)

      await worker.request('swarm.select', { key: null }, caller)
      gate1Open = false
      await receipt(0, { status: 'closed' })
      await refresh()
      await writeFile(join(bravo, 'AGENTS.md'), '# Ordinary project')
      focused = other
      assert.equal((await refresh()).availability, 'non-pstack')
      await receipt(0, { status: 'armed', head_sha: head })
      focused = main
      assert.equal(bCi(await refresh()), 'ready')
      assert.equal(notices().length, 8, 'switching back from a regular project is silent')
      await receipt(1, { status: 'armed', head_sha: head })
      await refresh()
      assert.equal(notices().length, 9, 'a subsequent addition still notifies')

      enabled = false
      taskOnlyOwner = true
      await receipt(0, { status: 'armed' })
      assert.equal(bCi(await refresh()), 'unconfirmed', 'B owns the task and has a newer blocked handoff')
      runIds.splice(4, 1)
      runIds.push(...Array.from({ length: 23 }, (_, i) => `run_older_${i}`), runB)
      assert.equal(bCi(await refresh()), 'unconfirmed', 'B task ownership is outside the run detail limit')
      await receipt(0, { status: 'armed', notify_target: 'run:run_c' })
      assert.equal(bCi(await refresh()), 'ready', 'the explicit run binding confirms the current HEAD')

      runIds.splice(4, runIds.length - 4, runB)
      enabled = true
      await receipt(0, { status: 'closed' })
      await receipt(1, { status: 'closed' })
      await refresh()
      assert.match(status(), /待 Gate 0 ·/)
      const beforeNewRun = notices().length
      additionalGateRun = 'run_new'
      additionalGateOpen = true
      runIds.push(additionalGateRun)
      const withNewRun = await refresh()
      assert.match(status(), /待 Gate 1 ·/)
      assert.equal(notices().length, beforeNewRun + 1, 'new run on an existing tree after confirmed zero')
      await selectRun(withNewRun.runs.at(-1)!.id)
      await selectRun(null)
      assert.equal(notices().length, beforeNewRun + 1)
      additionalGateOpen = false
      await refresh()
      additionalGateOpen = true
      await refresh()
      assert.equal(notices().length, beforeNewRun + 2)

      additionalGateOpen = false
      await refresh()
      workersUnavailable = true
      await refresh()
      assert.match(status(), /待 Gate 未知/)
      additionalGateRun = 'run_unknown'
      additionalGateOpen = true
      runIds.push(additionalGateRun)
      workersUnavailable = false
      await refresh()
      assert.match(status(), /待 Gate 1 ·/)
      assert.equal(notices().length, beforeNewRun + 2, 'first observation after missing run evidence is silent')
      assert.deepEqual(host.refusals, [])
    } finally {
      await worker.deactivate()
    }
  }))

test('project alerts check coordinator uniqueness and each candidate inbox before accepting a handoff', () =>
  fixture(async (home, alpha) => {
    const repo = project('github:demo/alpha', alpha, '甲')
    const main = workspace('identity:main', repo)
    const tree = { ...cliWorktree(main), isMainWorktree: true, linkedPR: 30, workspaceStatus: 'in-review',
      comment: '[ready] demo/alpha#30 CI green; awaiting Gate 2' }
    const audit = join(alpha, '.audit')
    await mkdir(audit)
    const at = Date.now() - 300_000
    const watch = (fields: object) => writeFile(join(audit, 'watch-pr-receipt.json'), JSON.stringify({
      generation: 1, pr_ref: 'demo/alpha#30', status: 'armed', armed_at: at, ...fields
    }))
    const coordinator = 'term_shared'
    const runs = ['run_a', 'run_b']
    const handoff = (run: string, sequence: number, tag: string, to = `run:${run}`) => ({
      sequence, run_id: run, created_at: at + sequence * 1000, type: 'handoff', from_handle: 'watcher',
      to_handle: to, subject: `[${tag}] demo/alpha#30`, body: `HEAD: ${head}`
    })
    let coordinatorA = coordinator
    let missingDetail = ''
    let inboxA = [handoff('run_a', 2, 'ci-blocked', coordinator)]
    let inboxB = [handoff('run_b', 1, 'ready', coordinator)]
    const host = mockHost({ capabilities, settings: { notifyOnAlert: true }, results: {
      'project.list': { projects: [repo], truncated: false }, 'workspace.list': { workspaces: [main], truncated: false },
      'workspace.readContext': context(main.id), 'agents.list': { agents: [] },
      'statusBar.update': { ok: true }, 'notifications.show': { ok: true }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        if (query.kind === 'trees') return reply([tree])
        if (query.kind === 'workers') return { scope: { source: 'all' }, workers: runs.map((runId, i) => ({
          runId, taskId: `task_${i}`, dispatchId: `ctx_${i}`, resource: { worktreeId: tree.id },
          projection: { host: { id: local }, workspace: { id: tree.id } }
        })) }
        if (query.kind === 'runs') return { runs: runs.map((id) => ({ id })) }
        if (query.kind === 'run') {
          if (query.id === missingDetail) throw new Error('run-show unavailable')
          return { run: { id: query.id, coordinator_handle: query.id === 'run_a' ? coordinatorA : coordinator } }
        }
        if (query.kind === 'tasks') return { runId: query.id, tasks: [] }
        if (query.kind === 'gates') return { runId: query.id, gates: [] }
        if (query.kind === 'inbox') return { messages: query.id === 'run_a' ? inboxA : inboxB }
        return {}
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const check = async (status: 'ready' | 'unconfirmed', gates: string, notices: number) => {
        const snapshot: Snapshot = await worker.request('swarm.refresh', undefined, caller)
        assert.equal(snapshot.slices[0].ci?.status, status)
        assert.equal(lastStatus(host).text.split(' · ')[0], `待 Gate ${gates}`)
        assert.equal(host.callsOf('notifications.show').length, notices)
      }
      await check('unconfirmed', '0', 0)
      await watch({ notify_target: coordinator })
      await check('unconfirmed', '未知', 0)
      missingDetail = 'run_a'
      await check('unconfirmed', '未知', 0)
      coordinatorA = 'term_a'
      missingDetail = ''
      await check('ready', '1', 1)

      await watch({})
      const dispatch = join(audit, 'dispatch-context.json')
      const assignment = JSON.stringify({ run_id: 'run_b', task_id: 'task_1', dispatch_id: 'ctx_1' })
      await writeFile(dispatch, assignment)
      inboxA = [handoff('run_a', 2, 'ci-blocked')]
      await check('ready', '1', 1)
      missingDetail = 'run_b'
      await check('unconfirmed', '未知', 1)
      missingDetail = ''
      await check('ready', '1', 1)
      await writeFile(dispatch, '{')
      await check('unconfirmed', '未知', 1)
      await writeFile(dispatch, assignment)
      await check('ready', '1', 1)

      await rm(dispatch)
      inboxB = [handoff('run_b', 1, 'ready')]
      const noise = Array.from({ length: 200 }, (_, i) => ({ ...handoff('run_a', i + 3, 'info'), type: 'message' }))
      inboxA = noise
      await check('unconfirmed', '未知', 1)
      inboxA = []
      await check('ready', '1', 1)
      inboxA = [handoff('run_a', 2, 'watch-timeout')]
      await check('unconfirmed', '0', 1)
      inboxA = noise
      await check('unconfirmed', '未知', 1)
      const updates = host.callsOf('statusBar.update').length
      const all: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.deepEqual(all.alerts, [])
      assert.equal(host.callsOf('statusBar.update').length, updates)
      assert.equal(host.callsOf('notifications.show').length, 1)
      await watch({ notify_target: 'run:run_b' })
      missingDetail = 'run_a'
      await check('ready', '1', 2)
      await watch({ head_sha: head })
      missingDetail = 'run_b'
      await check('ready', '1', 2)
      assert.deepEqual(host.refusals, [])
    } finally {
      await worker.deactivate()
    }
  }))

test('automatic Run selection, explicit all mode and scoped alerts survive a truncated inventory', () =>
  fixture(async (home, alpha) => {
    const repo = project('github:demo/alpha', alpha, '甲')
    const paths = [alpha, join(home, 'shared'), join(home, 'other'), join(home, 'assigned')]
    const spaces = paths.map((path, index) => workspace(`identity:tree-${index}`, { ...repo, path }))
    const trees = spaces.map((item, index) => ({
      ...cliWorktree(item), isMainWorktree: index === 0, displayName: ['main', 'shared', 'other', 'assigned'][index],
      linkedPR: index + 1, workspaceStatus: 'in-review', comment: `[ready] demo/alpha#${index + 1} CI green; awaiting Gate 2`
    }))
    const now = Date.now() - 30_000
    for (const [index, root] of paths.entries()) {
      if (index) {
        const gitDir = join(alpha, '.git/worktrees', `tree-${index}`)
        await mkdir(gitDir, { recursive: true })
        await mkdir(root)
        await writeFile(join(gitDir, 'HEAD'), head)
        await writeFile(join(gitDir, 'gitdir'), join(root, '.git'))
        await writeFile(join(gitDir, 'commondir'), '../..')
        await writeFile(join(root, '.git'), `gitdir: ${gitDir}\n`)
      }
      await mkdir(join(root, '.audit'))
      await writeFile(join(root, '.audit/watch-pr-receipt.json'), JSON.stringify({
        generation: 1, status: 'armed', pr_ref: `demo/alpha#${index + 1}`, head_sha: head
      }))
      await writeFile(join(root, '.audit/round.tsv'),
        `ts\tphase\tdecision\twhy\tevidence\tresult\n${new Date(now).toISOString()}\tdesign\tIn scope\twhy\ttest\tPASS\n`)
    }
    const cache = join(home, '.cache/orca-pstack-kit')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'review-metrics.jsonl'), paths.map((root, index) =>
      JSON.stringify({ repo: root, head, status: 'STARTED', verdict: 'PENDING', verified_at: now, review_id: '123456789abc',
        ...(index === 0 && { dispatch_id: 'dispatch_1' }) })).join('\n'))

    const ids = ['run_a', 'run_b', 'run_c', 'run_d', 'run_e', 'run_f']
    const observations = [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2], [3, 2], [4, 2], [5, 2]] as const
    const queriedInboxes: string[] = []
    let allDone = false
    let orchestrationAvailable = true
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': { workspaces: spaces, truncated: false },
      'workspace.readContext': context(spaces[0].id),
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        if (query.kind === 'trees') return { ...reply(trees), truncated: true }
        if (!orchestrationAvailable) throw new Error('Orca orchestration unavailable')
        if (query.kind === 'workers') return { scope: { source: 'all' }, page: { total: observations.length },
          workers: observations.map(([runIndex, treeIndex], index) => ({
            runId: ids[runIndex], dispatchId: `dispatch_${index}`, taskId: `task_${index}`,
            dispatchStatus: allDone || runIndex !== 1 && runIndex !== 2 ? 'released' : 'active',
            resource: { worktreeId: trees[treeIndex].id }, projection: {
              host: { id: local }, workspace: { id: trees[treeIndex].id }, stage: { activity: 'working' }
            }
          })) }
        if (query.kind === 'runs') return { runs: ids.slice().reverse().map((id) => ({ id })) }
        if (query.kind === 'run') {
          const index = ids.indexOf(query.id)
          return { run: { id: query.id, objective: `Run ${index + 1}`, created_at: index === 5 ? null : now - index } }
        }
        if (query.kind === 'tasks') return { runId: query.id, tasks: query.id === ids[1]
          ? [{ id: 'task_explicit', worktreeId: trees[3].id, title: '实现分配' }] : [] }
        if (query.kind === 'gates') return { runId: query.id, gates: [] }
        if (query.kind === 'worker') throw new Error('worker-show unavailable')
        queriedInboxes.push(query.id)
        return { messages: [] }
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const auto = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(auto.availability, 'ready')
      assert.equal(auto.inventoryTruncated, true)
      assert.equal(auto.orchestration, 'available')
      assert.match(lastStatus(host).text, /待 Gate ≥4/)
      assert.deepEqual(auto.runs.map(({ label }) => label), ['Run 1', 'Run 2', 'Run 3', 'Run 4', 'Run 5', 'Run 6'])
      assert.equal(auto.selectedRun, auto.runs[1].id)
      assert.deepEqual(queriedInboxes, [ids[1]])
      const [main, shared, other, assigned] = auto.slices
      assert.deepEqual(auto.slices.map(({ runScope }) => runScope), ['current', 'shared', 'other', 'current'])
      assert.deepEqual(auto.alerts.map(({ slice }) => slice), [main.key, assigned.key])
      assert.deepEqual(auto.externalAlerts, [
        { slice: shared.key, label: 'shared', kind: 'gate2', reason: 'shared-worktree' },
        { slice: other.key, label: 'other', kind: 'gate2', reason: 'other-run' }
      ])
      for (const section of [auto.timeline, auto.decisions]) {
        assert.deepEqual([...new Set(section.map(({ slice }) => slice))].sort(), [main.key, assigned.key].sort())
      }
      assert.deepEqual(auto.board.map(({ sliceKey }) => sliceKey).sort(), [main.key, assigned.key].sort())
      assert.ok(auto.board.every(({ taskId, kind }) => taskId === null && kind === 'review'))
      assert.deepEqual(auto.tasks.map(({ title }) => title), ['实现分配'])

      allDone = true
      const finished = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(finished.selectedRun, finished.runs[0].id)
      queriedInboxes.length = 0
      const all = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.equal(all.selectedRun, null)
      assert.deepEqual(all.inboxScope, { loadedRuns: 4, totalRuns: 6, truncated: true })
      assert.deepEqual(queriedInboxes, ids.slice(2, 4))
      assert.equal(all.alerts.length, 4)
      assert.deepEqual(all.externalAlerts, [])
      assert.equal((await worker.request('swarm.refresh', undefined, caller)).selectedRun, null)
      orchestrationAvailable = false
      const withoutRuns = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(withoutRuns.availability, 'ready')
      assert.equal(withoutRuns.slices.length, trees.length)
      assert.equal(withoutRuns.inventoryTruncated, true)
      assert.equal(withoutRuns.orchestration, 'unknown')
    } finally {
      await worker.deactivate()
    }
  }))

test('main emits live agents.list coordinator across selected runs without leaking alerts/timeline/decisions or synthetic unknown', () =>
  fixture(async (home, alpha) => {
    const child = join(home, 'issue-12')
    const gitdir = join(alpha, '.git/worktrees/issue-12')
    await mkdir(join(child, '.audit'), { recursive: true })
    await mkdir(gitdir, { recursive: true })
    await writeFile(join(child, '.git'), `gitdir: ${gitdir}\n`)
    await writeFile(join(gitdir, 'gitdir'), `${join(child, '.git')}\n`)
    await writeFile(join(gitdir, 'HEAD'), head + '\n')
    await writeFile(join(gitdir, 'commondir'), '../..\n')
    const repo = project('p1', alpha, 'alpha')
    const mainWs = workspace('identity:wt2:local:main', repo)
    const childWs = { ...workspace('identity:wt2:local:child', repo), name: 'issue-12', path: child, branch: 'issue-12' }
    const runId = 'run_child_only'
    const now = Date.now()
    let mainAgents: { agent: string; state: string; sessionId: string; terminalId: string; title: string; stateStartedAt: number; task?: { title: string } }[] = [
      { agent: 'antigravity', state: 'working', sessionId: 'main-live-session', terminalId: 'tty-main-live', title: '修复交付状态', stateStartedAt: now }
    ]
    let rosterError = false
    const botOwner = { botId: 'private-fixture-bot', installationId: 'private-fixture-installation', originChatSessionId: 'private-fixture-origin' }
    const host = mockHost({
      capabilities,
      results: {
        'project.list': { projects: [repo], truncated: false },
        'workspace.list': { workspaces: [mainWs, childWs], truncated: false },
        'workspace.readContext': context(mainWs.id),
        'agents.list': (input: { workspaceId?: string }) => {
          const id = asRecord(input).workspaceId
          if (!id || id === mainWs.id) {
            if (rosterError) throw new Error('temporary agents.list failure')
            return { agents: mainAgents }
          }
          if (id === childWs.id) {
            return {
              agents: [{ agent: 'codex', state: 'working', sessionId: 'child-session', terminalId: 'tty-child', title: null, stateStartedAt: now }]
            }
          }
          return { agents: [] }
        },
        'terminal.list': { terminals: [{ id: 'tty-main-live' }, { id: 'tty-child' }], truncated: false },
        'terminal.focus': { focused: true },
        'statusBar.update': { ok: true }
      }
    })
    let stopWorker: (() => void) | undefined
    const worker = await mountWorker({
      default: (api) => {
        stopWorker = activateWorker(api, {
          home,
          watch: async () => {},
          cli: async (query) => {
            if (query.kind === 'trees') {
              return reply([
                { ...cliWorktree(mainWs), identity: { key: 'unknown-main-identity' }, isMainWorktree: true, linkedPR: 99, comment: '[ready] alpha#99' },
                { ...cliWorktree(childWs), isMainWorktree: false, displayName: 'issue-12', botOwner }
              ])
            }
            if (query.kind === 'runs') return { runs: [{ id: runId, objective: 'Child Run', createdAt: Date.now() }] }
            if (query.kind === 'run') return { run: { id: runId, objective: 'Child Run' } }
            if (query.kind === 'tasks') return { runId, tasks: [{ id: 'task_child', title: 'Child Task', status: 'running' }] }
            if (query.kind === 'gates') return { runId, gates: [] }
            if (query.kind === 'inbox') return { messages: [] }
            return {
              scope: { source: 'all' },
              workers: [{
                runId,
                dispatchId: 'ctx_child',
                taskId: 'task_child',
                dispatchStatus: 'dispatched',
                agentTerminalHandle: 'tty-child',
                resource: { worktreeId: cliWorktree(childWs).id, endpointIncarnation: 'structured:child-session' },
                projection: {
                  role: 'worker',
                  host: { id: local },
                  workspace: { id: cliWorktree(childWs).id },
                  stage: { activity: 'working' },
                  provider: { id: 'codex', model: 'gpt-6.3-astra' }
                }
              }],
              page: { total: 1 }
            }
          }
        })
      },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const snap = await worker.request('swarm.refresh', undefined, caller)
      assert.ok(snap.selectedRun !== null)
      const mainSlice = snap.slices.find((s) => s.main)!
      assert.equal(mainSlice.runScope, 'project')
      const liveMain = snap.members.find((m) => m.role === 'main')
      assert.ok(liveMain, 'live main coordinator must be emitted even when main.runScope !== current')
      assert.equal(liveMain.engine, 'antigravity')
      assert.equal(liveMain.state, 'working')
      assert.equal(liveMain.jump, 'terminal')
      const merged = normalizedRoster(snap)
      const mergedMain = merged.find((m) => m.role === 'main')
      assert.equal(mergedMain?.key, liveMain.key)
      assert.equal(mergedMain?.engine, 'antigravity')
      assert.equal(mergedMain?.jump, 'terminal')
      assert.equal(
        (await worker.request('swarm.focus', { revision: snap.revision, key: liveMain.key }, caller)).result,
        'terminal'
      )
      assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'tty-main-live' }])
      assert.equal(snap.alerts.some((a) => a.slice === mainSlice.key), false)
      assert.equal(snap.timeline.some((e) => e.slice === mainSlice.key), false)
      assert.equal(snap.decisions.some((d) => d.slice === mainSlice.key), false)
      assert.equal(snap.slices.find((s) => !s.main)?.botManaged, true)
      assert.doesNotMatch(JSON.stringify(snap), /botId|installationId|originChatSessionId|private-fixture-/)

      const refresh = () => worker.request('swarm.refresh', undefined, caller)
      for (const title of ['实现看板', 'Fix the proof', 'Implement the panel']) {
        mainAgents = [{ ...mainAgents[0], title }]
        assert.equal(attachedMainMembers(await refresh())[0]?.key, liveMain.key)
      }
      mainAgents = [{ ...mainAgents[0], state: 'done' }]
      const doneMainSnap = await worker.request('swarm.refresh', undefined, caller)
      const doneAttached = attachedMainMembers(doneMainSnap)
      assert.equal(doneAttached.length, 1, 'attached agents.list main in done state must remain attached')
      assert.equal(doneAttached[0].state, 'done')
      assert.equal(doneAttached[0].jump, 'terminal')
      const doneRosterMain = normalizedRoster(doneMainSnap).find((m) => m.role === 'main' && !m.retired)
      assert.equal(doneRosterMain?.key, doneAttached[0].key)
      assert.equal(
        (await worker.request('swarm.focus', { revision: doneMainSnap.revision, key: doneAttached[0].key }, caller)).result,
        'terminal'
      )
      rosterError = true
      assert.equal(attachedMainMembers(await refresh())[0]?.state, 'done')
      rosterError = false
      mainAgents = [{ ...mainAgents[0], task: { title: 'Implement explicit task' } }]
      assert.deepEqual(attachedMainMembers(await refresh()), [])

      mainAgents = []
      const unattached = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(unattached.members.some((m) => m.role === 'main'), false)
      assert.deepEqual(attachedMainMembers(unattached), [])
      rosterError = true
      assert.deepEqual(attachedMainMembers(await refresh()), [])
    } finally {
      await worker.deactivate()
    }
  }))

test('historical completed main dispatch in same run never overwrites live agents.list coordinator or terminal jump', () =>
  fixture(async (home, alpha) => {
    const child = join(home, 'issue-12b')
    const gitdir = join(alpha, '.git/worktrees/issue-12b')
    await mkdir(join(child, '.audit'), { recursive: true })
    await mkdir(gitdir, { recursive: true })
    await writeFile(join(child, '.git'), `gitdir: ${gitdir}\n`)
    await writeFile(join(gitdir, 'gitdir'), `${join(child, '.git')}\n`)
    await writeFile(join(gitdir, 'HEAD'), head + '\n')
    await writeFile(join(gitdir, 'commondir'), '../..\n')
    const repo = project('p2', alpha, 'alpha')
    const mainWs = workspace('identity:wt2:local:main-2', repo)
    const childWs = { ...workspace('identity:wt2:local:child-2', repo), name: 'issue-12b', path: child, branch: 'issue-12b' }
    const runId = 'run_with_old_main'
    const now = Date.now()
    let liveMainAgents: { agent: string; state: string; sessionId: string; terminalId: string; title: null; stateStartedAt: number }[] = [
      { agent: 'antigravity', state: 'working', sessionId: 'main-live-2', terminalId: 'tty-main-live-2', title: null, stateStartedAt: now }
    ]
    const host = mockHost({
      capabilities,
      results: {
        'project.list': { projects: [repo], truncated: false },
        'workspace.list': { workspaces: [mainWs, childWs], truncated: false },
        'workspace.readContext': context(mainWs.id),
        'agents.list': (input: { workspaceId?: string }) => {
          const id = asRecord(input).workspaceId
          if (!id || id === mainWs.id) return { agents: liveMainAgents }
          return { agents: [] }
        },
        'terminal.list': { terminals: [{ id: 'tty-main-live-2' }], truncated: false },
        'terminal.focus': { focused: true },
        'statusBar.update': { ok: true }
      }
    })
    let stopWorker: (() => void) | undefined
    const worker = await mountWorker({
      default: (api) => {
        stopWorker = activateWorker(api, {
          home,
          watch: async () => {},
          cli: async (query) => {
            if (query.kind === 'trees') {
              return reply([
                { ...cliWorktree(mainWs), isMainWorktree: true },
                { ...cliWorktree(childWs), isMainWorktree: false, displayName: 'issue-12b' }
              ])
            }
            if (query.kind === 'runs') return { runs: [{ id: runId, objective: 'Old Main Run', createdAt: now }] }
            if (query.kind === 'run') return { run: { id: runId, objective: 'Old Main Run' } }
            if (query.kind === 'tasks') return { runId, tasks: [{ id: 'task_old_main', title: 'Coordinator prep', status: 'done' }] }
            if (query.kind === 'gates') return { runId, gates: [] }
            if (query.kind === 'inbox') return { messages: [] }
            return {
              scope: { source: 'all' },
              workers: [{
                runId,
                dispatchId: 'ctx_old_main',
                taskId: 'task_old_main',
                dispatchStatus: 'completed',
                agentTerminalHandle: 'tty-old-main',
                resource: { worktreeId: cliWorktree(mainWs).id, endpointIncarnation: 'structured:old-main-session' },
                projection: {
                  role: 'coordinator',
                  host: { id: local },
                  workspace: { id: cliWorktree(mainWs).id },
                  stage: { activity: 'done' },
                  provider: { id: 'codex', model: 'gpt-6' }
                }
              }],
              page: { total: 1 }
            }
          }
        })
      },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const selected = await worker.request('swarm.refresh', undefined, caller)
      const checkLiveMain = async (snap: Snapshot) => {
        const merged = normalizedRoster(snap)
        const activeMain = merged.find((m) => m.role === 'main' && !m.retired)
        assert.ok(activeMain, 'live antigravity main must stay active')
        assert.equal(activeMain.engine, 'antigravity')
        assert.equal(activeMain.state, 'working')
        assert.equal(activeMain.jump, 'terminal')
        assert.equal(
          (await worker.request('swarm.focus', { revision: snap.revision, key: activeMain.key }, caller)).result,
          'terminal'
        )
      }
      await checkLiveMain(selected)
      const all = await worker.request('swarm.selectRun', { runId: null }, caller)
      await checkLiveMain(all)
      assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'tty-main-live-2' }, { terminalId: 'tty-main-live-2' }])

      liveMainAgents = []
      const offline = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(offline.members.some((m) => m.role === 'main'), false)
      assert.deepEqual(attachedMainMembers(offline), [])
      const offlineRoster = normalizedRoster(offline)
      const offlineCodex = offlineRoster.find((m) => m.engine === 'codex')
      assert.ok(offlineCodex, 'historical codex coordinator dispatch remains in roster for history queries')
      assert.equal(offlineCodex.retired, true, 'offline historical coordinator must be retired, not attached')
      assert.equal(offlineRoster.some((m) => m.role === 'main' && !m.retired), false)
    } finally {
      await worker.deactivate()
    }
  }))

test('Gate 1 and watch-pr readiness are scoped to the live dispatch, PR repository, HEAD and latest receipt', () => fixture(async (home, alpha) => {
  const repo = project('project-alpha', alpha, '甲')
  const main = workspace('identity:wt2:local:alpha-main', repo)
  const ws = { ...main, id: 'identity:wt2:local:alpha-slice', name: 'slice', path: join(home, 'slice') }
  const root = ws.path
  const audit = join(root, '.audit')
  const common = join(alpha, '.git')
  const checkout = join(common, 'worktrees/slice')
  const config = join(common, 'config')
  await writeFile(config, '[remote "origin"]\n  url = https://github.com/demo/alpha.git\n')
  await mkdir(audit, { recursive: true })
  await mkdir(checkout, { recursive: true })
  await writeFile(join(root, '.git'), `gitdir: ${checkout}\n`)
  await writeFile(join(checkout, 'gitdir'), join(root, '.git'))
  await writeFile(join(checkout, 'commondir'), '../..')
  await writeFile(join(checkout, 'HEAD'), head)

  const id = cliWorktree(ws).id
  const runId = 'run_current'
  const taskId = 'task_fixture'
  const dispatchContext = { tier: 'L3', run_id: runId, task_id: taskId }
  const writeContext = (data: object) => writeFile(join(audit, 'dispatch-context.json'), JSON.stringify(data))
  let questionTask: string | null = taskId
  let explicitGate = false
  let linkedPR: number | null = null
  let reports: ReturnType<typeof deliveryCatalogFixture> | undefined
  let workspaceStatus = 'in-review'
  let comment = ''
  let messages: Record<string, unknown>[] = []
  const host = mockHost({ capabilities, results: {
    'project.list': { projects: [repo], truncated: false },
    'workspace.list': { workspaces: [main, ws], truncated: false },
    'workspace.readContext': context(main.id), 'agents.list': { agents: [] }, 'statusBar.update': { ok: true }
  } })
  const worker = await mountWorker({
    default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
      if (query.kind === 'trees') return reply([
        { ...cliWorktree(main), isMainWorktree: true },
        { ...cliWorktree(ws), isMainWorktree: false, isArchived: false, isBare: false, linkedPR, workspaceStatus, comment }
      ])
      if (reports) return reports.cli(query)
      if (query.kind === 'runs') return { runs: [{ id: runId }] }
      if (query.kind === 'run') return { run: { id: runId } }
      if (query.kind === 'inbox') return { messages }
      if (query.kind === 'workers') return { scope: { source: 'all' }, page: { total: 1 }, workers: [{
        runId, taskId, dispatchId: 'ctx_fixture', resource: { worktreeId: id },
        projection: { host: { id: local }, workspace: { id }, stage: { activity: 'working' } }
      }] }
      if (query.kind === 'tasks') return { runId, tasks: [
        { id: taskId, title: '实现', worktreeId: id }, { id: 'task_older', title: '旧任务', worktreeId: id }
      ] }
      return { runId, gates: questionTask ? [{ task_id: questionTask, status: 'pending',
        question: explicitGate ? '[L3] Gate 1 等待确认' : 'Gate 1 等待确认' }] : [] }
    } }) },
    deactivate: () => stopWorker?.()
  }, { host })
  try {
    const read = async () => {
      const snapshot = await worker.request('swarm.refresh', undefined, caller)
      const slice = snapshot.slices.find((row) => !row.main)
      assert.ok(slice)
      return { slice, snapshot, alerts: snapshot.alerts.filter((a) => a.slice === slice.key).map(({ kind }) => kind),
        events: snapshot.timeline.filter((e) => e.slice === slice.key).map(({ kind }) => kind) }
    }
    await writeContext(dispatchContext)
    const gate = await read()
    assert.equal(gate.slice.stage, 0)
    assert.equal(gate.slice.pr, null)
    assert.deepEqual(gate.alerts, ['gate1'])
    questionTask = 'task_older'
    const rebound = await read()
    assert.ok(!rebound.alerts.includes('gate1'))
    assert.deepEqual(rebound.snapshot.projectDecisions, [])
    assert.equal(rebound.snapshot.runCoverage?.gatesComplete, false, 'a different dispatch does not settle the old gate')
    assert.match(lastStatus(host).text, /待 Gate 未知/)
    explicitGate = true
    const identified = await read()
    assert.ok(!identified.alerts.includes('gate1'))
    assert.deepEqual(identified.snapshot.projectDecisions?.map(({ sliceKey, kind }) => [sliceKey, kind]), [[null, 'gate1']])
    await writeContext({ tier: 'L2' })
    explicitGate = false
    assert.equal((await read()).snapshot.runCoverage?.gatesComplete, false, 'a tier without a run and task cannot classify the gate')
    explicitGate = true
    assert.equal((await read()).snapshot.projectDecisions?.length, 1, 'an explicit Gate 1 survives an unbound local tier')
    await writeContext({ tier: 'explore' })
    const explore = await read()
    assert.equal(explore.slice.explore, true)
    assert.deepEqual(explore.snapshot.projectDecisions?.map(({ sliceKey, kind }) => [sliceKey, kind]), [[null, 'gate1']])
    assert.ok(!explore.alerts.includes('gate1'), 'an unrelated Explore checkout is not a decision target')
    await writeContext(dispatchContext)
    questionTask = null

    linkedPR = 30
    assert.equal((await read()).slice.pr, 30)
    const ready = '[ready] demo/alpha#30 CI green; awaiting Gate 2'
    const checkedAt = Date.now() - 10_000
    const green = { pr_ref: 'https://github.com/DEMO/alpha/pull/30', worktree: root, status: 'already_settled', checked_at: checkedAt,
      reason: 'all_checks_green', head_sha: head, ci_settled: true, required_checks_passed: true,
      merge_ready: true, merge_state_status: 'CLEAN', review_requirements_satisfied: true }
    const path = join(audit, 'watch-pr-receipt.json')
    let generation = 0
    const write = (fields: object) => writeFile(path, JSON.stringify({ ...green, generation: ++generation, ...fields }))
    const expect = async (stage: number, label: string, restriction: RegExp | null = null) => {
      const { slice, events, alerts } = await read()
      assert.equal(slice.stage, stage, label)
      assert.equal(events.includes('ci-ready'), slice.ci?.status === 'ready', label)
      assert.equal(alerts.includes('gate2'), slice.ci?.status === 'ready', label)
      if (restriction) assert.match(slice.mergeRestriction ?? '', restriction)
      assert.ok(!JSON.stringify(slice).includes(root))
      return slice
    }
    const expectReadyCi = async (label: string) => {
      const slice = await expect(4, label)
      assert.equal(slice.ci?.status, 'ready', label)
      assert.equal(formatSliceStageSummary(slice), '本版验收未完成', label)
      return slice
    }
    const expectUnconfirmed = async (label: string, coverage = '0') => {
      const slice = await expect(4, label)
      assert.equal(slice.ci?.status, 'unconfirmed', label)
      assert.equal(slice.ci.at, null, label)
      assert.match(formatSliceStageSummary(slice), /CI 结果待确认/, label)
      const status = lastStatus(host)
      assert.match(status.text, new RegExp(`待 Gate ${coverage}.*CI 结果待确认`), label)
      assert.equal(status.tone, 'warning', label)
    }

    comment = ready
    await expectUnconfirmed('ready comment without a receipt')
    await writeFile(path, '{}')
    await expectUnconfirmed('ready comment with an empty receipt')
    await write({})
    comment = 'PR opened'
    assert.equal((await expectReadyCi('green without ready comment')).ci?.at, checkedAt)
    comment = ready
    await expectReadyCi('green with ready comment')
    await write({ merge_ready: false, merge_state_status: 'BLOCKED', review_requirements_satisfied: false })
    await expect(4, 'new blocked generation overrules old green', /BLOCKED.*需评审/)
    await write({})
    await writeFile(join(checkout, 'HEAD'), 'b'.repeat(40))
    comment = ''
    await expectUnconfirmed('new HEAD with previous passed receipt')
    await rm(path)
    comment = ready
    await expectUnconfirmed('new HEAD with residual ready comment')
    await writeFile(join(checkout, 'HEAD'), head)
    for (const reason of ['pr_closed', 'pr_merged']) {
      await write({ reason, checked_at: new Date(checkedAt).toISOString(),
        ci_settled: false, required_checks_passed: false, merge_ready: false })
      const ci = (await expect(4, reason)).ci
      assert.equal(ci?.status, 'closed')
      assert.equal(Boolean(ci?.merged), reason === 'pr_merged')
      assert.equal(ci?.at, reason === 'pr_merged' ? checkedAt : null)
    }
    const { snapshot: mergedSnapshot, slice: mergedSlice } = await read()
    assert.equal(buildProgressLedger(mergedSnapshot).passed[0]?.slice.key, mergedSlice.key)
    assert.equal(formatSliceStageSummary(mergedSlice, mergedSnapshot), '已合并')
    const changedHead = head.slice(0, 8) + 'b'.repeat(32)
    await writeFile(join(checkout, 'HEAD'), changedHead)
    await writeFile(join(audit, 'verify-receipt.json'), JSON.stringify({
      generator: 'orca-kit verify', product_head: changedHead, verified_at: new Date().toISOString(),
      status: 'FAIL', checks: [{ name: 'doctor', status: 'FAIL', exit_code: 1 }]
    }))
    const staleMerge = await read()
    assert.equal(staleMerge.slice.ci?.merged, true)
    assert.equal(staleMerge.slice.ci?.at, null)
    assert.equal(staleMerge.slice.verify, 'fail')
    assert.equal(buildProgressLedger(staleMerge.snapshot).pending[0]?.slice.key, staleMerge.slice.key)
    const cache = join(home, '.cache/orca-pstack-kit')
    await mkdir(cache, { recursive: true })
    const metrics = [1, 2, 3].map((round) => ({
      repo: root, tier: 'L3', head: changedHead, review_id: String(round).padStart(12, '0'),
      status: 'REJECTED', verdict: 'FAIL', verified_at: checkedAt + round * 1000
    }))
    const latest = metrics[2]!
    const reviewSuffix = changedHead.slice(0, 12) + '-' + latest.review_id
    const reportPath = join(audit, 'cross-review-report-' + reviewSuffix + '.md')
    await writeFile(join(cache, 'review-metrics.jsonl'), metrics.map((metric) => JSON.stringify(metric)).join('\n'))
    await writeFile(join(audit, 'cross-review-pre-' + reviewSuffix + '.json'), JSON.stringify({
      ...latest, state: 'REJECTED', created_at: checkedAt + 2000, report_path: reportPath,
      author_agent: 'codex', reviewer_agent: 'antigravity'
    }))
    await writeFile(reportPath, 'CROSS_REVIEW_VERDICT: FAIL\n')
    const circuit = await read()
    assert.deepEqual([circuit.slice.verify, circuit.slice.crossReview, circuit.slice.failures, circuit.slice.circuitOpen],
      ['fail', 'fail', 3, true])
    assert.deepEqual(circuit.alerts, ['circuit'])
    assert.equal(formatSliceStageSummary(circuit.slice, circuit.snapshot), '自动重试已暂停')
    assert.equal(buildProgressLedger(circuit.snapshot).pending[0]?.slice.key, circuit.slice.key)
    await rm(join(cache, 'review-metrics.jsonl'))
    await rm(join(audit, 'verify-receipt.json'))
    await writeFile(join(checkout, 'HEAD'), head)
    for (const fields of [{ pr_ref: 'another/alpha#30' }, { pr_ref: 'demo/alpha#31' },
      { generation: 0 }, { generation: 1.5 }, { status: 'cancelled' }]) {
      await write({ reason: 'pr_merged', ...fields })
      assert.equal((await expect(4, JSON.stringify(fields))).ci?.merged, undefined)
    }
    await write({ pr_ref: 'another/alpha#30' })
    comment = '[ready] another/alpha#30 CI green; awaiting Gate 2'
    await expect(4, 'another repository with same PR number')
    comment = ready
    await write({ worktree: alpha })
    await expect(4, 'receipt belongs to another worktree')
    await write({ generation: 0 })
    await expect(4, 'invalid generation')
    await write({ required_checks_passed: false })
    assert.equal((await expect(4, 'settled with failed checks')).ci?.status, 'waiting')
    await write({ status: 'cancelled' })
    await expect(4, 'cancelled watch')
    await write({ status: 'armed', head_sha: null })
    comment = '[ready] https://github.com/demo/alpha/pull/31 CI green; awaiting Gate 2'
    await expect(4, 'wrong PR number')
    comment = '[ready] https://github.com/demo/alpha/pull/30 CI green; awaiting Gate 2'
    await expectUnconfirmed('URL comment on unbound armed generation')
    await write({ status: 'armed', armed_at: checkedAt })
    await expectReadyCi('URL comment on armed generation')

    const watcher = 'orca_session_id:abc00001-0000-0000-0000-000000000001'
    const armedAt = Math.floor(checkedAt / 1000) * 1000 + 500
    const notifiedAt = Math.floor(armedAt / 1000) * 1000
    const notify = (sequence: number, status: string, body: string) => ({
      sequence, created_at: new Date(notifiedAt).toISOString().slice(0, 19).replace('T', ' '), type: 'handoff',
      from_handle: watcher, to_handle: `run:${runId}`, subject: `[${status}] demo/alpha#30 CI green`, body, payload: null
    })
    const writeWatch = (status: 'armed' | 'cancelled', at = armedAt) => writeFile(path, JSON.stringify({
      pr_ref: green.pr_ref, worktree: root, status, generation: ++generation, armed_at: new Date(at).toISOString()
    }))
    await writeWatch('armed')
    await expectUnconfirmed('real armed receipt before the Bot handoff')
    messages = [notify(1, 'ready', `HEAD: \`${head.slice(0, 12)}\` · ${watcher}`)]
    for (const status of ['armed', 'cancelled'] as const) {
      await writeWatch(status)
      assert.equal((await expectReadyCi(status)).ci?.at, notifiedAt)
      const { snapshot, slice } = await read()
      assert.deepEqual(snapshot.board.map(({ from, sliceKey }) => [from, sliceKey]), [['@watch-pr', slice.key]])
      assert.equal(snapshot.timeline.find(({ kind }) => kind === 'ci-ready')?.at, notifiedAt)
      assert.doesNotMatch(JSON.stringify(snapshot), /abc00001-0000-0000-0000-000000000001/)
    }
    comment = ''
    assert.equal((await expect(4, 'cancelled before a ready comment')).ci?.status, 'waiting')
    comment = ready
    await writeFile(join(checkout, 'HEAD'), 'b'.repeat(40))
    await expectUnconfirmed('new HEAD with previous Bot handoff and comment')
    await writeWatch('armed', armedAt + 1_000)
    await expectUnconfirmed('rearmed after updating HEAD with no new Bot handoff')
    await writeFile(join(checkout, 'HEAD'), head)
    await expectUnconfirmed('later generation cannot reuse the previous handoff even on the same HEAD')
    await writeWatch('armed')
    messages.push(notify(2, 'ci-blocked', 'CI 检查失败'))
    await expectUnconfirmed('later blocked handoff overrides green')
    const blocked = await read()
    assert.equal(openInterventions(blocked.snapshot)[0]?.slice?.key, blocked.slice.key)
    await writeWatch('armed', armedAt + 1_000)
    assert.equal(openInterventions((await read()).snapshot).length, 0, 'previous generation cannot block a new watch')
    await writeWatch('armed')
    await writeFile(join(checkout, 'HEAD'), 'b'.repeat(40))
    assert.equal(openInterventions((await read()).snapshot).length, 0, 'missing HEAD cannot follow a changed checkout')
    await writeFile(join(checkout, 'HEAD'), head)
    messages[1] = notify(2, 'watch-timeout', '等待超时')
    await expectUnconfirmed('later timeout handoff overrides green')
    messages = []
    await write({ status: 'armed', armed_at: checkedAt })

    await rm(config)
    await expectUnconfirmed('cannot establish local repository identity', '未知')
    await writeFile(config, '[remote "origin"]\n  url = https://github.com/demo/alpha.git\n')
    workspaceStatus = 'done'
    await expect(4, 'no longer in-review')
    workspaceStatus = 'in-review'
    await write({ worktree: root + '/.' })
    await expectReadyCi('canonical worktree path')
    const alias = join(home, 'slice-alias')
    await symlink(root, alias, 'dir')
    await write({ worktree: alias })
    await expectReadyCi('symlinked worktree path')
    await write({ worktree: alias, merge_ready: false, merge_state_status: 'BLOCKED' })
    await expect(4, 'symlinked worktree path with merge restriction', /BLOCKED/)
    await writeContext({ ...dispatchContext, explore: true })
    await expect(4, 'exploration never enters Gate 2')

    reports = deliveryCatalogFixture(0, { root, project: repo.id, repository: 'demo/alpha' })
    await writeContext({ tier: 'L2', run_id: reports.run, task_id: reports.parent.id, dispatch_id: 'ctx_candidate' })
    await write({})
    for (const [statement, owned] of [
      [`已开 PR #${linkedPR}`, linkedPR],
      [`另一项已开 PR #${linkedPR}`, null],
      [`已提交 PR #${linkedPR} 的验证报告`, null],
      [`已提交 [说明](docs/guide.md#${linkedPR}) 的 PR #${linkedPR + 1}`, linkedPR + 1]
    ] as const) {
      reports.input.mail[0]!.body = `候选 ${head}。${statement}`
      const { slice, snapshot, alerts, events } = await read()
      const current = owned === linkedPR
      assert.equal(snapshot.tasks.find(({ title }) => title === reports!.title)?.detail?.sliceKey, slice.key)
      assert.equal(snapshot.deliveryCatalog?.records[0]?.pr, owned, statement)
      assert.equal(slice.pr, owned, statement)
      assert.equal(slice.ci?.status, current ? 'ready' : undefined, statement)
      assert.equal(alerts.includes('gate2'), current, statement)
      assert.equal(events.includes('ci-ready'), current, statement)
      assert.equal(events.includes('pr'), current, statement)
      assert.equal(snapshot.projectDecisions?.some(({ kind }) => kind === 'gate2'), false, 'local acceptance is still missing')
    }
    const block = reports.handoff('ci-blocked', head, null, linkedPR)
    block.created_at = checkedAt + 5000
    const stale = await read()
    assert.equal(stale.snapshot.board.find(({ sequence }) => sequence === block.sequence)?.ciState, 'unconfirmed')
    assert.equal(openInterventions(stale.snapshot).length, 0)
    reports.input.mail[0]!.body = `候选 ${head}。已开 PR #${linkedPR}`
    assert.equal(openInterventions((await read()).snapshot).length, 1)
  } finally {
    await worker.deactivate()
  }
}))

test('Doctor rejects a type error in a staged browser view', () => fixture(async (home, alpha) => {
  const repo = fileURLToPath(new URL('../', import.meta.url))
  for (const name of ['orca-plugin.json', 'scripts', 'src']) await cp(join(repo, name), join(alpha, name), { recursive: true })
  const bin = join(home, 'bin')
  await mkdir(bin)
  const orcaBin = execFileSync('bash', ['-c', 'command -v orca'], { encoding: 'utf8' }).trim()
  await writeFile(join(bin, 'orca'), [
    '#!/bin/bash',
    'if [[ "$1 $2" == "plugin test" ]]; then exit 0; fi',
    'exec "$PSTACK_TEST_ORCA" "$@"'
  ].join('\n'), { mode: 0o755 })
  await writeFile(join(bin, 'orca-kit'), '#!/bin/bash\n[[ "$1" == verify-map ]]\n', { mode: 0o755 })
  const doctor = () => spawnSync('bash', ['scripts/verify.sh'], {
    cwd: alpha, encoding: 'utf8', env: {
      ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, PSTACK_TEST_ORCA: orcaBin
    }
  })

  await appendFile(join(alpha, 'src/views/app.ts'), "\nconst doctorTypeProbe: number = 'wrong'\n")
  const bad = doctor()
  assert.equal(bad.status, 2, bad.stderr + bad.stdout)
  assert.match(bad.stdout + bad.stderr, /src\/views\/app\.ts\(\d+,\d+\): error TS2322/)
}))

async function startupFixture(
  run: (fixture: Awaited<ReturnType<typeof mountStartupFixture>>) => Promise<void>,
  watch: typeof attachWatchers = async () => {}
) {
  await fixture(async (home, alpha) => {
    const prepared = await mountStartupFixture(home, alpha, watch)
    try {
      await run(prepared)
    } finally {
      await prepared.worker.deactivate()
    }
  })
}

async function mountStartupFixture(home: string, alpha: string, watch: typeof attachWatchers) {
  const repo = project('project-startup', alpha, '启动验证')
  const main = workspace('identity:startup-main', repo)
  const root = join(home, 'startup')
  const child = { ...workspace('identity:startup-child', { ...repo, path: root }), name: 'startup' }
  const checkout = join(alpha, '.git/worktrees/startup')
  const audit = join(root, '.audit')
  await mkdir(audit, { recursive: true })
  await mkdir(checkout, { recursive: true })
  await writeFile(join(root, '.git'), `gitdir: ${checkout}\n`)
  await writeFile(join(checkout, 'gitdir'), join(root, '.git'))
  await writeFile(join(checkout, 'commondir'), '../..')
  const writeHead = (value: string) => writeFile(join(checkout, 'HEAD'), value)
  await writeHead(head)

  const id = cliWorktree(child).id
  const runId = 'run_startup'
  const at = Date.now()
  const assignment = (dispatchId: string, title: string, options: {
    run?: string; workspace?: string; taskFromContext?: boolean; done?: boolean; noHandle?: boolean;
    provider?: { id: string; model?: string }; endpoint?: string; owner?: string; task?: string
  } = {}) => {
    const owner = options.run ?? runId
    const worktreeId = options.workspace ?? id
    const taskId = options.task ?? `task_${dispatchId}`
    return {
      row: { runId: owner, dispatchId, taskId: options.taskFromContext ? null : taskId,
        dispatchStatus: options.done ? 'released' : 'active', agentTerminalHandle: options.noHandle ? null : `tty_${dispatchId}`,
        resource: { worktreeId, endpointIncarnation: options.endpoint, ownerDispatchId: options.owner }, projection: {
          host: { id: local }, workspace: { id: worktreeId }, stage: { activity: 'working' }, provider: options.provider ?? null
        } },
      task: { id: taskId, title, status: options.done ? 'succeeded' : 'running' },
      agent: { terminalId: `tty_${dispatchId}`, state: options.done ? 'done' : 'working',
        sessionId: options.endpoint?.replace(/^structured:/, ''),
        stateStartedAt: at, agent: 'codex', task: { title }, title: null }
    }
  }
  const state = { assignments: [] as ReturnType<typeof assignment>[],
    agents: [] as ReturnType<typeof assignment>['agent'][], workerReads: 0, detailReads: [] as string[], treeReads: 0, inboxReads: 0,
    childPresent: true, inventoryTruncated: false, completionSettings: new Map<string, object>(),
    detailOptions: new Map<string, object>(), extraMail: [] as Record<string, unknown>[],
    evidenceReads: 0, followup: null as 'question' | 'worker_done' | null }
  const host = mockHost({ capabilities, results: {
    'project.list': { projects: [repo], truncated: false },
    'workspace.list': { workspaces: [main, child], truncated: false },
    'workspace.readContext': context(main.id),
    'agents.list': (input: { workspaceId?: string }) => ({ agents: input.workspaceId === child.id ? state.agents : [] }),
    'statusBar.update': { ok: true }
  } })
  const cli = async (query: CliQuery) => {
    if (query.kind === 'trees') {
      state.treeReads++
      return { ...reply([
        { ...cliWorktree(main), isMainWorktree: true },
        ...(state.childPresent ? [{ ...cliWorktree(child), isArchived: false, isBare: false, isMainWorktree: false, displayName: child.name }] : [])
      ]), truncated: state.inventoryTruncated }
    }
    if (query.kind === 'workers') {
      state.workerReads++
      return { scope: { source: 'all' }, workers: state.assignments.map(({ row }) => row), page: { total: state.assignments.length } }
    }
    if (query.kind === 'worker') {
      state.detailReads.push(query.dispatch)
      const row = state.assignments.find(({ row }) => row.dispatchId === query.dispatch)?.row
      const startOptions = state.detailOptions.get(query.dispatch)
      if (!row || !startOptions) throw new Error('worker-show unavailable')
      const { dispatchId, runId, taskId, resource, agentTerminalHandle } = row
      return {
        dispatch: { id: dispatchId, runId, taskId },
        projection: { ...row.projection, dispatchId, runId, taskId },
        worker: { dispatchId, worktreeId: resource.worktreeId, agentTerminalHandle, startOptions },
        terminalResource: resource
      }
    }
    if (query.kind === 'runs') return { runs: [] }
    if (query.kind === 'run') return { run: { id: query.id, objective: query.id === runId ? '启动 Run' : '其他 Run', created_at: at } }
    const assignments = state.assignments.filter(({ row }) => row.runId === query.id)
    if (query.kind === 'tasks') return { runId: query.id, tasks: assignments.map(({ task }) => task) }
    if (query.kind === 'gates') return { runId: query.id, gates: [] }
    state.inboxReads++
    const messages = assignments.map(({ row, task }, index) => {
      const workerSettings = state.completionSettings.get(row.dispatchId)
      return {
        sequence: index + 1, run_id: query.id, created_at: at + index, type: workerSettings ? 'worker_done' : 'handoff',
        from_handle: row.agentTerminalHandle ?? `dispatch:${row.dispatchId}`, to_handle: `run:${query.id}`,
        subject: task.title, body: '进度', payload: { dispatchId: row.dispatchId, taskId: task.id, workerSettings }
      }
    })
    if (state.followup && messages[0]) {
      messages.push({ ...messages[0], sequence: 10, created_at: at + 10,
        type: state.followup, subject: state.followup === 'question' ? '需要答复' : '已交卷' })
    }
    return { messages: [...messages, ...state.extraMail] }
  }
  let stop: (() => void) | undefined
  const worker = await mountWorker({
    default: (api) => { stop = activateWorker(api, { cli, home, watch, evidence: (...args) => {
      state.evidenceReads++
      return readEvidence(...args)
    } }) },
    deactivate: () => stop?.()
  }, { host })
  const slice = (snapshot: Snapshot) => snapshot.slices.find((item) => item.label === child.name)!
  const refresh = () => worker.request('swarm.refresh', undefined, caller)
  const selectRun = (runId: string | null) => worker.request('swarm.selectRun', { runId }, caller)
  const contextPath = join(audit, 'dispatch-context.json')
  const writeDispatch = (data: object) => writeFile(contextPath, JSON.stringify(data))
  async function updateAfter(previous: Snapshot, accept: (next: Snapshot) => boolean) {
    const deadline = Date.now() + 2500
    do {
      const next = await worker.request('swarm.get', undefined, caller)
      if (next.revision > previous.revision && accept(next)) return next
      await delay(20)
    } while (Date.now() < deadline)
    throw new Error('Expected a matching snapshot from the workspace or agent event')
  }
  return { worker, state, assignment, slice, refresh, selectRun, writeDispatch, writeHead, updateAfter,
    child, mainId: cliWorktree(main).id, runId, at, contextPath, home, host, archivedId: `${repo.id}::${join(home, 'archived-review')}` }
}

test('all runs shares eight worker reads, retries missing details, and fences the previous project', () =>
  fixture(async (home, alpha, bravo) => {
    const repos = [project('coverage-a', alpha, '甲'), project('coverage-b', bravo, '乙')]
    const spaces = repos.map((repo) => workspace(`identity:${repo.id}`, repo))
    const trees = spaces.map((ws) => ({ ...cliWorktree(ws), isMainWorktree: true }))
    const runs = ['run_latest', 'run_second', 'run_third', 'run_foreign']
    const calls: CliQuery[] = []
    let failLatest = false
    let failSecond = true
    const at = Date.now() - 10_000
    const rows = runs.flatMap((runId, runIndex) => Array.from({ length: runIndex === 0 ? 10 : 1 }, (_, i) => {
      const dispatchId = `ctx_${runIndex}_${i}`
      const taskId = `task_${runIndex}_${i}`
      const worktreeId = trees[Number(runIndex === 3)].id
      return {
        runId, dispatchId, taskId, dispatchStatus: 'dispatched', agentTerminalHandle: `tty_${dispatchId}`,
        resource: { worktreeId }, projection: { dispatchId, runId, taskId,
          host: { id: local }, workspace: { id: worktreeId }, stage: { activity: 'working' } }
      }
    }))
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: repos, truncated: false },
      'workspace.list': { workspaces: spaces, truncated: false },
      'workspace.readContext': context(spaces[0].id),
      'agents.list': { agents: [] }, 'statusBar.update': { ok: true }
    } })
    let stop: (() => void) | undefined
    const worker = await mountWorker({
      default: (api) => { stop = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        calls.push(query)
        if (query.kind === 'trees') return reply(trees.filter((tree) => tree.path === query.projectPath))
        if (query.kind === 'runs') return { runs: runs.map((id, i) => ({ id, created_at: at - i })) }
        if (query.kind === 'workers') return { scope: { source: 'all' }, workers: rows }
        if (query.kind === 'worker') {
          if ((failLatest && query.dispatch === 'ctx_0_0') || (failSecond && query.dispatch === 'ctx_1_0')) throw new Error('temporary')
          const row = rows.find(({ dispatchId }) => dispatchId === query.dispatch)!
          const { dispatchId, runId, taskId, resource, agentTerminalHandle, projection } = row
          return {
            dispatch: { id: dispatchId, runId: runId === runs[2] ? runs[3] : runId, taskId }, projection,
            worker: { dispatchId, worktreeId: resource.worktreeId, agentTerminalHandle,
              startOptions: { launch: { effective: { agent: 'codex', model: `fixture-model-${runs.indexOf(runId)}` } } } }, terminalResource: resource
          }
        }
        if (query.kind === 'run') return { run: { id: query.id, created_at: at - runs.indexOf(query.id) } }
        if (query.kind === 'tasks') return { runId: query.id, tasks: rows.filter(({ runId }) => runId === query.id)
          .map(({ taskId, dispatchId }) => ({ id: taskId, dispatch_id: dispatchId, status: 'running' })) }
        if (query.kind === 'gates') return { runId: query.id, gates: [] }
        return { messages: [] }
      } }) },
      deactivate: () => stop?.()
    }, { host })
    const refresh = () => worker.request('swarm.refresh', undefined, caller)
    const selectRun = (runId: string | null) => worker.request('swarm.selectRun', { runId }, caller)
    const details = () => calls.splice(0).flatMap((query) => query.kind === 'worker' ? [query.dispatch] : [])
    try {
      failLatest = true
      const first: Snapshot = await refresh()
      assert.deepEqual(details(), rows.slice(0, 8).map(({ dispatchId }) => dispatchId))
      failLatest = false
      const retried: Snapshot = await selectRun(first.runs[0].id)
      assert.deepEqual(details(), ['ctx_0_0'])
      assert.ok(retried.roster.some(({ model }) => model === 'fixture-model-0'))

      await selectRun(null)
      details()
      const cold: Snapshot = await refresh()
      const coldReads = details()
      assert.equal(cold.selectedRun, null)
      assert.equal(cold.workerDetailFailures, 1)
      assert.equal(coldReads.length, 8)
      assert.deepEqual(coldReads.slice(0, 3), ['ctx_0_0', 'ctx_1_0', 'ctx_2_0'])
      assert.ok(cold.roster.some(({ model }) => model === 'fixture-model-0'))
      assert.ok(!cold.roster.some(({ model }) => model === 'fixture-model-2'), 'wrong-run detail must remain rejected')
      failSecond = false
      const recovered: Snapshot = await selectRun(null)
      assert.deepEqual(details(), ['ctx_1_0'])
      assert.equal(recovered.workerDetailFailures, undefined)
      assert.ok(recovered.roster.some(({ model }) => model === 'fixture-model-1'))
      await selectRun(null)
      assert.deepEqual(details(), [])
      await selectRun(first.runs[0].id)
      assert.deepEqual(details(), ['ctx_0_6', 'ctx_0_7'], 'selected run reuses six cached worker reads')

      const switched: Snapshot = await worker.request('swarm.select', { key: first.projects[1].key }, caller)
      assert.deepEqual(details(), ['ctx_3_0'])
      assert.deepEqual(switched.roster.map(({ model }) => model), ['fixture-model-3'])
      await assert.rejects(selectRun(first.runs[0].id))
    } finally {
      await worker.deactivate()
    }
  }))

test('startup distinguishes an idle, unavailable, dispatched and locally active child worktree', () => startupFixture(async (f) => {
  let snapshot = await f.refresh()
  let child = f.slice(snapshot)
  assert.equal(child.stage, null)
  assert.equal(formatSliceStageSummary(child), '空闲')
  assert.equal(formatSliceStageSummary(snapshot.slices.find((item) => item.main)!), '只读协调')

  const coordinator = f.assignment('coordinator', '协调演示', { workspace: f.mainId, done: true })
  f.state.assignments = [coordinator]
  snapshot = await f.refresh()
  const allRuns = await f.selectRun(null)
  assert.equal(allRuns.runs[0].retired, false)
  assert.equal(f.slice(allRuns).stage, null)
  assert.equal(pickPrimarySituation(allRuns).kind, 'retired')

  const malformedVerify = join(f.child.path, '.audit/verify-receipt.json')
  await writeFile(malformedVerify, 'incomplete')
  child = f.slice(await f.refresh())
  assert.equal(child.stage, null)
  assert.equal(formatSliceStageSummary(child), '检查记录异常')
  await rm(malformedVerify)

  await f.writeHead('invalid')
  child = f.slice(await f.refresh())
  assert.equal(child.head, null)
  assert.equal(child.stage, null)
  assert.equal(formatSliceStageSummary(child), '阶段未知')
  await f.writeHead(head)

  f.state.agents = [f.assignment('local', '排查启动状态').agent]
  child = f.slice(await f.refresh())
  assert.equal(child.stage, 1)
  assert.equal(formatSliceStageSummary(child), '实现 / 修复')
  f.state.agents = [{ ...f.state.agents[0], state: 'done' }]
  assert.equal(f.slice(await f.refresh()).stage, 1)

  f.state.agents = []
  f.state.assignments = []
  const dispatch = { run_id: f.runId, task_id: 'task_delayed', dispatch_id: 'ctx_delayed', tier: 'L2' }
  await f.writeDispatch({ ...dispatch, dispatch_id: 42 })
  assert.equal(f.slice(await f.refresh()).stage, null)
  const external = join(f.child.path, 'external.json')
  await writeFile(external, JSON.stringify(dispatch))
  await rm(f.contextPath)
  await symlink(external, f.contextPath)
  assert.equal(f.slice(await f.refresh()).stage, null)
  await rm(f.contextPath)
  await f.writeDispatch(dispatch)
  snapshot = await f.refresh()
  child = f.slice(snapshot)
  assert.equal(child.stage, 1)
  assert.equal(child.implementation, null)
  assert.equal(formatSliceStageSummary(child), '实现 / 修复')
  assert.ok(!JSON.stringify(snapshot).match(/ctx_delayed|task_delayed|run_startup|swarm-worker-/))
  await writeFile(malformedVerify, 'invalid')
  child = f.slice(await f.refresh())
  assert.equal(child.stage, null)
  assert.equal(formatSliceStageSummary(child), '检查记录异常')
  await rm(malformedVerify)
  f.state.assignments = [coordinator]
  snapshot = await f.refresh()
  snapshot = await f.selectRun(snapshot.runs[0].id)
  child = f.slice(snapshot)
  assert.equal(child.runScope, 'current')
  assert.equal(child.stage, 1)

  await f.writeDispatch({ ...dispatch, tier: 'explore' })
  assert.match(formatSliceStageSummary(f.slice(await f.refresh())), /^探索模式/)
}))

test('completed dispatch members retain context and reported settings through worktree cleanup', () => startupFixture(async (f) => {
  const old = f.assignment('ctx_old', '修复历史派工', { done: true })
  const current = f.assignment('ctx_current', '修复当前派工', { done: true, provider: { id: 'codex' } })
  const archived = f.assignment('ctx_report', '修复归档派工', { done: true, noHandle: true })
  f.state.assignments = [old, current, archived]
  f.state.completionSettings.set(current.row.dispatchId, { requested: { model: 'requested-model' } })
  f.state.completionSettings.set(archived.row.dispatchId, {
    requested: { model: 'requested-model' }, configured: { model: 'configured-model' }, runtime: { model: 'runtime-model' }
  })
  await f.writeDispatch({ run_id: f.runId, tier: 'L2', dispatch_id: current.row.dispatchId, task_id: current.task.id,
    agent: 'codex', model: 'requested-model',
    dispatch_history: [{ run_id: f.runId, dispatch_id: old.row.dispatchId, task_id: old.task.id, agent: 'pi', model: 'gemini-pro' }] })
  const snapshot = await f.refresh()
  for (const rows of [snapshot.members, snapshot.roster]) {
    assert.ok(rows.some((row) => row.engine === 'pi' && row.model === 'gemini-pro' && row.state === 'done'))
    assert.ok(rows.some((row) => row.engine === 'codex' && row.model === 'requested-model' && row.state === 'done'))
    assert.ok(rows.some((row) => row.model === 'runtime-model' && row.state === 'done'))
  }
  assert.doesNotMatch(JSON.stringify(snapshot), /workerSettings|ctx_current|tty_ctx_report/)

  f.state.childPresent = false
  await rm(f.child.path, { recursive: true })
  const cache = join(f.home, '.cache/orca-pstack-kit')
  await mkdir(cache, { recursive: true })
  const metrics = join(cache, 'review-metrics.jsonl')
  await writeFile(metrics, '')
  const retired = await f.refresh()
  assert.ok(retired.selectedRun && retired.slices.length === 1 && retired.slices[0].main)
  assert.equal(retired.metrics, 'available')
  assert.equal(retired.roster.find(({ model }) => model === 'runtime-model')?.retired, true)
  assert.match(f.host.callsOf('statusBar.update').at(-1).text, /未熔断/)
  f.state.inventoryTruncated = true
  await f.refresh()
  assert.match(f.host.callsOf('statusBar.update').at(-1).text, /熔断未知/)
  f.state.inventoryTruncated = false
  await rm(metrics)
  await f.refresh()
  assert.match(f.host.callsOf('statusBar.update').at(-1).text, /熔断未知/)
}))

test('only the current holder can jump to a reused terminal, even beyond eight worker details and in All Runs', () =>
  startupFixture(async (f) => {
    const chain = transferHistory([f.runId, f.runId], f.runId, cliWorktree(f.child).id, f.at)
    const { successor, followup, previous } = chain
    const owner = f.assignment(successor.dispatchId, followup.title, { endpoint: successor.resource.endpointIncarnation })
    Object.assign(owner.row, successor)
    Object.assign(owner.task, followup)
    owner.agent.terminalId = successor.agentTerminalHandle
    f.state.agents = [owner.agent]
    const newer = Array.from({ length: 7 }, (_, i) => f.assignment(`ctx_other_${i}`, '其他派工'))
    f.state.assignments = [owner, ...newer, ...previous.map(({ row, task }) => {
      const old = f.assignment(row.dispatchId, task.title)
      Object.assign(old.row, row)
      Object.assign(old.task, task)
      return old
    })]
    for (const { row } of newer) f.state.detailOptions.set(row.dispatchId, {})
    f.state.extraMail = previous.map(({ message }) => ({ ...message, sequence: 100 + message.sequence }))
    const selected = await f.refresh()
    assert.equal(f.state.detailReads.length, 8)
    assert.ok(previous.every(({ row }) => !f.state.detailReads.includes(row.dispatchId)))
    for (const view of [selected, await f.selectRun(null)]) {
      const reports = view.board.filter((p) => p.type === 'worker_done')
      assert.equal(reports.length, 2)
      for (const rows of [view.members, view.roster, normalizedRoster(view)]) {
        const current = rows.filter(({ jump }) => jump === 'terminal')
        assert.deepEqual(current.map(({ model }) => model), ['gpt-6.3-astra'])
        for (const { message } of previous) {
          const post = reports.find((p) => p.body === message.body)!
          const original = rows.find((m) => m.key === post.member)!
          assert.equal(original.modelEvidence?.runtime?.effort, message.payload.workerSettings.runtime.effort)
          assert.equal(original.jump, 'workspace')
          assert.equal(original.state, 'done')
        }
      }
    }
    assert.deepEqual(f.state.detailReads.slice(8), [owner.row.dispatchId], 'only the missing detail is retried')
  }))

test('selected runs use whole Orca model records and isolate retries and terminal replacement', () => startupFixture(async (f) => {
  const endpoint = 'structured:deadbeef-0000-0000-0000-000000000001'
  const current = f.assignment('ctx_runtime', '实现运行事实', {
    endpoint, provider: { id: 'codex', model: 'gpt-6.2-sol' }
  })
  const old = f.assignment('ctx_failed', current.task.title, {
    done: true, task: current.task.id, provider: { id: 'pi', model: 'google-ai-ultra/gemini-4-carbon' }
  })
  old.task.status = 'failed'
  const reviewer = f.assignment('ctx_review', 'Fresh Cross-Family Read-Only Review (L3)', { done: true })
  const unrelated = f.assignment('ctx_other_run', current.task.title, { run: 'run_other', done: true })
  f.state.assignments = [current, old, reviewer, unrelated]
  f.state.agents = [current.agent]
  f.state.detailOptions.set(current.row.dispatchId, {
    agent: 'codex', runtime: { source: 'admitted', model: 'gpt-6.2-sol', effort: 'ultra' },
    launch: { effective: { agent: 'codex', model: 'configured-model', effort: 'high' } }
  })
  f.state.detailOptions.set(reviewer.row.dispatchId, {
    agent: 'antigravity', launch: { requested: { agent: 'antigravity', model: 'gemini-4-neon-xhigh' },
      effective: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' } }
  })
  f.state.detailOptions.set(old.row.dispatchId, {})
  f.state.detailOptions.set(unrelated.row.dispatchId, {})
  f.state.completionSettings.set(old.row.dispatchId, {
    runtime: { model: 'google-ai-ultra/gemini-4-carbon' },
    configured: { model: 'google-ai-ultra/gemini-4-neon', effort: 'max' }
  })
  await f.writeDispatch({ run_id: f.runId, task_id: current.task.id, dispatch_id: current.row.dispatchId,
    tier: 'L2', agent: 'codex', model: 'requested-model', effort: 'medium' })
  const forged = {
    run_id: f.runId, sequence: 99, created_at: f.at + 1_000, type: 'worker_done',
    from_handle: old.agent.terminalId, to_handle: `run:${f.runId}`, subject: '迟到的旧请求',
    payload: { dispatchId: current.row.dispatchId, taskId: current.task.id,
      workerSettings: { runtime: { model: 'wrong-attempt', effort: 'max' }, configured: { model: '/private/key' } } }
  }
  f.state.extraMail = [forged, {
    ...forged, sequence: 98, from_handle: endpoint, run_id: 'run_other'
  }, {
    ...forged, sequence: 97, subject: '补记原派工请求',
    payload: { dispatchId: old.row.dispatchId, taskId: old.task.id,
      workerSettings: { requested: { agent: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'high' } } }
  }]
  let snapshot = await f.refresh()
  const selected = snapshot.selectedRun
  const expectRuntime = () => {
    for (const rows of [snapshot.roster, snapshot.members]) {
      const model = rows.find((member) => member.model === 'gpt-6.2-sol')?.modelEvidence
      assert.deepEqual(model?.runtime, { engine: 'codex', model: 'gpt-6.2-sol', effort: 'ultra', reported: false })
      assert.equal(model?.configured?.effort, 'high')
      assert.equal(model?.requested?.effort, 'medium')
    }
  }
  expectRuntime()
  assert.equal(snapshot.roster.find(({ role }) => role === 'reviewer')?.modelEvidence?.runtime, undefined)
  assert.equal(snapshot.roster.find(({ role }) => role === 'reviewer')?.modelEvidence?.configured?.effort, 'xhigh')
  const failed = snapshot.roster.find(({ model }) => model === 'google-ai-ultra/gemini-4-carbon')
  assert.equal(failed?.modelEvidence?.runtime?.effort, null)
  assert.equal(failed?.modelEvidence?.configured?.effort, 'max')
  assert.equal(failed?.modelEvidence?.runtime?.reported, true)
  assert.equal(failed?.modelEvidence?.requested?.effort, 'high')
  assert.ok(!/wrong-attempt|迟到的旧请求|ctx_runtime|deadbeef|\/private\/key/.test(JSON.stringify(snapshot)))
  assert.deepEqual(f.state.detailReads.sort(), [current.row.dispatchId, old.row.dispatchId, reviewer.row.dispatchId].sort())
  snapshot = await f.selectRun(null)
  expectRuntime()
  snapshot = await f.selectRun(selected)
  expectRuntime()
  assert.equal(f.state.detailReads.length, 4)
  const other = await f.selectRun(snapshot.runs.find(({ id }) => id !== selected)!.id)
  assert.ok(other.roster.every(({ model }) => model !== 'gpt-6.2-sol'))
  snapshot = await f.selectRun(null)
  expectRuntime()
  snapshot = await f.selectRun(selected)
  expectRuntime()
  assert.equal(f.state.detailReads.length, 4)

  current.row.resource.ownerDispatchId = 'ctx_replacement'
  current.row.resource.endpointIncarnation = 'structured:deadbeef-0000-0000-0000-000000000002'
  snapshot = await f.refresh()
  const replaced = snapshot.roster.find(({ modelEvidence }) => modelEvidence?.requested?.model === 'requested-model')
  assert.equal(replaced?.modelEvidence?.runtime, undefined)
  assert.equal(replaced?.modelEvidence?.configured, undefined)
  assert.notEqual(replaced?.jump, 'terminal')
  assert.equal(f.slice(snapshot).verify, 'unknown')
  assert.equal(f.slice(snapshot).crossReview, 'unknown')
}))

test('a turn-idle live dispatch keeps its CLI, terminal and roster identity on wake-up without worker details', () =>
  startupFixture(async (f) => {
    const active = f.assignment('ctx_turn_idle', '实现运行事实', {
      endpoint: 'structured:abc00001-0000-0000-0000-000000000001'
    })
    active.row.projection.stage.activity = 'done'
    active.agent.state = 'done'
    f.state.assignments = [active]
    f.state.agents = [active.agent]
    const idle = await f.refresh()
    const key = idle.roster[0].key
    assert.equal(idle.roster[0].state, 'done')
    assert.equal(idle.members.find((member) => member.key === key)?.engine, 'codex')
    assert.deepEqual(idle.roster[0].modelEvidence, { observed: { engine: 'codex', model: null, effort: null } })
    const reads = f.state.workerReads
    active.agent.state = 'working'
    await f.worker.emit('agent.status.changed', {
      workspaceId: f.child.id, paneKey: active.agent.terminalId, terminalId: active.agent.terminalId,
      sessionId: active.agent.sessionId, state: 'working', receivedAt: f.at
    })
    const awake = await f.updateAfter(idle, (next) => next.members.some(({ state }) => state === 'working'))
    assert.equal(f.state.workerReads, reads)
    assert.equal(awake.roster.find((member) => member.key === key)?.jump, 'terminal')
    assert.equal(awake.roster.find((member) => member.key === key)?.state, 'working')
    assert.equal(awake.members.find((member) => member.key === key)?.jump, 'terminal')
    const all = await f.selectRun(null)
    assert.deepEqual(normalizedRoster(all).filter(({ role }) => role !== 'main').map((member) => [member.key, member.engine, member.jump]),
      [[key, 'codex', 'terminal']])
  }))

test('agent events and dispatch reassignments refresh the member cache once per missing identity', () => startupFixture(async (f) => {
  const empty = await f.refresh()
  const assigned = f.assignment('ctx_first', '收敛独审证据判定')
  f.state.assignments = [assigned]
  f.state.agents = [assigned.agent]
  const changeAgent = (terminalId: string) => f.worker.emit('agent.status.changed', {
    workspaceId: f.child.id, paneKey: terminalId, terminalId, state: 'working', receivedAt: f.at
  })
  const reads = f.state.workerReads
  await changeAgent(assigned.agent.terminalId)
  let snapshot = await f.updateAfter(empty, (next) => next.roster.some(({ role }) => role === 'implementer'))
  assert.equal(f.state.workerReads, reads + 1)
  const initial = f.slice(snapshot)
  assert.equal(initial.stage, 1)
  assert.equal(initial.implementation, 1)
  assert.equal(formatSliceStageSummary(initial), '实现 / 修复')
  assert.deepEqual(snapshot.members.filter(({ slice }) => slice === initial.key).map(({ role }) => role), ['implementer'])
  assert.equal(snapshot.board.find(({ subject }) => subject === assigned.task.title)?.from, '@implementer')

  const redispatched = f.assignment('ctx_next', '重构成员归属')
  const historical = f.assignment('ctx_first', assigned.task.title, { taskFromContext: true, done: true })
  const latest = { run_id: f.runId, task_id: redispatched.task.id, dispatch_id: redispatched.row.dispatchId }
  f.state.assignments = [historical, redispatched]
  f.state.agents = []
  await f.writeDispatch({ ...latest, tier: 'L2', dispatch_history: [{
    run_id: f.runId, task_id: historical.task.id, dispatch_id: historical.row.dispatchId
  }] })
  snapshot = await f.updateAfter(snapshot, (next) => f.slice(next).implementation === 2)
  assert.equal(f.state.workerReads, reads + 2)
  assert.equal(f.slice(snapshot).stage, 1)
  assert.ok(snapshot.tasks.find(({ title }) => title === historical.task.title)?.members.length)
  assert.equal(snapshot.board.filter(({ from }) => from === '@implementer').length, 2)

  await f.selectRun(snapshot.selectedRun)
  const absent = { ...latest, run_id: 'run_other', dispatch_id: 'ctx_pending' }
  await f.writeDispatch(absent)
  snapshot = await f.updateAfter(snapshot, (next) => f.slice(next).runScope === 'other')
  assert.equal(f.state.workerReads, reads + 3)
  assert.ok(!visibleSlices(snapshot).includes(f.slice(snapshot)))
  assert.ok(!snapshot.members.some(({ slice }) => slice === initial.key))
  await f.writeDispatch({ ...absent, title: '同一派工的标题更新' })
  snapshot = await f.updateAfter(snapshot, () => true)
  assert.equal(f.state.workerReads, reads + 3)

  await changeAgent('tty_unbound')
  snapshot = await f.updateAfter(snapshot, () => true)
  assert.equal(f.state.workerReads, reads + 4)
  await changeAgent('tty_unbound')
  await f.updateAfter(snapshot, () => true)
  assert.equal(f.state.workerReads, reads + 4)
  await f.selectRun(null)
  assert.equal(f.state.workerReads, reads + 4)
}, attachWatchers))

test('required checks from dispatch remain ordinary work until there is a delivery gap', () => startupFixture(async (f) => {
  const assigned = f.assignment('ctx_required_checks', '实现面板状态')
  f.state.assignments = [assigned]
  f.state.agents = [assigned.agent]
  await f.writeDispatch({ run_id: f.runId, task_id: assigned.task.id, dispatch_id: assigned.row.dispatchId,
    tier: 'L2', required_checks: ['doctor', 'drive'] })

  for (const state of ['running', 'waiting']) {
    assigned.task.status = state
    assigned.row.projection.stage.activity = state === 'running' ? 'working' : 'waiting'
    assigned.agent.state = assigned.row.projection.stage.activity
    const snapshot = await f.refresh()
    const slice = f.slice(snapshot)
    assert.deepEqual(slice.deliveryGaps, ['缺失检查 · doctor、drive'])
    assert.equal(slice.verify, 'unknown')
    assert.equal(formatSliceStageSummary(slice), '实现 / 修复')
    assert.equal(buildDispatchGroups(snapshot)[0]?.needsAttention, false)
    assert.equal(headerStatus(snapshot).text, state === 'running' ? '进行中' : '等待中')
    assert.equal(buildProgressLedger(snapshot).pending.length, 0)
    assert.equal(buildProgressLedger(snapshot).active[0]?.slice.key, slice.key)
  }

  const runs = join(f.child.path, '.audit/verify-runs')
  const startedAt = Date.now() - 18 * 60_000
  await mkdir(runs)
  await writeFile(join(runs, 'doctor.json'), JSON.stringify({
    name: 'doctor', product_head: head, status: 'RUNNING', exit_code: null, started_at: new Date(startedAt).toISOString()
  }))
  const snapshot = await f.refresh()
  const slice = f.slice(snapshot)
  assert.deepEqual(slice.deliveryGaps, ['缺失检查 · drive'])
  assert.equal(slice.stage, 2)
  assert.equal(slice.verify, 'pending')
  assert.equal(formatSliceStageSummary(slice), '检查中')
  assert.equal(buildDispatchGroups(snapshot)[0]?.badge.label, '检查中')
  assert.equal(headerStatus(snapshot).tone, 'active')
  const ledger = buildProgressLedger(snapshot)
  assert.equal(ledger.pending.length, 0)
  assert.equal(ledger.active[0]?.waitingSince, startedAt)
  assert.equal(formatProgressTime(ledger.active[0]?.latestAt ?? null, ledger.active[0]?.waitingSince ?? null, Date.now()), '已等待 18 分钟')
}))

test('soft refresh shares a fresh snapshot and coalesces a stale one while known agent events reread inbox', (t) =>
  startupFixture(async (f) => {
    const assigned = f.assignment('ctx_mail', '复核交付')
    f.state.assignments = [assigned]
    f.state.agents = [assigned.agent]
    const initial = await f.refresh()
    const reads = () => [f.state.treeReads, f.state.workerReads, f.state.inboxReads, f.state.evidenceReads]
    const baseline = reads()
    const soft = () => f.worker.request('swarm.refresh', { force: false }, caller)
    assert.equal((await soft()).revision, initial.revision)
    assert.deepEqual(reads(), baseline)
    await assert.rejects(f.worker.request('swarm.refresh', { force: 'false' }, caller))

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    t.mock.timers.tick(21_000)
    const [panel, canvas] = await Promise.all([soft(), soft()])
    assert.equal(panel.revision, initial.revision + 1)
    assert.equal(canvas.revision, panel.revision)
    assert.ok(panel.at! > initial.at!)
    assert.equal(buildProgressLedger(panel).active[0]?.latestAt, buildProgressLedger(initial).active[0]?.latestAt)
    assert.deepEqual(reads(), [baseline[0] + 1, baseline[1] + 1, baseline[2] + 1, baseline[3] + 2])
    t.mock.timers.reset()

    let current = panel
    for (const type of ['question', 'worker_done'] as const) {
      f.state.followup = type
      const before = reads()
      await f.worker.emit('agent.status.changed', {
        workspaceId: f.child.id, paneKey: assigned.agent.terminalId, terminalId: assigned.agent.terminalId,
        state: type === 'question' ? 'waiting' : 'done', receivedAt: f.at
      })
      current = await f.updateAfter(current, (next) => next.board.some((post) => post.type === type))
      assert.deepEqual(reads().slice(0, 3), [before[0], before[1], before[2] + 1])
    }
  }))

test('live and archived read-only reviews and PR watches never count as implementation', () => startupFixture(async (f) => {
  const title = 'Fresh Cross-Family Read-Only Review (L3)'
  const active = f.assignment('ctx_reviewer', title)
  const archived = f.assignment('ctx_archived', title, { workspace: f.archivedId, done: true })
  const watch = f.assignment('ctx_watch', 'watch-pr #123')
  f.state.assignments = [active, archived, watch]
  f.state.agents = [active.agent, watch.agent]
  const snapshot = await f.refresh()
  const child = f.slice(snapshot)
  assert.equal(child.implementation, null)
  assert.equal(child.stage, null)
  assert.deepEqual(snapshot.members.map(({ role }) => role).sort(), ['reviewer', 'watch-pr'])
  assert.deepEqual(snapshot.roster.filter(({ role }) => role === 'reviewer').map(({ retired }) => retired).sort(), [false, true])
  assert.equal(snapshot.board.filter(({ from }) => from === '@reviewer').length, 2)
  assert.equal(snapshot.board.filter(({ from }) => from === '@watch-pr').length, 1)
}))

test('cross-tree circuit rescue reads both dispatch contexts, reports and a still-open original circuit', () =>
  fixture(async (home, alpha) => {
    const repo = project('github:demo/change', alpha, '交付项目')
    const main = workspace('identity:main', repo)
    const f = deliveryCircuitFixture(false, false, { project: repo.id, root: join(home, 'topic'), at: Date.now() - 70_000 })
    const workspaces = [main]
    const cache = join(home, '.cache/orca-pstack-kit/reports')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, '../review-metrics.jsonl'), f.metrics.rows.map((row) => JSON.stringify(row)).join('\n'))
    for (const [version, verdict] of f.proofs.reports) {
      await writeFile(join(cache, version.replace(/^(.{12}).*:/, '$1-') + '.md'), `CROSS_REVIEW_VERDICT: ${verdict.toUpperCase()}\n`)
    }
    for (const [root, row, version] of [[f.root, f.prior, '4'.repeat(40)], [f.rescueRoot, f.rescue, f.final.head]] as const) {
      const checkout = join(alpha, '.git/worktrees', row.id)
      await mkdir(checkout, { recursive: true })
      await mkdir(join(root, '.audit'), { recursive: true })
      await Promise.all([
        writeFile(join(root, '.git'), 'gitdir: ' + checkout + '\n'),
        writeFile(join(checkout, 'gitdir'), join(root, '.git')),
        writeFile(join(checkout, 'commondir'), '../..'),
        writeFile(join(checkout, 'HEAD'), version),
        writeFile(join(root, '.audit/dispatch-context.json'), JSON.stringify({ tier: 'L2', task_kind: row === f.prior ? 'feature' : 'rescue',
          required_checks: ['doctor', 'drive'], run_id: f.run, task_id: row.id, dispatch_id: row.id.replace(/^task_/, 'ctx_'), dispatch_history: [] }))
      ])
      workspaces.push(workspace('identity:' + row.id, { ...repo, path: root }))
    }
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false }, 'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': context(main.id), 'agents.list': { agents: [] }, 'statusBar.update': { ok: true }
    } })
    const cli = async (query: CliQuery) => query.kind === 'trees' ? reply(workspaces.map((ws) => ({
      ...cliWorktree(ws), isMainWorktree: ws === main, isArchived: false, isBare: false
    }))) : f.cli(query)
    let stop: (() => void) | undefined
    const worker = await mountWorker({
      default: (api) => { stop = activateWorker(api, { home, cli, watch: async () => {} }) }, deactivate: () => stop?.()
    }, { host })
    try {
      const snapshot: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      const old = snapshot.slices.find((slice) => slice.circuitOpen)!
      assert.ok(old && snapshot.alerts.some((alert) => alert.slice === old.key && alert.kind === 'circuit'))
      const entries = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all
      const matches = entries.filter((entry) => entry.title === f.prior.task_title)
      assert.equal(matches.length, 1)
      const [entry] = matches
      assert.equal(entry!.delivery?.attempts.length, 2)
      assert.ok(entry!.slice && entry!.slice.key !== old.key && !entry!.slice.unlockable)
      assert.ok(!entries.some((other) => other.slice === old || other.title === f.rescue.task_title))
      assert.match(circuitHistory(snapshot, entry!)!.title, /熔断.*接手，执行中/)
      assert.deepEqual(entry!.slice.deliveryGaps, ['缺失检查 · doctor、drive'])
      assert.equal(deliveryStage(snapshot, entry!).label, '实现中')
      assert.equal(headerStatus(snapshot).tone, 'active')
      assert.equal(entry!.guidance.isWaitingOnHuman, false)
      assert.deepEqual(personalDecisions(snapshot), [])
    } finally {
      await worker.deactivate()
    }
  }))

test('project decisions and delivery views use the same follow-up receipts before and after changing runs', () =>
  fixture(async (home, alpha) => {
    const repo = project('github:demo/change', alpha, '交付项目')
    const main = workspace('identity:main', repo)
    const root = join(home, 'topic')
    const child = workspace('identity:topic', { ...repo, path: root })
    const tree = { ...cliWorktree(child), isMainWorktree: false, isArchived: false, isBare: false,
      linkedPR: 102, workspaceStatus: 'in-review' }
    const f = deliveryFollowUpFixture({ project: repo.id, root })
    const audit = join(root, '.audit')
    const checkout = join(alpha, '.git/worktrees/topic')
    const reportCache = join(home, '.cache/orca-pstack-kit/reports')
    await Promise.all([audit, checkout, reportCache].map((path) => mkdir(path, { recursive: true })))
    const oldContext = JSON.stringify({ tier: 'L2', run_id: f.run, task_id: f.rescue.id, dispatch_id: 'ctx_second_rescue' })
    const contextPath = join(audit, 'dispatch-context.json')
    const currentAt = f.next.completed_at + 2000
    const watch = (candidate: string) => writeFile(join(audit, 'watch-pr-receipt.json'), JSON.stringify({
      generation: 1, pr_ref: 'demo/change#102', head_sha: candidate, status: 'already_settled', checked_at: currentAt,
      ci_settled: true, required_checks_passed: true, merge_ready: true, merge_state_status: 'CLEAN',
      review_requirements_satisfied: true, worktree: root
    }))
    await Promise.all([
      writeFile(join(root, '.git'), 'gitdir: ' + checkout + '\n'),
      writeFile(join(checkout, 'gitdir'), join(root, '.git')),
      writeFile(join(checkout, 'commondir'), '../..'),
      writeFile(join(checkout, 'HEAD'), f.latest.head),
      writeFile(contextPath, oldContext), watch(f.latest.head),
      writeFile(join(reportCache, '../review-metrics.jsonl'), f.metrics.rows.map((row) => JSON.stringify(row)).join('\n')),
      ...[...f.proofs.reports].map(([versionAndId, verdict]) => writeFile(
        join(reportCache, versionAndId.replace(/^(.{12}).*:/, '$1-') + '.md'),
        'CROSS_REVIEW_VERDICT: ' + verdict.toUpperCase() + '\n'))
    ])

    const archive = 'run_other_delivery'
    let hasTree = true
    let verifyVersion = f.latest.head
    let verifyAt = currentAt
    const calls: CliQuery[] = []
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': () => ({ workspaces: hasTree ? [main, child] : [main], truncated: false }),
      'workspace.readContext': context(main.id), 'agents.list': { agents: [] }, 'statusBar.update': { ok: true }
    } })
    const cli = async (query: CliQuery) => {
      calls.push(query)
      if (query.kind === 'trees') return reply([{ ...cliWorktree(main), isMainWorktree: true }, ...(hasTree ? [tree] : [])])
      if (query.kind === 'runs') return { runs: [{ id: f.run, created_at: f.at }, { id: archive, created_at: f.at - 10_000 }] }
      if (query.kind === 'run' && query.id === archive) return { run: { id: archive, objective: '另一运行' } }
      if (query.kind === 'workers') {
        const result = await f.cli(query)
        return { ...result, workers: [...recordList(result.workers), {
          runId: archive, taskId: 'task_other', dispatchId: 'ctx_other', dispatchStatus: 'completed',
          resource: { worktreeId: cliWorktree(main).id },
          projection: { host: { id: local }, workspace: { id: cliWorktree(main).id } }
        }] }
      }
      if (query.kind !== 'worker' && 'id' in query && query.id === archive) {
        if (query.kind === 'tasks') return { runId: archive, tasks: [{ id: 'task_other', title: '已归档项目任务',
          run_id: archive, worktreeId: cliWorktree(main).id, status: 'completed' }] }
        return { runId: archive, gates: [], messages: [] }
      }
      return f.cli(query)
    }
    let stop: (() => void) | undefined
    const worker = await mountWorker({
      default: (api) => { stop = activateWorker(api, { home, cli, watch: async () => {},
        evidence: async (...args) => {
          const observed = await readEvidence(...args)
          if (args[0] !== root) return observed
          return { ...observed, verify: 'pass', crossReview: 'pass', verifyHead: verifyVersion.slice(0, 8),
            receiptHead: f.latest.head.slice(0, 8), reportRef: { head: f.latest.head, reviewId: f.latest.id },
            timeline: [{ slice: args[1], kind: 'verify-pass', at: verifyAt, head: verifyVersion, round: null }] }
        }
      }) },
      deactivate: () => stop?.()
    }, { host })
    try {
      const refresh = (): Promise<Snapshot> => {
        calls.length = 0
        return worker.request('swarm.refresh', undefined, caller)
      }
      const select = (runId: string | null): Promise<Snapshot> => {
        calls.length = 0
        return worker.request('swarm.selectRun', { runId }, caller)
      }
      const entryOf = (snapshot: Snapshot) => queryDeliveryEntries(
        buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all'), { query: '#102', filter: 'all', page: 0 }).matches
      const first = await refresh()
      const entries = entryOf(first)
      assert.equal(entries.length, 1)
      const [entry] = entries
      assert.ok(entry?.delivery)
      const { taskId } = entry!.delivery!
      assert.deepEqual(personalDecisions(first).map(({ kind, taskId: task }) => [kind, task]), [['gate2', taskId]])
      assert.equal(entry!.guidance.isWaitingOnHuman, true)
      assert.ok(calls.filter(({ kind }) => kind === 'worker').length <= 8)
      const other = first.runs.find(({ id }) => id !== first.selectedRun)!
      const switched = await select(other.id)
      assert.equal(entryOf(switched).length, 0)
      assert.deepEqual(personalDecisions(switched), personalDecisions(first))
      assert.equal(switched.externalAlerts.filter(({ kind }) => kind === 'gate2').length, 1)
      const all = await select(null)
      assert.equal(entryOf(all)[0]?.id, entry!.id)
      assert.deepEqual(personalDecisions(all), personalDecisions(first))

      verifyVersion = f.final.head
      verifyAt = f.rescue.completed_at
      const stale = await refresh()
      assert.equal(personalDecisions(stale).length, 0)
      assert.equal(entryOf(stale)[0]?.guidance.isWaitingOnHuman, false)
      assert.equal(deliveryIndex(stale).slices.get(entry!.slice!.key)?.verify, 'stale')
      verifyVersion = f.latest.head
      verifyAt = currentAt
      await watch(f.final.head)
      assert.equal(personalDecisions(await refresh()).length, 0, 'watch receipt for the previous HEAD cannot settle CI')
      await watch(f.latest.head)
      assert.deepEqual(personalDecisions(await refresh()), personalDecisions(first))

      for (let i = 0; i < 8; i++) {
        f.input.rows.push({ ...f.task('task_busy_' + i, '后来并行派工', currentAt + i), status: 'running' })
      }
      const partial = await refresh()
      assert.ok(calls.filter(({ kind }) => kind === 'worker').length <= 8)
      assert.equal(partial.runCoverage?.gatesComplete, false)
      assert.equal(personalDecisions(partial).length, 0)
      f.input.rows.splice(-8)

      for (let i = 0; i < 6; i++) {
        f.input.rows.push(f.task('task_later_' + i, '后来已结算派工', currentAt + i))
      }
      await select(first.selectedRun)
      hasTree = false
      const recycled = await refresh()
      assert.equal(entryOf(recycled)[0]?.id, entry!.id)
      assert.equal(entryOf(recycled)[0]?.delivery?.currentHead, f.latest.head)
      assert.equal(entryOf(recycled)[0]?.delivery?.reviews.length, 4)
      assert.equal(entryOf(recycled)[0]?.delivery?.attempts.length, 3)
      assert.equal(entryOf(recycled)[0]?.delivery?.acceptance, null)
      assert.equal(personalDecisions(recycled).length, 0)
      assert.ok(calls.filter(({ kind }) => kind === 'worker').length <= 8)
      await select(null)
      const recycledAll = await refresh()
      assert.equal(entryOf(recycledAll)[0]?.id, entry!.id)
      assert.equal(entryOf(recycledAll)[0]?.delivery?.reviews.length, 4)
      assert.equal(entryOf(recycledAll)[0]?.delivery?.attempts.length, 3)
      assert.ok(calls.filter(({ kind }) => kind === 'worker').length <= 8)

      hasTree = true
      tree.workspaceStatus = 'active'
      const outsideWatch = await refresh()
      assert.equal(entryOf(outsideWatch)[0]?.id, entry!.id)
      assert.equal(entryOf(outsideWatch)[0]?.delivery?.reviews.length, 4)
      assert.equal(entryOf(outsideWatch)[0]?.delivery?.attempts.length, 3)
      assert.equal(personalDecisions(outsideWatch).length, 0)
      assert.equal(await readFile(contextPath, 'utf8'), oldContext)
    } finally {
      await worker.deactivate()
    }
  }))
