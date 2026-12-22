import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { cliArguments, cliEnvironment } from './local.ts'
import type { CliQuery, ReadCli } from './local.ts'
import { githubRepository, projectWorkspace, readOrchestration, readRunDetails, readyPr, watchPrReadiness } from './orchestration.ts'
import { historyInboxRuns, readInbox, swarmView, watchPrHandoff } from './swarm.ts'
import { parseMetrics } from './evidence.ts'
import { emptySnapshot } from './protocol.ts'
import { buildDispatchGroups, openInterventions } from './views/format.ts'

const at = Date.now() - 10_000
const project = 'repo-a'
const current = '/Users/example/project'
const deleted = '/Users/example/project-old'
const other = '/Users/example/project-other'
const main = `${project}::${current}`
const removed = `${project}::${deleted}`

test('ready comments verify normalized GitHub repository and PR identities', () => {
  const config = '[remote "origin"]\n  url = git@github.com:Demo/Panel.git\n' +
    '[remote "upstream"]\n  url = https://github.com/Other/Panel.git\n'
  const repo = githubRepository('local-project', config)
  assert.equal(repo, 'demo/panel')
  assert.equal(githubRepository('github:Acme/Panel', config), 'acme/panel')
  assert.equal(readyPr('[ready] https://github.com/DEMO/Panel/pull/30 CI green; awaiting Gate 2', 30, repo), true)
  assert.equal(readyPr('[ready] Other/Panel#30 CI green; awaiting Gate 2', 30, repo), false)
  assert.equal(readyPr('[ready] https://github.com.evil/Demo/Panel/pull/30 CI green; awaiting Gate 2', 30, repo), false)
})

test('Gate 2 requires a watch receipt for the current GitHub repository, PR and commit', () => {
  const head = 'b'.repeat(40)
  const comment = '[ready] Demo/Panel#30 CI green; awaiting Gate 2'
  const armed = { status: 'armed', generation: 1, pr_ref: 'demo/panel#30', head_sha: head, armed_at: at }
  const green = { ...armed, status: 'already_settled', ci_settled: true, required_checks_passed: true,
    merge_ready: true, review_requirements_satisfied: true, merge_state_status: 'CLEAN', checked_at: at }
  const read = (receipt: Record<string, unknown> | null, note: string | null = comment, repo: string | null = 'demo/panel') =>
    watchPrReadiness(receipt, note, 30, repo, head)
  for (const receipt of [null, {}, { ...armed, head_sha: null }, { ...green, head_sha: 'a'.repeat(40) }]) {
    assert.equal(read(receipt).status, 'unconfirmed')
    assert.equal(read(receipt).at, null)
  }
  assert.equal(read(armed, comment, null).status, 'unconfirmed')
  assert.equal(read({ ...green, head_sha: 'a'.repeat(40) }, null).status, 'unconfirmed')
  assert.equal(read(armed, '[ready] Other/Panel#30 CI green; awaiting Gate 2').status, 'waiting')
  assert.equal(read({ ...armed, pr_ref: 'other/panel#30' }).status, 'unconfirmed')
  assert.equal(read({ ...armed, pr_ref: 'demo/panel#31' }).status, 'unconfirmed')
  assert.equal(read({ ...armed, generation: 0 }).status, 'unconfirmed')
  assert.equal(read({ ...green, pr_state: 'MERGED' }).status, 'closed')
  assert.equal(read({ ...green, required_checks_passed: false }).status, 'waiting')
  assert.equal(read(armed).status, 'ready')
  assert.equal(read(armed, null).armedAt, at)
  assert.equal(read(green, null).status, 'ready')
  assert.equal(read(green, null).at, at)
  assert.equal(read({ ...green, merge_ready: false, review_requirements_satisfied: false }).status, 'restricted')
  assert.equal(read({ ...green, merge_state_status: 'BLOCKED' }).mergeRestriction, 'BLOCKED')
  assert.equal(read({ ...green, merge_state_status: '•' }).status, 'restricted')
})
const foreign = `${project}-foreign::${other}`
const run = 'run_shared'
const history = 'run_deleted'
const key = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24)
const signal = new AbortController().signal
const worker = (runId: string, workspace: string, id: string) => ({
  runId, dispatchId: `ctx_${id}`, taskId: `task_${id}`, agentTerminalHandle: `structworker_${id}`,
  resource: { worktreeId: workspace },
  projection: { host: { id: 'local' }, workspace: { id: workspace }, provider: { id: 'codex', model: 'gpt-6' }, stage: { activity: 'working' } }
})

