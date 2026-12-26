import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { cliArguments, cliEnvironment } from './local.ts'
import type { CliQuery, ReadCli } from './local.ts'
import { githubRepository, projectWorkspace, readOrchestration, readWorkerEvidence, readyPr, watchPrReadiness, workerDetailTargets } from './orchestration.ts'
import { readInbox, rosterKey, swarmView, watchPrHandoff } from './swarm.ts'
import type { InboxPostSource } from './swarm.ts'
import { parseMetrics } from './evidence.ts'
import { launchEvidence } from './model-evidence.ts'
import { formatModelEvidence } from './views/format.ts'
import { terminalTransfer, transferHistory } from './fixtures/terminal-transfer.ts'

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
  const inbox = (...handoffs: ReturnType<typeof message>[]) => ({ handoffs, capped: false })
  const read = (...messages: ReturnType<typeof message>[]) => watchPrReadiness(receipt, comment, 30, repo, head, [inbox(...messages)])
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
  assert.equal(watchPrReadiness({ ...receipt, status: 'cancelled' }, comment, 30, repo, head, [inbox(green)]).status, 'unconfirmed')
  assert.equal(watchPrReadiness({ ...receipt, head_sha: 'f'.repeat(40) }, comment, 30, repo, head, [inbox(green)]).status, 'unconfirmed')

  const acrossRuns = (handoffs: ReturnType<typeof message>[]) =>
    watchPrReadiness(receipt, comment, 30, repo, head, [inbox(green), { handoffs, capped: true }])
  for (const incomplete of [[], [message('HEAD abcdef0', 2, 'ready', 31)], [message('No CI', 2, 'ready-no-ci')]]) {
    assert.equal(acrossRuns(incomplete).status, 'unconfirmed')
    assert.equal(acrossRuns(incomplete).needsHandoff, true)
  }
  const blocked = acrossRuns([message('blocked', 2, 'ci-blocked')])
  assert.equal(blocked.status, 'unconfirmed')
  assert.equal(blocked.needsHandoff, undefined)
  assert.equal(acrossRuns([message('HEAD abcdef0', 3)]).status, 'ready')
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
  const data = await readOrchestration(cli, project, signal)
  assert.equal(data.state, 'available')
  assert.deepEqual(calls.filter(({ kind }) => kind === 'workers'), [{ kind: 'workers' }, { kind: 'workers', cursor: 'next-fixture' }])
  assert.deepEqual([...(data.runs.find(({ id }) => id === run)?.waitingGate1 ?? [])], [{ workspace: main, task: 'task_active', explicitL3: true, question: '[L3] Gate 1' }])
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
  assert.deepEqual(old.board.map(({ type }) => type), ['CIRCUIT_UNLOCK', 'VERIFIED', 'REJECTED', 'STARTED'])
  assert.ok(old.board.every(({ member, dispatchId, taskId }) => !member && !dispatchId && !taskId))

  const withOtherOwner = { ...data, members: [
    ...data.members, { ...data.runs[1].members[0], run, dispatch: 'ctx_prior' }
  ] }
  const withOtherAssignment = { ...data, runs: data.runs.map((item) =>
    item.id === run ? { ...item, taskWorkspaces: new Set([removed]) } : item) }
  for (const [source, fullInventory] of [
    [withOtherOwner, true], [withOtherAssignment, true], [{ ...data, state: 'partial' as const }, true], [data, false]
  ] as const) {
    assert.deepEqual(swarmView(source, history, trees, metrics, inbox, key, fullInventory).board, [])
  }
  const laterRun = { ...data, runs: data.runs.map((item) =>
    item.id === history ? { ...item, at: at + 501 } : item) }
  assert.deepEqual(swarmView(laterRun, history, trees, metrics, inbox, key, true).board.map(({ type }) => type),
    ['CIRCUIT_UNLOCK', 'VERIFIED'])
})

test('completed Antigravity records retain requested CLI and recognize the matching launch alias without worker-show', async () => {
  const initial = worker(run, main, 'review')
  const data = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [{
      ...initial, dispatchStatus: 'completed', projection: { ...initial.projection, provider: null }
    }] }
    if (query.kind === 'run') return { run: { id: run } }
    if (query.kind === 'tasks') return { runId: run, tasks: [{ id: initial.taskId, title: 'Fresh Cross-Family Read-Only Review' }] }
    if (query.kind === 'gates') return { runId: run, gates: [] }
    return { runs: [] }
  }, project, signal)
  const message = {
    run_id: run, type: 'worker_done', from_handle: initial.agentTerminalHandle, to_handle: `run:${run}`, created_at: at,
    sequence: 1, payload: { taskId: initial.taskId, dispatchId: initial.dispatchId, outcome: 'succeeded' }
  }
  const tree = { path: current, label: 'main', jump: null }
  const render = (model: string, effort: string, known: boolean, metrics = parseMetrics(null)) => {
    const reviewDispatches = new Map([[initial.dispatchId, { agent: 'antigravity', model, effort }]])
    const trees = known ? new Map([[main, { ...tree, reviewDispatches }]]) : new Map()
    const mail = { ...message, payload: { ...message.payload, workerSettings: {
      requested: { model: `${model}-${effort}` }, configured: { model, effort }
    } } }
    return swarmView(data, null, trees, metrics, new Map([[run, [mail]]]), key, true).roster[0].modelEvidence!
  }
  const known = render('gemini-4-neon', 'xhigh', true)
  assert.equal(known.runtime, undefined)
  assert.equal(known.configured?.engine, null)
  assert.equal(known.requested?.engine, 'antigravity')
  assert.deepEqual(formatModelEvidence(known), ['已配置 · gemini-4-neon · xhigh', '请求 CLI · antigravity'])
  assert.deepEqual(formatModelEvidence(render('gemini-4-neon', 'xhigh', false)), ['已配置 · gemini-4-neon · xhigh'])
  const retired = render('gemini-4-neon', 'xhigh', false, parseMetrics({ partial: false, text: JSON.stringify({
    repo: current, status: 'STARTED', verdict: 'PENDING', verified_at: at, dispatch_id: initial.dispatchId,
    reviewer_agent: 'antigravity', reviewer_model: 'gemini-4-neon-xhigh'
  }) }))
  assert.deepEqual(formatModelEvidence(retired), formatModelEvidence(known))
  const claude = render('claude-opus-5-5', 'high', false)
  assert.deepEqual(claude.requested, { engine: null, model: 'claude-opus-5-5-high', effort: null })
  assert.deepEqual(formatModelEvidence(claude), ['已配置 · claude-opus-5-5 · high'])
  for (const request of [
    { ...claude.requested!, model: 'claude-opus-5-4-high' },
    { ...claude.requested!, model: 'claude-opus-5-5-xhigh' },
    { ...claude.requested!, effort: 'xhigh' },
    { ...claude.requested!, engine: 'pi' }
  ]) {
    assert.ok(formatModelEvidence({ ...claude, requested: request })[1]?.startsWith('仅请求'))
  }
  assert.deepEqual(formatModelEvidence({ ...known, configured: { ...known.configured!, effort: 'high' } }),
    ['已配置 · gemini-4-neon · high', '仅请求 · antigravity / gemini-4-neon-xhigh'])
})

