import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { PanelRequestContext } from 'orca/worker'
import { activateWorker } from './worker.ts'
import { readEvidence } from './evidence.ts'
import { createApplicabilityReader } from './kit.ts'
import { attachedMainMembers, normalizedRoster } from './graph-state.ts'
import { asRecord, CANVAS, CANVAS_INTENT_TTL, OPEN_CANVAS, PANEL } from './protocol.ts'
import { attachWatchers, ignoreReposPath } from './local.ts'
import type { CliQuery, WatchTarget } from './local.ts'
import type { Snapshot } from './protocol.ts'
import { buildBoardThreads, buildDispatchGroups, formatSliceStageSummary, headerStatus, openInterventions, pickPrimarySituation, resolveEffectiveTaskState, visibleSlices } from './views/format.ts'
import { buildProgressLedger, formatProgressTime } from './views/progress.ts'
import { attentionHistory, runHistory } from './fixtures/run-history.ts'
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
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /待 Gate 2 · 已熔断 · 主机未知/)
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
    await writeFile(reportPath, '## BLOCKING\n- 核对 /private/fixture/path ghp_example。\nCROSS_REVIEW_VERDICT: FAIL\n')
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

    const fullBody = [
      'Checking diff.',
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
            return {
              messages: inboxAvailable ? [{
                sequence: 1, created_at: now + 500, from_handle: 'structworker_review', to_handle: `run:${run}`,
                type: 'message', subject: 'Review note', body: fullBody, payload: { taskId, dispatchId }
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
      assert.equal(slice.reviewMessageId, post.id)
      assert.deepEqual(slice.blockingFindings, ['核对 [本机路径] [已脱敏]。'])
      assert.ok(!JSON.stringify(all).includes(reportPath))
      const requestDetail = (revision = all.revision, postId = post.id) =>
        worker.request('swarm.post.detail', { revision, postId }, caller)
      const reads = inboxReads
      const detail = await requestDetail()
      assert.equal(detail.available, true)
      assert.equal(detail.truncated, true)
      assert.ok(detail.body && Buffer.byteLength(detail.body) <= 8192)
      assert.match(detail.body!, /Checking diff\.\n- 中文/)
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
        inboxAvailable = false
        Date.now = () => clock() + 21_000
        const results = await Promise.all([requestDetail(), requestDetail()])
        for (const item of results) assert.deepEqual(item, { available: false, body: null, truncated: false })
        assert.equal(inboxReads, reads + 1)
        assert.equal((await requestDetail()).available, false)
        assert.equal(inboxReads, reads + 1)
      } finally { Date.now = clock }

      const afterDetail: Snapshot = await worker.request('swarm.get', undefined, caller)
      const open = { revision: afterDetail.revision, key: slice.key }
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
        assert.equal(snapshot.runs.length, count)
        assert.deepEqual(snapshot.inboxScope, { loadedRuns: 1, totalRuns: 1, truncated: false })
        assert.deepEqual(snapshot.historyScope, { gatesChecked: count, messagesChecked: 8, displayLimited: false, batch: { index: 0, total: Math.ceil(count / 8) } })
      }

      calls.length = 0
      const latest: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.deepEqual(calls.flatMap((query) => query.kind === 'run' ? [query.id] : []), input.newest.slice(0, 8))
      assert.deepEqual(calls.flatMap((query) => query.kind === 'tasks' ? [query.id] : []), input.newest)
      assert.deepEqual(calls.flatMap((query) => query.kind === 'gates' ? [query.id] : []), input.newest)
      assert.deepEqual(calls.flatMap((query) => query.kind === 'inbox' ? [query.id] : []), input.newest.slice(0, 8))
      assert.equal(calls.filter((query) => query.kind === 'workers').length, 1)
      const selected: Snapshot = await worker.request('swarm.selectRun', { runId: latest.runs[1].id }, caller)
      assert.equal(selected.selectedRun, latest.runs[1].id)
      assert.equal(selected.runCount, 18)
      assert.match(host.callsOf('statusBar.update').at(-1).text, /待 Gate 未知/)
      const all: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.equal(all.runCount, 18)
      assert.deepEqual(all.inboxScope, { loadedRuns: 8, totalRuns: 18, truncated: true })

      for (const fault of ['worker-page', 'run-page', 'run-list', 'run-detail', 'tasks', 'gates'] satisfies HistoryFault[]) {
        input = runHistory(18, trees[0].id, trees[1].id, fault)
        calls.length = 0
        const snapshot: Snapshot = await worker.request('swarm.refresh', undefined, caller)
        assert.equal(snapshot.orchestration, 'partial', fault)
        assert.equal(snapshot.runCount, 18, fault)
        assert.equal(snapshot.runs.length, 18, fault)
        assert.match(host.callsOf('statusBar.update').at(-1).text, /待 Gate 未知/)
        if (fault === 'run-list') {
          const queried = calls.flatMap((query) => query.kind === 'run' ? [query.id] : [])
          assert.deepEqual(queried, input.newest.slice(-8).reverse())
        }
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

test('confirmed history remains selectable and actionable before display limits', () =>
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
    let input = attentionHistory(trees[0].id, trees[1].id)
    let inboxFault = false
    const gateStarted = Promise.withResolvers<void>()
    const gateUnblock = Promise.withResolvers<void>()
    let delayGate = false
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, {
        home, watch: async () => {}, cli: async (query) => {
          if (query.kind === 'trees') return reply(trees.filter(({ path }) => path === query.projectPath))
          if (inboxFault && query.kind === 'inbox' && query.id === input.questionRun) throw new Error('inbox unavailable')
          if (delayGate && query.kind === 'gates' && query.id === input.oldRun) {
            gateStarted.resolve()
            await gateUnblock.promise
          }
          return input.cli(query)
        }
      }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const auto: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      input = attentionHistory(trees[0].id, trees[1].id, { count: 33, oldIndex: -1, questionIndex: 12 })
      const partialAuto: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.ok(partialAuto.selectedRun)
      assert.equal(partialAuto.historyScope?.gatesChecked, 33)
      assert.equal(headerStatus(partialAuto).text, '待办部分可见')
      input = attentionHistory(trees[0].id, trees[1].id)
      await worker.request('swarm.refresh', undefined, caller)
      const oldest = auto.runs.at(-1)!.id
      const questionRun = auto.runs[4].id
      assert.equal(auto.runs.length, 19)
      assert.equal(auto.selectedRun, null, 'auto makes both runs with pending work visible')
      assert.ok(auto.alerts.some(({ kind }) => kind === 'gate1'))
      assert.equal(auto.historyScope?.gatesChecked, 19)
      assert.deepEqual(openInterventions(auto).map(({ detail }) => detail), ['请确认历史待办'])
      input = attentionHistory(trees[0].id, trees[1].id, { count: 7, mode: 'waiting', questionIndex: 6 })
      const waitingAuto: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(waitingAuto.selectedRun, null)
      assert.deepEqual(openInterventions(waitingAuto).map(({ detail }) => detail), ['请确认历史待办'])
      const waitingAll: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.deepEqual(openInterventions(waitingAll).map(({ detail }) => detail), ['请确认历史待办'])
      input = attentionHistory(trees[0].id, trees[1].id)
      await worker.request('swarm.refresh', undefined, caller)
      const history: Snapshot = await worker.request('swarm.selectRun', { runId: oldest }, caller)
      assert.equal(history.selectedRun, oldest)
      assert.deepEqual(history.tasks.map(({ title }) => title), ['最早运行的验收任务'])
      assert.deepEqual(history.board.map(({ body }) => body), ['最早运行的验收消息'])
      assert.equal((await worker.request('swarm.refresh', undefined, caller)).selectedRun, oldest)
      await assert.rejects(() => worker.request('swarm.selectRun', { runId: 'run_history_0' }, caller))
      const question: Snapshot = await worker.request('swarm.selectRun', { runId: questionRun }, caller)
      assert.equal(question.tasks.length, 48)
      assert.equal(question.board.length, 40)
      assert.deepEqual(openInterventions(question).map(({ task, detail }) => [task?.title, detail]),
        [['需要人工确认的验收任务', '请确认历史待办']])

      inboxFault = true
      const failed: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(failed.inboxScope.failedRuns, 1)
      assert.equal(failed.board.length, 0)
      inboxFault = false
      const recovered: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.deepEqual(openInterventions(recovered).map(({ detail }) => detail), ['请确认历史待办'])

      input = attentionHistory(trees[0].id, trees[1].id, { mode: 'active' })
      await worker.request('swarm.refresh', undefined, caller)
      const all: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.ok(all.roster.some(({ state }) => state === 'working'))
      assert.deepEqual(openInterventions(all).map(({ detail }) => detail), ['请确认历史待办'])

      input = attentionHistory(trees[0].id, trees[1].id, { mode: 'resolved' })
      const resolved: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.deepEqual(openInterventions(resolved), [])
      assert.ok(resolved.alerts.every(({ kind }) => kind !== 'gate1'))
      input = attentionHistory(trees[0].id, trees[1].id, { oldIndex: 18, questionIndex: 18 })
      const first: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.ok(first.alerts.some(({ kind }) => kind === 'gate1'))
      const second: Snapshot = await worker.request('swarm.refresh', { historyStep: 'next', revision: first.revision }, caller)
      const third: Snapshot = await worker.request('swarm.refresh', { historyStep: 'next', revision: second.revision }, caller)
      assert.equal(third.historyScope?.batch?.index, 2)
      assert.ok(third.alerts.some(({ kind }) => kind === 'gate1'))
      assert.deepEqual(openInterventions(third).map(({ detail }) => detail), ['请确认历史待办'])
      const selectedOld: Snapshot = await worker.request('swarm.selectRun', { runId: third.runs.at(-1)!.id }, caller)
      assert.ok(selectedOld.alerts.some(({ kind }) => kind === 'gate1'))
      const refreshedOld: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.deepEqual(refreshedOld.alerts, selectedOld.alerts)
      const previousAll: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      const middle: Snapshot = await worker.request('swarm.refresh', { historyStep: 'previous', revision: previousAll.revision }, caller)
      await worker.request('swarm.refresh', { historyStep: 'previous', revision: middle.revision }, caller)

      input = attentionHistory(trees[0].id, trees[1].id, { count: 33, oldIndex: 32, questionIndex: -1 })
      const initial: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(initial.runs.length, 33)
      assert.equal(initial.historyScope?.gatesChecked, 33)
      assert.ok(initial.alerts.some(({ kind }) => kind === 'gate1'))
      for (const input of [
        { historyStep: 'next', revision: initial.revision - 1 },
        { historyStep: 'previous', revision: initial.revision },
        { historyStep: 'next', revision: initial.revision, force: true },
        { historyStep: 'next', revision: initial.revision, project: auto.projects[1].key },
        { historyStep: 'skip', revision: initial.revision }
      ]) await assert.rejects(() => worker.request('swarm.refresh', input, caller))
      const batch: Snapshot = await worker.request('swarm.refresh', { historyStep: 'next', revision: initial.revision }, caller)
      assert.equal(batch.historyScope?.batch?.index, 1)
      assert.equal(batch.historyScope?.gatesChecked, 33)
      assert.ok(batch.alerts.some(({ kind }) => kind === 'gate1'))
      assert.ok(batch.tasks.some(({ title }) => title === '第 33 次运行的验收任务'))

      const manual: Snapshot = await worker.request('swarm.selectRun', { runId: batch.runs[0].id }, caller)
      assert.equal(manual.historyScope?.batch, undefined)
      await assert.rejects(() => worker.request('swarm.refresh', { historyStep: 'next', revision: manual.revision }, caller))
      assert.equal((await worker.request('swarm.refresh', undefined, caller)).selectedRun, manual.selectedRun)

      const projectScope: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      const back: Snapshot = await worker.request('swarm.refresh', { historyStep: 'previous', revision: projectScope.revision }, caller)
      assert.equal(back.historyScope?.batch?.index, 0)
      assert.ok(back.alerts.some(({ kind }) => kind === 'gate1'))
      delayGate = true
      const late = worker.request('swarm.refresh', { historyStep: 'next', revision: back.revision }, caller)
      await gateStarted.promise
      const other: Snapshot = await worker.request('swarm.select', { key: auto.projects[1].key }, caller)
      gateUnblock.resolve()
      await late
      assert.equal((await worker.request('swarm.get', undefined, caller)).project, other.project)
      assert.deepEqual(other.board, [])
      assert.equal(other.historyScope?.batch?.index, 0)
      assert.equal(other.runs.length, 1)
      await assert.rejects(() => worker.request('swarm.selectRun', { runId: oldest }, caller))
      await assert.rejects(() => worker.request('swarm.refresh', { historyStep: 'next', revision: batch.revision }, caller))
    } finally {
      gateUnblock.resolve()
      await worker.deactivate()
    }
  }))