test('watch-pr accepts only project-scoped handoffs and binds unique child PRs', () => {
  const repository = 'demo/panel'
  const watcher = 'orca_session_id:abc00001-0000-0000-0000-000000000001'
  const coordinator = 'term_fixture_coordinator'
  const observedRun = {
    id: run, exclusive: true, foreignHandles: new Set<string>(), coordinator, goal: null, at,
    tasks: [], members: [], taskWorkspaces: new Set<string>(), waitingGate1: []
  }
  const mail = {
    from_handle: watcher, to_handle: `run:${run}`, type: 'HANDOFF', created_at: at, sequence: 1,
    subject: '[ready] DEMO/Panel#30 CI green', body: 'HEAD `abcdef0`', payload: null
  }
  const slices = [{ key: 'coord', main: true, pr: 30 }, { key: 'child', main: false, pr: 30 }]
  const board = (row = mail, observation = observedRun, repo: string | null = repository, trees = slices) =>
    swarmView({ state: 'available', runs: [observation], members: [], runCount: 1 }, run, new Map(), parseMetrics(null),
      new Map([[run, [row]]]), key, true, undefined, { repository: repo, slices: trees }).board
  assert.deepEqual(board().map(({ from, sliceKey }) => [from, sliceKey]), [['@watch-pr', 'child']])
  assert.equal(board({ ...mail, to_handle: coordinator, subject: '', body: '[ready-no-ci] https://github.com/demo/panel/pull/30' })[0]?.sliceKey, 'child')
  assert.equal(board(mail, observedRun, repository, [...slices, { ...slices[1], key: 'duplicate' }])[0]?.sliceKey, null)
  for (const row of [
    { ...mail, type: 'message' }, { ...mail, to_handle: 'run:another' }, { ...mail, subject: 'Unrecognized handoff' },
    { ...mail, run_id: 'run_foreign' }, { ...mail, subject: '[ready] other/panel#30' },
    { ...mail, body: '[ready] other/panel#30' }
  ]) assert.deepEqual(board(row), [])
  assert.deepEqual(board(mail, observedRun, null), [])
  assert.deepEqual(board(mail, { ...observedRun, exclusive: false }), [])
  for (const handle of [watcher, watcher.slice('orca_session_id:'.length), mail.to_handle]) {
    assert.deepEqual(board(mail, { ...observedRun, foreignHandles: new Set([handle]) }), [])
  }
})

test('unbound watch receipts require a current SHA in the latest status handoff', () => {
  const repo = 'demo/panel'
  const head = 'abcdef0123456789012345678901234567890123'
  const receipt = { pr_ref: `${repo}#30`, generation: 1, status: 'armed' }
  const comment = `[ready] ${repo}#30 CI green; awaiting Gate 2`
  const observation = { id: run, exclusive: true, coordinator: null, at, goal: null,
    foreignHandles: new Set<string>(), tasks: [], members: [], taskWorkspaces: new Set<string>(), waitingGate1: [] }
  const message = (body: string, sequence = 1, tag = 'ready', pr = 30) => watchPrHandoff(observation, {
    from_handle: 'orca_session_id:abc00001-0000-0000-0000-000000000001', to_handle: `run:${run}`, type: 'handoff',
    sequence, created_at: at, subject: `[${tag}] ${repo}#${pr}`, body
  }, repo)!
  const read = (...messages: ReturnType<typeof message>[]) => watchPrReadiness(receipt, comment, 30, repo, head, messages)
  const green = message('提交： `ABCDEF01`')
  assert.equal(read(green).status, 'ready')
  assert.equal(read(message(`Verified ${head}`)).status, 'ready')
  for (const body of ['HEAD abcdef', 'verified abcdef0 in prose', `HEAD abcdef0; old commit ${'b'.repeat(40)}`,
    'HEAD abcdef0 and 提交: ffffffff']) {
    assert.equal(read(message(body)).status, 'unconfirmed', body)
  }
  assert.equal(read(message(`HEAD ${head}`, 1, 'ready', 31)).status, 'unconfirmed')
  assert.equal(read(green, message('No CI', 2, 'ready-no-ci')).status, 'ready')
  assert.equal(read(green, message('timed out', 2, 'watch-timeout')).status, 'unconfirmed')
  assert.equal(read(green, message('blocked', 2, 'ci-blocked')).status, 'unconfirmed')
  assert.equal(watchPrReadiness({ ...receipt, status: 'cancelled' }, comment, 30, repo, head, [green]).status, 'unconfirmed')
  assert.equal(watchPrReadiness({ ...receipt, head_sha: 'f'.repeat(40) }, comment, 30, repo, head, [green]).status, 'unconfirmed')
})

