import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { Snapshot, UnlockChallenge } from './protocol.ts'
import { CANVAS, PANEL } from './protocol.ts'
import { readEvidence } from './evidence.ts'
import { activateWorker } from './worker.ts'
import { coordinatorProcess, createUnlockRunner, registerUnlock, unlockAudit, unlockMetrics } from './unlock.ts'
import type { UnlockRunner, UnlockTarget } from './unlock.ts'

const HEAD = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const OWNER = 'frame_123456'
const OTHER = 'frame_abcdef'
const REASON = '已拆分问题并检查控制边界 ; $(literal)'

const nowTime = () => new Date().toISOString()
const failure = (repo: string, id: string) =>
  ({ repo, head: HEAD, status: 'REJECTED', verdict: 'FAIL', review_id: id, verified_at: nowTime() })
const resetRow = (target: UnlockTarget, reason: string) => ({
  repo: target.root, head: target.head, status: 'CIRCUIT_UNLOCK', verdict: 'RESET', force_human: false,
  tree_unchanged: true, reason, action: 'premise-reset', verified_at: nowTime()
})

type Handler = (value: unknown, context: PanelRequestContext) => unknown
type Event = { name: string; data: unknown; panel?: string }

function bridge(host?: (method: string) => unknown) {
  const handlers = new Map<string, Handler>()
  const subscriptions = new Map<string, (value: unknown) => void>()
  const events: Event[] = []
  const api = {
    api: { major: 1, minor: 10 },
    commands: { register: () => ({ dispose: () => {} }) },
    host: { call: async (method: string) => host?.(method) },
    panels: {
      handle(name: string, handler: Handler) {
        handlers.set(name, handler)
        return { dispose: () => handlers.delete(name) }
      },
      post(name: string, data: unknown, options?: { panel: string }) {
        events.push({ name, data, panel: options?.panel })
      }
    },
    storage: { get: async () => null, set: async () => {} },
    events: {
      on(name: string, handler: (value: unknown) => void) {
        subscriptions.set(name, handler)
        return { dispose: () => subscriptions.delete(name) }
      }
    },
    settings: { get: async () => ({}) }
  } as unknown as OrcaWorkerApi
  const request = async (name: string, value: unknown, owner = OWNER, surface: 'panel' | 'editor' = 'panel',
    contributionId = surface === 'panel' ? PANEL : CANVAS) => handlers.get(name)?.(value, {
    panel: { id: owner, surface, contributionId }, signal: new AbortController().signal
  })
  return {
    api, events, request,
    emit: (name: string, value: unknown) => subscriptions.get(name)?.(value),
    challenge() {
      const event = [...events].reverse().find((row) => row.name === 'swarm.unlock.challenge')
      assert.ok(event)
      assert.equal(event.panel, OWNER)
      return event.data as UnlockChallenge
    }
  }
}

async function withHome(run: (home: string) => Promise<void>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'swarm-unlock-')))
  try { await run(home) } finally { await rm(home, { recursive: true, force: true }) }
}

async function setup(home: string) {
  const primary = join(home, 'main')
  const root = join(home, 'slice')
  const git = join(primary, '.git/worktrees/slice')
  const metrics = join(home, '.cache/orca-pstack-kit/review-metrics.jsonl')
  await mkdir(git, { recursive: true })
  await mkdir(root)
  await mkdir(join(home, '.cache/orca-pstack-kit'), { recursive: true })
  await writeFile(join(primary, '.git/HEAD'), OLD)
  await writeFile(join(root, '.git'), `gitdir: ${git}\n`)
  await writeFile(join(git, 'gitdir'), join(root, '.git'))
  await writeFile(join(git, 'commondir'), '../..')
  await writeFile(join(git, 'HEAD'), HEAD)
  await writeFile(metrics, ['1', '2', '3'].map((id) => JSON.stringify(failure(root, id))).join('\n') + '\n')
  return { primary, root, git, metrics }
}

test('a dispatch without an issue retains worktree-scoped unlock metrics', () => withHome(async (home) => {
  const { root, metrics } = await setup(home)
  await mkdir(join(root, '.audit'))
  await writeFile(join(root, '.audit/dispatch-context.json'), '{"tier":"L2","issue_ref":null}')
  const state = await unlockMetrics(home, metrics, root)
  assert.deepEqual([state?.failures, state?.circuitOpen, state?.unlocksUsed], [3, true, 0])
}))

