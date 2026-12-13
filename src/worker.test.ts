import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { activateWorker } from './worker.ts'
import { buildGraphScene, initialUiState, normalizedRoster } from './graph-state.ts'
import { OPEN_CANVAS, PANEL } from './protocol.ts'
import type { CliQuery } from './local.ts'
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

test('only project-bound Gate 1, recorded PR readiness and a three-round FAIL streak produce alerts', () => fixture(async (home, alpha) => {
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
    [metric('1', alpha), metric('2', alpha), metric('3', alpha), metric('4', join(home, 'bravo'))].map((row) => JSON.stringify(row)).join('\n'))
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
    assert.equal(snapshot.slices[0].failures, 3)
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
    default: (api) => { stopWorker = activateWorker(api, { home, cli, watch: async () => {} }) },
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
    await worker.command(OPEN_CANVAS, { workspaceId: second.id, path: bravo })
    focused = second.id
    assert.deepEqual(await worker.request('swarm.openCanvas', {}, caller), { opened: false })
    assert.deepEqual(host.callsOf('editor.open'), Array.from({ length: 2 }, () =>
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
    await writeFile(join(audit, `cross-review-pre-${slug}.json`), JSON.stringify({
      ...meta,
      created_at: now,
      report_path: join(audit, `cross-review-report-${slug}.md`),
      dispatch: { ok: true, result: { dispatchId, taskId, runId: run, workspace: branchTree.id } }
    }))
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
      'terminal.list': { terminals: [{ id: 'tty-review' }], truncated: false },
      'terminal.focus': { focused: true },
      'statusBar.update': { ok: true }
    } })

    const worker = await mountWorker({
      default: (api) => {
        stopWorker = activateWorker(api, {
          home, watch: async () => {},
          cli: async (query) => {
            if (query.kind === 'trees') return reply([{ ...cliWorktree(main), displayName: 'main', isMainWorktree: true }, branchTree])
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
            return {
              messages: [{
                sequence: 1, created_at: now + 500, from_handle: 'structworker_review', to_handle: `run:${run}`,
                type: 'message', subject: 'Review note', body: 'Checking diff', payload: { taskId, dispatchId }
              }]
            }
          }
        })
      },
      deactivate: () => stopWorker?.()
    }, { host })

    try {
      const all = await worker.request('swarm.refresh', undefined, caller)
      const selected = await worker.request('swarm.selectRun', { runId: all.runs[0].id }, caller)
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
        const started = snap.tasks.find((t) => t.state === 'STARTED')
        assert.deepEqual(dispatched?.members, [reviewerKey])
        assert.deepEqual(started?.members, [reviewerKey])
        assert.ok(snap.board.length >= 2)
        assert.ok(snap.board.every((p) => p.member === reviewerKey && p.from === '@reviewer'))
        const hive = buildGraphScene(snap, { ...initialUiState(snap.board.length), tab: 'graph', mode: 'hive' })
        assert.deepEqual(hive.nodes.filter((n) => n.kind === 'member' && n.role === 'reviewer').map((n) => n.id), [reviewerKey])
      }
      const focusKey = normalizedRoster(selected).find((m) => m.role === 'reviewer')!.key
      assert.equal((await worker.request('swarm.focus', { revision: selected.revision, key: focusKey }, caller)).result, 'terminal')
      assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'tty-review' }])
    } finally {
      await worker.deactivate()
    }
  }))