test('dispatch requests retain their own CLI when Orca reports a different execution engine', async (t) => {
  const original = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' }
  const echoed = { model: original.model, effort: original.effort }
  const effective = { agent: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' }
  const runtime = { source: 'admitted', model: effective.model, effort: effective.effort }
  const cases = [
    ['omitted CLI with a matching request', original, echoed, 'codex / gpt-6.2-sol · ultra'],
    ['explicit request CLI', original, { ...echoed, agent: 'pi' }, 'pi / gpt-6.2-sol · ultra'],
    ['omitted request record', original, undefined, 'codex / gpt-6.2-sol · ultra'],
    ['no attributable original request', undefined, echoed, 'gpt-6.2-sol · ultra'],
    ['different request model', original, { ...echoed, model: 'gpt-6.3-astra' }, 'gpt-6.3-astra · ultra'],
    ['different request effort', original, { ...echoed, effort: 'high' }, 'gpt-6.2-sol · high'],
    ['matching dispatch context and partial launch', echoed, echoed, 'codex / gpt-6.2-sol · ultra', true],
    ['a partial restatement retains known effort', { model: echoed.model }, { model: echoed.model },
      'codex / gpt-6.2-sol · ultra', true],
    ['a partial launch does not erase an effort conflict', { model: echoed.model }, { ...echoed, effort: 'high' },
      'gpt-6.2-sol · high', true],
    ['original request has only a CLI', { agent: 'codex' }, echoed, 'gpt-6.2-sol · ultra'],
    ['Pi request repeated with split provider and no CLI', { agent: 'pi', model: 'google-ai-ultra/gemini-4-carbon', effort: 'max' },
      { provider: 'google-ai-ultra', model: 'gemini-4-carbon', effort: 'max' }, 'pi / google-ai-ultra/gemini-4-carbon · max'],
    ['Pi provider explicitly recorded with the request', original,
      { agent: 'pi', provider: 'google-ai-ultra', model: 'gemini-4-carbon', effort: 'max' },
      'pi / google-ai-ultra/gemini-4-carbon · max']
  ] as const
  for (const [name, launchRequest, completionRequest, expected, useContext] of cases) await t.test(name, async () => {
    const retry = worker(run, main, 'retry')
    const previous = { ...worker(run, main, 'previous_attempt'), taskId: retry.taskId }
    const workers = [previous, retry].map((row) => ({
      ...row, dispatchStatus: 'completed', projection: { ...row.projection, provider: { id: effective.agent, model: effective.model } }
    }))
    const cli = async (query: CliQuery) => {
      if (query.kind === 'workers') return { scope: { source: 'all' }, workers }
      if (query.kind === 'runs') return { runs: [{ id: run }] }
      if (query.kind === 'run') return { run: { id: run } }
      if (query.kind === 'tasks') return { runId: run, tasks: [{ id: retry.taskId, title: '实现模型切换', dispatch_id: retry.dispatchId }] }
      if (query.kind === 'gates') return { runId: run, gates: [] }
      if (query.kind === 'worker') {
        const row = workers.find((row) => row.dispatchId === query.dispatch)!
        const requested = row.dispatchId === retry.dispatchId ? launchRequest : original
        return {
          dispatch: { id: row.dispatchId, taskId: row.taskId, runId: run },
          projection: { ...row.projection, dispatchId: row.dispatchId, taskId: row.taskId, runId: run },
          worker: { dispatchId: row.dispatchId, worktreeId: main, agentTerminalHandle: row.agentTerminalHandle,
            startOptions: { agent: effective.agent, launch: { requested, effective }, runtime } },
          terminalResource: row.resource
        }
      }
      return { messages: [{
        run_id: run, type: 'worker_done', from_handle: retry.agentTerminalHandle, to_handle: `run:${run}`,
        sequence: 1, created_at: at, payload: { dispatchId: retry.dispatchId, taskId: retry.taskId, outcome: 'succeeded',
          workerSettings: { runtime, configured: { model: effective.model, effort: effective.effort },
            ...(completionRequest && { requested: completionRequest }) } }
      }] }
    }
    const context = useContext ? new Map([[main, [{ ...original, run, task: retry.taskId, dispatch: retry.dispatchId }]]]) : undefined
    const data = await readOrchestration(cli, project, signal, context)
    const details = await readWorkerEvidence(cli, workerDetailTargets([data.runs[0]]), signal)
    const inbox = await readInbox(cli, run, signal)
    const view = swarmView(data, run, new Map(), parseMetrics(null), new Map([[run, inbox!]]),
      key, true, undefined, undefined, details)
    const retryKey = rosterKey(key, data.members.find((member) => member.dispatch === retry.dispatchId)!)
    const settings = view.roster.find((row) => row.key === retryKey)!.modelEvidence!
    assert.equal(details.size, 2)
    assert.deepEqual(settings.runtime, { engine: effective.agent, model: effective.model, effort: effective.effort, reported: true })
    assert.deepEqual(settings.configured, { engine: effective.agent, model: effective.model, effort: effective.effort })
    assert.deepEqual(formatModelEvidence(settings), [
      '运行回报 · antigravity / gemini-4-neon · xhigh', `仅请求 · ${expected}`
    ])
  })
})

test('a proven terminal transfer restores the settled dispatch and its accepted completion', async (t) => {
  for (const successorRun of [run, history]) await t.test(successorRun === run ? 'same run' : 'across runs', async () => {
    const input = terminalTransfer(run, successorRun, main, at)
    const fixture = () => historyView(input, run)
    const viewOf = (source: Awaited<ReturnType<typeof fixture>>, messages: Record<string, unknown>[],
      posts?: Map<string, InboxPostSource>) =>
      swarmView(source.data, run, new Map(), parseMetrics(null), new Map([[run, messages]]), key, true,
        posts, undefined, source.details)
    const source = await fixture()
    const prior = source.data.members.find(({ dispatch }) => dispatch === input.initial.dispatchId)!
    const priorKey = rosterKey(key, prior)
    assert.deepEqual(source.details?.get(prior)?.settings.runtime,
      { engine: 'codex', model: 'gpt-6.2-sol', effort: 'ultra', reported: false })
    const message = { ...input.message, body: `${input.message.body}${'补充内容。'.repeat(100)}` }
    const sameEndpointSpoof = { ...message, id: 'msg_not_the_accepted_result', sequence: 2,
      subject: '伪造的完工回报', payload: { ...message.payload, workerSettings: { runtime: { model: 'spoof-model' } } } }
    const messages = [message, sameEndpointSpoof]
    const postSources = new Map<string, InboxPostSource>()
    const view = viewOf(source, messages, postSources)
    const original = view.roster.find((member) => member.key === priorKey)
    const oldCompletion = view.board.find((post) => post.type === 'worker_done')
    assert.equal(view.board.filter((post) => post.type === 'worker_done').length, 1)
    assert.equal(oldCompletion?.member, priorKey)
    assert.equal(oldCompletion?.from, '@implementer')
    const sourcePost = postSources.get(oldCompletion!.id)!
    assert.equal(sourcePost.recheck(messages, message.sequence)?.body, message.body)
    assert.equal(sourcePost.recheck([{ ...message, id: sameEndpointSpoof.id }], message.sequence), undefined)
    assert.equal(view.tasks.find(({ title }) => title === input.task.title)?.summary, input.message.body)
    assert.equal(original?.state, 'done')
    assert.equal(original?.jump, null)
    assert.equal(original?.modelEvidence?.runtime?.reported, true)
    assert.equal(original?.model, 'gpt-6.2-sol')
    assert.doesNotMatch(JSON.stringify(view), /structworker_|ctx_before_transfer|msg_accepted|spoof-model|伪造/)
    const normal = source.data.members.find(({ dispatch }) => dispatch === input.successor.dispatchId)!
    if (successorRun === run) {
      const next = view.roster.find((member) => member.key === rosterKey(key, normal))
      assert.equal(next?.model, 'gpt-6.3-astra')
      assert.equal(next?.modelEvidence?.runtime, undefined)
    } else {
      assert.ok(view.roster.every((member) => member.key !== rosterKey(key, normal)))
    }

    for (const message of [
      { ...input.message, from_handle: 'structworker_unrelated' },
      { ...input.message, run_id: successorRun === run ? history : successorRun },
      { ...input.message, payload: { ...input.message.payload, taskId: input.followup.id } },
      { ...input.message, created_at: input.detail.dispatch.completedAt + 1 },
      { ...input.message, created_at: input.detail.dispatch.dispatchedAt - 1000 },
      { ...input.message, type: 'handoff' }
    ]) assert.ok(viewOf(source, [message]).board.every((post) => post.member !== priorKey))
    const cleanDetail = input.detail.terminalResource
    const actualPriorOwners = cleanDetail.priorOwnerDispatchIds
    for (const [change, restore] of [
      [() => { input.initial.dispatchStatus = 'dispatched'; input.initial.projection.stage.worker = 'ready'; input.initial.projection.stage.dispatch = 'dispatched' },
        () => { input.initial.dispatchStatus = 'completed'; input.initial.projection.stage.worker = 'succeeded'; input.initial.projection.stage.dispatch = 'completed' }],
      [() => { cleanDetail.endpointIncarnation = 'structured:abc00002-0000-0000-0000-000000000002' },
        () => { cleanDetail.endpointIncarnation = input.detail.dispatch.processIncarnation }],
      [() => { cleanDetail.priorOwnerDispatchIds = ['ctx_other'] }, () => { cleanDetail.priorOwnerDispatchIds = actualPriorOwners }],
      [() => { cleanDetail.worktreeId = foreign }, () => { cleanDetail.worktreeId = main }]
    ]) {
      change()
      const rejected = await fixture()
      assert.deepEqual([...rejected.details!.values()], [null])
      assert.ok(viewOf(rejected, [input.message]).board.every((post) => post.type !== 'worker_done'))
      restore()
    }
    input.task.result.messageId = 'msg_other_completion'
    assert.ok(viewOf(await fixture(), [input.message]).board.every((post) => post.type !== 'worker_done'))
    input.task.result.messageId = input.message.id
    input.task.result.provenance = 'other'
    assert.deepEqual(viewOf(await fixture(), [input.message]).board, [])
    input.task.result.provenance = 'worker_report'
    input.successor.projection.workspace = { id: foreign }
    const foreignSuccessor = await fixture()
    assert.equal(foreignSuccessor.data.members.length, 1)
    assert.deepEqual([...foreignSuccessor.details!.values()], [null])
    assert.deepEqual(viewOf(foreignSuccessor, [input.message]).board, [])
  })
})

type History = ReturnType<typeof transferHistory>

async function historyView(input: History, selected: string | null, fillers = 0, unavailable = false) {
  const { previous, successor, followup } = input
  const workers = [successor, ...previous.map(({ row }) => row).reverse()]
  const calls: string[] = []
  const cli = async (query: CliQuery) => {
    if (query.kind === 'runs') return { runs: [...new Set(workers.map((row) => row.runId))].map((id) => ({ id, created_at: at })) }
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [
      ...Array.from({ length: fillers }, (_, i) => worker(selected ?? run, main, `filler_${i}`)), ...workers
    ] }
    if (query.kind === 'run') return { run: { id: query.id, created_at: at } }
    if (query.kind === 'gates') return { runId: query.id, gates: [] }
    if (query.kind === 'tasks') return { runId: query.id,
      tasks: [followup, ...previous.map(({ task }) => task)].filter(({ run_id }) => run_id === query.id) }
    if (query.kind === 'inbox') return { messages: previous.map(({ message }) => message).filter((m) => m.run_id === query.id) }
    if (query.kind === 'worker') {
      calls.push(query.dispatch)
      const found = previous.find(({ row }) => row.dispatchId === query.dispatch)
      if (found && !unavailable) return found.detail
    }
    throw new Error('unavailable')
  }
  const data = await readOrchestration(cli, project, signal)
  const visible = selected ? data.runs.filter(({ id }) => id === selected) : data.runs.slice(0, 4)
  const details = selected ? await readWorkerEvidence(cli, workerDetailTargets([visible[0]]), signal) : undefined
  const inbox = new Map(await Promise.all(visible.map(async ({ id }) => [id, (await readInbox(cli, id, signal))!] as const)))
  const view = swarmView(data, selected, new Map(), parseMetrics(null), inbox, key, true, undefined, undefined, details)
  const entry = (dispatch: string) => view.roster.find(({ key: id }) => id === rosterKey(key,
    data.members.find((m) => m.dispatch === dispatch)!))!
  return { view, calls, entry, data, details }
}