test('worker stage fallback preserves explicit activity and maps startup, queue and blocked states', async () => {
  const rows = [
    ['dispatched', {}, 'working'], ['starting', {}, 'working'], ['launching', {}, 'working'],
    ['queued', {}, 'waiting'], ['pending', {}, 'waiting'], ['dispatched', { worker: 'waiting' }, 'waiting'],
    ['dispatched', { dispatch: 'blocked' }, 'blocked'], ['running', { activity: 'waiting' }, 'waiting'],
    ['failed', { activity: 'working' }, 'done'], ['unknown', {}, 'unknown']
  ] as const
  const workers = rows.map(([dispatchStatus, stage], index) => {
    const row = worker(run, main, String(index))
    return { ...row, dispatchStatus, projection: { ...row.projection, provider: null, stage } }
  })
  const result = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers }
    if (query.kind === 'run') return { run: { id: run } }
    if (query.kind === 'tasks') return { runId: run, tasks: [] }
    if (query.kind === 'gates') return { runId: run, gates: [] }
    return {}
  }, project, signal)
  assert.deepEqual(result.members.map(({ state }) => state), rows.map(([, , expected]) => expected))
})

async function readHistory(cli: ReadCli) {
  const facts = await readOrchestration(cli, project, signal)
  return readRunDetails(cli, signal, facts, historyInboxRuns(facts, null))
}

test('worker pagination retains retired project Runs and rejects foreign rows, summaries and mail', async () => {
  const firstPage = Array.from({ length: 100 }, (_, i) => worker('run_unrelated', foreign, `other_${i}`))
  const calls: CliQuery[] = []
  const cli = async (query: CliQuery): Promise<Record<string, unknown>> => {
    calls.push(query)
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: query.cursor ?
      [worker(run, main, 'active'), worker(run, foreign, 'foreign'), worker(history, removed, 'retired'),
        { ...worker(run, foreign, 'conflicting'), resource: { worktreeId: main } }] : firstPage,
    page: { total: 104, hasMore: !query.cursor, nextCursor: query.cursor ? null : 'next-fixture' } }
    if (query.kind === 'runs') return { runs: [{ id: 'run_unrelated', objective: 'other project' }, { id: run }] }
    if (query.kind === 'run') return { run: {
      id: query.id, objective: query.id === run ? 'foreign goal' : 'Review /home/synthetic/demo sk-history-key', created_at: at
    } }
    if (query.kind === 'tasks') return { runId: query.id, tasks: query.id === run ? [
      { id: 'task_active', task_title: '实现功能 sk-title-secret', spec: 'See /home/another/demo.', status: 'running', deps: '["task_foreign"]', created_at: at },
      { id: 'task_foreign', task_title: 'foreign task' },
      { id: 'task_conflicting', task_title: 'conflicting task' },
      { id: 'task_unassigned', worktreeId: main, task_title: '项目任务', deps: '["task_active"]', created_at: at }
    ] : [{ id: 'task_retired', task_title: '修复已归档', created_at: at }] }
    if (query.kind === 'gates') return { runId: query.id, gates: [
      { task_id: 'task_active', status: 'pending', question: '[L3] Gate 1' },
      { task_id: 'task_foreign', status: 'pending', question: '[L3] Gate 1' }
    ] }
    const message = {
      run_id: run, created_at: at + 1500, from_handle: 'structworker_active', to_handle: `run:${run}`,
      thread_id: 'thread-private', type: 'worker_done', subject: 'Done ghp_example-secret',
      body: 'structworker_active started at /Users/another/repo',
      payload: JSON.stringify({ taskId: 'task_active', dispatchId: 'ctx_active', outcome: 'succeeded' })
    }
    return { messages: [
      { ...message, sequence: 1 }, { ...message, sequence: 1, subject: 'duplicate' },
      { ...message, sequence: 2, subject: 'follow-up', body: 'a'.repeat(900), to_handle: 'dispatch:ctx_active' },
      { ...message, sequence: 3, subject: 'foreign sender', from_handle: 'structworker_foreign' },
      { ...message, sequence: 4, subject: 'foreign payload', payload: '{"taskId":"task_foreign"}' },
      { ...message, sequence: 5, subject: 'foreign recipient', to_handle: 'structworker_conflicting' }
    ] }
  }
  const data = await readHistory(cli)
  assert.equal(data.state, 'available')
  assert.deepEqual(calls.filter(({ kind }) => kind === 'workers'), [{ kind: 'workers' }, { kind: 'workers', cursor: 'next-fixture' }])
  assert.deepEqual([...(data.runs.find(({ id }) => id === run)?.waitingGate1 ?? [])], [{ workspace: main, task: 'task_active', explicitL3: true }])
  assert.deepEqual(data.runs.map(({ id }) => id), [run, history])
  assert.ok(calls.every((call) => !('id' in call) || call.id !== 'run_unrelated'))
  assert.equal(projectWorkspace(project, main, foreign), null)
  assert.equal(projectWorkspace(project, foreign), null)
  const inbox = new Map([[run, await readInbox(cli, run, signal) ?? []]])
  const trees = new Map([[main, { path: current, label: 'main', jump: 'workspace' as const }]])
  const metric = (repo: string, status: string, verified_at: number, review_id = '123456abcdef') =>
    ({ repo, status, verified_at, review_id, tree_unchanged: true, reviewer_agent: 'antigravity',
      model: 'gemini-4-neon-high', verdict: { STARTED: 'PENDING', REJECTED: 'FAIL', CIRCUIT_UNLOCK: 'RESET' }[status] ?? 'PASS' })
  const metrics = parseMetrics({ partial: false, text: [
    metric(deleted, 'STARTED', at + 100),
    metric(deleted, 'REJECTED', at + 500),
    metric(deleted, 'VERIFIED', at + 1000),
    { ...metric(deleted, 'CIRCUIT_UNLOCK', at + 3000, ''), reason: 'Bearer private-auth /home/test/note' },
    { ...metric(deleted + '2', 'STARTED', at + 500), model: 'foreign-near-match' },
    { ...metric(other, 'VERIFIED', at + 1000), model: 'foreign-metric' }
  ].map((row) => JSON.stringify(row)).join('\n') })
  const all = swarmView(data, null, trees, metrics, inbox, key, true)
  assert.equal(all.runs[1].retired, true)
  assert.equal(all.selectedRun, null)
  assert.equal(all.goal, null)
  assert.deepEqual(all.board.map(({ sequence, type }) => sequence ?? type), ['CIRCUIT_UNLOCK', 2, 1, 'VERIFIED', 'REJECTED', 'STARTED'])
  const mail = all.board.find(({ sequence }) => sequence === 1)
  assert.equal(mail?.from, '@implementer')
  assert.equal(mail?.to, '@main')
  assert.equal(mail?.outcome, 'succeeded')
  assert.equal(mail?.body, '@implementer started at ~/repo')
  assert.equal(mail?.taskId, all.tasks.find(({ title }) => title.startsWith('实现'))?.id)
  assert.ok(mail?.dispatchId)
  assert.equal(all.threads.find(({ subject }) => subject === 'follow-up')?.posts.length, 2)
  assert.ok(all.roster.some(({ retired, label, jump }) => retired && label === 'project-old' && jump === null))
  assert.ok(all.roster.every(({ role }) => role !== 'reviewer'))
  assert.equal(all.tasks.length, 3)
  assert.ok(all.board.filter(({ kind }) => kind !== 'inbox').every(({ taskId, member, sliceKey }) => !taskId && !member && sliceKey === key(removed)))
  assert.equal(all.board.find(({ sequence }) => sequence === 2)?.truncated, true)
  assert.ok(all.graph.edges.some(({ kind }) => kind === 'dependency'))
  assert.deepEqual(all.graph.posts, [...all.board].reverse().map(({ at: time, id }) => ({ id, offsetMs: time - at })))
  assert.equal(all.graph.spanMs, 3000)
  assert.equal(new Set(all.graph.nodes.map(({ id }) => id)).size, all.graph.nodes.length)
  assert.ok(all.graph.edges.every(({ from, to }) => all.graph.nodes.some(({ id }) => id === from) && all.graph.nodes.some(({ id }) => id === to)))
  assert.ok(Buffer.byteLength(all.board.find(({ sequence }) => sequence === 2)?.body ?? '') <= 384)
  assert.doesNotMatch(JSON.stringify(all), /foreign|conflicting|sk-|ghp_|private-auth|\/Users|\/home|structworker_|thread-private|task_active|run_shared/)
  const old = swarmView(data, history, trees, metrics, inbox, key, true)
  assert.equal(old.selectedRun, key(history))
  assert.equal(old.goal, 'Review ~/demo [已脱敏]')
  assert.ok(old.board.every(({ sequence }) => sequence === null))
  assert.ok(old.roster.every(({ retired }) => retired))
})