for (const scope of ['all', 'bound', 'partial'] as const) {
  test(`continuous forward and backward inbox traversal covers every project Run (worker inventory: ${scope})`, () =>
    fixture(async (home, alpha, bravo) => {
      const repo = project('alpha', alpha, '甲')
      const main = workspace('identity:main-alpha', repo)
      const tree = { ...cliWorktree(main), isMainWorktree: true }
      let input = attentionHistory(tree.id, `bravo::${bravo}`, { count: 32, mode: 'active', oldIndex: 0, questionIndex: 16 })
      const calls: CliQuery[] = []
      const host = mockHost({ capabilities, results: {
        'project.list': { projects: [repo], truncated: false },
        'workspace.list': { workspaces: [main], truncated: false },
        'workspace.readContext': context(main.id),
        'agents.list': { agents: [] },
        'statusBar.update': { ok: true }
      } })
      const worker = await mountWorker({
        default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
          calls.push(query)
          if (query.kind === 'trees') return reply([tree])
          const result = await input.cli(query)
          if (query.kind === 'runs') return { runs: (result.runs as { id: string }[]).map((run) =>
            run.id === 'run_other' ? { ...run, created_at: 1 } : run) }
          if (query.kind !== 'workers') return result
          if (!query.id && scope === 'bound') return { scope: { source: 'bound' }, workers: [] }
          return { ...result, ...(!query.id && scope === 'partial' ? { page: { hasMore: true } } : {}),
            workers: (result.workers as { runId: string }[]).map((row) => row.runId === input.questionRun
              ? { ...row, dispatchStatus: 'waiting' } : row) }
        } }) },
        deactivate: () => stopWorker?.()
      }, { host })
      try {
        for (const mode of ['auto', 'all']) {
          if (mode === 'all') await worker.request('swarm.selectRun', { runId: null }, caller)
          for (const historyStep of ['next', 'previous']) {
            calls.length = 0
            let snap: Snapshot = await worker.request('swarm.refresh', undefined, caller)
            let found = false
            for (let i = 0; i < 4; i++) {
              if (i) snap = await worker.request('swarm.refresh', { historyStep, revision: snap.revision }, caller)
              assert.equal(snap.orchestration, scope === 'partial' ? 'partial' : 'available')
              assert.equal(snap.runCount, 32)
              assert.deepEqual(snap.historyScope?.batch, { index: historyStep === 'next' ? i : 3 - i, total: 4 })
              assert.ok(snap.roster.some(({ state }) => state === 'working'))
              found ||= openInterventions(snap).some(({ detail }) => detail === '请确认历史待办')
            }
            assert.ok(found, `${mode} ${historyStep} missed #17`)
            const read = new Set(calls.flatMap((query) => query.kind === 'inbox' ? [query.id] : []))
            assert.deepEqual(read, new Set(input.newest))
            assert.ok(calls.every((query) => query.kind === 'workers' || !('id' in query) || query.id !== 'run_other'))
            await assert.rejects(() => worker.request('swarm.refresh', { historyStep, revision: snap.revision }, caller))
          }
        }
        input = attentionHistory(tree.id, `bravo::${bravo}`, { count: 33, oldIndex: 32, questionIndex: 32 })
        const deep: Snapshot = await worker.request('swarm.refresh', undefined, caller)
        assert.equal(deep.runs.length, 33)
        assert.ok(deep.alerts.some(({ kind }) => kind === 'gate1'))
        assert.deepEqual(openInterventions(deep).map(({ detail }) => detail), ['请确认历史待办'])
      } finally {
        await worker.deactivate()
      }
    }))
}