test('terminal history keeps each accepted report with its own dispatch at every detail budget', async (t) => {
  for (const runs of [[run], [run, run], [run, history]]) {
    const ownerRun = runs.includes(history) ? 'run_third' : run
    const input = transferHistory(runs, ownerRun, main, at)
    for (const selected of [...new Set(runs), null]) for (const fillers of selected ? [0, 8] : [0]) {
      await t.test(`${runs.join(' → ')} → ${ownerRun}, ${selected ?? 'all'}, ${fillers} newer`, async () => {
        const { view, calls, entry } = await historyView(input, selected, fillers)
        const visible = input.previous.filter(({ row }) => !selected || row.runId === selected)
        assert.equal(calls.length, selected ? Math.min(8, fillers + visible.length + Number(selected === ownerRun)) : 0)
        assert.equal(view.board.length, visible.length)
        for (const { row, message, task } of visible) {
          const member = entry(row.dispatchId)
          const post = view.board.find((p) => p.dispatchId === key(`dispatch:${row.runId}:${row.dispatchId}`))!
          assert.equal(post.member, member.key)
          assert.equal(post.taskId, key(`task:${row.runId}:${task.id}`))
          assert.equal(post.from, '@implementer')
          const original = view.tasks.find((item) => item.id === post.taskId)!
          assert.deepEqual(original.members, [member.key])
          assert.equal(original.summary, message.body)
          assert.equal(member.jump, null)
          assert.equal(member.retired, true)
          const engine = calls.includes(row.dispatchId) ? 'codex / ' : ''
          assert.deepEqual(formatModelEvidence(member.modelEvidence!),
            [`运行回报 · ${engine}gpt-6.2-sol · ${message.payload.workerSettings.runtime.effort}`])
        }
        if (!selected || selected === ownerRun) {
          assert.deepEqual(formatModelEvidence(entry(input.successor.dispatchId).modelEvidence!), ['未确认 · codex / gpt-6.3-astra'])
        }
      })
    }
  }
})