test('partial inventories cannot erase observed foreign members, authorize mixed summaries or expose unverified mail', async () => {
  const queries: CliQuery[] = []
  const data = await readHistory(async (query) => {
    queries.push(query)
    if (query.kind === 'runs') return { runs: [{ id: run, objective: 'private objective' }, { id: history }] }
    if (query.kind === 'workers' && !query.id) return { scope: { source: 'all' }, page: { hasMore: true },
      workers: [worker(run, foreign, 'foreign'), worker(history, main, 'old')] }
    if (query.kind === 'workers') return { scope: { source: 'flag', run: query.id }, workers: [worker(query.id!, main, 'own')],
      truncated: query.id === history }
    if (query.kind === 'tasks') return { runId: run, tasks: [{ id: 'task_own' }] }
    if (query.kind === 'gates') return { runId: run, gates: [] }
    return { run: { id: run, objective: 'private objective' } }
  })
  assert.equal(data.state, 'partial')
  assert.ok(data.runs.every((row) => !row.exclusive && !row.goal))
  assert.ok(!queries.some((q) => q.kind === 'run' || (q.kind !== 'workers' && 'id' in q && q.id === history)))
  assert.deepEqual(historyInboxRuns(data, null).map(({ id }) => id), [run])
  const partial = await readInbox(async () => ({ messages: [{ type: 'question' }], page: { total: 2 } }), run, signal)
  assert.equal(partial, null)
})