test('verified Gate 1 inbox target ignores invalid raw gates and matches manual CI readiness', () =>
  fixture(async (home, alpha) => {
    const repo = project('github:demo/alpha', alpha, '甲')
    const childPath = join(home, 'child')
    const badPath = join(home, 'bad')
    for (const [name, dir] of [['child', childPath], ['bad', badPath]] as const) {
      const gitDir = join(alpha, '.git/worktrees', name)
      await mkdir(gitDir, { recursive: true })
      await mkdir(join(dir, '.audit'), { recursive: true })
      await writeFile(join(dir, '.git'), `gitdir: ${gitDir}\n`)
      await writeFile(join(gitDir, 'HEAD'), head + '\n')
      await writeFile(join(gitDir, 'gitdir'), join(dir, '.git'))
      await writeFile(join(gitDir, 'commondir'), '../..\n')
    }
    const main = workspace('identity:main', repo)
    const childWs = workspace('identity:child', { ...repo, path: childPath })
    const badWs = workspace('identity:bad', { ...repo, path: badPath })
    const mainTree = { ...cliWorktree(main), isMainWorktree: true }
    const childTree = {
      ...cliWorktree(childWs), isArchived: false, isBare: false, displayName: 'child-l3',
      linkedPR: 42, workspaceStatus: 'in-review', comment: '[ready] demo/alpha#42 CI green; awaiting Gate 2'
    }
    const badTree = { ...cliWorktree(badWs), isArchived: false, isBare: false, displayName: 'bad-gate' }
    await writeFile(join(childPath, '.audit/dispatch-context.json'),
      JSON.stringify({ tier: 'L3', run_id: 'run_0', task_id: 'task_run_0' }))
    await writeFile(join(childPath, '.audit/watch-pr-receipt.json'),
      JSON.stringify({ generation: 1, pr_ref: 'demo/alpha#42', status: 'armed', armed_at: Date.now() - 50_000 }))

    const now = Date.now() - 30_000
    let count = 9
    let badWorkspace = `${repo.id}::${alpha}-removed`
    let includeBadTree = false
    let fault: 'unrelated' | 'paged' | null = null
    let showGate = true
    const inboxCalls: string[] = []
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': { workspaces: [main, childWs, badWs], truncated: false },
      'workspace.readContext': context(main.id),
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        const runs = Array.from({ length: count }, (_, i) => ({ id: `run_${i}`, created_at: now + i * 1000 }))
        const badRuns = new Set([`run_${count - 1}`, ...(count === 10 ? ['run_1'] : [])])
        const wsOf = (id: string) => badRuns.has(id) ? badWorkspace : id === 'run_0' ? childTree.id : mainTree.id
        if (query.kind === 'trees') return reply([mainTree, childTree, ...(includeBadTree ? [badTree] : [])])
        if (query.kind === 'runs') return { runs, hasMore: fault === 'paged' }
        if (query.kind === 'tasks' && query.id === 'run_2' && fault === 'unrelated') throw new Error('task timeout')
        if (query.kind === 'workers' && !query.id && fault === 'paged') return { scope: { source: 'bound' }, workers: [] }
        if (query.kind === 'workers') return {
          scope: query.id ? { source: 'flag', run: query.id } : { source: 'all' },
          workers: runs.filter(({ id }) => !query.id || query.id === id).map(({ id }) => ({
            runId: id, taskId: `task_${id}`, dispatchId: `disp_${id}`, dispatchStatus: fault && id === 'run_0' ? 'active' : 'released',
            agentTerminalHandle: `term_${id}`, resource: { worktreeId: wsOf(id) },
            projection: { host: { id: local }, workspace: { id: wsOf(id) } }
          }))
        }
        if (query.kind === 'run') return { run: { ...runs.find(({ id }) => id === query.id), objective: `Obj ${query.id}` } }
        if (query.kind === 'tasks') return { runId: query.id, tasks: [{
          id: `task_${query.id}`, workspaceId: wsOf(query.id),
          status: badRuns.has(query.id) || query.id === 'run_0' ? 'pending' : 'done'
        }] }
        if (query.kind === 'gates') return { runId: query.id, gates: showGate && (badRuns.has(query.id) || query.id === 'run_0')
          ? [{ task_id: `task_${query.id}`, status: 'pending', question: '[L3] Gate 1 请审批' }] : [] }
        if (query.kind === 'inbox') {
          inboxCalls.push(query.id)
          return { messages: query.id === 'run_0' ? [
            ...(showGate ? [{ sequence: 1, run_id: 'run_0', type: 'question', created_at: now + 10_000, body: '关键审批问题',
              from_handle: 'term_run_0', to_handle: 'run:run_0', thread_id: 'task_run_0', payload: { taskId: 'task_run_0' } }] : []),
            { sequence: 2, run_id: 'run_0', type: 'handoff', created_at: now + 11_000,
              subject: `[ready] demo/alpha#42 HEAD ${head}`, body: `HEAD: ${head}`,
              from_handle: 'watch_pr_handle', to_handle: 'run:run_0' }
          ] : [] }
        }
        throw new Error('unexpected CLI query')
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      for (const variant of ['removed', 'explore', 'l2', 'reassigned'] as const) {
        includeBadTree = variant !== 'removed'
        badWorkspace = includeBadTree ? badTree.id : `${repo.id}::${alpha}-removed`
        if (includeBadTree) {
          const ctx = variant === 'explore' ? { tier: 'L3', explore: true }
            : variant === 'l2' ? { tier: 'L2' }
            : { tier: 'L3', run_id: 'run_2', task_id: 'task_run_2' }
          await writeFile(join(badPath, '.audit/dispatch-context.json'), JSON.stringify(ctx))
        }
        count = 9
        inboxCalls.length = 0
        const auto: Snapshot = await worker.request('swarm.refresh', undefined, caller)
        const target = auto.runs.find((run) => run.label === 'Obj run_0')!
        assert.equal(auto.selectedRun, target.id, variant)
        assert.ok(inboxCalls.includes('run_0'), variant)
        assert.equal(auto.board.length, 2, variant)
        assert.deepEqual(openInterventions(auto).map(({ detail }) => detail), ['关键审批问题'], variant)
        assert.deepEqual(auto.inboxScope, { loadedRuns: 1, totalRuns: 1, truncated: false }, variant)
        const autoChild = auto.slices.find(({ label }) => label === 'child-l3')
        assert.equal(autoChild?.ci?.status, 'ready', variant)
        assert.deepEqual(auto.alerts.map(({ kind }) => kind).sort(), ['gate1', 'gate2'], variant)
      }
      const cache = join(home, '.cache/orca-pstack-kit')
      await mkdir(cache, { recursive: true })
      await writeFile(join(cache, 'review-metrics.jsonl'), [1, 2, 3].map((round) => JSON.stringify({
        repo: childPath, head, status: 'REJECTED', verdict: 'FAIL', tree_unchanged: true,
        review_id: String(round).padStart(12, '0'), verified_at: now + round
      })).join('\n'))
      fault = 'unrelated'
      showGate = false
      const circuit: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.deepEqual(circuit.alerts.map(({ kind }) => kind).sort(), ['circuit', 'gate2'])
      assert.equal(pickPrimarySituation(circuit).kind, 'circuit')
      showGate = true
      for (fault of ['unrelated', 'paged'] as const) {
        const auto: Snapshot = await worker.request('swarm.refresh', undefined, caller)
        const target = auto.runs.find((run) => run.label === 'Obj run_0')!
        const focused: Snapshot = await worker.request('swarm.selectRun', { runId: target.id }, caller)
        for (const snap of [auto, focused]) {
          assert.equal(snap.orchestration, 'partial')
          const child = snap.slices.find(({ label }) => label === 'child-l3')!
          assert.equal(child.runScope, 'current')
          assert.ok(snap.members.some((member) => member.slice === child.key))
          assert.deepEqual(snap.alerts.map(({ kind }) => kind).sort(), ['circuit', 'gate1', 'gate2'])
          assert.deepEqual(openInterventions(snap).map(({ detail }) => detail), ['关键审批问题'])
          assert.equal(pickPrimarySituation(snap).kind, 'circuit')
        }
        assert.match(host.callsOf('statusBar.update').at(-1).text, /已熔断/)
      }
      fault = null
      const latestAuto: Snapshot = await worker.request('swarm.get', undefined, caller)
      const targetId = latestAuto.runs.find((run) => run.label === 'Obj run_0')!.id
      const manual: Snapshot = await worker.request('swarm.selectRun', { runId: targetId }, caller)
      assert.equal(manual.slices.find(({ label }) => label === 'child-l3')?.ci?.status, 'ready')
      await worker.request('swarm.selectRun', { runId: null }, caller)
      count = 10
      const freshAutoWorkerCalls: string[] = []
      includeBadTree = false
      badWorkspace = `${repo.id}::${alpha}-removed`
      inboxCalls.length = 0
      await worker.request('swarm.refresh', undefined, caller)
      freshAutoWorkerCalls.push(...inboxCalls)
      assert.ok(freshAutoWorkerCalls.includes('run_0'))
      assert.ok(!freshAutoWorkerCalls.includes('run_1'), 'invalid gate outside batch must not consume an inbox read')
    } finally {
      await worker.deactivate()
    }
  }))