test('the only child command uses the verified external checkout, exact argv and a clean environment', () => withHome(async (home) => {
  const { root, primary } = await setup(home)
  const kit = join(home, 'ops/orca-pstack-kit/bin/orca-kit')
  const link = join(home, '.local/bin/orca-kit')
  await mkdir(join(home, 'ops/orca-pstack-kit/bin'), { recursive: true })
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await writeFile(kit, 'not executed')
  await chmod(kit, 0o755)
  await symlink(kit, link)
  const calls: unknown[] = []
  const target = { root, primary, key: 'card', head: HEAD, projectId: 'r', projectLabel: 'P', worktree: 'W',
    primaryId: 'primary', id: 'tree', identity: 'instance' }
  const managed = { ORCA_DISPATCH_ID: 'ctx_123' }
  assert.equal(coordinatorProcess(managed), false)
  const managedRunner = createUnlockRunner(home, managed, () => assert.fail('managed worker launched Kit'))
  assert.equal(await managedRunner.ready(), false)
  assert.equal(await managedRunner.run(target, REASON, 'continue'), 'refused')
  const runner = createUnlockRunner(home, { unrelated: 'secret' }, (file, args, options, cb) => {
    calls.push({ file, args, argsLength: args.length, env: options.env, cwd: options.cwd, shell: options.shell })
    cb(null, `CROSS_REVIEW_UNLOCKED repo=${root} head=${HEAD} prior_failures=3 unlocks_used=1/2\n`, '')
  })
  assert.equal(await runner.ready(), true)
  assert.equal(await runner.run(target, REASON, 'continue'), 'acknowledged')
  assert.deepEqual(calls, [{
    file: '/usr/bin/sandbox-exec',
    args: ['-p', '(version 1) (allow default) (deny network*)', kit, 'review', 'unlock', '--repo', root, '--action', 'continue', '--reason', REASON], argsLength: 11,
    env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', GIT_ALLOW_PROTOCOL: 'file',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false', PYTHONDONTWRITEBYTECODE: '1' }, cwd: primary, shell: false
  }])
  assert.equal(await runner.run({ ...target, primary: root }, REASON), 'refused')
  assert.equal(await runner.run(target, '--force-human'), 'refused')
  assert.equal(calls.length, 1)
  for (const env of [{ ORCA_TERMINAL_HANDLE: 'structworker_fixture' }, { ORCA_STRUCTURED_SESSION: 's' },
    { ORCA_AGENT_SESSION_TOOL_TOKEN: 's' }, { ORCA_REVIEW_METRICS_FILE: '/elsewhere' }]) {
    assert.equal(coordinatorProcess(env), false)
    const blocked = createUnlockRunner(home, env, () => { throw new Error('must not launch') })
    assert.equal(await blocked.ready(), false)
    assert.equal(await blocked.run(target, REASON), 'refused')
  }
}))