test('only a complete run list can confirm removal when global workers are incomplete', async () => {
  for (const bound of [false, true]) for (const hasMore of [false, true]) {
    const result = await readOrchestration(async (q) => q.kind === 'runs'
      ? { runs: [], hasMore }
      : { scope: { source: bound ? 'bound' : 'all' }, workers: [], page: { hasMore: true } },
    project, signal, undefined, history)
    assert.equal(result.revokedRun, hasMore ? undefined : history)
    assert.equal(result.state, bound && !hasMore ? 'available' : 'partial')
  }
})

test('query args and pagination failure remain bounded and do not claim completeness', async () => {
  assert.deepEqual(cliArguments({ kind: 'inbox', id: run }), [
    'orchestration', 'inbox', '--run', run, '--limit', '200', '--full', '--environment', 'local', '--json'
  ])
  assert.deepEqual(cliArguments({ kind: 'workers', cursor: 'base64._=-' }), [
    'orchestration', 'worker-list', '--limit', '100', '--cursor', 'base64._=-', '--full', '--environment', 'local', '--json'
  ])
  assert.throws(() => cliArguments({ kind: 'workers', cursor: 'one\n--include-remote' }))
  assert.throws(() => cliArguments({ kind: 'inbox', id: '--remote' }))
  assert.equal(Object.hasOwn(cliEnvironment(), 'ORCA_AGENT_SESSION_TOOL_TOKEN'), false)
  let count = 0
  const data = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [worker(run, foreign, String(count++))],
      page: { nextCursor: String(count), hasMore: true } }
    return { runs: [] }
  }, project, signal)
  assert.equal(count, 5)
  assert.equal(data.state, 'partial')
  assert.deepEqual(data.runs, [])
})

test('a terminal-bound host falls back to explicit run queries, including run pagination', async () => {
  const calls: CliQuery[] = []
  const data = await readOrchestration(async (query) => {
    calls.push(query)
    if (query.kind === 'runs') return { runs: [{ id: 'run_not_project' }, { id: history }] }
    if (query.kind === 'workers') {
      if (!query.id) return { scope: { source: 'bound' }, workers: [worker('run_not_project', foreign, 'bound')] }
      const match = query.id === history
      return {
        scope: { source: 'flag', run: query.id },
        workers: match ? [worker(history, removed, query.cursor ? 'last' : 'first')] : [worker(query.id, foreign, 'foreign')],
        page: { nextCursor: match && !query.cursor ? 'next' : null }
      }
    }
    if (query.kind === 'run') return { run: { id: query.id } }
    if (query.kind === 'tasks') return { runId: query.id, tasks: [] }
    if (query.kind === 'gates') return { runId: query.id, gates: [] }
    throw new Error('unexpected CLI query')
  }, project, signal)
  assert.equal(data.state, 'available')
  assert.equal(data.members.length, 2)
  assert.deepEqual(data.runs.map(({ id }) => id), [history])
  assert.ok(calls.some((query) => query.kind === 'workers' && query.id === history && query.cursor === 'next'))
})

for (const source of ['bound', 'all'] as const) {
  test(`complete project Runs retain the objective and replies on a partial ${source} host`, async () => {
    const incomplete = 'run_partial'
    const mixed = 'run_mixed'
    const coordinator = 'term_fixture_coordinator'
    const projectWorkers = [worker(run, main, 'active'), worker(incomplete, main, 'partial'), worker(mixed, main, 'mixed')]
    const foreignIds = Array.from({ length: 16 }, (_, i) => `run_foreign_${i}`)
    const listed = [run, incomplete, mixed, ...foreignIds].map((id) => ({ id }))
    const calls: CliQuery[] = []
    let allPages = 0
    const data = await readHistory(async (query) => {
      calls.push(query)
      if (query.kind === 'runs') return { runs: listed }
      if (query.kind === 'workers') {
        if (query.id) {
          const own = projectWorkers.filter((row) => row.runId === query.id)
          const workers = query.id === mixed || !own.length ? [...own, worker(query.id, foreign, 'foreign')] : own
          return {
            workers, scope: { source: 'flag', run: query.id },
            page: query.id === incomplete ? { hasMore: true } : { total: workers.length }
          }
        }
        if (source === 'bound') return { scope: { source: 'bound' }, workers: [projectWorkers[0]] }
        allPages += 1
        return {
          scope: { source: 'all' }, workers: allPages === 1 ? projectWorkers : [worker('run_foreign_0', foreign, 'foreign')],
          page: { nextCursor: String(allPages), hasMore: true }
        }
      }
      if (query.kind === 'run') return { run: { id: query.id, objective: 'Project objective', coordinator_handle: coordinator } }
      if (query.kind === 'tasks') return { runId: query.id, tasks: [] }
      if (query.kind === 'gates') return { runId: query.id, gates: [] }
      throw new Error('unexpected CLI query')
    })
    assert.equal(data.state, 'partial')
    const complete = data.runs.find(({ id }) => id === run)
    assert.equal(complete?.exclusive, true)
    assert.equal(complete?.coordinator, coordinator)
    for (const id of [incomplete, mixed]) {
      const observation = data.runs.find((row) => row.id === id)
      assert.equal(observation?.exclusive, false)
      assert.equal(observation?.goal, null)
      assert.equal(observation?.coordinator, null)
    }
    const queried = calls.flatMap((query) => query.kind === 'workers' && query.id ? [query.id] : [])
    assert.deepEqual(queried, listed.map(({ id }) => id))
    assert.ok(calls.every((query) => !('id' in query) || query.kind === 'workers' || !foreignIds.includes(query.id ?? '')))
    const inbox = new Map([[run, [
      { sequence: 1, run_id: run, created_at: at, from_handle: `run:${run}`, to_handle: 'structworker_active', body: 'Run reply' },
      { sequence: 2, run_id: run, created_at: at, from_handle: coordinator, to_handle: 'structworker_active', body: 'Coordinator reply' }
    ]]])
    const view = swarmView(data, run, new Map(), parseMetrics(null), inbox, key, true)
    assert.equal(view.goal, 'Project objective')
    assert.deepEqual(view.board.map(({ body, from }) => [body, from]), [
      ['Coordinator reply', '@main'], ['Run reply', '@main']
    ])
  })
}