test('terminal history rejects unproven identities, receipts and windows without consulting the current owner for settings', async (t) => {
  const invalid: Record<string, (input: History) => void> = {
    'reversed handoffs': ({ successor }) => { successor.resource.priorOwnerDispatchIds.reverse() },
    'conflicting middle dispatch': ({ previous: [a, b] }) => { b.row.dispatchId = a.row.dispatchId },
    'wrong middle task projection': ({ previous }) => { previous[1].row.projection.taskId = 'task_wrong' },
    'wrong owner run projection': ({ successor }) => { successor.projection.runId = 'run_elsewhere' },
    'different task workspace': ({ previous: [a] }) => { Object.assign(a.task, { worktreeId: removed }) },
    'missing intermediate': ({ successor }) => { successor.resource.priorOwnerDispatchIds[1] = 'ctx_missing' },
    'duplicate prior': ({ successor }) => { successor.resource.priorOwnerDispatchIds.push(successor.resource.priorOwnerDispatchIds[0]) },
    'owner cycle': ({ successor }) => { successor.resource.priorOwnerDispatchIds.push(successor.dispatchId) },
    'foreign intermediate': ({ previous }) => { previous[1].row.projection.workspace = { id: foreign } },
    'other worktree': ({ previous }) => { previous[1].row.projection.workspace = { id: removed } },
    'unsettled reassignment': ({ previous }) => { previous[1].row.dispatchStatus = 'dispatched' },
    'changed owner terminal': ({ successor }) => { successor.agentTerminalHandle = 'tty_other' },
    'missing incarnation': ({ successor }) => { successor.resource.endpointIncarnation = '' },
    'different sender': ({ previous: [a] }) => { a.message.from_handle = 'tty_other' },
    'dispatch alias is not the terminal': ({ previous: [a] }) => { a.message.from_handle = `dispatch:${a.row.dispatchId}` },
    'different task': ({ previous: [a, b] }) => { a.message.payload.taskId = b.task.id },
    'different outcome': ({ previous: [a] }) => { a.task.result.outcome = 'failed' },
    'forged message': ({ previous: [a] }) => { a.message.id = 'msg_spoof' },
    'different reporter': ({ previous: [a] }) => { a.task.result.reportedBy = 'tty_other' },
    'different attempt': ({ previous: [a] }) => { Object.assign(a.task, { dispatch_id: 'ctx_other' }) },
    'late': ({ previous: [a] }) => { a.message.created_at = a.task.completed_at + 1 },
    'early': ({ previous: [a] }) => { a.message.created_at = a.task.created_at - 1 }
  }
  for (const [name, change] of Object.entries(invalid)) await t.test(name, async () => {
    const input = transferHistory([run, run], run, main, at)
    change(input)
    for (const selected of [null, run]) {
      const { view, entry } = await historyView(input, selected)
      const first = entry(input.previous[0].row.dispatchId)
      assert.ok(view.board.every((p) => p.member !== first.key))
      assert.notEqual(first.modelEvidence?.runtime?.reported, true)
    }
  })
  const chain = transferHistory([run, run], run, main, at)
  assert.equal((await historyView(chain, run, 0, true)).view.board.length, 2)
  const missingStart = structuredClone(chain)
  Reflect.deleteProperty(missingStart.previous[0].task, 'created_at')
  assert.equal((await historyView(missingStart, null)).view.board.length, 1)
  assert.equal((await historyView(missingStart, run)).view.board.length, 2)
  const mention = structuredClone(chain)
  mention.previous[0].message.body = `来自 ${chain.successor.resource.endpointIncarnation.replace('structured:', 'orca_session_id:')}`
  assert.equal((await historyView(mention, null)).view.board.find((p) => p.sequence === 1)?.body, '来自 @implementer')
  const claimed = structuredClone(chain)
  const latest = claimed.successor
  Object.assign(claimed.previous[0].message.payload, { dispatchId: latest.dispatchId, taskId: latest.taskId })
  const { entry, view } = await historyView(claimed, null)
  assert.ok(view.board.every((post) => post.member !== entry(latest.dispatchId).key))
  for (const change of [
    (input: History) => { input.previous[0].detail.handedOnTo = input.successor.dispatchId },
    (input: History) => { input.previous[1].detail.handedOnTo = 'ctx_other' },
    (input: History) => { input.previous[0].detail.dispatch.processIncarnation = 'other' },
    (input: History) => { input.previous[0].detail.terminalResource.priorOwnerDispatchIds.reverse() },
    (input: History) => { input.previous[0].detail.dispatch.completedAt = at + 200 }
  ]) {
    const input = structuredClone(chain)
    change(input)
    const { view, entry } = await historyView(input, run)
    assert.ok(view.board.every((p) => p.member !== entry(input.previous[0].row.dispatchId).key))
  }
})