test('one owner receives the nonce and confirm consumes it before any asynchronous check', () => withHome(async (home) => {
  const { root, primary, metrics } = await setup(home)
  const h = bridge()
  const target = { root, primary, key: 'card', head: HEAD, projectId: 'r', projectLabel: 'P', worktree: 'W',
    primaryId: 'primary', id: 'tree', identity: 'instance' }
  const active = await unlockMetrics(home, metrics, root)
  assert.ok(active)
  let time = Date.now()
  let readBlocked: Promise<void> | null = null
  let calls = 0
  let refresh = 0
  let possible = true
  let recordedAction = 'premise-reset'
  const actions: string[] = []
  const guard = registerUnlock(h.api, {
    get: (key, revision) => key === 'card' && revision === 8 ? target : undefined,
    async read() {
      if (readBlocked) await readBlocked
      return possible ? { head: HEAD, audit: 'audit', metrics: active } : null
    },
    async observe() {
      return { head: HEAD, metrics: await unlockMetrics(home, metrics, root) }
    },
    async run(received, reason, action) {
      actions.push(action)
      calls += 1
      assert.deepEqual(received, target)
      assert.equal(reason, REASON)
      await appendFile(metrics, JSON.stringify({ ...resetRow(received, reason), action: recordedAction }) + '\n')
      return 'acknowledged'
    },
    refresh: () => { refresh += 1 },
    now: () => time
  })
  try {
    const prepare = () => h.request('swarm.unlock.prepare', { revision: 8, key: 'card' })
    const send = (token: string, reason = REASON, owner = OWNER) =>
      h.request('swarm.unlock.confirm', { token, reason, confirmed: true }, owner)
    assert.equal(await h.request('swarm.unlock.prepare', { revision: 8, key: 'card' }, 'orca-cli'), 'invalid')
    assert.equal(await send('forged'), 'stale')
    assert.equal(await prepare(), 'armed')
    const first = h.challenge()
    assert.equal(await send(first.token, REASON, OTHER), 'stale')
    assert.equal(await h.request('swarm.unlock.confirm', { token: first.token, reason: REASON, confirmed: true, path: root }), 'invalid')
    assert.equal(await send(first.token, '   '), 'invalid')
    assert.equal(await send(first.token), 'stale')
    assert.equal(await prepare(), 'armed')
    assert.equal(await h.request('swarm.unlock.confirm', {
      token: h.challenge().token, reason: REASON, confirmed: false
    }), 'invalid')
    assert.equal(await send(h.challenge().token, '理由只有七个字'), 'invalid')
    assert.equal(await prepare(), 'armed')
    const second = h.challenge()
    assert.equal(await h.request('swarm.unlock.cancel', { token: second.token }), 'cancelled')
    assert.equal(await send(second.token), 'stale')
    assert.equal(await prepare(), 'armed')
    const third = h.challenge()
    time = third.expiresAt
    assert.equal(await send(third.token), 'stale')
    assert.equal(await prepare(), 'armed')
    guard.invalidate()
    assert.equal(await send(h.challenge().token), 'stale')
    assert.equal(await prepare(), 'armed')
    possible = false
    assert.equal(await send(h.challenge().token), 'stale')
    possible = true
    assert.equal(calls, 0)
    assert.equal(await prepare(), 'armed')
    let resume!: () => void
    readBlocked = new Promise((resolve) => { resume = resolve })
    const token = h.challenge().token
    const firstCall = send(token, ' ' + REASON + ' ')
    assert.equal(await send(token), 'busy')
    assert.equal(await prepare(), 'busy')
    resume()
    assert.equal(await firstCall, 'done')
    assert.equal(await send(token), 'stale')
    assert.equal(calls, 1)
    assert.equal(refresh, 1)
    assert.deepEqual(actions, ['premise-reset'])
    readBlocked = null
    const confirmAction = (action: string) => h.request('swarm.unlock.confirm', {
      token: h.challenge().token, reason: REASON, confirmed: true, action
    })
    const before = active.rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(metrics, before)
    assert.equal(await prepare(), 'armed')
    assert.equal(await confirmAction('human-override'), 'invalid')
    assert.equal(await confirmAction('continue'), 'uncertain')
    await writeFile(metrics, before)
    assert.equal(await prepare(), 'armed')
    recordedAction = 'continue'
    assert.equal(await confirmAction('continue'), 'done')
    assert.deepEqual(actions, ['premise-reset', 'continue', 'continue'])
    assert.ok(!JSON.stringify(h.events).includes(REASON))
  } finally { guard.dispose() }
}))

test('a canvas can arm only its own challenge, and another frame cannot confirm it', () => withHome(async (home) => {
  const { root, primary, metrics } = await setup(home)
  const active = await unlockMetrics(home, metrics, root)
  assert.ok(active)
  const h = bridge()
  const target = { key: 'card', root, primary, head: HEAD, projectId: 'r', projectLabel: 'P',
    worktree: 'W', primaryId: 'primary', id: 'tree', identity: 'instance' }
  let calls = 0
  const guard = registerUnlock(h.api, {
    get: () => target, read: async () => ({ head: HEAD, audit: 'test', metrics: active }),
    observe: async () => ({ head: HEAD, metrics: active }), refresh: () => {},
    run: async () => { calls += 1; return 'refused' }
  })
  try {
    const prepare = { key: 'card', revision: 1 }
    assert.equal(await h.request('swarm.unlock.prepare', prepare, OWNER, 'editor', 'wrong-editor'), 'invalid')
    assert.equal(await h.request('swarm.unlock.prepare', prepare, OWNER, 'editor'), 'armed')
    const token = h.challenge().token
    const confirm = { token, reason: REASON, confirmed: true }
    assert.equal(await h.request('swarm.unlock.confirm', confirm, OTHER), 'stale')
    assert.equal(await h.request('swarm.unlock.confirm', confirm, OTHER, 'editor'), 'stale')
    assert.equal(calls, 0)
    assert.equal(await h.request('swarm.unlock.confirm', confirm, OWNER, 'editor'), 'refused')
    assert.equal(await h.request('swarm.unlock.confirm', confirm, OWNER, 'editor'), 'stale')
    assert.equal(calls, 1)
  } finally {
    guard.dispose()
  }
}))