test('SQLite task timestamps and graph offsets are UTC in east and west timezones', () => {
  const start = Math.floor(Date.now() / 1000) * 1000 - 60_000
  const end = start + 45_000
  const sqliteStart = new Date(start).toISOString().slice(0, 19).replace('T', ' ')
  const member = {
    workspace: main, dispatch: 'ctx_active', task: 'task_active', run, session: null, terminal: null,
    handles: ['structworker_active'], since: null, role: 'member' as const, engine: null, model: null, state: 'done' as const
  }
  const data = {
    state: 'available' as const, members: [member], runCount: 1, runs: [{
      id: run, goal: null, at: null, coordinator: null, foreignHandles: new Set<string>(), members: [member], exclusive: true,
      waitingGate1: [], taskWorkspaces: new Set<string>(),
      tasks: [{ id: 'task_active', created_at: sqliteStart, completed_at: new Date(end).toISOString() }]
    }]
  }
  const inbox = new Map([[run, [{
    run_id: run, sequence: 1, created_at: new Date(end).toISOString(),
    from_handle: 'structworker_active', to_handle: `run:${run}`
  }]]])
  const original = process.env.TZ
  try {
    for (const [tz, sign] of [['Asia/Shanghai', -1], ['America/Los_Angeles', 1]] as const) {
      process.env.TZ = tz
      assert.equal(Math.sign(new Date(start).getTimezoneOffset()), sign)
      const view = swarmView(data, run, new Map(), parseMetrics(null), inbox, key, true)
      assert.equal(view.tasks[0].at, start, tz)
      assert.equal(view.tasks[0].completedAt, end, tz)
      assert.equal(view.graph.spanMs, 45_000, tz)
      assert.equal(view.graph.posts[0].offsetMs, 45_000, tz)
    }
  } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
})