test('bound worker inventory retains 12 healthy runs across batch steps and cache invalidation without permanent cache auth', () =>
  fixture(async (home, alpha, bravo) => {
    const repo = project('alpha', alpha, '甲')
    const main = workspace('identity:main-alpha', repo)
    const tree = { ...cliWorktree(main), isMainWorktree: true }
    const now = Date.now() - 30_000
    let count = 12
    let foreignPrefix = 0
    let revokedFirst = false
    let timeout = false
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': { workspaces: [main], truncated: false },
      'workspace.readContext': context(main.id),
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        if (query.kind === 'trees') return reply([tree])
        const foreignRuns = Array.from({ length: foreignPrefix }, (_, i) => ({
          id: `run_foreign_${i}`, created_at: now + 50_000 + i * 100, objective: `外部 ${i}`
        }))
        const localRuns = Array.from({ length: count }, (_, i) => ({
          id: `run_${i}`, created_at: now + i * 1000, objective: `目标 ${i}`
        }))
        const allRuns = [...foreignRuns, ...localRuns]
        if (query.kind === 'runs') return { runs: allRuns }
        if (query.kind === 'workers' && !query.id) return { scope: { source: 'bound' }, workers: [] }
        if (query.kind === 'workers' && query.id) {
          if (timeout && query.id === 'run_0') throw new Error('member read timed out')
          const isForeign = query.id.startsWith('run_foreign_') || (revokedFirst && query.id === `run_${count - 1}`)
          const ws = isForeign ? `bravo::${bravo}` : tree.id
          const working = !isForeign && query.id === 'run_10' && count === 12
          return { scope: { source: 'flag', run: query.id }, workers: [{
            runId: query.id, taskId: `task_${query.id}`, dispatchId: `disp_${query.id}`,
            dispatchStatus: working ? 'active' : 'released', agentTerminalHandle: `term_${query.id}`,
            resource: { worktreeId: ws },
            projection: { host: { id: local }, workspace: { id: ws }, stage: { activity: working ? 'working' : 'done' } }
          }] }
        }
        if (query.kind === 'run') return { run: allRuns.find(({ id }) => id === query.id) }
        if (query.kind === 'tasks') return { runId: query.id, tasks: [{
          id: `task_${query.id}`, workspaceId: tree.id,
          status: query.id === 'run_2' || query.id === 'run_0' || query.id === 'run_10' ? 'pending' : 'done'
        }] }
        if (query.kind === 'gates') return { runId: query.id, gates: [] }
        if (query.kind === 'inbox') return { messages: (count === 12 ? query.id === 'run_2' : query.id === 'run_0') ? [{
          sequence: 1, run_id: query.id, type: 'question', created_at: now + 5000, body: '深层待办提问',
          from_handle: `term_${query.id}`, to_handle: `run:${query.id}`, payload: { taskId: `task_${query.id}` }
        }] : [] }
        throw new Error('unexpected CLI query')
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const p0: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(p0.orchestration, 'available')
      assert.equal(p0.runCount, 12)
      assert.equal(p0.runs.length, 12)
      assert.deepEqual(p0.historyScope?.batch, { index: 0, total: 2 })
      assert.equal(p0.runs.find(({ id }) => id === p0.selectedRun)?.label, '目标 10')
      assert.equal(p0.roster.filter(({ state }) => state === 'working').length, 1)

      const p1: Snapshot = await worker.request('swarm.refresh', { historyStep: 'next', revision: p0.revision }, caller)
      assert.equal(p1.orchestration, 'available')
      assert.equal(p1.runCount, 12)
      assert.equal(p1.runs.length, 12)
      assert.deepEqual(p1.historyScope?.batch, { index: 1, total: 2 })
      assert.equal(p1.selectedRun, null)
      assert.equal(p1.roster.filter(({ state }) => state === 'working').length, 1)
      assert.deepEqual(openInterventions(p1).map(({ detail }) => detail), ['深层待办提问'])

      await worker.emit('agent.status.changed', {
        workspaceId: main.id, paneKey: 't1',
        sessionId: '11111111-1111-1111-1111-111111111111', state: 'working', receivedAt: Date.now()
      })
      const p1AfterStale: Snapshot = await worker.request('swarm.refresh', { force: false }, caller)
      assert.equal(p1AfterStale.orchestration, 'available')
      assert.equal(p1AfterStale.runCount, 12)
      assert.equal(p1AfterStale.runs.length, 12)
      assert.equal(p1AfterStale.roster.filter(({ state }) => state === 'working').length, 1)
      assert.deepEqual(openInterventions(p1AfterStale).map(({ detail }) => detail), ['深层待办提问'])

      const p1Forced: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(p1Forced.orchestration, 'available')
      assert.equal(p1Forced.runCount, 12)
      assert.equal(p1Forced.runs.length, 12)
      assert.equal(p1Forced.roster.filter(({ state }) => state === 'working').length, 1)

      count = 35
      await worker.request('swarm.selectRun', { runId: null }, caller)
      while ((await worker.request('swarm.get', undefined, caller)).historyScope?.batch?.index) {
        const cur: Snapshot = await worker.request('swarm.get', undefined, caller)
        await worker.request('swarm.refresh', { historyStep: 'previous', revision: cur.revision }, caller)
      }
      const large0: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      const newestId = large0.runs[0]!.id
      const large1: Snapshot = await worker.request('swarm.refresh', { historyStep: 'next', revision: large0.revision }, caller)
      assert.ok(large1.runs.some(({ id }) => id === newestId))
      revokedFirst = true
      const afterRevoke: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.ok(!afterRevoke.runs.some(({ id }) => id === newestId), 'revoked run must drop once cache is refreshed')

      revokedFirst = false
      count = 3
      foreignPrefix = 32
      while ((await worker.request('swarm.get', undefined, caller)).historyScope?.batch?.index) {
        const cur: Snapshot = await worker.request('swarm.get', undefined, caller)
        await worker.request('swarm.refresh', { historyStep: 'previous', revision: cur.revision }, caller)
      }
      const first: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(first.runs.length, 3)
      assert.deepEqual(openInterventions(first).map(({ detail }) => detail), ['深层待办提问'])
      assert.doesNotMatch(JSON.stringify(first), /外部/)
      await assert.rejects(() => worker.request('swarm.refresh', { historyStep: 'next', revision: first.revision }, caller))
      const third = first.runs[2].id
      await worker.request('swarm.selectRun', { runId: third }, caller)
      timeout = true
      const missing: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(missing.orchestration, 'partial')
      assert.ok(!missing.runs.some(({ id }) => id === third))
      assert.deepEqual(missing.board, [])
      await assert.rejects(() => worker.request('swarm.selectRun', { runId: third }, caller))
      timeout = false
      const recovered: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(recovered.selectedRun, third)
      assert.deepEqual(openInterventions(recovered).map(({ detail }) => detail), ['深层待办提问'])
    } finally {
      await worker.deactivate()
    }
  }))

test('history navigation rechecks requested inboxes without rereading unrelated settled tasks', (t) =>
  fixture(async (home, alpha, bravo) => {
    const repo = project('alpha', alpha, '甲')
    const main = workspace('identity:main', repo)
    const tree = { ...cliWorktree(main), isMainWorktree: true }
    const history = runHistory(19, tree.id, `bravo::${bravo}`)
    const oldest = history.newest.at(-1)!
    const calls: CliQuery[] = []
    let revoked = false
    let pending = false
    let replied = false
    let observedAt = Date.now()
    let detailFallback: string | null = null
    let mail: 'none' | 'question' | 'reply' = 'none'
    let onWatch = () => {}
    let delayTreeRead: (() => Promise<void>) | null = null
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': { workspaces: [main], truncated: false },
      'workspace.readContext': context(main.id),
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    } })
    let stop: (() => void) | undefined
    const worker = await mountWorker({
      default: (api) => { stop = activateWorker(api, { home, watch: async (_targets, changed) => { onWatch = changed }, cli: async (query) => {
        calls.push(query)
        if (query.kind === 'trees') {
          const pause = delayTreeRead
          delayTreeRead = null
          if (pause) await pause()
          return reply([tree])
        }
        const page = await history.cli(query)
        if (query.kind === 'runs') return { runs: (page.runs as Record<string, unknown>[]).map((run) => ({
          ...run, objective: `目标 ${run.id}`, updated_at: 100,
          ...(run.id === detailFallback ? {} : { coordinator_handle: null })
        })) }
        if (query.kind === 'workers') {
          observedAt += 100
          return { ...page, workers: (page.workers as Record<string, unknown>[])
            .filter((row) => !revoked || row.runId !== oldest)
            .map((row) => ({ ...row, agentTerminalHandle: `term_${row.runId}`,
              projection: { ...asRecord(row.projection), liveness: { observedAt } } })) }
        }
        if (query.kind === 'run' && detailFallback) return { run: { id: 'run_other', objective: '外部详情' } }
        if (query.kind === 'tasks' && pending && query.id === oldest) return { runId: oldest, tasks: [{
          id: 'task_check', workspaceId: tree.id, status: 'blocked', title: '人工验收'
        }] }
        if (query.kind === 'gates' && pending && query.id === oldest) return { runId: oldest, gates: [{
          task_id: 'task_check', status: replied ? 'done' : 'pending', question: '[L3] Gate 1 人工验收'
        }] }
        if (query.kind === 'inbox' && query.id === oldest && mail !== 'none') {
          const actor = `term_${oldest}`
          const coordinator = `run:${oldest}`
          const envelope = { run_id: oldest, thread_id: 'late_question', created_at: Date.now() - 100,
            payload: { dispatchId: `dispatch_${oldest}` } }
          return { messages: [
            { ...envelope, sequence: 1, type: 'question', from_handle: actor, to_handle: coordinator, body: '请确认历史运行' },
            ...(mail === 'reply' ? [{
              ...envelope, created_at: Date.now(), sequence: 2, type: 'reply', from_handle: coordinator, to_handle: actor, body: '确认'
            }] : [])
          ] }
        }
        return page
      } }) },
      deactivate: () => stop?.()
    }, { host })
    const measure = async (name: string, input?: object): Promise<Snapshot> => {
      calls.length = 0
      return worker.request(name, input, caller)
    }
    const reads = (kind: CliQuery['kind']) => calls.filter((query) => query.kind === kind)
    try {
      const initial = await measure('swarm.refresh')
      assert.equal(initial.runCount, 19)
      assert.equal(reads('run').length, 0, 'complete list rows cover detail fields including explicit null coordinator')
      const id = initial.runs.at(-1)!.id
      const chosen = await measure('swarm.selectRun', { runId: id })
      assert.equal(chosen.selectedRun, id)
      assert.equal(chosen.at, initial.at, 'navigating must not reset the age seen by the UI')
      assert.deepEqual(reads('tasks'), [{ kind: 'tasks', id: oldest }])
      assert.deepEqual(reads('gates'), [{ kind: 'gates', id: oldest }])
      assert.deepEqual(reads('inbox'), [{ kind: 'inbox', id: oldest }])
      assert.ok(calls.findIndex(({ kind }) => kind === 'workers') < calls.findIndex(({ kind }) => kind === 'inbox'))
      mail = 'question'
      const asked = await measure('swarm.selectRun', { runId: id })
      assert.deepEqual(openInterventions(asked).map(({ detail }) => detail), ['请确认历史运行'])
      mail = 'reply'
      const answered = await measure('swarm.selectRun', { runId: id })
      assert.deepEqual(openInterventions(answered), [])
      const all = await measure('swarm.selectRun', { runId: null })
      assert.equal(reads('tasks').length + reads('gates').length + reads('inbox').length, 24)
      const batch = await measure('swarm.refresh', { historyStep: 'next', revision: all.revision })
      assert.equal(reads('tasks').length, 8)
      await measure('swarm.refresh', { historyStep: 'previous', revision: batch.revision })
      assert.equal(reads('tasks').length + reads('gates').length + reads('inbox').length, 24)

      pending = true
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
      t.mock.timers.tick(21_000)
      const gate = await measure('swarm.selectRun', { runId: id })
      assert.equal(reads('tasks').length, 19)
      assert.ok(gate.alerts.some(({ kind }) => kind === 'gate1'))
      replied = true
      const cleared = await measure('swarm.selectRun', { runId: id })
      assert.ok(!cleared.alerts.some(({ kind }) => kind === 'gate1'))
      t.mock.timers.reset()

      detailFallback = oldest
      const mismatch = await measure('swarm.selectRun', { runId: id })
      assert.deepEqual(reads('run'), [{ kind: 'run', id: oldest }])
      assert.equal(mismatch.orchestration, 'partial')
      assert.doesNotMatch(JSON.stringify(mismatch), /外部详情/)

      detailFallback = null
      for (const request of ['swarm.selectRun', 'swarm.refresh']) {
        revoked = false
        await measure('swarm.refresh')
        const before = await measure('swarm.selectRun', { runId: id })
        const { promise: entered, resolve: enter } = Promise.withResolvers<void>()
        const { promise: paused, resolve: release } = Promise.withResolvers<void>()
        delayTreeRead = () => { enter(); return paused }
        revoked = true
        const update = measure(request, request === 'swarm.selectRun' ? { runId: id } : undefined)
        await entered
        onWatch()
        release()
        await update
        let removed: Snapshot = await worker.request('swarm.get', undefined, caller)
        for (let attempt = 0; removed.revision === before.revision && attempt < 100; attempt++) {
          await delay(15)
          removed = await worker.request('swarm.get', undefined, caller)
        }
        assert.equal(removed.runCount, 18, 'a replacement refresh must retry the interrupted navigation or force read')
        assert.ok(!calls.some((query) => 'id' in query && query.id === oldest), 'revoked scope must not authorize further reads')
      }
    } finally {
      t.mock.timers.reset()
      await worker.deactivate()
    }
  }))

