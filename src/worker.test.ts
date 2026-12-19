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
import { ignoreReposPath } from './local.ts'
import type { CliQuery, WatchTarget } from './local.ts'
import type { Snapshot } from './protocol.ts'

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
  const repo = project('project-alpha', alpha, '甲')
  const main = workspace('identity:wt2:local:alpha-main', repo)
  const cache = join(home, '.cache/orca-pstack-kit')
  const run = 'run_fixture'
  const session = 'f6f8786c-fd8e-4e69-8be8-65e87bb83081'
  const at = new Date().toISOString()
  await mkdir(cache, { recursive: true })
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

test('automatic Run selection, explicit all mode and scoped alerts survive a truncated inventory', () =>
  fixture(async (home, alpha) => {
    const repo = project('alpha', alpha, '甲')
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
      assert.equal(auto.orchestration, 'partial')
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
    let mainAgents: { agent: string; state: string; sessionId: string; terminalId: string; title: null; stateStartedAt: number }[] = [
      { agent: 'antigravity', state: 'working', sessionId: 'main-live-session', terminalId: 'tty-main-live', title: null, stateStartedAt: now }
    ]
    const host = mockHost({
      capabilities,
      results: {
        'project.list': { projects: [repo], truncated: false },
        'workspace.list': { workspaces: [mainWs, childWs], truncated: false },
        'workspace.readContext': context(mainWs.id),
        'agents.list': (input: { workspaceId?: string }) => {
          const id = asRecord(input).workspaceId
          if (!id || id === mainWs.id) return { agents: mainAgents }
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
                { ...cliWorktree(mainWs), isMainWorktree: true, linkedPR: 99, comment: '[ready] alpha#99' },
                { ...cliWorktree(childWs), isMainWorktree: false, displayName: 'issue-12' }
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

      mainAgents = [
        { agent: 'antigravity', state: 'done', sessionId: 'main-live-session', terminalId: 'tty-main-live', title: null, stateStartedAt: now }
      ]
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

      mainAgents = []
      const unattached = await worker.request('swarm.refresh', undefined, caller)
      assert.equal(unattached.members.some((m) => m.role === 'main'), false)
      assert.deepEqual(attachedMainMembers(unattached), [])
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
  const repo = project('github:demo/alpha', alpha, '甲')
  const main = workspace('identity:wt2:local:alpha-main', repo)
  const ws = { ...main, id: 'identity:wt2:local:alpha-slice', name: 'slice', path: join(home, 'slice') }
  const root = ws.path
  const audit = join(root, '.audit')
  const common = join(alpha, '.git')
  const checkout = join(common, 'worktrees/slice')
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
  let linkedPR: number | null = null
  let workspaceStatus = 'in-review'
  let comment = ''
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
      if (query.kind === 'runs') return { runs: [{ id: runId }] }
      if (query.kind === 'run') return { run: { id: runId } }
      if (query.kind === 'workers') return { scope: { source: 'all' }, page: { total: 1 }, workers: [{
        runId, taskId, dispatchId: 'ctx_fixture', resource: { worktreeId: id },
        projection: { host: { id: local }, workspace: { id }, stage: { activity: 'working' } }
      }] }
      if (query.kind === 'tasks') return { runId, tasks: [
        { id: taskId, title: '实现', worktreeId: id }, { id: 'task_older', title: '旧任务', worktreeId: id }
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
      return { slice, alerts: snapshot.alerts.filter((a) => a.slice === slice.key).map(({ kind }) => kind),
        events: snapshot.timeline.filter((e) => e.slice === slice.key).map(({ kind }) => kind) }
    }
    await writeContext(dispatchContext)
    const gate = await read()
    assert.equal(gate.slice.stage, 0)
    assert.deepEqual(gate.alerts, ['gate1'])
    questionTask = 'task_older'
    assert.ok(!(await read()).alerts.includes('gate1'))
    questionTask = null

    linkedPR = 30
    const ready = '[ready] demo/alpha#30 CI green; awaiting Gate 2'
    const green = { pr_ref: 'https://github.com/DEMO/alpha/pull/30', worktree: root, status: 'already_settled',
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
    }

    await write({})
    comment = 'PR opened'
    await expect(5, 'green without ready comment')
    comment = ready
    await expect(5, 'green with ready comment')
    await write({ merge_ready: false, merge_state_status: 'BLOCKED', review_requirements_satisfied: false })
    await expect(4, 'new blocked generation overrules old green', /BLOCKED.*需评审/)
    await write({ head_sha: head.slice(0, 39) + 'b' })
    await expect(4, 'stale HEAD')
    for (const reason of ['pr_closed', 'pr_merged']) {
      await write({ reason })
      await expect(4, reason)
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
    await expect(4, 'settled with failed checks')
    await write({ status: 'cancelled' })
    await expect(4, 'cancelled watch')
    await write({ status: 'armed', head_sha: null })
    comment = '[ready] https://github.com/demo/alpha/pull/31 CI green; awaiting Gate 2'
    await expect(4, 'wrong PR number')
    comment = '[ready] https://github.com/demo/alpha/pull/30 CI green; awaiting Gate 2'
    await expect(5, 'URL comment on armed generation')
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