test('task summaries use the latest scoped progress or completion and strip dispatch preambles', async () => {
  const id = 'run_summaries'
  const report = {
    provenance: 'worker_report', outcome: 'succeeded', messageId: 'msg_a1b2c3d4e5f6',
    reportedBy: 'structworker_abc', completedBy: 'structworker_abc', completedAt: at,
    subject: '审查结果', body: '修复已通过 msg_a1b2c3d4e5f6。后续进入终审。',
    filesModified: ['/Users/fixture/project/src/evidence.ts'], reportPath: '/Users/fixture/project/.audit/private.md'
  }
  const tasks = [
    { id: 'task_active', task_title: '[Task] Read ~/.agents/skills/pstack-poteto-mode/worker.md before anything else.',
      spec: '先阅读仓库 AGENTS.md。\n实现运行隔离。', status: 'running' },
    { id: 'task_finished', title: '[Task]\n修复熔断统计', spec: 'Read ~/.agents/skills/worker.md first.\n修复计数。',
      status: 'succeeded', completed_at: at + 4, result: 'Use worker outcome first.' },
    { id: 'task_fallback', title: '补齐状态', status: 'completed', result: '全部状态已覆盖。还有一个补充说明。' },
    { id: 'task_undispatched', title: '[Task]', status: 'pending',
      spec: 'Read ~/.agents/skills/pstack-poteto-mode/worker.md before anything else.\n[Task]\n## 任务目标\n补齐归属测试。' },
    { id: 'task_encoded', title: '解析结果', status: 'completed', result: JSON.stringify(report) },
    { id: 'task_structured', title: '读取主题', status: 'completed', result: { ...report, body: 42, subject: '复核 task_1234abcdefed。' } },
    { id: 'task_metadata', title: '保留任务动作', spec: '验证回执完整性。', status: 'completed',
      result: JSON.stringify({ ...report, body: ' ', subject: null }) },
    { id: 'task_malformed', title: '损坏结果', status: 'completed', result: '{"messageId":"msg_a1b2c3d4e5f6",' },
    { id: 'task_array', title: '数组结果', status: 'completed', result: JSON.stringify([report]) }
  ]
  const workers = tasks.map((task) => worker(id, main, task.id.slice('task_'.length)))
  const data = await readHistory(async (query) => {
    if (query.kind === 'workers') return { workers, scope: { source: 'all' }, page: { total: workers.length } }
    if (query.kind === 'runs') return { runs: [{ id }] }
    if (query.kind === 'run') return { run: { id, coordinator_handle: 'coordinator' } }
    if (query.kind === 'gates') return { runId: id, gates: [] }
    if (query.kind === 'tasks') return { runId: id, tasks }
    throw new Error('unexpected CLI query')
  })
  const mail = (sequence: number, name: string, type: string, body: string) => ({
    sequence, created_at: at + sequence, from_handle: `structworker_${name}`, to_handle: 'coordinator',
    type, body, payload: { taskId: `task_${name}` }
  })
  const inbox = new Map([[id, [
    mail(1, 'active', 'note', 'An older progress report.'),
    mail(2, 'active', 'message', '已完成归属判定。还在补主列表测试。'),
    mail(3, 'finished', 'worker_done', '修复计数并验证。后续待审。'),
    mail(4, 'finished', 'message', 'A later unrelated discussion.'),
    mail(5, 'active', 'dispatch', 'Ignored dispatch boilerplate.')
  ]]])
  const view = swarmView(data, id, new Map(), parseMetrics(null), inbox, key, true)
  assert.deepEqual(view.tasks.map(({ title, summary }) => [title, summary]), [
    ['实现运行隔离。', '已完成归属判定。'],
    ['修复熔断统计', '修复计数并验证。'],
    ['补齐状态', '全部状态已覆盖。'],
    ['补齐归属测试。', '补齐归属测试。'],
    ['解析结果', '修复已通过 [已脱敏]。'],
    ['读取主题', '复核 [已脱敏]。'],
    ['保留任务动作', '验证回执完整性。'],
    ['损坏结果', '损坏结果'],
    ['数组结果', '数组结果']
  ])
  assert.doesNotMatch(JSON.stringify(view), /msg_a1b2c3d4e5f6|task_1234abcdefed|structworker_abc|worker_report|private\.md|filesModified/)
})

test('worker.md preamble task_title falls back to clean Markdown heading or sentence from spec', async () => {
  const id = 'run_preambles'
  const tasks = [
    {
      id: 'task_goal_heading',
      task_title: 'Read ~/.agents/skills/pstack-poteto-mode/worker.md before anything else.',
      spec: 'Read ~/.agents/skills/pstack-poteto-mode/worker.md before anything else.\n\n## 任务目标（Issue #10 · L2：修复已救援任务误报受阻）\n\n在独立子工作树完成修复。',
      status: 'running'
    },
    {
      id: 'task_md_heading',
      task_title: 'Read /Users/fixture/ops/official-pstack/build/skills/poteto-mode/worker.md before anything else.',
      spec: 'Read /Users/fixture/ops/official-pstack/build/skills/poteto-mode/worker.md before anything else.\n\n### 修复右侧栏工作台\n补充回归验证。',
      status: 'completed'
    },
    {
      id: 'task_empty_fallback',
      task_title: 'Read ~/.agents/skills/pstack-poteto-mode/worker.md before anything else.',
      spec: 'Read ~/.agents/skills/pstack-poteto-mode/worker.md before anything else.',
      status: 'pending'
    }
  ]
  const workers = tasks.map((task) => worker(id, main, task.id.slice('task_'.length)))
  const data = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { workers, scope: { source: 'all' }, page: { total: workers.length } }
    if (query.kind === 'runs') return { runs: [{ id }] }
    if (query.kind === 'run') return { run: { id, coordinator_handle: 'coordinator' } }
    if (query.kind === 'gates') return { runId: id, gates: [] }
    if (query.kind === 'tasks') return { runId: id, tasks }
    throw new Error('unexpected CLI query')
  }, project, signal)
  const view = swarmView(data, id, new Map(), parseMetrics(null), new Map(), key, true)
  assert.deepEqual(view.tasks.map((t) => t.title), [
    'Issue #10 · L2：修复已救援任务误报受阻',
    '修复右侧栏工作台',
    '任务'
  ])
  assert.doesNotMatch(JSON.stringify(view), /worker\.md|before anything else|\/Users/)
})