test('a contradicted intermediate hop also vetoes its predecessors in other runs of the same snapshot', async () => {
  const input = transferHistory([run, history], 'run_holder', main, at)
  input.previous[1].detail.handedOnTo = 'ctx_unrelated'
  const { data, details } = await historyView(input, history)
  const inbox = new Map(input.previous.map(({ message }) => [message.run_id, [message]]))
  const all = swarmView(data, null, new Map(), parseMetrics(null), inbox, key, true, undefined, undefined, details)
  assert.deepEqual(all.board, [])
  assert.ok(all.roster.every((member) => !member.modelEvidence?.runtime))
})

test('reused terminals preserve the effective CLI and Pi runtime provider', () => {
  assert.deepEqual(launchEvidence({ agent: 'pi:google-ai-ultra', runtime: { source: 'admitted', model: 'gemini-4-carbon' } }).runtime,
    { engine: 'pi', model: 'google-ai-ultra/gemini-4-carbon', effort: null, reported: false })
  for (const [agent, engine, model, provider, expected] of [
    ['codex', 'codex', 'gpt-6.2-sol', undefined, 'gpt-6.2-sol'],
    ['pi', 'pi', 'gemini-4-carbon', 'google-ai-ultra', 'google-ai-ultra/gemini-4-carbon']
  ] as const) {
    const evidence = launchEvidence({
      agent: null, launch: { effective: { agent }, requested: { agent: null, model: null, effort: null } },
      runtime: { source: 'admitted', model, provider, effort: 'max' }
    })
    assert.deepEqual(evidence.runtime, { engine, model: expected, effort: 'max', reported: false })
    assert.deepEqual(formatModelEvidence({ ...evidence, requested: { engine, model: expected, effort: 'max' } }),
      [`运行记录 · ${engine} / ${expected} · max`])
  }
})