test('the Worker re-reads real linked HEAD, metrics, local identity and the primary workspace before execution', () => withHome(async (home) => {
  const { root, primary, git, metrics } = await setup(home)
  await writeFile(join(primary, 'AGENTS.md'), '# Orca + pstack\n')
  const audit = join(root, '.audit')
  const dispatch = join(audit, 'dispatch-context.json')
  const valid = '{"issue_ref":"#31a","tier":"L3"}'
  await mkdir(audit)
  await writeFile(dispatch, valid)
  const scopedFailure = (id: string, premise_suspect?: string) =>
    ({ ...failure(root, id), issue_ref: ' #31A ', premise_suspect })
  const scopedReset = { repo: root, head: HEAD, issue_ref: '31a', status: 'CIRCUIT_UNLOCK',
    verdict: 'RESET', verified_at: nowTime() }
  const rows = (...entries: object[]) => entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
  const foreign = [{ ...scopedReset, issue_ref: '#30', status: 'VERIFIED', verdict: 'PASS' },
    { ...scopedReset, issue_ref: '#30' }, { ...scopedReset, issue_ref: '#30' }]
  const baseline = rows(scopedFailure('1'), scopedFailure('2', 'Current proof assumes the wrong target'), ...foreign)
  await writeFile(metrics, baseline)
  const id = 'repo-fixture'
  const mainId = 'identity:main-key'
  const childId = 'identity:child-key'
  const project = { id, path: primary, kind: 'git', hostId: 'local', name: '演示项目' }
  const main = { id: 'main', repoId: id, path: primary, hostId: 'local', isMainWorktree: true, isBare: false, isArchived: false,
    identity: { key: 'main-key', executionHostId: 'local', instanceId: 'main' }, instanceId: 'main', head: OLD }
  const child = { ...main, id: 'child', path: root, displayName: '演示切片', isMainWorktree: false, head: HEAD,
    identity: { key: 'child-key', executionHostId: 'local', instanceId: 'child' }, instanceId: 'child' }
  let focused = mainId
  let cliChild = child
  let available = true
  let called = 0
  let uncertain = true
  let switchIssue = false
  const runner: UnlockRunner = {
    ready: async () => available,
    async run(target, reason, action) {
      called += 1
      if (uncertain) return 'unknown'
      await appendFile(metrics, rows({ ...resetRow(target, reason), issue_ref: '#31a', action }))
      return 'acknowledged'
    }
  }
  const h = bridge((method) => {
    if (method === 'project.list') return { projects: [project] }
    if (method === 'workspace.list') return { workspaces: [
      { id: mainId, projectId: id, hostId: 'local', kind: 'worktree', path: primary },
      { id: childId, projectId: id, hostId: 'local', kind: 'worktree', path: root }
    ] }
    if (method === 'workspace.readContext') return { workspaceId: focused }
    if (method === 'agents.list') return { agents: [] }
    return { ok: true }
  })
  const stop = activateWorker(h.api, {
    home, watch: async () => {}, unlock: runner,
    evidence: async (...args) => {
      const evidence = await readEvidence(...args)
      if (switchIssue && args[0] === root) {
        switchIssue = false
        await writeFile(dispatch, '{"issue_ref":"#30","tier":"L3"}')
      }
      return evidence
    },
    cli: async (query) => query.kind === 'trees' ? { hostScope: { hostIds: ['local'] }, truncated: false, worktrees: [main, cliChild] } :
        { workers: [], scope: { source: 'all' }, page: { total: 0 } }
  })
  const snapshot = () => h.request('swarm.refresh', undefined) as Promise<Snapshot>
  const send = (action = 'premise-reset') => h.request('swarm.unlock.confirm', {
    token: h.challenge().token, reason: REASON, confirmed: true, action
  })
  async function arm() {
    const state = await snapshot()
    const slice = state.slices.find((item) => item.label === '演示切片')
    assert.equal(slice?.unlockable, true)
    assert.equal(slice.circuitOpen, true)
    assert.equal(slice.failures, 2)
    assert.equal(slice.unlocksUsed, 0)
    assert.ok(state.alerts.some((alert) => alert.slice === slice.key && alert.kind === 'circuit'))
    assert.equal(await h.request('swarm.unlock.prepare', { key: slice.key, revision: state.revision }), 'armed')
  }

  try {
    focused = childId
    assert.equal((await snapshot()).slices.some((slice) => slice.unlockable), false)
    focused = mainId
    available = false
    assert.equal((await snapshot()).slices.some((slice) => slice.unlockable), false)
    available = true
    const assertQuota = async (used: number | null) => {
      const state = await snapshot()
      const slice = state.slices.find((item) => item.label === '演示切片')!
      assert.equal(slice.unlocksUsed, used)
      assert.equal(slice.unlockable, false)
      assert.equal(await h.request('swarm.unlock.prepare', { key: slice.key, revision: state.revision }), 'stale')
    }
    switchIssue = true
    await assertQuota(null)
    await writeFile(dispatch, valid)
    for (const premise of ['NONE', '<placeholder>', '无前提冲突', undefined]) {
      await writeFile(metrics, rows(scopedFailure('1', 'Older premise'), scopedFailure('2', premise),
        { ...failure(root, 'x'), issue_ref: '#30' }))
      await assertQuota(0)
      assert.equal((await snapshot()).alerts.some((alert) => alert.kind === 'circuit'), false)
    }
    await writeFile(metrics, baseline)
    for (const broken of ['{', '{"issue_ref":31}', '{"issue_ref":"31a","tier":"broken"}']) {
      await writeFile(dispatch, broken)
      assert.equal(await unlockMetrics(home, metrics, root), null)
      await assertQuota(null)
    }
    await writeFile(dispatch, valid)
    await arm()
    await writeFile(dispatch, '{"issue_ref":"#30","tier":"L3"}')
    assert.equal(await send(), 'stale')
    await writeFile(dispatch, valid)
    await writeFile(metrics, '{bad record}\n' + baseline)
    await assertQuota(null)
    const oldReset = rows(scopedReset)
    await writeFile(metrics, oldReset.repeat(2) + baseline)
    await assertQuota(2)
    await writeFile(metrics, baseline)
    await arm()
    await writeFile(metrics, oldReset.repeat(2) + baseline)
    assert.equal(await send(), 'stale')
    assert.equal(called, 0)
    await writeFile(metrics, baseline)
    await arm()
    await writeFile(join(git, 'HEAD'), OLD)
    assert.equal(await send(), 'stale')
    await writeFile(join(git, 'HEAD'), HEAD)
    await arm()
    focused = 'unrelated-project'
    assert.equal(await send(), 'stale')
    focused = mainId
    await arm()
    cliChild = { ...child, identity: { ...child.identity, key: 'replacement' } }
    assert.equal(await send(), 'stale')
    cliChild = child
    await arm()
    await appendFile(metrics, rows(scopedFailure('4')))
    assert.equal(await send(), 'stale')
    await writeFile(metrics, baseline)
    assert.equal(called, 0)
    await arm()
    assert.equal(await send(), 'uncertain')
    assert.equal(await send(), 'stale')
    assert.equal(called, 1)
    uncertain = false
    for (const action of ['premise-reset', 'continue']) {
      await writeFile(metrics, baseline)
      await arm()
      assert.equal(await send(action), 'done')
      assert.equal((await snapshot()).slices.some((slice) => slice.unlockable), false)
    }
    assert.equal(called, 3)
  } finally { stop() }
}))

test('Kit audit reads are constrained before handing over a checkout', () => withHome(async (home) => {
  const { root } = await setup(home)
  const outside = join(home, 'outside')
  const audit = join(root, '.audit')
  await mkdir(outside)
  await symlink(outside, audit)
  assert.equal(await unlockAudit(root), null)
  await rm(audit)
  await mkdir(audit)
  const id = 'aabbccddeeff'
  const pre = join(audit, `cross-review-pre-${HEAD.slice(0, 12)}-${id}.json`)
  const report = join(audit, `cross-review-report-${HEAD.slice(0, 12)}-${id}.md`)
  await writeFile(pre, JSON.stringify({ head: HEAD, review_id: id, repo: root, report_path: join(outside, 'private') }))
  assert.equal(await unlockAudit(root), null)
  await writeFile(pre, JSON.stringify({ head: HEAD, review_id: id, repo: root, report_path: report }))
  await writeFile(report, 'CROSS_REVIEW_VERDICT: FAIL')
  await symlink(pre.split('/').at(-1)!, join(audit, `cross-review-pre-${HEAD.slice(0, 12)}.json`))
  assert.ok(await unlockAudit(root))
}))