test('reused-worktree supersession survives retention and focused historical mail', async () => {
  const old = 'run_attempt_old'
  const latest = 'run_attempt_new'
  const docs = (id: string, isOld: boolean) => ({
    id, created_at: at + (isOld ? 0 : 5000)
  })
  const result = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [
      { ...worker(old, main, 'old'), dispatchStatus: 'failed' },
      { ...worker(latest, main, 'new'), dispatchStatus: 'released' }
    ] }
    if (query.kind === 'runs') return { runs: [docs(latest, false), docs(old, true)] }
    if (query.kind === 'run') return { run: docs(query.id, query.id === old) }
    if (query.kind === 'tasks') return { runId: query.id, tasks: query.id === old
      ? [{ id: 'task_old', status: 'failed', created_at: at, completed_at: at + 1000 }]
      : [{ id: 'task_new', status: 'done', created_at: at + 5000, completed_at: at + 6000 }] }
    return { runId: 'id' in query ? query.id : null, gates: [] }
  }, project, signal)
  const inbox = new Map([[old, [{ sequence: 1, type: 'escalation', created_at: at + 500,
    body: '旧尝试受阻上报', from_handle: 'structworker_old', to_handle: `run:${old}`, payload: { taskId: 'task_old' }
  }]]])
  const trees = new Map([[main, { label: 'reused', path: null, jump: null }]])
  for (const selection of [null, old]) {
    const pending = new Set<string>()
    const pendingSlices = new Set<string>()
    const snapshot = { ...emptySnapshot(), ...swarmView(result, selection, trees, parseMetrics(null),
      inbox, key, true, undefined, undefined, pending, pendingSlices) }
    assert.equal(snapshot.board[0]?.pending, false)
    assert.equal(snapshot.tasks.find(({ state }) => state === 'failed')?.superseded, true)
    assert.deepEqual(openInterventions(snapshot), [])
    assert.equal(pending.size, 0)
    assert.equal(pendingSlices.size, 0)
  }
})

test('a join beyond the task and dependency display caps keeps its two parent jobs independent', async () => {
  const done = Array.from({ length: 46 }, (_, i) => ({ id: `done_${i}`, workspaceId: main, status: 'done' }))
  const result = await readOrchestration(async (q) => {
    if (q.kind === 'workers') return { scope: { source: 'all' }, workers: [
      { ...worker(run, main, 'first'), dispatchStatus: 'failed' },
      { ...worker(run, main, 'second'), dispatchStatus: 'released' }
    ] }
    if (q.kind === 'runs') return { runs: [{ id: run }] }
    if (q.kind === 'tasks') return { runId: run, tasks: [
      { id: 'task_first', title: '独立失败', status: 'failed', created_at: at, completed_at: at + 100 },
      { id: 'task_second', status: 'done', created_at: at + 200, completed_at: at + 300 }, ...done,
      { id: 'join', workspaceId: main, status: 'done', deps: [...done.slice(0, 6).map((t) => t.id), 'task_first', 'task_second'] }
    ] }
    return { runId: run, gates: [] }
  }, project, signal)
  const inbox = new Map([[run, [{ sequence: 1, type: 'escalation', created_at: at + 50,
    from_handle: 'structworker_first', to_handle: `run:${run}`, payload: { taskId: 'task_first' } }]]])
  const trees = new Map([[main, { label: 'child', path: null, jump: null }]])
  const snapshot = { ...emptySnapshot(), ...swarmView(result, null, trees, parseMetrics(null), inbox, key, true) }
  assert.equal(snapshot.tasks.length, 48)
  assert.deepEqual(openInterventions(snapshot).map(({ task }) => task?.title), ['独立失败'])
  assert.deepEqual(buildDispatchGroups(snapshot).filter((g) => g.needsAttention).map((g) => g.latest.title), ['独立失败'])
})

test('failed tasks survive the display cap behind completed tasks', async () => {
  const result = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [
      { ...worker(run, main, 'failed'), dispatchStatus: 'failed' }
    ] }
    if (query.kind === 'runs') return { runs: [{ id: run, created_at: at }] }
    if (query.kind === 'run') return { run: { id: run, created_at: at } }
    if (query.kind === 'tasks') return { runId: run, tasks: [
      ...Array.from({ length: 48 }, (_, index) => ({ id: `task_done_${index}`, workspaceId: main, status: 'done' })),
      { id: 'task_failed', workspaceId: main, status: 'failed', completed_at: at }
    ] }
    return { runId: run, gates: [] }
  }, project, signal)
  const view = swarmView(result, run, new Map(), parseMetrics(null), new Map(), key, false)
  assert.equal(view.tasks.length, 48)
  assert.ok(view.tasks.some(({ state }) => state === 'failed'))
})