test('query args and pagination failure remain bounded and do not claim completeness', async () => {
  assert.deepEqual(cliArguments({ kind: 'worker', dispatch: 'ctx_worker' }), [
    'orchestration', 'worker-show', '--dispatch', 'ctx_worker', '--full', '--environment', 'local', '--json'
  ])
  assert.throws(() => cliArguments({ kind: 'worker', dispatch: 'ctx_worker\n--environment' }))
  assert.deepEqual(cliArguments({ kind: 'inbox', id: run }), [
    'orchestration', 'inbox', '--run', run, '--limit', '200', '--full', '--environment', 'local', '--json'
  ])
  assert.deepEqual(cliArguments({ kind: 'workers', cursor: 'base64._=-' }), [
    'orchestration', 'worker-list', '--limit', '100', '--cursor', 'base64._=-', '--full', '--environment', 'local', '--json'
  ])
  assert.throws(() => cliArguments({ kind: 'workers', cursor: 'one\n--include-remote' }))
  assert.deepEqual(cliArguments({ kind: 'runs', cursor: 'older._=-' }), [
    'orchestration', 'run-list', '--limit', '100', '--cursor', 'older._=-', '--full', '--environment', 'local', '--json'
  ])
  assert.throws(() => cliArguments({ kind: 'inbox', id: '--remote' }))
  assert.equal(Object.hasOwn(cliEnvironment(), 'ORCA_AGENT_SESSION_TOOL_TOKEN'), false)
  let count = 0
  const data = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [worker(run, foreign, String(count++))],
      page: { nextCursor: String(count), hasMore: true } }
    return { runs: [] }
  }, project, signal)
  assert.equal(count, 8)
  assert.equal(data.state, 'partial')
  assert.deepEqual(data.runs, [])
})

test('global worker and run cursors advance across reads and late gates require project binding', async () => {
  const calls: CliQuery[] = []
  const cli: ReadCli = async (query) => {
    calls.push(query)
    if (query.kind === 'runs') {
      const page = Number(query.cursor ?? 0)
      return { runs: [{ id: page === 4 ? history : `run_list_${page}`, created_at: at - page }],
        nextCursor: page < 4 ? String(page + 1) : null }
    }
    if (query.kind === 'workers' && query.id) {
      return { scope: { source: 'flag', run: query.id }, workers: [worker(history, removed, 'late')] }
    }
    if (query.kind === 'workers') {
      const page = Number(query.cursor ?? 0)
      const rows = page === 9 ? [worker(history, removed, 'late')] :
        [worker(`run_list_${page}`, foreign, `foreign_${page}`)]
      return { scope: { source: 'all' }, workers: rows, page: {
        total: 10, hasMore: page < 9, nextCursor: page < 9 ? String(page + 1) : null
      } }
    }
    if (query.kind === 'run') return { run: { id: query.id, created_at: at - 4 } }
    if (query.kind === 'tasks') return { runId: query.id, tasks: [{ id: 'task_late' }] }
    if (query.kind === 'gates') return { runId: query.id, gates: query.id === history ?
      [{ id: 'old_gate', status: 'pending', task_id: 'task_late', question: '[L3] Gate 1' }] : [] }
    return {}
  }
  const first = await readOrchestration(cli, project, signal)
  assert.equal(first.runCount, 0)
  assert.equal(first.gateScope?.complete, false)
  assert.deepEqual(calls.flatMap((q) => q.kind === 'workers' ? [q.cursor ?? 'head'] : []),
    ['head', '1', '2', '3', '4', '5', '6', '7'])
  calls.length = 0
  const second = await readOrchestration(cli, project, signal, undefined, { history: first.history })
  assert.deepEqual(calls.flatMap((q) => q.kind === 'workers' && !q.id ? [q.cursor] : []), ['8', '9'])
  assert.deepEqual(calls.flatMap((q) => q.kind === 'runs' ? [q.cursor] : []), ['4'])
  assert.deepEqual(second.runs.map(({ id }) => id), [history])
  assert.equal(second.gateScope?.pending.get(history)?.[0]?.workspace, removed)
  assert.equal(second.gateScope?.complete, false, 'a continued global inventory does not establish current project-wide absence')
})

test('a repeated worker page and looping cursor cannot turn a mixed run into an exclusive one', async () => {
  const calls: CliQuery[] = []
  const own = worker(run, main, 'own')
  const crossProject = worker(run, foreign, 'foreign')
  const data = await readOrchestration(async (query) => {
    calls.push(query)
    if (query.kind === 'workers') return query.id
      ? { scope: { source: 'flag', run: query.id }, workers: [crossProject, own],
        page: { nextCursor: 'same', hasMore: true } }
      : { scope: { source: 'all' }, workers: [own], page: { nextCursor: 'same', hasMore: true } }
    if (query.kind === 'runs') return { runs: [{ id: run }] }
    if (query.kind === 'run') return { run: { id: run, objective: 'Mixed objective', coordinator_handle: 'shared' } }
    if (query.kind === 'tasks') return { runId: run, tasks: [{ id: 'task_foreign' }, { id: 'task_own', worktreeId: main }] }
    if (query.kind === 'gates') return { runId: run, gates: [
      { id: 'only_foreign', status: 'pending', task_id: 'task_foreign', question: '[L3] Gate 1' },
      { id: 'own', status: 'pending', task_id: 'task_own', question: '[L3] Gate 1' }
    ] }
    return {}
  }, project, signal)
  assert.equal(calls.filter(({ kind }) => kind === 'workers').length, 4)
  assert.deepEqual(data.runs[0].members.map(({ workspace }) => workspace), [main])
  assert.equal(data.runs[0].coordinator, null)
  assert.equal(data.runs[0].goal, null)
  assert.deepEqual(data.gateScope?.pending.get(run)?.map(({ gate }) => gate), ['own'])
  assert.equal(data.gateScope?.complete, false)
})