test('child task ownership and retries survive selection, batch traversal, cache expiry and revocation', (t) =>
  fixture(async (home, alpha, bravo) => {
    const repo = project('github:demo/panel', alpha, '甲')
    const childPath = join(home, 'child')
    const gitDir = join(alpha, '.git/worktrees/child')
    await mkdir(gitDir, { recursive: true })
    await mkdir(join(childPath, '.audit'), { recursive: true })
    await writeFile(join(childPath, '.git'), `gitdir: ${gitDir}\n`)
    await writeFile(join(gitDir, 'HEAD'), head + '\n')
    await writeFile(join(gitDir, 'gitdir'), join(childPath, '.git'))
    await writeFile(join(gitDir, 'commondir'), '../..\n')
    await writeFile(join(childPath, '.audit/watch-pr-receipt.json'), JSON.stringify({
      generation: 1, pr_ref: 'demo/panel#42', status: 'already_settled',
      head_sha: head, ci_settled: true, required_checks_passed: true, merge_ready: true
    }))
    const main = workspace('identity:main', repo)
    const child = workspace('identity:child', { ...repo, path: childPath })
    const mainTree = { ...cliWorktree(main), isMainWorktree: true, displayName: 'main', head }
    const childBase = { ...cliWorktree(child), isArchived: false, isBare: false, displayName: 'child', head }

    const now = Date.now() - 150_000
    let mode: 'retry' | 'pr' | 'explicit' | 'shared5' | 'revoke33' | 'failed' = 'shared5'
    let bound = false
    let unread: 'workers' | 'tasks' | null = null
    let revokedFirst = false
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [repo], truncated: false },
      'workspace.list': { workspaces: [main, child], truncated: false },
      'workspace.readContext': context(main.id),
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    } })
    const worker = await mountWorker({
      default: (api) => { stopWorker = activateWorker(api, { home, watch: async () => {}, cli: async (query) => {
        const count = mode === 'shared5' ? 6 : bound ? 33 : 9
        const runs = Array.from({ length: count }, (_, i) => ({
          id: `run_${i + 1}`, objective: `Run ${i + 1}`, created_at: now - (i + 1) * 5000
        }))
        const childTree = mode === 'pr' || mode === 'explicit' ? { ...childBase, linkedPR: 42, workspaceStatus: 'in-review' } : childBase
        const rowOf = (n: number) => {
          const done = { ws: mainTree.id, worker: 'released', state: 'done', mail: '', type: '' }
          const onChild = { ...done, ws: childTree.id }
          const question = { ...done, state: 'pending', mail: `question for #${n}`, type: 'question' }
          if (mode === 'revoke33') {
            if (n === 33) return question
            return n === 1 && !revokedFirst ? done : { ...done, ws: `bravo::${bravo}` }
          }
          if (mode === 'shared5') return n === 5 ? { ...question, ws: childTree.id } : n === 6 ? onChild : done
          if (mode === 'explicit') return n === 1 ? onChild : done
          if (mode !== 'pr' && n === count) return {
            ...onChild, worker: 'failed', state: 'failed', mail: mode === 'retry' ? `escalation for #${n}` : '', type: 'escalation'
          }
          return mode !== 'failed' && (n === (bound ? 1 : 8) || n === count) ? onChild : done
        }
        if (query.kind === 'trees') return reply([mainTree, childTree])
        if (query.kind === 'runs') return { runs }
        if (query.kind === unread && query.id === 'run_1') throw new Error('incomplete history')
        if (query.kind === 'workers') {
          if (bound && !query.id) return { scope: { source: 'bound' }, workers: [] }
          const indexes = query.id ? [Number(query.id.slice(4))] : runs.map((_, i) => i + 1)
          return {
            scope: query.id ? { source: 'flag', run: query.id } : { source: 'all' },
            workers: indexes.map((n) => {
              const row = rowOf(n)
              return {
                runId: `run_${n}`, dispatchId: `d_${n}`, taskId: `t_${n}`, dispatchStatus: row.worker,
                agentTerminalHandle: `term_${n}`, resource: { worktreeId: row.ws },
                projection: { host: { id: local }, workspace: { id: row.ws } }
              }
            })
          }
        }
        const n = Number(('id' in query ? query.id : '')?.slice(4))
        const r = runs[n - 1]!
        const row = rowOf(n)
        if (query.kind === 'run') return { run: r }
        if (query.kind === 'tasks') return { runId: r.id, tasks: [{
          id: `t_${n}`, workspaceId: row.ws, title: `Task ${n}`, status: row.state,
          created_at: r.created_at, completed_at: ['done', 'failed'].includes(row.state) ? r.created_at + 3000 : null
        }, ...(mode === 'explicit' && n === 9 ? [{ id: 'unassigned', worktreeId: childTree.id, status: 'pending' }] : [])] }
        if (query.kind === 'gates') return { runId: r.id, gates: [] }
        if (query.kind === 'inbox') return { messages: row.mail ? [{
          run_id: r.id, sequence: 1, type: row.type, body: row.mail, created_at: r.created_at + 1000,
          from_handle: `term_${n}`, to_handle: `run:${r.id}`, thread_id: `t_${n}`,
          payload: { taskId: `t_${n}`, dispatchId: `d_${n}` }
        }] : [] }
        throw new Error('unexpected CLI query')
      } }) },
      deactivate: () => stopWorker?.()
    }, { host })
    try {
      const sharedAuto: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(sharedAuto.selectedRun, null)
      assert.deepEqual(openInterventions(sharedAuto).map(({ detail }) => detail), ['question for #5'])

      mode = 'explicit'
      const explicit: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(explicit.slices.find(({ main }) => !main)?.runScope, 'shared')
      assert.deepEqual(explicit.externalAlerts.map(({ kind }) => kind), ['gate2'])
      assert.deepEqual(explicit.alerts, [])

      mode = 'failed'
      const failed: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(pickPrimarySituation(failed).kind, 'blocked', 'an old unresolved failure needs no inbox post')
      assert.equal(buildProgressLedger(failed).pending.length, 1)

      mode = 'retry'
      const retry0: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      const retry9Id = retry0.runs[8]!.id
      const retrySel0: Snapshot = await worker.request('swarm.selectRun', { runId: retry9Id }, caller)
      assert.equal(retrySel0.tasks.find(({ title }) => title === 'Task 9')?.superseded, true)
      assert.deepEqual(openInterventions(retrySel0), [])
      const retryAll0: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      const retryAll1: Snapshot = await worker.request('swarm.refresh', { historyStep: 'next', revision: retryAll0.revision }, caller)
      assert.deepEqual(openInterventions(retryAll1), [])
      const retrySel1: Snapshot = await worker.request('swarm.selectRun', { runId: retry9Id }, caller)
      const retryRefreshed: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(retrySel1.tasks.find(({ title }) => title === 'Task 9')?.superseded, true)
      assert.equal(retryRefreshed.tasks.find(({ title }) => title === 'Task 9')?.superseded, true)
      assert.deepEqual(openInterventions(retryRefreshed), [])

      mode = 'pr'
      await worker.request('swarm.selectRun', { runId: null }, caller)
      const prPrev: Snapshot = await worker.request('swarm.get', undefined, caller)
      const prAll0: Snapshot = prPrev.historyScope?.batch?.index
        ? await worker.request('swarm.refresh', { historyStep: 'previous', revision: prPrev.revision }, caller)
        : await worker.request('swarm.refresh', undefined, caller)
      const pr9Id = prAll0.runs[8]!.id
      const prSel0: Snapshot = await worker.request('swarm.selectRun', { runId: pr9Id }, caller)
      assert.equal(prSel0.slices.find(({ main }) => !main)?.runScope, 'shared')
      assert.deepEqual(prSel0.alerts, [])
      const prReset: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      await worker.request('swarm.refresh', { historyStep: 'next', revision: prReset.revision }, caller)
      const prSel1: Snapshot = await worker.request('swarm.selectRun', { runId: pr9Id }, caller)
      const prRefreshed: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(prSel1.slices.find(({ main }) => !main)?.runScope, 'shared')
      assert.equal(prRefreshed.slices.find(({ main }) => !main)?.runScope, 'shared')
      assert.deepEqual(prRefreshed.alerts, [])

      bound = true
      mode = 'retry'
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
      await worker.request('swarm.selectRun', { runId: null }, caller)
      let last: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      while (last.historyScope!.batch!.index < 4) {
        last = await worker.request('swarm.refresh', { historyStep: 'next', revision: last.revision }, caller)
      }
      for (const scenario of ['retry', 'pr'] as const) {
        mode = scenario
        if (mode === 'pr') await worker.request('swarm.selectRun', { runId: last.runs[32].id }, caller)
        for (const kind of ['workers', 'tasks'] as const) {
          unread = kind
          const uncertain: Snapshot = await worker.request('swarm.refresh', undefined, caller)
          assert.equal(uncertain.orchestration, 'partial')
          assert.ok(!uncertain.alerts.length)
          assert.deepEqual(openInterventions(uncertain), [])
          if (mode === 'retry') {
            assert.equal(uncertain.tasks.find(({ title }) => title === 'Task 33')?.superseded, null)
            assert.equal(buildProgressLedger(uncertain).pending.length, 0)
            assert.equal(headerStatus(uncertain).text, '待办部分可见')
          } else {
            assert.notEqual(uncertain.slices.find(({ main }) => !main)?.runScope, 'current')
            assert.deepEqual(uncertain.externalAlerts.map(({ kind }) => kind), ['gate2'])
          }
        }
        unread = null
        for (const force of [false, true]) {
          t.mock.timers.tick(31_000)
          const after: Snapshot = await worker.request('swarm.refresh', { force }, caller)
          assert.equal(after.runCount, 33)
          assert.equal(after.orchestration, 'available')
          if (mode === 'retry') {
            assert.equal(after.tasks.find(({ title }) => title === 'Task 33')?.superseded, true)
            assert.deepEqual(openInterventions(after), [])
            assert.equal(buildProgressLedger(after).pending.length, 0)
          } else {
            assert.equal(after.slices.find(({ main }) => !main)?.runScope, 'shared')
            assert.deepEqual(after.externalAlerts.map(({ kind }) => kind), ['gate2'])
            assert.deepEqual(after.alerts, [])
          }
        }
      }
      t.mock.timers.reset()
      mode = 'revoke33'
      await worker.request('swarm.selectRun', { runId: null }, caller)
      const rev0: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      const rev1: Snapshot = await worker.request('swarm.selectRun', { runId: rev0.runs[0]!.id }, caller)
      assert.equal(rev1.historyScope?.batch, undefined)
      revokedFirst = true
      const revAfter: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(revAfter.runCount, 1)
      assert.ok(!revAfter.runs.some(({ id }) => id === rev1.selectedRun))
      assert.deepEqual(revAfter.historyScope?.batch, { index: 0, total: 1 })
      assert.deepEqual(openInterventions(revAfter).map(({ detail }) => detail), ['question for #33'])
      revokedFirst = false
      const restored: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      assert.notEqual(restored.selectedRun, rev1.selectedRun, 'confirmed revocation clears the manual choice')
      mode = 'pr'
      const restoredPr: Snapshot = await worker.request('swarm.refresh', undefined, caller)
      await worker.request('swarm.selectRun', { runId: restoredPr.runs[32].id }, caller)
      mode = 'revoke33'
      revokedFirst = true
      const expanded: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.equal(expanded.runCount, 1, 'returning to all runs must not authorize newly requested inboxes using old members')
      assert.deepEqual(openInterventions(expanded).map(({ detail }) => detail), ['question for #33'])
      await worker.request('swarm.selectRun', { runId: expanded.runs[0].id }, caller)
      mode = 'pr'
      const changed: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
      assert.equal(changed.runCount, 33, 'one cached run is not proof of the current selection scope')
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
    await writeFile(join(cache, 'review-metrics.jsonl'), paths.map((root) =>
      JSON.stringify({ repo: root, head, status: 'STARTED', verdict: 'PENDING', verified_at: now, review_id: '123456789abc' })).join('\n'))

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
      assert.match(host.callsOf('statusBar.update').at(-1).text, /待 Gate ≥2/)
      assert.deepEqual(auto.runs.map(({ label }) => label), ['Run 1', 'Run 2', 'Run 3', 'Run 4', 'Run 5', 'Run 6'])
      assert.equal(auto.selectedRun, auto.runs[1].id)
      assert.deepEqual(new Set(queriedInboxes), new Set(ids))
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
      assert.deepEqual(all.inboxScope, { loadedRuns: 6, totalRuns: 6, truncated: false })
      assert.deepEqual(queriedInboxes, ids, 'an explicit scope change reads each newly verified inbox once')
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
  const parallelRun = 'run_parallel'
  let parallel = false
  let finished = false
  const taskId = 'task_fixture'
  const dispatchContext = { tier: 'L3', run_id: runId, task_id: taskId }
  const writeContext = (data: object) => writeFile(join(audit, 'dispatch-context.json'), JSON.stringify(data))
  let questionTask: string | null = taskId
  let linkedPR: number | null = null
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
        { ...cliWorktree(ws), isArchived: false, isBare: false, linkedPR, workspaceStatus, comment }
      ])
      if (query.kind === 'runs') return { runs: [{ id: runId }, ...(parallel ? [{ id: parallelRun }] : [])] }
      if ('id' in query && query.id === parallelRun) {
        if (query.kind === 'run') return { run: { id: parallelRun, objective: '并行活跃运行' } }
        if (query.kind === 'tasks') return { runId: parallelRun, tasks: [] }
        if (query.kind === 'gates') return { runId: parallelRun, gates: [] }
        if (query.kind === 'inbox') return { messages: [] }
      }
      if (query.kind === 'run') return { run: { id: runId } }
      if (query.kind === 'inbox') return { messages }
      if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [{
        runId, taskId, dispatchId: 'ctx_fixture', resource: { worktreeId: id },
        projection: { host: { id: local }, workspace: { id }, stage: { activity: parallel || finished ? 'done' : 'working' } }
      }, ...(parallel ? [{
        runId: parallelRun, dispatchId: 'ctx_parallel', resource: { worktreeId: cliWorktree(main).id },
        projection: { host: { id: local }, workspace: { id: cliWorktree(main).id }, stage: { activity: 'working' } }
      }] : [])] }
      if (query.kind === 'tasks') return { runId, tasks: [
        { id: taskId, title: '实现', worktreeId: id, status: finished ? 'succeeded' : undefined },
        { id: 'task_older', title: '旧任务', worktreeId: id, status: finished ? 'succeeded' : undefined }
      ] }
      return { runId, gates: questionTask ? [{ task_id: questionTask, status: 'pending', question: 'Gate 1 等待确认' }] : [] }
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
    assert.ok(!(await read()).alerts.includes('gate1'))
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
      assert.equal(events.includes('ci-ready'), stage === 5, label)
      assert.equal(alerts.includes('gate2'), stage === 5, label)
      if (restriction) assert.match(slice.mergeRestriction ?? '', restriction)
      assert.ok(!JSON.stringify(slice).includes(root))
      return slice
    }
    const expectUnconfirmed = async (label: string) => {
      const slice = await expect(4, label)
      assert.equal(slice.ci?.status, 'unconfirmed', label)
      assert.equal(slice.ci.at, null, label)
      assert.match(formatSliceStageSummary(slice), /CI 曾就绪，待核实/, label)
      const status = host.callsOf('statusBar.update').at(-1)
      assert.match(status.text, /待 Gate 0.*CI 曾就绪，待核实/, label)
      assert.equal(status.tone, 'warning', label)
    }

    comment = ready
    await expectUnconfirmed('ready comment without a receipt')
    await writeFile(path, '{}')
    await expectUnconfirmed('ready comment with an empty receipt')
    await write({})
    comment = 'PR opened'
    assert.equal((await expect(5, 'green without ready comment')).ci?.at, checkedAt)
    comment = ready
    await expect(5, 'green with ready comment')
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
      await write({ reason })
      assert.equal((await expect(4, reason)).ci?.status, 'closed')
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
    await expect(5, 'URL comment on armed generation')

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
      assert.equal((await expect(5, status)).ci?.at, notifiedAt)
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
    messages[1] = notify(2, 'watch-timeout', '等待超时')
    await expectUnconfirmed('later timeout handoff overrides green')
    messages = []
    await write({ status: 'armed', armed_at: checkedAt })

    await rm(config)
    await expectUnconfirmed('cannot establish local repository identity')
    await writeFile(config, '[remote "origin"]\n  url = https://github.com/demo/alpha.git\n')
    workspaceStatus = 'done'
    await expect(4, 'no longer in-review')
    workspaceStatus = 'in-review'
    await write({ worktree: root + '/.' })
    await expect(5, 'canonical worktree path')
    const alias = join(home, 'slice-alias')
    await symlink(root, alias, 'dir')
    await write({ worktree: alias })
    await expect(5, 'symlinked worktree path')
    await write({ worktree: alias, merge_ready: false, merge_state_status: 'BLOCKED' })
    await expect(4, 'symlinked worktree path with merge restriction', /BLOCKED/)
    await writeContext({ ...dispatchContext, explore: true })
    await expect(4, 'exploration never enters Gate 2')

    parallel = true
    const expectParallel = async () => {
      const { snapshot } = await read()
      assert.equal(snapshot.selectedRun, snapshot.runs.find((run) => run.label === '并行活跃运行')?.id)
      assert.ok([...snapshot.alerts, ...snapshot.externalAlerts].every(({ kind }) => kind !== 'gate1'))
      assert.deepEqual(openInterventions(snapshot), [])
    }
    await writeContext(dispatchContext)
    await write({})
    messages = [notify(1, 'ci-blocked', '旧的 CI 失败')]
    await expectParallel()
    messages = []
    questionTask = taskId
    await writeContext({ ...dispatchContext, explore: true })
    await expectParallel()
    await writeContext({ ...dispatchContext, run_id: parallelRun })
    await expectParallel()

    parallel = false
    questionTask = null
    await writeContext(dispatchContext)
    await writeWatch('armed')
    finished = true
    messages = [notify(3, 'ci-blocked', 'CI 检查失败')]
    const blockedHistory = await read()
    const run = blockedHistory.snapshot.runs[0].id
    assert.equal(blockedHistory.slice.ci?.status, 'unconfirmed')
    assert.ok(openInterventions(blockedHistory.snapshot).some(({ label }) => label === 'CI 受阻'))
    messages.push(notify(4, 'ready', `HEAD: ${head}`))
    const greenHistory: Snapshot = await worker.request('swarm.selectRun', { runId: run }, caller)
    assert.ok(greenHistory.alerts.some(({ kind }) => kind === 'gate2'))
    assert.deepEqual(openInterventions(greenHistory), [])
    messages.push(notify(5, 'ci-blocked', '重新检查失败'))
    const newlyBlocked: Snapshot = await worker.request('swarm.selectRun', { runId: null }, caller)
    assert.ok(!newlyBlocked.alerts.some(({ kind }) => kind === 'gate2'))
    assert.ok(openInterventions(newlyBlocked).some(({ label }) => label === 'CI 受阻'))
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
    run?: string; workspace?: string; taskFromContext?: boolean; done?: boolean; noHandle?: boolean
  } = {}) => {
    const owner = options.run ?? runId
    const worktreeId = options.workspace ?? id
    const taskId = `task_${dispatchId}`
    return {
      row: { runId: owner, dispatchId, taskId: options.taskFromContext ? null : taskId,
        dispatchStatus: options.done ? 'released' : 'active', agentTerminalHandle: options.noHandle ? null : `tty_${dispatchId}`,
        resource: { worktreeId }, projection: {
          host: { id: local }, workspace: { id: worktreeId }, stage: { activity: 'working' }, provider: null
        } },
      task: { id: taskId, title, status: options.done ? 'succeeded' : 'running' },
      agent: { terminalId: `tty_${dispatchId}`, state: options.done ? 'done' : 'working',
        stateStartedAt: at, agent: 'codex', task: { title }, title: null }
    }
  }
  const state = { assignments: [] as ReturnType<typeof assignment>[],
    extraWorkers: [] as ReturnType<typeof assignment>['row'][], fault: null as 'paged' | 'timeout' | null,
    agents: [] as ReturnType<typeof assignment>['agent'][], workerReads: 0, treeReads: 0, inboxReads: 0,
    childPresent: true, inventoryTruncated: false, completionSettings: new Map<string, object>(),
    evidenceReads: 0, followup: null as 'question' | 'escalation' | 'worker_done' | null }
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
        ...(state.childPresent ? [{ ...cliWorktree(child), isArchived: false, isBare: false, displayName: child.name }] : [])
      ]), truncated: state.inventoryTruncated }
    }
    if (query.kind === 'workers') {
      state.workerReads++
      if (state.fault === 'paged' && !query.id) return { scope: { source: 'bound' }, workers: [] }
      const workers = [...state.assignments.map(({ row }) => row), ...state.extraWorkers]
        .filter((row) => !query.id || query.id === row.runId)
      return { scope: query.id ? { source: 'flag', run: query.id } : { source: 'all' }, workers, page: { total: workers.length } }
    }
    if (query.kind === 'runs') return state.fault === 'paged' ? { runs: [{ id: runId }], page: { hasMore: true } } : { runs: [] }
    if (query.kind === 'tasks' && state.fault === 'timeout' && query.id === 'run_unrelated') throw new Error('task-list timeout')
    if (query.kind === 'run') return { run: { id: query.id, objective: query.id === runId ? '启动 Run' : '其他 Run', created_at: at } }
    const assignments = state.assignments.filter(({ row }) => row.runId === query.id)
    if (query.kind === 'tasks') return { runId: query.id, tasks: assignments.map(({ task }) => task) }
    if (query.kind === 'gates') return { runId: query.id, gates: [] }
    state.inboxReads++
    const messages = assignments.map(({ row, task }, index) => {
      const workerSettings = state.completionSettings.get(row.dispatchId)
      return {
        sequence: index + 1, created_at: at + index, type: workerSettings ? 'worker_done' : 'handoff',
        from_handle: row.agentTerminalHandle ?? `tty_${row.dispatchId}`, to_handle: `run:${query.id}`,
        subject: task.title, body: '进度', payload: { dispatchId: row.dispatchId, taskId: task.id, workerSettings }
      }
    })
    if (state.followup && messages[0]) {
      messages.push({ ...messages[0], sequence: 10, created_at: at + 10,
        type: state.followup, subject: state.followup === 'question' ? '需要答复' : '已交卷' })
    }
    return { messages }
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
  assert.equal(formatSliceStageSummary(child), '阶段未知')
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
  assert.equal(formatSliceStageSummary(child), '阶段未知')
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
  const current = f.assignment('ctx_current', '修复当前派工', { done: true })
  const archived = f.assignment('ctx_report', '修复归档派工', { done: true, noHandle: true })
  f.state.assignments = [old, current, archived]
  f.state.completionSettings.set(current.row.dispatchId, { requested: { model: 'requested-model' } })
  f.state.completionSettings.set(archived.row.dispatchId, {
    requested: { model: 'requested-model' }, configured: { model: 'configured-model' }, runtime: { model: 'runtime-model' }
  })
  await f.writeDispatch({ run_id: f.runId, tier: 'L2', dispatch_id: current.row.dispatchId, task_id: current.task.id, agent: 'codex',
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

for (const [fault, activity, mail] of [
  ['paged', 'waiting', 'question'], ['timeout', 'blocked', 'escalation'], ['timeout', 'done', 'escalation']
] as const) test(`partial ${fault} keeps ${activity} task and ${mail} in automatic, manual and project views`, () => startupFixture(async (f) => {
  const failed = activity === 'done'
  const target = f.assignment('target', '需要处理', { done: failed })
  target.row.projection.stage.activity = activity
  Object.assign(target.task, { status: failed ? 'failed' : 'blocked', completed_at: failed ? f.at : null })
  f.state.fault = fault
  f.state.followup = mail
  f.state.assignments = [target, f.assignment('other', '无关运行', { workspace: f.mainId, run: 'run_unrelated', done: true })]
  if (activity !== 'blocked') await f.writeDispatch({ run_id: f.runId, task_id: target.task.id, dispatch_id: target.row.dispatchId })
  const auto = await f.refresh()
  const manual = await f.selectRun(auto.runs[0].id)
  assert.equal(manual.selectedRun, auto.runs[0].id)
  if (activity === 'blocked') assert.equal(f.slice(manual).runScope, 'shared')
  for (const snap of [auto, manual, await f.selectRun(null)]) {
    assert.equal(snap.orchestration, 'partial')
    assert.equal(snap.tasks[0].superseded, false)
    assert.equal(buildDispatchGroups(snap)[0].needsAttention, true)
    assert.deepEqual(openInterventions(snap).map(({ post }) => post.type), [mail])
    assert.equal(buildBoardThreads(snap, snap.board, snap.roster).flatMap((t) => t.openQuestionIds).length, 1)
    assert.equal(headerStatus(snap).text, '受阻')
    assert.equal(buildProgressLedger(snap).pending.length, 1)
  }
  if (failed) {
    await f.writeDispatch({ run_id: f.runId, task_id: 'another', dispatch_id: 'another',
      dispatch_history: [{ run_id: f.runId, task_id: target.task.id, dispatch_id: target.row.dispatchId }] })
    f.state.extraWorkers = [f.assignment('foreign', '外部项目', { workspace: 'foreign::/other' }).row]
    const historical = await f.refresh()
    assert.equal(historical.tasks[0].superseded, null)
    assert.deepEqual(openInterventions(historical), [])
    assert.equal(buildProgressLedger(historical).pending.length, 0)
  }
}))

test('partial project coverage cannot bury a live blocker behind 48 finished tasks', () => startupFixture(async (f) => {
  f.state.fault = 'paged'
  const target = f.assignment('target', '仍在等答复')
  target.task.status = 'blocked'
  target.row.projection.stage.activity = 'waiting'
  f.state.assignments = [...Array.from({ length: 48 }, (_, i) => f.assignment(`done${i}`, '已完成', { workspace: f.mainId, done: true })), target]
  const snap = await f.refresh()
  for (const view of [snap, await f.selectRun(snap.runs[0].id), await f.selectRun(null)]) {
    assert.equal(view.tasks.length, 48)
    assert.ok(view.tasks.some((task) => task.title === target.task.title))
    assert.equal(pickPrimarySituation(view).kind, 'blocked')
    assert.equal(buildProgressLedger(view).pending.length, 1)
  }
}))

test('a later job on the same child cannot supersede a still blocked worker', () => startupFixture(async (f) => {
  const active = f.assignment('old', '仍在等待', { run: 'run_old' })
  const later = f.assignment('other', '独立作业', { done: true })
  Object.assign(active.task, { status: 'blocked', created_at: f.at - 5000 })
  Object.assign(later.task, { created_at: f.at - 3000, completed_at: f.at - 1000 })
  f.state.fault = 'timeout'
  f.state.followup = 'question'
  f.state.assignments = [later, active, f.assignment('timeout', '无关运行', { workspace: f.mainId, run: 'run_unrelated', done: true })]
  const auto = await f.refresh()
  assert.deepEqual(openInterventions(auto).map(({ task }) => task?.title), [active.task.title])
  assert.deepEqual(buildDispatchGroups(auto).filter((g) => g.needsAttention).map((g) => g.latest.title), [active.task.title])
  active.row.dispatchStatus = 'released'
  const previous = await f.selectRun(auto.runs[1].id)
  assert.equal(previous.tasks[0].superseded, true, 'the finished worker can now be matched to the later retry')
  assert.deepEqual(openInterventions(previous), [])
  assert.equal(buildProgressLedger(previous).pending.length, 0)
}))

test('the first inbox batch includes a confirmed current failure behind 16 finished runs', () => startupFixture(async (f) => {
  const target = f.assignment('target', '当前失败', { done: true })
  target.task.status = 'failed'
  f.state.fault = 'timeout'
  f.state.followup = 'escalation'
  f.state.assignments = [
    ...Array.from({ length: 16 }, (_, i) => f.assignment(`done${i}`, '已完成', { workspace: f.mainId, run: `run_${i}`, done: true })),
    target, f.assignment('timeout', '无关运行', { workspace: f.mainId, run: 'run_unrelated', done: true })
  ]
  await f.writeDispatch({ run_id: f.runId, task_id: target.task.id })
  const snap = await f.refresh()
  for (const view of [snap, await f.selectRun(null)]) {
    assert.equal(view.historyScope?.messagesChecked, 8)
    assert.deepEqual(openInterventions(view).map(({ task }) => task?.title), [target.task.title])
    assert.equal(buildProgressLedger(view).pending.length, 1)
  }
}))

test('automatic selection cannot hide a shared verification failure when other tasks time out', () => startupFixture(async (f) => {
  f.state.fault = 'timeout'
  f.state.assignments = [f.assignment('finished', '已交卷', { done: true }),
    f.assignment('other', '无关运行', { workspace: f.mainId, run: 'run_unrelated', done: true })]
  await writeFile(join(f.child.path, '.audit/verify-receipt.json'), JSON.stringify({
    generator: 'orca-kit verify', status: 'FAIL', verified_at: new Date(f.at).toISOString(), product_head: head,
    checks: [{ name: 'doctor', status: 'FAIL', exit_code: 1, duration_ms: 100 }]
  }))
  const verification = await f.refresh()
  assert.equal(pickPrimarySituation(verification).kind, 'verify-fail')
  assert.equal(buildProgressLedger(verification).pending.length, 1)
}))

test('roster clipping preserves archived failures and the current blocker in project history', () => startupFixture(async (f) => {
  await f.refresh()
  await f.selectRun(null)
  for (const [count, size] of [[19, 4], [25, 3]]) {
    f.state.extraWorkers = []
    f.state.assignments = Array.from({ length: count }, (_, i) => {
      const run = `run_${i}`
      const archived = i === count - 1
      const item = f.assignment(`job${i}`, `任务 ${i}`, { run, workspace: archived ? f.archivedId : f.mainId, done: true })
      if (archived) item.task.status = 'failed'
      for (let j = 1; j < size; j++) {
        const { row } = f.assignment(`extra${i}_${j}`, '成员', { run, workspace: f.mainId, done: true })
        row.taskId = archived ? null : item.task.id
        f.state.extraWorkers.push(row)
      }
      return item
    })
    const history = await f.refresh()
    assert.equal(history.roster.length, 64)
    assert.equal(history.historyScope?.displayLimited, true)
    const old = history.tasks.at(-1)!
    assert.deepEqual(old.members, [], 'the removed child is outside the roster cap')
    assert.equal(resolveEffectiveTaskState(old, history.tasks, history.roster, history.slices).kind, 'archived-failed')
    assert.equal(buildDispatchGroups(history).some((group) => group.needsAttention), false)
    assert.notEqual(headerStatus(history).text, '受阻')
    assert.equal(buildProgressLedger(history).pending.length, 0)
    const current = f.assignment('current', '当前失败', { run: 'run_current', done: true })
    current.task.status = 'failed'
    f.state.assignments.push(current)
    const withBlocker = await f.refresh()
    assert.deepEqual(buildDispatchGroups(withBlocker).filter((g) => g.needsAttention).map((g) => g.latest.title), ['当前失败'])
    assert.equal(headerStatus(withBlocker).text, '受阻')
    assert.equal(buildProgressLedger(withBlocker).pending.length, 1)
  }
}))

test('an archived child failure with a live main workspace never steals automatic focus', () => startupFixture(async (f) => {
  const failed = f.assignment('old', '已归档的失败', { workspace: f.archivedId, run: 'run_old', done: true })
  failed.task.status = 'failed'
  const main = f.assignment('main', '历史协调者', { workspace: f.mainId, run: 'run_old', done: true })
  for (const done of [false, true]) {
    f.state.assignments = [f.assignment('current', '当前派工', { done }), main, failed]
    const snap = await f.refresh()
    assert.equal(snap.selectedRun, snap.runs[0].id)
    assert.equal(f.slice(snap).runScope, 'current')
    assert.equal(snap.runs[1].retired, false)
    assert.deepEqual(openInterventions(snap), [])
  }
}))

test('changing a single-run selection rechecks membership before reading another title or inbox', () => startupFixture(async (f) => {
  f.state.assignments = [f.assignment('current', '原派工')]
  const initial = await f.refresh()
  await f.selectRun(initial.selectedRun)
  f.state.assignments = [f.assignment('current', '外部派工', { workspace: 'foreign::/other' }),
    f.assignment('new', '当前派工', { run: 'run_new' })]
  const all = await f.selectRun(null)
  assert.deepEqual(all.runs.map(({ label }) => label), ['其他 Run'])
  assert.deepEqual(all.tasks.map(({ title }) => title), ['当前派工'])
  assert.doesNotMatch(JSON.stringify(all), /外部派工|原派工/)
  await assert.rejects(() => f.selectRun(initial.selectedRun))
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
  const afterSelection = f.state.workerReads
  assert.equal(afterSelection, reads + 3)
  const absent = { ...latest, run_id: 'run_other', dispatch_id: 'ctx_pending' }
  await f.writeDispatch(absent)
  snapshot = await f.updateAfter(snapshot, (next) => f.slice(next).runScope === 'other')
  assert.equal(f.state.workerReads, afterSelection + 1)
  assert.ok(!visibleSlices(snapshot).includes(f.slice(snapshot)))
  assert.ok(!snapshot.members.some(({ slice }) => slice === initial.key))
  await f.writeDispatch({ ...absent, title: '同一派工的标题更新' })
  snapshot = await f.updateAfter(snapshot, () => true)
  assert.equal(f.state.workerReads, afterSelection + 1)

  await changeAgent('tty_unbound')
  snapshot = await f.updateAfter(snapshot, () => true)
  assert.equal(f.state.workerReads, afterSelection + 2)
  await changeAgent('tty_unbound')
  await f.updateAfter(snapshot, () => true)
  assert.equal(f.state.workerReads, afterSelection + 2)
  await f.selectRun(null)
  assert.equal(f.state.workerReads, afterSelection + 3, 'leaving manual selection revalidates the project even for one run')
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
  assert.equal(formatSliceStageSummary(slice), '验证中')
  assert.equal(buildDispatchGroups(snapshot)[0]?.badge.label, '验证中')
  assert.equal(headerStatus(snapshot).tone, 'active')
  const ledger = buildProgressLedger(snapshot)
  assert.equal(ledger.pending.length, 0)
  assert.equal(ledger.active[0]?.waitingSince, startedAt)
  assert.equal(formatProgressTime(ledger.active[0]?.latestAt ?? null, ledger.active[0]?.waitingSince ?? null, Date.now()), '已等待 18 分钟')
}))

test('soft refresh shares a fresh snapshot and coalesces a stale one while agent events recheck inbox ownership', (t) =>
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
      assert.deepEqual(reads().slice(0, 3), [before[0], before[1] + 1, before[2] + 1])
    }
    f.state.assignments = [f.assignment('ctx_mail', '已撤权的消息', { workspace: 'foreign::/other' })]
    const before = f.state.inboxReads
    await f.worker.emit('agent.status.changed', {
      workspaceId: f.child.id, paneKey: assigned.agent.terminalId, terminalId: assigned.agent.terminalId,
      state: 'done', receivedAt: f.at
    })
    const revoked = await f.updateAfter(current, () => true)
    assert.equal(revoked.runCount, 0)
    assert.equal(f.state.inboxReads, before)
    assert.deepEqual(revoked.board, [])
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