test('an old run with only a gate is identified only after its task ownership is proven', async () => {
  let owner: string | undefined
  let gateOpen = true
  let hasTask = true
  const cli: ReadCli = async (query) => {
    if (query.kind === 'runs') return { runs: [{ id: run, created_at: at }, { id: history, created_at: at - 1000 }] }
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [worker(run, main, 'recent')] }
    if (query.kind === 'run') return { run: { id: query.id } }
    if (query.kind === 'tasks') return { runId: query.id,
      tasks: query.id === history && hasTask ? [{ id: 'task_orphan', worktreeId: owner }] : [] }
    if (query.kind === 'gates') return { runId: query.id, gates: query.id === history && gateOpen
      ? [{ id: 'gate_orphan', status: 'pending', task_id: 'task_orphan', question: '[L3] Gate 1' }] : [] }
    return {}
  }
  const missing = await readOrchestration(cli, project, signal)
  assert.equal(missing.runCount, 1)
  assert.equal(missing.membersKnown, false)
  assert.equal(missing.gateScope?.complete, false)
  assert.equal(missing.gateScope?.pending.size, 0)
  const stillUnknown = await readOrchestration(cli, project, signal, undefined, { history: missing.history })
  assert.equal(stillUnknown.runCount, 1, 'repeated sightings of an unbound gate do not identify its project')
  owner = removed
  const recovered = await readOrchestration(cli, project, signal, undefined, { history: stillUnknown.history })
  assert.equal(recovered.runCount, 2)
  assert.equal(recovered.gateScope?.pending.get(history)?.[0]?.workspace, removed)
  hasTask = false
  const orphanedGate = await readOrchestration(cli, project, signal)
  assert.equal(orphanedGate.membersKnown, false, 'an empty task list does not prove foreign ownership')
  assert.equal(orphanedGate.gateScope?.complete, false)
  gateOpen = false
  const separate = await readOrchestration(cli, project, signal)
  assert.equal(separate.runCount, 1)
  assert.equal(separate.membersKnown, false)
  assert.equal(separate.gateScope?.complete, true, 'the empty gate range is known even though membership is not')
})

test('pending and selected memberless runs are rechecked when run-list wraps', async () => {
  let pending = true
  let taskWorkspace = removed
  const gateReads: string[] = []
  const cli: ReadCli = async (query) => {
    if (query.kind === 'runs') {
      const page = Number(query.cursor ?? 0)
      const id = page === 4 ? history : page === 0 ? run : `run_page_${page}`
      return { runs: [{ id, created_at: at - page, updated_at: at - page }],
        nextCursor: page < 4 ? String(page + 1) : null }
    }
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [worker(run, main, 'current')] }
    if (query.kind === 'run') return { run: { id: query.id, created_at: query.id === history ? at - 4 : at } }
    if (query.kind === 'tasks') return { runId: query.id,
      tasks: query.id === history ? [{ id: 'task_old', worktreeId: taskWorkspace }] : [] }
    if (query.kind === 'gates') {
      gateReads.push(query.id)
      return { runId: query.id, gates: query.id === history && pending
        ? [{ id: 'gate_old', status: 'pending', task_id: 'task_old', question: '[L3] Gate 1' }] : [] }
    }
    return {}
  }
  const first = await readOrchestration(cli, project, signal)
  assert.equal(first.gateScope?.pending.size, 0)
  const discovered = await readOrchestration(cli, project, signal, undefined, { history: first.history })
  assert.equal(discovered.gateScope?.pending.get(history)?.[0]?.gate, 'gate_old')
  gateReads.length = 0
  const wrapped = await readOrchestration(cli, project, signal, undefined, { history: discovered.history })
  assert.equal(wrapped.gateScope?.pending.get(history)?.[0]?.gate, 'gate_old')
  assert.ok(gateReads.includes(history))
  assert.equal(wrapped.gateScope?.complete, false)
  pending = false
  const resolved = await readOrchestration(cli, project, signal, undefined, { history: wrapped.history, selected: history })
  assert.equal(resolved.gateScope?.pending.size, 0)
  const selected = await readOrchestration(cli, project, signal, undefined, { history: resolved.history, selected: history })
  assert.equal(selected.runs.find(({ id }) => id === history)?.tasks[0].id, 'task_old')
  taskWorkspace = foreign
  const changedOwner = await readOrchestration(cli, project, signal, undefined, { history: selected.history, selected: history })
  assert.equal(changedOwner.runCount, 1)
  assert.ok(changedOwner.runs.every(({ id }) => id !== history))
})

test('a repeated final run page does not certify complete project discovery', async () => {
  const data = await readOrchestration(async (query) => {
    if (query.kind === 'runs') return { runs: [{ id: run }], nextCursor: query.cursor ? null : 'duplicate' }
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [worker(run, main, 'current')] }
    if (query.kind === 'run') return { run: { id: run } }
    if (query.kind === 'tasks') return { runId: run, tasks: [] }
    if (query.kind === 'gates') return { runId: run, gates: [] }
    return {}
  }, project, signal)
  assert.equal(data.runCount, 1)
  assert.equal(data.membersKnown, false)
})

test('worker details are bounded and require the same local dispatch, task, workspace and incarnation', async () => {
  const endpoint = 'structured:12345678-1111-2222-3333-123456789012'
  const rows = Array.from({ length: 20 }, (_, index) => {
    const row = worker(run, main, `detail_${index}`)
    return {
      ...row, dispatchStatus: index >= 7 && index < 19 ? 'completed' : 'dispatched',
      resource: { ...row.resource, ownerDispatchId: row.dispatchId, endpointIncarnation: endpoint },
      projection: { ...row.projection, stage: { activity: index === 19 ? 'done' : 'working' } }
    }
  })
  const otherProject = worker(run, foreign, 'wrong_project')
  const observed = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [...rows, otherProject] }
    if (query.kind === 'run') return { run: { id: run } }
    if (query.kind === 'tasks') return { runId: run, tasks: [] }
    if (query.kind === 'gates') return { runId: run, gates: [] }
    return { runs: [] }
  }, project, signal)
  const calls: string[] = []
  const result = await readWorkerEvidence(async (query) => {
    assert.equal(query.kind, 'worker')
    calls.push(query.dispatch)
    const row = rows.find(({ dispatchId }) => dispatchId === query.dispatch)!
    const { dispatchId, runId, taskId } = row
    const index = rows.indexOf(row)
    if (index === 0) throw new Error('worker disappeared')
    return {
      dispatch: { id: dispatchId, runId: index === 1 ? 'run_other' : runId, taskId: index === 2 ? 'task_old' : taskId },
      projection: { ...row.projection, dispatchId, runId, taskId,
        host: { id: index === 3 ? 'remote' : 'local' } },
      terminalResource: { ...row.resource, endpointIncarnation: index === 4 ? 'different-session' : endpoint,
        worktreeId: index === 5 ? foreign : main, ownerDispatchId: index === 6 ? 'ctx_reassigned' : dispatchId },
      worker: { dispatchId, worktreeId: main, agentTerminalHandle: row.agentTerminalHandle,
        startOptions: { agent: 'codex', runtime: { model: 'gpt-6.2-sol', effort: 'ultra', source: 'admitted' } } }
    }
  }, workerDetailTargets([observed.runs[0]]), signal)
  assert.deepEqual(calls, [...rows.slice(0, 7), rows[19]].map(({ dispatchId }) => dispatchId))
  assert.equal([...result.values()].filter((detail) => detail === null).length, 6)
  assert.deepEqual([...result].flatMap(([member, value]) => value ? [[member.dispatch, value.settings.runtime]] : []), [
    [rows[19].dispatchId, { engine: 'codex', model: 'gpt-6.2-sol', effort: 'ultra', reported: false }]
  ])
  assert.equal(observed.runs[0].members[0].modelEvidence.observed?.model, 'gpt-6')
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

test('terminal-bound discovery rotates scoped worker reads without reusing mail authority', async () => {
  const runs = Array.from({ length: 17 }, (_, i) => ({ id: `run_bound_${i}`, created_at: at - i }))
  const queries: string[] = []
  const cli: ReadCli = async (query) => {
    if (query.kind === 'runs') return { runs }
    if (query.kind === 'workers') {
      if (!query.id) return { scope: { source: 'bound' }, workers: [] }
      queries.push(query.id)
      return { scope: { source: 'flag', run: query.id }, workers: [
        { ...worker(query.id, main, query.id), dispatchStatus: 'released' }
      ] }
    }
    if (query.kind === 'run') return { run: { ...runs.find(({ id }) => id === query.id), coordinator_handle: 'coordinator' } }
    if (query.kind === 'tasks') return { runId: query.id, tasks: [] }
    if (query.kind === 'gates') return { runId: query.id, gates: [] }
    return {}
  }
  const first = await readOrchestration(cli, project, signal)
  assert.equal(queries.length, 16)
  assert.equal(first.membersKnown, false)
  queries.length = 0
  const next = await readOrchestration(cli, project, signal, undefined, { history: first.history })
  assert.equal(queries.length, 16)
  assert.equal(next.runCount, 17)
  assert.equal(next.membersKnown, true)
  const cached = next.runs.find(({ id }) => !queries.includes(id))!
  assert.ok(cached, 'the recent window includes a cached member outside this scoped read')
  assert.equal(cached.exclusive, false)
  assert.equal(cached.coordinator, null)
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
    const data = await readOrchestration(async (query) => {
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
    }, project, signal)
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
    assert.deepEqual(queried, source === 'bound' ? listed.slice(0, 16).map(({ id }) => id) : [run, incomplete, mixed])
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
    handles: ['structworker_active'], since: null, role: 'member' as const, modelEvidence: {},
    owner: null, endpoint: null, settled: true, state: 'done' as const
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
  const data = await readOrchestration(async (query) => {
    if (query.kind === 'workers') return { workers, scope: { source: 'all' }, page: { total: workers.length } }
    if (query.kind === 'runs') return { runs: [{ id }] }
    if (query.kind === 'run') return { run: { id, coordinator_handle: 'coordinator' } }
    if (query.kind === 'gates') return { runId: id, gates: [] }
    if (query.kind === 'tasks') return { runId: id, tasks }
    throw new Error('unexpected CLI query')
  }, project, signal)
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

test('worker liveness observation never becomes activity time', async () => {
  const first = worker(run, main, 'working')
  const next = worker(run, main, 'offline')
  const cli = async (query: CliQuery) => {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: [
      { ...first, projection: { ...first.projection, liveness: { observedAt: at } } },
      { ...next, projection: { ...next.projection, liveness: { observedAt: at + 60_000, state: 'offline' } } }
    ] }
    if (query.kind === 'runs') return { runs: [{ id: run, created_at: at }] }
    if (query.kind === 'run') return { run: { id: run } }
    if (query.kind === 'tasks') return { runId: run, tasks: [] }
    if (query.kind === 'gates') return { runId: run, gates: [] }
    return null
  }
  const source = await readOrchestration(cli, project, signal)
  assert.deepEqual(source.members.map(({ state, since, observedAt, offline }) => [state, since, observedAt, offline]),
    [['working', null, at, undefined], ['working', null, at + 60_000, true]])
})
