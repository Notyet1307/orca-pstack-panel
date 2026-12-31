import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseMetrics, readEvidence } from '../../../../src/evidence.ts'
import { runHistory } from '../../../../src/fixtures/run-history.ts'
import { taskCoverage } from '../../../../src/fixtures/task-coverage.ts'
import { deliveryCatalogFixture, deliveryCircuitFixture, deliveryFollowUpFixture, deliveryRevisionFixture } from '../../../../src/fixtures/delivery-catalog.ts'
import { applyDeliveryReceptions, parseTargetHistory } from '../../../../src/deliveries.ts'
import { redactText } from '../../../../src/redaction.ts'
import { transferHistory } from '../../../../src/fixtures/terminal-transfer.ts'
import { routeResponse } from '../../../../src/fixtures/routes.ts'
import { parseRoutes } from '../../../../src/route-query.ts'
import { readOrchestration, readWorkerEvidence, watchPrReadiness, workerDetailTargets } from '../../../../src/orchestration.ts'
import { readInbox, swarmView } from '../../../../src/swarm.ts'
import { explicitBaseFixtures } from './explicit-base.mjs'
import { projectDeliveryReplay } from './delivery-replay.mjs'

const nonce = process.env.PSTACK_VERIFY_NONCE ?? randomBytes(16).toString('hex')

async function checkGapFixtures() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pstack-drive-')))
  try {
    const audit = join(root, '.audit')
    await mkdir(audit)
    const defaultHead = '90a43bc1'.repeat(5)
    const stale = { name: 'drive', stale_head: '11335577'.repeat(5), exit_code: 0 }
    const partial = (head) => ({
      product_head: head.repeat(5), missing_checks: ['lint'],
      checks: [
        { name:'doctor', status:'PASS', exit_code:0, duration_ms:42 },
        { name:'drive', status:'RUNNING', exit_code:null, started_at:new Date().toISOString() }
      ]
    })
    const cases = [
      ['check-lifecycle', partial('612da303'), []],
      ['check-lifecycle-reverify', partial('ca46e219'), []],
      ['check-missing', { missing_checks: ['drive'] }, ["MISSING_CHECKS=['drive']"]],
      ['check-stale', { stale_checks: [stale] }, [
        `STALE_CHECKS=[{'name': 'drive', 'stale_head': '${stale.stale_head}', 'exit_code': 0}]`,
        "Verification receipt status must be PASS (got 'FAIL')",
        'Stale cross-review receipt: recorded candidate HEAD/tree does not match the target HEAD',
        'Cross-review receipt verify_receipt_sha256 mismatch (rerun review after verifying)'
      ]],
      ['check-pr-gap', { status: 'PASS' }, ['MISSING_CHECKS=drive', 'Asset hash mismatch for /private/fixture']]
    ]
    const fixtures = {}
    for (const [name, fields, delivery_gaps] of cases) {
      const head = fields.product_head ?? defaultHead
      await writeFile(join(audit, 'verify-receipt.json'), JSON.stringify({
        generator: 'orca-kit verify', product_head: head, verified_at: new Date().toISOString(), status: 'FAIL',
        checks: [{ name: 'doctor', status: 'PASS', exit_code: 0, duration_ms: 42 }], ...fields
      }))
      const readChecks = async (dirty) => {
        const { verify, verifyChecks, verifySummary, verifyHead, deliveryGaps, timeline } = await readEvidence(
          root, 'slice-a', head, parseMetrics({ text: '', partial: false }), {
            mainHead: head, signal: new AbortController().signal,
            readApplicability: async () => ({ schema_version: 1, product_head: head, worktree_dirty: dirty,
              verify: dirty ? 'diagnostic_dirty' : 'exact_head', cross_review: dirty ? 'diagnostic_dirty' : 'unknown', delivery_gaps })
          }
        )
        return { verify, verifyChecks, verifySummary, verifyHead, deliveryGaps, timeline }
      }
      fixtures[name] = await readChecks(false)
      if (name === 'check-lifecycle') fixtures['check-editing'] = await readChecks(true)
    }
    return fixtures
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function runCoverageFixtures() {
  const signal = new AbortController().signal
  const cases = [
    ['16', 16], ['17', 17], ['18', 18], ['fault', 18, 'tasks'], ['paged', 18, 'run-page'],
    ['missing-list', 18, 'run-list'], ['worker-page', 18, 'worker-page'], ['sources', 18],
    ['all', 18], ['other', 18], ['old-decision', 17]
  ]
  return Object.fromEntries(await Promise.all(cases.map(async ([name, count, fault]) => {
    const project = name === 'other' ? 'other' : 'demo'
    const { cli } = runHistory(count, 'demo::/fixture/demo', 'other::/fixture/other', fault)
    const source = await readOrchestration(cli, project, signal)
    const selected = name === 'all' ? null : source.runs[0].id
    const inboxRuns = selected ? [selected] : source.runs.slice(0, 4).map(({ id }) => id)
    const inbox = new Map(await Promise.all(inboxRuns.map(async (id) => [id, await readInbox(cli, id, signal)])))
    const inventoryTruncated = name === 'sources'
    const metrics = parseMetrics({ text: inventoryTruncated ? 'invalid metric\n' : '', partial: false })
    const view = swarmView(source, selected, new Map(), metrics, inbox, (id) => id, !inventoryTruncated)
    return [name, {
      ...view, project, orchestration: source.state,
      inventoryTruncated, metrics: metrics.state, metricsReason: metrics.reason,
      projectDecisions: name === 'old-decision' ? [{
        id: 'old-gate', kind: 'gate1', runId: 'run_history_0', taskId: 'old-task',
        sliceKey: null, label: '历史工作树', question: '旧运行等待确认'
      }] : []
    }]
  })))
}

async function taskCoverageFixtures() {
  const fixture = taskCoverage()
  const { newest, older, input, active, history, cli, workspace, project } = fixture
  const signal = new AbortController().signal
  const metrics = parseMetrics({ text: '', partial: false })
  const trees = new Map([[workspace, { path: null, label: '当前工作树', jump: null }]])
  const key = (value) => createHash('sha256').update(value).digest('hex').slice(0, 24)
  const details = {}
  async function projectView(selected) {
    const source = await readOrchestration(cli, project, signal)
    const reads = await Promise.all((selected ? [selected] : [newest, older]).map(async (id) => [id, await readInbox(cli, id, signal)]))
    const postSources = new Map()
    const view = swarmView(source, selected, trees, metrics, new Map(reads), key, true, postSources)
    for (const [id, evidence] of postSources) {
      details[id] = redactText(evidence.body, 8192, evidence.role).text
    }
    return view
  }
  input.tasks = [...history, active]
  const all = await projectView(null)
  const recent = await projectView(newest)
  const old = await projectView(older)
  input.tasks = [...history.map((task) => ({ ...task, status: 'running' })), { ...active, status: 'succeeded' }]
  const overflow = await projectView(newest)
  return { recent, overflow, details, views: { all, [key(newest)]: recent, [key(older)]: old } }
}

async function archivedDeliveryFixture() {
  const fixture = deliveryCatalogFixture(55)
  const { view, sources } = await fixture.projectView(true)
  const history = parseTargetHistory('refs/remotes/origin/main', [
    'ae'.repeat(20), `${fixture.base} ${fixture.head}`, fixture.at / 1000 + 40, 'Merge pull request #101 from demo/topic'
  ].join('\t'))
  applyDeliveryReceptions(view.deliveryCatalog.records, sources.prClaims, history)
  const comment = deliveryCatalogFixture(0)
  comment.input.rows.splice(1)
  comment.input.mail.splice(1)
  comment.input.mail[0].body = `候选 ${comment.head}。已提交 PR #101 的评论。`
  const notes = await comment.projectView(true)
  applyDeliveryReceptions(notes.view.deliveryCatalog.records, notes.sources.prClaims, history)
  const navigation = deliveryCatalogFixture(2)
  navigation.input.incompleteInventory = true
  const other = navigation.task('task_running', '同时执行的交付', navigation.at + 20_000)
  other.status = 'running'
  navigation.input.rows.push(other)
  const blocked = deliveryCatalogFixture(55)
  blocked.handoff('ci-blocked', blocked.head, null)
  const boundary = deliveryCatalogFixture(47)
  const revisions = deliveryRevisionFixture()
  const archived = await revisions.projectView(true, false, revisions.proofs)
  const live = await revisions.projectView(true, true, revisions.proofs, revisions.rescue, revisions.final.head)
  const shared = revisions.firstPass.head
  revisions.reportBody(revisions.parent, `候选 ${shared}。已开增量 PR #101 并关联工作树。`)
  revisions.reportBody(revisions.rescue, [
    `候选 ${shared}。已提交 [修订说明](docs/changes.md#101) 的 PR #102，目标 [#101](${revisions.pr(101)})。`,
    `已提交 [PR #101](${revisions.pr(101)}) 的审查意见。`,
    '#101 保持不变。仅在本地模拟验证。另一项已开 PR #101。',
    '## 参考链接', revisions.pr(101)
  ].join('\n'))
  const ownership = await revisions.projectView(true, false, revisions.proofs)
  const followUp = deliveryFollowUpFixture()
  const followed = await followUp.projectView(true, true, followUp.proofs, followUp.rescue, followUp.latest.head)
  applyDeliveryReceptions(ownership.view.deliveryCatalog.records, ownership.sources.prClaims,
    parseTargetHistory('refs/remotes/origin/main', [
      'be'.repeat(20), `${revisions.base} ${shared}`, revisions.at / 1000 + 100, 'Merge pull request #101 from demo/topic'
    ].join('\t')))
  const at = Date.now() - 70_000
  const circuit = async (same, done = false) => {
    const { view, slices } = await deliveryCircuitFixture(same, done, { at }).projectCircuit()
    const alerts = slices.filter((slice) => slice.circuitOpen).map(({ key }) => ({ kind: 'circuit', slice: key }))
    return { ...view, slices, members: [], alerts, externalAlerts: [], timeline: [], decisions: [] }
  }
  return { 'delivery-circuit': await circuit(false), 'delivery-circuit-same': await circuit(true),
    'delivery-circuit-done': await circuit(false, true),
    'delivery-catalog': view, 'delivery-navigation': (await navigation.projectView(true)).view,
    'delivery-49': (await boundary.projectView(true)).view,
    'delivery-ci': (await blocked.projectView(true)).view,
    'delivery-versions-archived': { ...archived.view, slices: archived.slices },
    'delivery-versions-live': { ...live.view, slices: live.slices },
    'delivery-pr-comment': notes.view, 'delivery-pr-ownership': ownership.view,
    'delivery-followup': { ...followed.view, slices: followed.slices, members: [], alerts: [], externalAlerts: [],
      timeline: [], decisions: [] } }
}

async function modelFixtures() {
  const live = 'run_live_models'
  const history = 'run_retired_models'
  const workspace = 'demo::/fixture/models'
  const archived = 'demo::/fixture/models-archived'
  const at = Date.now() - 20_000
  const key = (value) => createHash('sha256').update(value).digest('hex').slice(0, 24)
  const originalRequest = { model: 'gpt-6.2-sol', effort: 'ultra' }
  const effectiveLaunch = { model: 'gemini-4-neon', effort: 'xhigh' }
  const admittedRuntime = { ...effectiveLaunch, source: 'admitted' }
  const rows = [
    [live, 'execute', workspace, 'active', { id: 'codex', model: 'gpt-6.2-sol' }, '实现运行事实', {
      agent: 'codex', runtime: { source: 'admitted', model: 'gpt-6.2-sol', effort: 'ultra' },
      launch: { effective: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' } }
    }],
    [live, 'review', workspace, 'active', { id: 'antigravity' }, 'Fresh Cross-Family Read-Only Review', {
      agent: 'antigravity', launch: { requested: { agent: 'antigravity', model: 'gemini-4-neon-xhigh' },
        effective: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' } }
    }],
    [live, 'changed_cli', workspace, 'completed', { id: 'antigravity', model: effectiveLaunch.model }, '实现 CLI 调整', {
      agent: 'antigravity', launch: { requested: { agent: 'codex', ...originalRequest },
        effective: { agent: 'antigravity', ...effectiveLaunch } }, runtime: admittedRuntime
    }, { requested: originalRequest, configured: effectiveLaunch, runtime: admittedRuntime }],
    [history, 'history', archived, 'completed', { id: 'pi' }, '修复历史派工', null,
      { runtime: { model: 'google-ai-ultra/gemini-4-carbon', effort: 'max' } }],
    [history, 'old_record', archived, 'completed', { id: 'codex' }, '整理旧记录', null],
    [history, 'historical_review', archived, 'completed', null, 'Fresh Cross-Family Read-Only Review', null,
      { requested: { model: 'claude-opus-5-5-high' }, configured: { model: 'claude-opus-5-5', effort: 'high' } }]
  ].map(([runId, id, worktreeId, dispatchStatus, provider, title, options, workerSettings]) => {
    const dispatchId = `ctx_${id}`
    const taskId = `task_${id}`
    const agentTerminalHandle = `dispatch:${dispatchId}`
    return {
      row: { runId, dispatchId, taskId, dispatchStatus, agentTerminalHandle, resource: { worktreeId },
        projection: { runId, dispatchId, taskId, host: { id: 'local' }, workspace: { id: worktreeId }, provider } },
      detail: { dispatch: { id: dispatchId, runId, taskId },
        worker: { dispatchId, worktreeId, agentTerminalHandle, startOptions: options } },
      task: { id: taskId, title, dispatch_id: dispatchId, status: dispatchStatus === 'completed' ? 'succeeded' : 'running' },
      workerSettings
    }
  })
  const handoff = transferHistory([history, history], live, 'demo::/fixture/handed-off-worktree', at - 1600)
  rows.push(...handoff.previous, { row: handoff.successor, task: handoff.followup })
  const cli = async (query) => {
    if (query.kind === 'runs') return { runs: [{ id: live, created_at: at }, { id: history, created_at: at - 2000 }] }
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: rows.map(({ row }) => row) }
    if (query.kind === 'worker') {
      const found = rows.find(({ row }) => row.dispatchId === query.dispatch)
      if (!found?.detail?.worker.startOptions) throw new Error('worker-show unavailable')
      return { ...found.detail, projection: found.row.projection }
    }
    if (query.kind === 'run') return { run: { id: query.id,
      objective: query.id === live ? '模型分工' : '历史模型分工', created_at: query.id === live ? at : at - 2000 } }
    if (query.kind === 'gates') return { runId: query.id, gates: [] }
    if (query.kind === 'tasks') return { runId: query.id, tasks: rows.filter(({ row }) => row.runId === query.id).map(({ task }) => task) }
    return { messages: rows.filter(({ row, workerSettings, message }) => row.runId === query.id && (workerSettings || message))
      .map(({ row, workerSettings, message }, index) => message ? { ...message, sequence: index + 1 } : ({
        run_id: row.runId, sequence: index + 1, type: 'worker_done', created_at: at,
        from_handle: row.agentTerminalHandle, to_handle: `run:${row.runId}`,
        subject: '历史回报', body: '归属检查完成。',
        payload: { dispatchId: row.dispatchId, taskId: row.taskId, outcome: 'succeeded', workerSettings }
      })) }
  }
  const signal = new AbortController().signal
  const source = await readOrchestration(cli, 'demo', signal)
  const trees = new Map([[workspace, { label: '模型工作树', path: null, jump: null }]])
  const metrics = parseMetrics({ partial: false, text: [
    { repo: '/fixture/models-archived', head: 'a'.repeat(40), status: 'STARTED', verdict: 'PENDING',
      verified_at: at - 800, review_id: '123456789abc' },
    { repo: '/fixture/models-archived', head: 'a'.repeat(40), status: 'CIRCUIT_UNLOCK', verdict: 'RESET',
      verified_at: at - 500, reason: '隔离复核完成' }
  ].map((row) => JSON.stringify(row)).join('\n') })
  const views = await Promise.all(source.runs.map(async (run) => {
    const [inbox, evidence] = await Promise.all([readInbox(cli, run.id, signal), readWorkerEvidence(cli, workerDetailTargets([run]), signal)])
    return [key(run.id), swarmView(source, run.id, trees, metrics, new Map([[run.id, inbox]]),
      key, true, undefined, undefined, evidence)]
  }))
  return { initial: key(live), retired: key(history), slice: key(workspace), views: Object.fromEntries(views) }
}

async function entry(name) {
  const result = await Bun.build({ entrypoints: [`src/${name}.ts`], target: 'browser', format: 'esm', write: false })
  if (!result.success) throw new Error(`Build failed for ${name}`)
  const html = (await Bun.file(`src/${name}.html`).text()).replace(
    `<script type="module" src="./${name}.ts"></script>`,
    `<script src="./mock.js"></script><script type="module" src="./${name}.js"></script>`
  )
  return { html, bundle: result.outputs[0] }
}
const [panel, canvas, checkGaps, coverageFixtures, modelViews, taskViews, explicitBases, archivedDelivery] = await Promise.all([
  entry('panel'), entry('swarm-canvas'), checkGapFixtures(), runCoverageFixtures(), modelFixtures(), taskCoverageFixtures(),
  explicitBaseFixtures(process.env.PSTACK_VERIFY_OUTPUT), archivedDeliveryFixture()
])
const watchedHead = 'af1249ee'.repeat(5)
const newHead = 'd8e6a510'.repeat(5)
const mergeReceipt = {
  pr_ref: 'demo/panel#47', generation: 1, status: 'already_settled', reason: 'pr_merged',
  head_sha: watchedHead, checked_at: new Date(Date.now() - 30 * 60_000).toISOString(),
  ci_settled: false, required_checks_passed: false, merge_ready: false
}
const mergedCi = (head) => JSON.stringify(watchPrReadiness(mergeReceipt, null, 47, 'demo/panel', head))
const script = String.raw`
window.__pstackVerifyNonce = ${JSON.stringify(nonce)}
const __clockParam = Number(new URL(location).searchParams.get('clock'))
let __fixedClock = Number.isFinite(__clockParam) && __clockParam > 0 ? __clockParam : null
const __nativeDateNow = Date.now.bind(Date)
Date.now = () => (__fixedClock !== null ? __fixedClock : __nativeDateNow())
const themeParam = new URL(location).searchParams.get('theme')
const isLight = themeParam === 'light' || themeParam === 'light-warm'
document.documentElement.classList.add(isLight ? 'light' : 'dark')
const colors = themeParam === 'light-warm'
  ? { background:'#fbf1c7', foreground:'#3c3836', card:'#f2e5bc', border:'#a89984', muted:'#f2e5bc', 'muted-foreground':'#665c54', accent:'#ebdbb2', primary:'#9d0006', 'primary-foreground':'#fbf1c7', ring:'#9d0006', destructive:'#dc2626', 'destructive-foreground':'#ffffff' }
  : themeParam === 'light'
    ? { background:'#ffffff', foreground:'#111827', card:'#ffffff', border:'#e6e8ec', muted:'#f3f4f6', 'muted-foreground':'#6b7280', primary:'#111827', 'primary-foreground':'#ffffff', destructive:'#dc2626', 'destructive-foreground':'#ffffff' }
    : { background:'#14171c', foreground:'#f1f5f9', card:'#1b2028', border:'#2c3440', muted:'#232a35', 'muted-foreground':'#94a3b8', primary:'#f1f5f9', 'primary-foreground':'#111827', destructive:'#dc2626', 'destructive-foreground':'#ffffff' }
for (const [name,value] of Object.entries(colors)) document.documentElement.style.setProperty('--orca-' + name, value)
const listeners = new Map()
const head = '1e2f3a4b'.repeat(5)
const base = Date.now() - 54_000
const postDefaults = {kind:'inbox',truncated:false,reasonCode:null,round:null,sliceKey:null,head:null,tamperKind:null,unlock:null}
const evidenceDefaults = {
  explore:false, reviewRestartRequired:false, mergeRestriction:null,
  circuitOpen:false,
  verifySummary:null, verifyChecks:[], verifyReusedFrom:null, reviewReusedFrom:null, baselineStatus:null, deliveryGaps:[],
  implicitDecisions:[], notCovered:[], independentVerification:null,
  diffScope:null, blockingFindings:[], reportRef:null, reviewMessageId:null
}
const snapshot = {
  stream:'synthetic', revision:1, project:'demo', pinned:null,
  projects:[{key:'demo',label:'orca-pstack-panel'},{key:'other',label:'demo-service'}],
  availability:'ready', at:base + 54_000,
  health:'pass', metrics:'available', metricsReason:null, orchestration:'available', inventoryTruncated:false,
  slices:[
    {
      ...evidenceDefaults,
      key:'slice-main', label:'main', main:true, head:'ea9317a0', tier:null, stage:null,
      implementation:null, review:null, failures:null, verify:'unknown', crossReview:'unknown', decisions:0,
      runScope:'project', failuresLowerBound:null, lastRound:null, receiptHead:null, verifyHead:null, unlocksUsed:null, unlockLimit:2,
      report:null, unlockable:false
    },
    {
      ...evidenceDefaults,
      key:'slice', label:'演示工作树', main:false, head:head.slice(0,8), pr:38, tier:'L3', stage:3,
      implementation:2, review:3, failures:3, circuitOpen:true, verify:'pass', crossReview:'fail', decisions:5,
      runScope:'current', failuresLowerBound:null, lastRound:{ round:3, head:head.slice(0,8), status:'REJECTED', verdict:'FAIL', reasonCode:'FAIL', at:base+54_000 }, receiptHead:null, verifyHead:head.slice(0,8), unlocksUsed:0, unlockLimit:2,
      report:{ verdict:'fail', independent:true, decisions:true, gaps:true }, unlockable:true,
      verifySummary:{ name:'面板验证',exitCode:0,durationMs:42,head:head.slice(0,8) },
      reportRef:{ head,reviewId:'aa11bb22cc33' }, blockingFindings:['先复核工作树归属与当前 HEAD。', '核对跨运行外部工作树边界与提交摘要。']
    },
    {
      ...evidenceDefaults,
      key:'slice-a', label:'issue-1a', main:false, head:'90a43bc1', pr:37, tier:'L3', stage:5,
      implementation:1, review:1, failures:0, verify:'pass', crossReview:'pass', decisions:3,
      runScope:'current', failuresLowerBound:null, lastRound:{ round:1, head:'90a43bc1', status:'VERIFIED', verdict:'PASS', reasonCode:null, at:base+46_000 }, receiptHead:'90a43bc1', verifyHead:'90a43bc1', unlocksUsed:0, unlockLimit:2,
      report:{ verdict:'pass', independent:true, decisions:true, gaps:true }, unlockable:false,
      implicitDecisions:['沿用当前工作树归属。'], notCovered:['其他宿主机上的编辑器。'],
      independentVerification:{kind:'executed',summary:'独立跑了面板验证。'}, diffScope:{added:32,files:2}
    }
  ],
  runs:[
    {id:'active',label:'Pstack Swarm 交付进展账本与层次树',at:base,retired:false},
    {id:'retired',label:'Slice A 底座协议与脱敏边界',at:base - 3_600_000,retired:true}
  ],
  selectedRun:'active', inboxScope:{loadedRuns:1,totalRuns:1,truncated:false},
  goal:'交付 Loomr 风格进展账本与 main 主控层次树并保持 L3 解锁与脱敏边界',
  tasks:[
    {id:'task-1',title:'交付进展账本与因果事件链',summary:'构建 src/views/progress.ts、src/swarm-ui.ts 与亮暗双主题样式，无外部资源依赖',state:'done',members:['m-ui'],dependsOn:[],at:base,completedAt:base+18_000},
    {id:'task-2',title:'main 主控状态对齐与工作树层次',summary:'完善 src/worker.ts、src/graph-state.ts 与 src/views/members.ts 的只读协调与层次展示',state:'done',members:['m-graph'],dependsOn:['task-1'],at:base+12_000,completedAt:base+38_000},
    {id:'task-3',title:'验证 Swarm <img src=x onerror="window.__xss=1">',summary:'在真实浏览器中完成三标签、窄侧栏与确认式熔断解锁验收',state:'running',members:['member'],dependsOn:['task-2'],at:base+30_000,completedAt:null}
  ],
  threads:[
    {id:'thread',subject:'交付消息与终审流',posts:['p-1','p-2','p-3','p-4','p-5']}
  ],
  board:[
    {...postDefaults,id:'p-1',sequence:1,at:base,type:'dispatch',subject:'派发进展账本任务',body:'请基于 src/protocol.ts 交付交付进展 / 交接记录 / 成员与工作树三个视图，并保持 src/unlock.ts 确认式解锁不变。',from:'@main',to:'@implementer',member:'m-main',recipient:'m-ui',taskId:'task-1',dispatchId:'d-1',outcome:null},
    {...postDefaults,id:'p-2',sequence:2,at:base+14_000,type:'worker_done',truncated:true,subject:'UI 组件完成',body:'[done] 已完成 src/views/progress.ts 与 src/swarm-ui.ts：\n- 3 层交付进展账本与因果事件链\n- 全程 DOM 节点构造，无任何 innerHTML 注入面',from:'@implementer',to:'@main',member:'m-ui',recipient:'m-main',taskId:'task-1',dispatchId:'d-1',outcome:'succeeded'},
    {...postDefaults,id:'p-3',sequence:3,at:base+28_000,type:'message',subject:'全员同步规范',body:'提醒全部成员：禁止写入绝对路径，确保 scripts/stage-plugin.sh 同步包含全部新增源码。',from:'@main',to:'@all',member:'m-main',recipient:null,taskId:null,dispatchId:null,outcome:null},
    {...postDefaults,id:'p-4',sequence:4,at:base+42_000,type:'worker_done',subject:'交付消息',body:'[done] 载荷安全自检：<img src=x onerror="window.__xss=1"> 以及 <script>window.__xss=2</script> 应按纯文本渲染，路径 src/safe-text.ts 高亮为代码胶囊。',from:'@implementer',to:'@main',member:'member',recipient:'m-main',taskId:'task-3',dispatchId:'d-3',outcome:'succeeded'},
    {...postDefaults,id:'p-5',kind:'review',sequence:null,round:3,reasonCode:'FAIL',sliceKey:'slice',at:base+54_000,type:'REJECTED',subject:'终审未通过',body:'演示工作树连续第 3 轮跨家族终审未通过，触发熔断保护；请审阅证据后决定是否确认式解锁。',from:'@reviewer',to:'@main',member:'m-rev',recipient:'m-main',taskId:null,dispatchId:'d-4',outcome:'FAIL'}
  ],
  roster:[
    {key:'member',slice:'slice',label:'issue-1b',role:'implementer',engine:'antigravity',model:'gemini-4-neon',state:'working',since:base+20_000,retired:false,jump:'terminal'},
    {key:'m-ui',slice:'slice-a',label:'ui-builder',role:'implementer',engine:'antigravity',model:'gemini-4-neon',state:'done',since:base,retired:true,jump:null},
    {key:'m-graph',slice:'slice-a',label:'graph-engine',role:'implementer',engine:'codex',model:'gpt-6.2-sol',state:'done',since:base+10_000,retired:true,jump:null},
    {key:'m-rev',slice:'slice',label:'codex-review',role:'reviewer',engine:'codex',model:'gpt-6.3-astra',state:'done',since:base+40_000,retired:true,jump:null}
  ],
  graph:{
    nodes:[], edges:[],
    posts:[
      {id:'p-1',offsetMs:0},{id:'p-2',offsetMs:14_000},{id:'p-3',offsetMs:28_000},
      {id:'p-4',offsetMs:42_000},{id:'p-5',offsetMs:54_000}
    ],
    spanMs:54_000
  },
  members:[
    {key:'m-main',slice:'slice-main',role:'main',engine:'antigravity',model:'gemini-4-neon',state:'waiting',since:base,jump:'terminal'}
  ],
  timeline:[
    {slice:'slice',at:base+6_000,kind:'commit',head:'0a0b0c0d',round:null},
    {slice:'slice',at:base+8_000,kind:'commit',head:head.slice(0,8),round:null},
    {slice:'slice',at:base+16_000,kind:'verify-pass',head:head.slice(0,8),round:null},
    {slice:'slice-a',at:base+48_000,kind:'pr',head:'90a43bc1',round:null},
    {slice:'slice-a',at:base+52_000,kind:'ci-ready',head:'90a43bc1',round:null}
  ],
  decisions:[
    {slice:'slice',at:base+5_000,phase:'architecture',decision:'保留工作树归属检查',why:'只打开当前项目报告',result:'通过'},
    {slice:'slice',at:base+10_000,phase:'test',decision:'核对画布导航',why:'避免旧意图串项目',result:'通过'},
    {slice:'slice',at:base+15_000,phase:'design',decision:'保留换行与列表',why:'便于阅读完整交接',result:'通过'},
    {slice:'slice',at:base+20_000,phase:'verify',decision:'保留检查名与退出码',why:'核对本地验单',result:'通过'},
    {slice:'slice',at:base+25_000,phase:'review',decision:'显示第一条阻塞项',why:'定位最近的终审问题',result:'通过'}
  ],
  alerts:[{slice:'slice',kind:'circuit'}], externalAlerts:[]
}
const scenario = new URL(location).searchParams.get('scenario')
const coverageFixtures = ${JSON.stringify(coverageFixtures)}
const modelViews = ${JSON.stringify(modelViews)}
const taskViews = ${JSON.stringify(taskViews)}
const archivedDelivery = ${JSON.stringify(archivedDelivery)}
const checkEvidence = ${JSON.stringify(checkGaps)}
const explicitBaseEvidence = ${JSON.stringify(explicitBases)}
const projectRoutes = ${JSON.stringify(parseRoutes(routeResponse()))}
const actualRoutes = ${JSON.stringify(parseRoutes(routeResponse({cli:'antigravity', model:'gemini-4-carbon-high', tier:'L3'}),
  {cli:'antigravity', model:'gemini-4-carbon-high', tier:'L3'}))}
window.routesCalls = 0
window.routeReplies = []
window.deferRoutes = false
window.routesUnavailable = false
window.showRunHistory = (name) => {
  Object.assign(snapshot, structuredClone(coverageFixtures[name]))
  snapshot.revision += 1
  listeners.get('swarm.snapshot')(structuredClone(snapshot))
}
const [mainSlice, failed, passed] = snapshot.slices
const ordinary = { verify:'unknown', crossReview:'unknown', failures:0, lastRound:null, report:null, unlockable:false, ...evidenceDefaults }
const noAlert = () => { snapshot.alerts = [] }
function emptyRuns() {
  Object.assign(snapshot, {
    runs:[], selectedRun:null, inboxScope:{loadedRuns:0,totalRuns:0,truncated:false},
    tasks:[], threads:[], board:[], roster:[], goal:null, timeline:[], decisions:[]
  })
  snapshot.graph = { nodes:[],edges:[],posts:[],spanMs:0 }
  noAlert()
}
switch (scenario) {
  case 'pending-order': {
    snapshot.slices = [mainSlice, failed, { ...passed, ...ordinary, label:'待回复树', stage:1 }]
    snapshot.tasks = []
    snapshot.threads = []
    snapshot.board = [
      snapshot.board.find((post) => post.id === 'p-5'),
      { ...postDefaults, id:'pending-ask', sequence:6, at:base+55_000, type:'question',
        from:'@implementer', to:'@main', member:'pending-worker', recipient:'m-main',
        subject:'核对待回复树', body:'待回复树是否可以继续？', sliceKey:'slice-a' }
    ]
    snapshot.roster = [
      { ...snapshot.roster[0], key:'pending-worker', slice:'slice-a', label:'待回复执行者', state:'waiting' }
    ]
    snapshot.timeline = []
    snapshot.decisions = []
    const target = new URL(location).searchParams.get('pending-target')
    if (target === 'member') {
      snapshot.slices = [mainSlice]
      snapshot.roster = ['first', 'second'].map((key) => ({
        ...snapshot.roster[0], key, label:key, slice:'', state:'blocked', jump:null
      }))
      snapshot.board = []
      noAlert()
    } else if (target === 'task' || target === 'task-pair') {
      snapshot.board.pop()
      snapshot.tasks = [{ id:'unbound-task', title:'未绑定工作树的受阻派工', summary:'等待素材', state:'blocked',
        members:[], dependsOn:[], at:base, completedAt:null }]
      if (target === 'task-pair') {
        noAlert()
        snapshot.slices = [mainSlice]
        snapshot.board = []
        snapshot.tasks.unshift({ ...snapshot.tasks[0], id:'first-task', title:'第一条受阻派工' })
      }
    } else if (target === 'slice') {
      snapshot.board.pop()
      Object.assign(snapshot.slices[2], { label:'验证失败树', verify:'fail', stage:2 })
    } else if (target === 'unbound') {
      Object.assign(snapshot.board[1], { sliceKey:null, member:null, taskId:null, dispatchId:null })
    } else if (['question-gate', 'question-only', 'escalation-invalid', 'escalation-invalid-extra'].includes(target)) {
      const escalation = target.startsWith('escalation')
      const tree = { ...passed, label:'同树验审证据' }
      const question = snapshot.board[1]
      snapshot.slices = [mainSlice, tree]
      snapshot.board = [{ ...question, type:escalation ? 'escalation' : 'question',
        body:escalation ? '依赖未满足，暂时无法继续。' : '是否按既定范围放行？' }]
      noAlert()
      if (escalation) {
        Object.assign(tree, { stage:3, crossReview:'invalid', receiptHead:null,
          report:{ verdict:'invalid', independent:false, decisions:false, gaps:false } })
      } else if (target === 'question-gate') {
        snapshot.alerts.push({ slice:tree.key, kind:'gate2' })
      }
      if (target === 'escalation-invalid-extra') {
        snapshot.slices.push({ ...passed, key:'extra-tree', label:'另一棵待放行树' })
        snapshot.alerts.push({ slice:'extra-tree', kind:'gate2' })
      }
    } else if (target === 'invalid-review') {
      noAlert()
      Object.assign(failed, { ...ordinary, label:'损坏报告树', stage:3, verify:'pass', crossReview:'invalid',
        report:{ verdict:'invalid', independent:false, decisions:false, gaps:false } })
      const activeWorker = { ...snapshot.roster[0], state:'working' }
      const reviewWorker = { ...activeWorker, key:'broken-worker', label:'终审证据执行者', slice:failed.key }
      snapshot.roster = [activeWorker, reviewWorker]
      snapshot.tasks = snapshot.roster.map((member) => ({
        id:member.key, title:member.label, summary:'', state:'running', members:[member.key],
        dependsOn:[], at:base, completedAt:null
      }))
      snapshot.board = [
        { ...postDefaults, id:'old-review-evidence', sequence:6, at:base+55_000, type:'handoff',
          sliceKey:failed.key, taskId:reviewWorker.key, member:reviewWorker.key,
          from:'@implementer', to:'@main', recipient:'m-main', dispatchId:'broken-dispatch', outcome:null,
          subject:'核对损坏报告', body:'终审报告缺少有效结论。' },
        { ...postDefaults, id:'new-active-handoff', sequence:7, at:base+56_000, type:'handoff',
          sliceKey:'slice-a', taskId:activeWorker.key, member:activeWorker.key,
          from:'@implementer', to:'@main', recipient:'m-main', dispatchId:'active-dispatch', outcome:null,
          subject:'继续实现功能', body:'当前工作树正在实现。' }
      ]
    }
    break
  }
  case 'd11-replay':
  case 'single-lifecycle': {
    noAlert()
    const nowTs = Date.now() - 15 * 60_000
    const { timeline: initialTimeline, ...initialVerification } = structuredClone(checkEvidence['check-lifecycle'])
    const lcSlice = {
      ...failed, ...ordinary, key:'slice-lc', label:'revert-44-history', head:'612da303', pr:null, tier:'L3', stage:2,
      ...initialVerification, runScope:'current', crossReview:'unknown', receiptHead:null,
      diffScope:{ added:48, files:4 }
    }
    lcSlice.verifyChecks.find((check) => check.status === 'RUNNING').startedAt = nowTs - 2 * 60_000
    snapshot.at = nowTs
    snapshot.goal = '交付单任务生命周期与模型路由体验'
    snapshot.slices = [{ ...mainSlice }, lcSlice]
    snapshot.roster = [
      {
        key:'m-lc-impl', slice:'slice-lc', label:'revert-44-history', role:'implementer', engine:'codex', model:'gpt-6.2-sol',
        modelEvidence:{
          runtime:{ engine:'codex', model:'gpt-6.2-sol', effort:'ultra', reported:true },
          configured:{ engine:'codex', model:'gpt-6.2-sol', effort:'high' }
        },
        state:'working', since:nowTs - 12 * 60_000, retired:false, jump:'terminal'
      }
    ]
    snapshot.tasks = [{
      id:'t-lc', title:'恢复到手动翻批前的版本', summary:'计划同时撤回 #45 和 #46，保留原提交历史。', state:'running',
      members:['m-lc-impl'], dependsOn:[], at:nowTs - 12 * 60_000, completedAt:null,
      detail:{
        sliceKey:'slice-lc', attemptMember:'m-lc-impl', goal:'计划同时撤回 #45 和 #46，保留原提交历史。',
        report:null, gateQuestion:null, canPreviewReview:true, recentPosts:['p-lc-1']
      }
    }]
    snapshot.board = [
      { ...postDefaults, id:'p-lc-1', sequence:1, at:nowTs - 11 * 60_000, type:'dispatch', subject:'派给 Codex 执行，等级 L3',
        body:'按 L3 流程恢复旧版运行列表并验证交互。', from:'@main', to:'@implementer', member:'m-main', recipient:'m-lc-impl', taskId:'t-lc', dispatchId:'d-lc', outcome:null }
    ]
    snapshot.threads = [{ id:'th-lc', subject:'恢复到手动翻批前的版本', posts:['p-lc-1'] }]
    snapshot.timeline = [
      ...initialTimeline,
      { slice:'slice-lc', at:nowTs - 8 * 60_000, kind:'commit', head:'612da303', round:null },
      { slice:'slice-lc', at:nowTs - 4 * 60_000, kind:'verify-pass', head:'612da303', round:null }
    ]
    snapshot.decisions = [
      { slice:'slice-lc', at:nowTs - 6 * 60_000, phase:'implementation', decision:'保留原提交历史', why:'避免强推改写共享历史', result:'已提交' }
    ]
    const first = lcSlice.head
    const updated = 'ca46e219'
    const task = snapshot.tasks[0]
    const reason = '快速切换批次会短暂保留上一批次的标题。'
    const checksFor = (head) => ['doctor', 'drive', 'lint'].map((name, index) =>
      ({ name, status:'PASS', exitCode:0, durationMs:42 + index * 26, head }))
    const verifyComplete = (at) => {
      Object.assign(lcSlice, { verify:'pass', verifyHead:lcSlice.head, verifyChecks:checksFor(lcSlice.head), deliveryGaps:[] })
      snapshot.timeline.push({ slice:lcSlice.key, at, kind:'verify-pass', head:lcSlice.head, round:null })
    }
    const reviewRound = (round, status, verdict, at) => {
      const head = lcSlice.head
      Object.assign(lcSlice, { review:round, lastRound:{ round, head, status, verdict, reasonCode:null, at } })
      const kind = status === 'STARTED' ? 'review-start' : verdict === 'FAIL' ? 'review-fail' : 'review-pass'
      snapshot.timeline.push({ slice:lcSlice.key, at, kind, head, round })
      snapshot.board.push({ ...postDefaults, id:'review-' + round + '-' + status, sequence:null, kind:'review',
        sliceKey:lcSlice.key, type:status, subject:'独立终审', body:'antigravity · gemini-4-neon',
        at, round, head, from:'@reviewer', to:'@project', member:'m-lc-rev-' + round,
        recipient:null, taskId:null, dispatchId:'d-lc-rev-' + round, outcome:verdict })
    }
    const startReview = (round, at) => {
      verifyComplete(at - 1_000)
      Object.assign(lcSlice, { stage:3, crossReview:'pending', blockingFindings:[] })
      snapshot.roster.push({
        key:'m-lc-rev-' + round, slice:lcSlice.key, label:lcSlice.label, role:'reviewer', engine:'antigravity', model:'gemini-4-neon',
        modelEvidence:{
          requested:{ engine:'antigravity', model:'gemini-4-neon-xhigh', effort:null },
          configured:{ engine:'antigravity', model:'gemini-4-neon', effort:'xhigh' }
        },
        state:'working', since:at, retired:false, jump:'terminal'
      })
      task.detail.canPreviewReview = false
      reviewRound(round, 'STARTED', 'PENDING', at)
    }
    const scenes = {
      'review-1': (at) => startReview(1, at),
      returned: (at) => {
        Object.assign(lcSlice, { crossReview:'fail', failures:1, blockingFindings:[reason] })
        reviewRound(1, 'REJECTED', 'FAIL', at)
        Object.assign(snapshot.roster[1], { state:'done', retired:true, jump:null })
        snapshot.board.push({ ...postDefaults, id:'r1-reason', sequence:2, at, type:'message',
          subject:'R1 请调整批次标题', body:reason, from:'@reviewer', to:'@main', member:'m-lc-rev-1', recipient:'m-main',
          taskId:null, dispatchId:'d-lc-rev-1', sliceKey:lcSlice.key, head:first, outcome:null })
      },
      rework: (at) => {
        snapshot.board.push({ ...postDefaults, id:'p-rework', sequence:3, at, type:'message',
          subject:'接手返工', body:'已接手本轮返工。先确认批次标题的清空时机。', from:'@implementer', to:'@main',
          member:'m-lc-impl', recipient:'m-main', taskId:task.id, dispatchId:'d-lc', sliceKey:lcSlice.key, head:first, outcome:null })
        task.detail.recentPosts.unshift('p-rework')
      },
      submitted: (at) => {
        Object.assign(lcSlice, { head:updated, stage:2, verify:'stale', crossReview:'stale', review:null,
          report:null, blockingFindings:[] })
        snapshot.timeline.push({ slice:lcSlice.key, at, kind:'commit', head:updated, round:null })
      },
      reverify: (at) => {
        const { verify, verifyHead, verifyChecks, verifySummary, deliveryGaps } = structuredClone(checkEvidence['check-lifecycle-reverify'])
        verifyChecks.find((check) => check.status === 'RUNNING').startedAt = at
        Object.assign(lcSlice, { verify, verifyHead, verifyChecks, verifySummary, deliveryGaps })
      },
      'review-2': (at) => startReview(2, at),
      ci: (at) => {
        Object.assign(lcSlice, { stage:4, crossReview:'pass', receiptHead:updated, failures:0, pr:74,
          ci:{ status:'waiting', at, armedAt:at } })
        reviewRound(2, 'VERIFIED', 'PASS', at - 1_000)
        lcSlice.lastRound.attribution = { priorBlockingResolved:1, newFindingsCount:0, premiseSuspect:null }
        snapshot.board.at(-1).attribution = lcSlice.lastRound.attribution
        Object.assign(snapshot.roster[2], { state:'done', retired:true, jump:null })
        snapshot.timeline.push({ slice:lcSlice.key, at, kind:'pr', head:updated, round:null })
      },
      gate: (at) => {
        Object.assign(lcSlice, { stage:5, ci:{ ...lcSlice.ci, status:'ready', at },
          implicitDecisions:['先清空过期标题，再显示新批次。'], notCovered:['未实测屏幕阅读器切换公告。'] })
        snapshot.alerts = [{ slice:lcSlice.key, kind:'gate2' }]
        snapshot.timeline.push({ slice:lcSlice.key, at, kind:'ci-ready', head:updated, round:null })
      },
      merged: (at) => {
        lcSlice.ci = { ...lcSlice.ci, status:'closed', at, merged:true }
        task.state = 'completed'
        task.completedAt = at
        noAlert()
      }
    }
    if (scenario === 'd11-replay') {
      const project = ${projectDeliveryReplay.toString()}
      const frames = new Map()
      const { 'review-1': review, ...remaining } = scenes
      const steps = {
        dispatched: () => {}, developing: () => {}, 'review-1': review, reported: () => {}, ...remaining
      }
      for (const [i, [name, advance]] of Object.entries(steps).entries()) {
        snapshot.at = nowTs + i * 60_000
        advance(snapshot.at)
        const frame = structuredClone(snapshot)
        project(frame, name, postDefaults)
        frames.set(name, frame)
      }
      Object.assign(snapshot, frames.get('dispatched'))
      window.stepDeliveryReplay = (name) => {
        if (!frames.has(name)) throw new Error('Unknown replay stage ' + name)
        window.replaySnapshot(frames.get(name), frames.get(name).at)
      }
      break
    }
    const sceneNames = Object.keys(scenes)
    let sceneIndex = 0
    window.advanceDelivery = (scene) => {
      if (scene !== sceneNames[sceneIndex]) throw new Error('Expected ' + sceneNames[sceneIndex])
      const at = nowTs + (sceneIndex + 1) * 60_000
      scenes[scene](at)
      sceneIndex += 1
      snapshot.revision += 1
      snapshot.at = at
      listeners.get('swarm.snapshot')(structuredClone(snapshot))
    }
    window.editDuringVerification = () => {
      const { timeline, ...edited } = structuredClone(checkEvidence['check-editing'])
      edited.verifyChecks.find((check) => check.status === 'RUNNING').startedAt = nowTs - 2 * 60_000
      Object.assign(lcSlice, edited)
      snapshot.revision += 1
      listeners.get('swarm.snapshot')(structuredClone(snapshot))
    }
    window.advanceToReview = () => window.advanceDelivery('review-1')
    break
  }
  case 'single-ended':
  case 'post-merge-base-behind':
  case 'historical-pr-merge': {
    noAlert()
    const nowTs = Date.now()
    const endRound = { round:1, head:'af1249ee', status:'VERIFIED', verdict:'PASS', reasonCode:null, at:nowTs - 34 * 60_000 }
    const endSlice = {
      ...passed, key:'slice-end', label:'time-display', head:'af1249ee', pr:47, tier:'L2', stage:4, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'af1249ee', receiptHead:'af1249ee', lastRound:endRound,
      ci:${mergedCi(watchedHead)}
    }
    const endTask = {
      id:'t-end', title:'简化交接记录的时间显示', summary:'完成侧栏中交接消息的时间格式调整。', state:'completed',
      members:['m-end-impl'], dependsOn:[], at:nowTs - 50 * 60_000, completedAt:nowTs - 30 * 60_000,
      detail:{
        sliceKey:'slice-end', attemptMember:'m-end-impl', goal:'统一交接消息时间显示并保留当时分工。',
        report:'已完成侧栏交接消息时间格式调整并附独立终审回执。', gateQuestion:null, canPreviewReview:false, recentPosts:[]
      }
    }
    const endPost = {
      ...postDefaults, id:'p-end-done', sequence:1, at:nowTs - 32 * 60_000, type:'worker_done', subject:'执行者交卷，附独立终审回执',
      body:'已完成侧栏交接消息时间格式调整并附独立终审回执。', from:'@implementer', to:'@main', member:'m-end-impl', recipient:'m-main', taskId:'t-end', dispatchId:'d-end', outcome:'succeeded'
    }
    snapshot.at = nowTs
    snapshot.runs = [{ id:'retired', label:'简化交接记录的时间显示', at:nowTs - 60 * 60_000, retired:scenario === 'single-ended' }]
    snapshot.selectedRun = 'retired'
    snapshot.goal = '简化交接记录的时间显示'
    snapshot.slices = [{ ...mainSlice }, endSlice]
    snapshot.roster = [
      {
        key:'m-end-impl', slice:'slice-end', label:'time-display', role:'implementer', engine:'antigravity', model:'gemini-4-neon',
        modelEvidence:{ configured:{ engine:'antigravity', model:'gemini-4-neon', effort:'high' } },
        state:'done', since:nowTs - 50 * 60_000, retired:true, jump:null
      },
      {
        key:'m-end-rev', slice:'slice-end', label:'time-display', role:'reviewer', engine:'pi', model:'baizhi-responses/gpt-6.3-astra',
        modelEvidence:{ runtime:{ engine:'pi', model:'baizhi-responses/gpt-6.3-astra', effort:'high', reported:true } },
        state:'done', since:nowTs - 35 * 60_000, retired:true, jump:null
      },
      {
        key:'m-end-watch', slice:'slice-end', label:'time-display', role:'watch-pr', engine:'codex', model:'gpt-6.2-sol',
        state:'done', since:nowTs - 33 * 60_000, retired:true, jump:null
      }
    ]
    snapshot.tasks = [structuredClone(endTask)]
    snapshot.board = [structuredClone(endPost)]
    snapshot.timeline = [
      { slice:'slice-end', at:nowTs - 42 * 60_000, kind:'verify-pass', head:'af1249ee', round:null },
      { slice:'slice-end', at:nowTs - 34 * 60_000, kind:'review-pass', head:'af1249ee', round:1 }
    ]
    if (scenario === 'post-merge-base-behind') {
      Object.assign(endSlice, { baselineStatus:'base_behind', verify:'stale', crossReview:'stale' })
    } else if (scenario === 'historical-pr-merge') {
      const head = '${newHead.slice(0, 8)}'
      Object.assign(endSlice, {
        head, ci:${mergedCi(newHead)}, verify:'fail', crossReview:'fail', verifyHead:head, receiptHead:null,
        failures:3, circuitOpen:true, lastRound:{ round:3, head, status:'REJECTED', verdict:'FAIL', at:nowTs - 60_000 },
        verifyChecks:[{ name:'doctor', status:'FAIL', exitCode:1, durationMs:10, head }],
        blockingFindings:['当前提交的验证和终审未通过。']
      })
      snapshot.tasks = [{ ...endTask, state:'running', completedAt:null, detail:{ ...endTask.detail, report:null } }]
      snapshot.board = []
      snapshot.timeline.push({ slice:'slice-end', at:nowTs - 20 * 60_000, kind:'commit', head, round:null })
      snapshot.alerts = [{ slice:'slice-end', kind:'circuit' }]
      window.showHistoricalMerge = (visible) => {
        endSlice.ci = visible ? ${mergedCi(newHead)} : { status:'waiting', at:null, armedAt:null }
        snapshot.revision += 1
        listeners.get('swarm.snapshot')(structuredClone(snapshot))
      }
    }
    window.showEndedOutcome = (mode) => {
      if (mode === 'merged') {
        Object.assign(endSlice, { verify:'pass', crossReview:'pass', verifyHead:'af1249ee', receiptHead:'af1249ee', lastRound:endRound, ci:${mergedCi(watchedHead)} })
        snapshot.tasks = [structuredClone(endTask)]
        snapshot.board = [structuredClone(endPost)]
      } else if (mode === 'passed') {
        Object.assign(endSlice, { verify:'pass', crossReview:'pass', verifyHead:'af1249ee', receiptHead:'af1249ee', lastRound:endRound, ci:{ status:'ready', at:nowTs - 30 * 60_000, armedAt:null } })
        snapshot.tasks = [structuredClone(endTask)]
        snapshot.board = [structuredClone(endPost)]
      } else if (mode === 'reported') {
        Object.assign(endSlice, { verify:'unknown', crossReview:'unknown', verifyHead:null, receiptHead:null, lastRound:null, ci:undefined })
        snapshot.tasks = [structuredClone(endTask)]
        snapshot.board = [structuredClone(endPost)]
      } else if (mode === 'incomplete-report') {
        const report = '[done] 仅执行了只读核对。当前工作树与派工目标不符，任务留待正确的工作区继续。'
        snapshot.slices = [{ ...mainSlice }]
        snapshot.tasks = [{ ...endTask, title:'核对模型路由来源', state:'failed', summary:report,
          detail:{ ...endTask.detail, goal:'Kickoff Bar (Orca Delivery Contract)', sliceKey:null, report,
            recentPosts:['p-end-done', 'p-end-repeat'] } }]
        snapshot.board = [
          { ...endPost, subject:'工作区归属不符', body:report, outcome:'failed' },
          { ...endPost, id:'p-end-repeat', at:endPost.at - 1_000, subject:'重复回报', body:report, outcome:'failed' }
        ]
        snapshot.timeline = []
      } else {
        Object.assign(endSlice, { verify:'unknown', crossReview:'unknown', verifyHead:null, receiptHead:null, lastRound:null, ci:undefined })
        snapshot.tasks = []
        snapshot.board = []
        snapshot.timeline = []
      }
      snapshot.revision += 1
      listeners.get('swarm.snapshot')(structuredClone(snapshot))
    }
    break
  }
  case 'long-content': {
    noAlert()
    const nowTs = Date.now()
    const longModel = 'custom-provider-gateway/gemini-4-neon-experimental-20261223-xhigh'
    const longSlice = {
      ...passed, key:'slice-long', label:'long-chinese-layout-boundary-worktree', head:'99aa88bb', pr:512, tier:'L3', stage:5, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'99aa88bb', receiptHead:'99aa88bb',
      verifyChecks:[
        { name:'doctor', status:'PASS', exitCode:0, durationMs:41, head:'99aa88bb' },
        { name:'drive', status:'PASS', exitCode:0, durationMs:892, head:'99aa88bb' },
        { name:'unit-tests', status:'PASS', exitCode:0, durationMs:210, head:'99aa88bb' },
        { name:'typecheck', status:'PASS', exitCode:0, durationMs:125, head:'99aa88bb' },
        { name:'accessibility-audit', status:'PASS', exitCode:0, durationMs:310, head:'99aa88bb' },
        { name:'overflow-matrix', status:'PASS', exitCode:0, durationMs:190, head:'99aa88bb' }
      ],
      implicitDecisions:[
        '在窄长侧栏单任务视图直接呈现阶段、检查、分工与最近三条推进，不再重复套娃选择框与列表。',
        '保留既有确认式解锁弹窗边界，不向面板引入修改池开关、余额或自动合并按钮。'
      ],
      notCovered:[
        'Windows 高分屏缩放与超长多行系统字体组合下的极端排版场景。',
        '远端 GitHub 仓库分支保护规则变更后的在线联动验收。'
      ],
      independentVerification:{ kind:'executed', execution:'EXECUTED', result:'PASS', summary:'已在独立隔离样例上完成 240 至 1440 像素与浅深色回归检查。' },
      diffScope:{ added:284, files:9 },
      ci:{ status:'ready', at:nowTs - 6 * 60_000, armedAt:null }
    }
    snapshot.at = nowTs
    snapshot.goal = '验证超长中文标题、超长模型标识与较多检查项在窄侧栏与全宽检查栏中均可完整阅读不溢出'
    snapshot.slices = [{ ...mainSlice }, longSlice]
    snapshot.alerts = [{ slice:'slice-long', kind:'gate2' }]
    snapshot.roster = [
      {
        key:'m-long-impl', slice:'slice-long', label:'long-chinese-layout-boundary-worktree', role:'implementer',
        engine:'pi', model:longModel,
        modelEvidence:{ runtime:{ engine:'pi', model:longModel, effort:'xhigh', reported:true } },
        state:'done', since:nowTs - 30 * 60_000, retired:false, jump:'terminal'
      },
      {
        key:'m-long-rev', slice:'slice-long', label:'long-chinese-layout-boundary-worktree', role:'reviewer',
        engine:'pi', model:'baizhi-responses/gpt-6.3-astra-long-review-candidate-20261223',
        modelEvidence:{ configured:{ engine:'pi', model:'baizhi-responses/gpt-6.3-astra-long-review-candidate-20261223', effort:'max' } },
        state:'done', since:nowTs - 12 * 60_000, retired:false, jump:null
      }
    ]
    snapshot.tasks = [{
      id:'t-long', title:'验证超长中文标题与长模型标识在窄侧栏和全宽分栏中都能完整换行阅读且无横向溢出',
      summary:'检查长中文目标、六项本地检查记录、完整隐含决策与长模型标识的完整可读性。', state:'completed',
      members:['m-long-impl'], dependsOn:[], at:nowTs - 30 * 60_000, completedAt:nowTs - 8 * 60_000,
      detail:{
        sliceKey:'slice-long', attemptMember:'m-long-impl',
        goal:'验证超长中文标题、六项命名检查、完整证据报告与超长模型标识在 240 至 1440 像素范围内均完整可读。',
        report:'已完成全部六项验证检查与跨家族终审，等待最终合并确认。',
        gateQuestion:null, canPreviewReview:false, recentPosts:[]
      }
    }]
    snapshot.decisions = Array.from({ length: 5 }, (_, idx) => ({
      slice:'slice-long', at:nowTs - (25 - idx * 3) * 60_000, phase:'design',
      decision:'保留完整模型标识换行规则 #' + (idx + 1),
      why:'禁止通过裁切、缩小字号或隐藏功能消除横向溢出',
      result:'通过'
    }))
    break
  }
  case 'task-coverage':
  case 'task-overflow': {
    Object.assign(snapshot, structuredClone(scenario === 'task-overflow' ? taskViews.overflow : taskViews.recent), {
      slices: [], members: [], alerts: [], externalAlerts: [], timeline: [], decisions: []
    })
    break
  }
  case 'delivery-circuit':
  case 'delivery-circuit-same':
  case 'delivery-versions-archived':
  case 'delivery-followup':
  case 'delivery-versions-live': {
    Object.assign(snapshot, structuredClone(archivedDelivery[scenario]))
    break
  }
  case 'delivery-ci':
  case 'delivery-pr-comment':
  case 'delivery-pr-ownership':
  case 'delivery-49':
  case 'delivery-navigation':
  case 'delivery-catalog': {
    Object.assign(snapshot, structuredClone(archivedDelivery[scenario]), {
      slices: [], members: [], alerts: [], externalAlerts: [], timeline: [], decisions: []
    })
    break
  }
  case 'task-details': {
    noAlert()
    Object.assign(failed, ordinary, { stage: 1, pr: null, receiptHead: null, verifyHead: null })
    Object.assign(passed, ordinary, { stage: 1, pr: null, receiptHead: null, verifyHead: null })
    snapshot.tasks = [
      { ...snapshot.tasks[2], title: '交付路由', detail: { sliceKey:'slice', attemptMember:'member',
        goal:'核对模型来源 <img src=x onerror="window.__xss=1">', gateQuestion:null, canPreviewReview:true, recentPosts:[], report:null } },
      { ...snapshot.tasks[0], title: '等确认兼容范围', members:['m-ui'], state:'waiting', completedAt:null,
        detail:{ sliceKey:'slice-a', attemptMember:'m-ui', goal:'升级回调', gateQuestion:'是否保留旧版回调字段？',
          canPreviewReview:false, recentPosts:[], report:null } }
    ]
    snapshot.board = []
    snapshot.threads = []
    snapshot.timeline = []
    window.routesCalls = 0
    window.routeReplies = []
    window.deferRoutes = false
    window.showTaskCiBlock = () => {
      Object.assign(failed, { stage:4, pr:42, verify:'pass', crossReview:'pass' })
      const task = snapshot.tasks[0]
      snapshot.tasks = [{ ...task, state:'completed', completedAt:Date.now(),
        detail:{ ...task.detail, canPreviewReview:false } }]
      const post = { ...postDefaults, id:'p-ci-task', sequence:1, at:Date.now(), type:'handoff',
        subject:'[ci-blocked] demo/panel#42', body:'[ci-blocked] demo/panel#42 的 Doctor 检查失败',
        from:'@watch-pr', to:'@main', member:null, recipient:'m-main', taskId:null, dispatchId:null, sliceKey:failed.key, outcome:null }
      snapshot.board = [post]
      snapshot.threads = [{ id:'ci-triage', subject:post.subject, posts:[post.id] }]
      snapshot.revision += 1
      listeners.get('swarm.snapshot')(structuredClone(snapshot))
    }
    window.switchTaskProject = () => {
      snapshot.project = 'other'
      snapshot.tasks = []
      snapshot.members = []
      snapshot.roster = []
      snapshot.slices = [mainSlice]
      snapshot.revision += 1
      listeners.get('swarm.snapshot')(structuredClone(snapshot))
    }
    break
  }
  case 'model-evidence':
    noAlert()
    snapshot.slices = [{ ...mainSlice, ...ordinary, runScope:'project' },
      { ...failed, ...ordinary, key:modelViews.slice, label:'模型工作树', stage:1, runScope:'current' }]
    snapshot.members = snapshot.members.filter((member) => member.role === 'main').map((member) => ({
      ...member, engine: 'antigravity', model: null, modelEvidence: { observed: { engine:'antigravity', model:null, effort:null } }
    }))
    Object.assign(snapshot, modelViews.views[modelViews.initial])
    break
  case 'empty': case 'non-pstack':
    emptyRuns()
    snapshot.availability = scenario === 'empty' ? 'no-project' : 'non-pstack'
    snapshot.project = null
    snapshot.slices = []
    break
  case 'tree-only':
    emptyRuns()
    snapshot.members = []
    snapshot.slices = [{ ...mainSlice }]
    break
  case 'active': case 'gate1':
    noAlert()
    snapshot.slices = [{ ...failed, ...ordinary, stage:scenario === 'gate1' ? 0 : 1 }]
    if (scenario === 'gate1') snapshot.alerts = [{slice:'slice',kind:'gate1'}]
    break
  case 'local':
    noAlert()
    snapshot.slices = [{ ...passed, tier:'L1', stage:5, pr:null }, { ...failed, ...ordinary, tier:'L2', stage:5, pr:null, verify:'pass', crossReview:'pass' }]
    break
  case 'gate2':
    snapshot.slices = [passed]
    snapshot.alerts = [{slice:'slice-a',kind:'gate2'}]
    break
  case 'explicit-base-reviewing':
  case 'explicit-base-complete':
  case 'explicit-base-old-review':
  case 'explicit-base-unresolved':
  case 'explicit-base-changed':
  case 'explicit-base-advanced':
  case 'explicit-base-behind':
  case 'explicit-base-remote':
  case 'explicit-base-missing-pr':
  case 'explicit-base-standalone-review':
  case 'explicit-base-running':
  case 'explicit-base-running-rejected':
  case 'explicit-base-running-reused':
  case 'explicit-base-conflicting-review': {
    const { timeline, ...evidence } = explicitBaseEvidence[scenario]
    const stage = scenario.startsWith('explicit-base-running') ? 2 : 3
    snapshot.slices = [{ ...passed, ...ordinary, stage, tier:'L2', pr:null, ...evidence }]
    snapshot.timeline = timeline
    snapshot.board = []
    noAlert()
    break
  }
  case 'check-missing':
  case 'check-stale':
  case 'check-pr-gap': {
    const { timeline, ...verification } = checkEvidence[scenario]
    snapshot.slices = [{ ...passed, ...ordinary, stage:2, ...verification }]
    snapshot.timeline = timeline
    noAlert()
    break
  }
  case 'reuse':
  case 'delivery-gap':
  case 'multi-failure':
  case 'multi-running': {
    const failing = scenario === 'multi-failure'
    const running = scenario === 'multi-running'
    const gap = scenario === 'delivery-gap'
    Object.assign(passed, {
      verify: failing ? 'fail' : running ? 'pending' : 'pass',
      crossReview: failing || running ? 'pending' : 'pass',
      verifyChecks: [
        { name:'doctor', status:'PASS', exitCode:0, durationMs:42, head:'11335577' },
        { name:'drive', status:failing ? 'FAIL' : running ? 'RUNNING' : 'PASS',
          exitCode:failing ? 1 : running ? null : 0, durationMs:running ? null : 61, head:'11335577' }
      ],
      verifyReusedFrom: scenario === 'reuse' ? '11335577' : null,
      reviewReusedFrom: scenario === 'reuse' ? '11335577' : null,
      baselineStatus: 'remote_unverified',
      reportRef: { head:'90a43bc1'.repeat(5), anchorHead:'11335577'.repeat(5), reviewId:'aa11bb22cc33' }
    })
    if (gap) Object.assign(passed, {
      tier:'L2', stage:3,
      independentVerification:{ kind:'env-blocked', summary:'浏览器环境不可用。', execution:'ENV_BLOCKED', result:'NOT_RUN' },
      deliveryGaps:['独立验证 ENV_BLOCKED / NOT_RUN']
    })
    snapshot.slices = [passed]
    snapshot.alerts = gap ? [] : [{slice:'slice-a',kind:'gate2'}]
    if (gap) snapshot.timeline = snapshot.timeline.filter((event) => event.slice === 'slice-a' && event.kind !== 'pr' && event.kind !== 'ci-ready')
    if (scenario === 'reuse') snapshot.board.push({
      ...postDefaults, id:'p-reused', kind:'review', sliceKey:'slice-a', head:'11335577', round:1,
      at:base+46_000, type:'VERIFIED', outcome:'PASS', subject:'终审核验通过', body:'终审原轮次',
      from:'@reviewer', to:'@main', member:'m-rev', recipient:'m-main', taskId:null, dispatchId:null
    })
    break
  }
  case 'failure':
    noAlert()
    Object.assign(failed, {failures:1,circuitOpen:false,unlockable:false})
    break
  case 'early-circuit': case 'early-quota':
    Object.assign(failed, {failures:2, review:2, lastRound:{...failed.lastRound, round:2}})
    Object.assign(snapshot.board.find((post) => post.id === 'p-5'), {
      round:2, body:'演示工作树连续第 2 轮跨家族终审未通过且存在共享前提冲突，已触发提前熔断。'
    })
    if (scenario === 'early-quota') Object.assign(failed, {unlocksUsed:2, unlockable:false})
    break
  case 'quota':
    Object.assign(failed, {unlocksUsed:1})
    break
  case 'unknown-quota':
    Object.assign(failed, {unlocksUsed:null,unlockable:false,blockingFindings:[]})
    break
  case 'void':
    noAlert()
    Object.assign(failed, {...ordinary, crossReview:'pending', lastRound:{round:3,head:failed.head,status:'TAMPERED',verdict:'NONE',reasonCode:'TAMPERED',at:base}})
    break
  case 'old-head':
    noAlert()
    Object.assign(failed, {...ordinary, verify:'stale', crossReview:'stale', verifySummary:{name:'旧面板验单',exitCode:0,durationMs:10,head:'11112222'}})
    break
  case 'shared':
    noAlert()
    Object.assign(failed, {runScope:'shared',unlockable:false})
    break
  case 'external':
    noAlert()
    Object.assign(failed, {runScope:'other',unlockable:false})
    snapshot.externalAlerts = [{slice:'slice',kind:'circuit',label:failed.label,reason:'other-run'}]
    break
  case 'partial':
    Object.assign(snapshot, {metrics:'partial',metricsReason:'malformed',orchestration:'partial',inventoryTruncated:true})
    Object.assign(failed, {unlocksUsed:null,unlockable:false,failures:null,failuresLowerBound:3})
    break
  case 'open-question': {
    noAlert()
    const askAt = Date.now() - 8 * 60_000
    const askSlice = {
      ...failed, ...ordinary, key:'slice-ask', label:'issue-35-ask', head:'aa11bb22', tier:'L2', stage:1, runScope:'current'
    }
    snapshot.at = Date.now()
    snapshot.slices = [{ ...mainSlice }, askSlice]
    snapshot.roster = [
      { key:'m-ask', slice:'slice-ask', label:'issue-35-ask', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'waiting', since:askAt - 60_000, retired:false, jump:'terminal' }
    ]
    snapshot.tasks = [
      { id:'t-ask', title:'核对旧版回调字段兼容', summary:'等待主管确认接口字段策略', state:'waiting', members:['m-ask'], dependsOn:[], at:askAt - 120_000, completedAt:null }
    ]
    snapshot.board = [
      { ...postDefaults, id:'p-ask-open', sequence:1, at:askAt, type:'question', subject:'确认接口兼容范围', body:'请确认旧版回调字段是否继续保留？', from:'@implementer', to:'@main', member:'m-ask', recipient:'m-main', taskId:'t-ask', dispatchId:'d-ask', outcome:null }
    ]
    snapshot.threads = [{ id:'th-ask', subject:'接口兼容确认', posts:['p-ask-open'] }]
    snapshot.timeline = [{ slice:'slice-ask', at:askAt - 60_000, kind:'commit', head:'aa11bb22', round:null }]
    snapshot.decisions = []
    break
  }
  case 'ci-unconfirmed': {
    noAlert()
    const nowTs = Date.now()
    const unconfirmedSlice = {
      ...passed,
      key:'slice-ci-old', label:'issue-35-ci', head:'cc33dd44', tier:'L2', stage:4, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'cc33dd44', receiptHead:'cc33dd44',
      ci:{ status:'unconfirmed', at:nowTs - 14 * 60_000, armedAt:null },
      lastRound:{ round:1, head:'cc33dd44', status:'VERIFIED', verdict:'PASS', reasonCode:null, at:nowTs - 16 * 60_000 }
    }
    snapshot.at = nowTs
    snapshot.slices = [{ ...mainSlice }, unconfirmedSlice]
    snapshot.roster = [
      { key:'m-ci', slice:'slice-ci-old', label:'issue-35-ci', role:'implementer', engine:'codex', model:'gpt-6.3-astra', state:'done', since:nowTs - 30 * 60_000, retired:false, jump:null }
    ]
    snapshot.tasks = [
      { id:'t-ci', title:'PR 新提交后复核 CI', summary:'PR 已推送新 HEAD', state:'done', members:['m-ci'], dependsOn:[], at:nowTs - 30 * 60_000, completedAt:nowTs - 15 * 60_000 }
    ]
    snapshot.board = [
      { ...postDefaults, id:'p-ci-ready-old', sequence:1, at:nowTs - 22 * 60_000, type:'handoff', subject:'PR 已就绪', body:'[ready] 旧 HEAD 00112233 检查通过', from:'@watch-pr', to:'@main', member:null, recipient:'m-main', taskId:'t-ci', dispatchId:'d-ci', sliceKey:'slice-ci-old', outcome:null }
    ]
    snapshot.threads = [{ id:'th-ci', subject:'PR 监听', posts:['p-ci-ready-old'] }]
    snapshot.timeline = [
      { slice:'slice-ci-old', at:nowTs - 22 * 60_000, kind:'ci-ready', head:'00112233', round:null },
      { slice:'slice-ci-old', at:nowTs - 14 * 60_000, kind:'commit', head:'cc33dd44', round:null },
      { slice:'slice-ci-old', at:nowTs - 14 * 60_000, kind:'pr', head:'cc33dd44', round:null }
    ]
    snapshot.decisions = []
    break
  }
  case 'layered': {
    noAlert()
    const nowTs = Date.now()
    const qSlice = {
      ...failed, ...ordinary, key:'slice-q', label:'issue-35-ask', head:'aa11bb22', pr:null, tier:'L2', stage:1, runScope:'current'
    }
    const ciOldSlice = {
      ...passed,
      key:'slice-ci-old', label:'issue-35-ci', head:'cc33dd44', pr:35, tier:'L2', stage:4, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'cc33dd44', receiptHead:'cc33dd44',
      ci:{ status:'unconfirmed', at:nowTs - 14 * 60_000, armedAt:null },
      lastRound:{ round:1, head:'cc33dd44', status:'VERIFIED', verdict:'PASS', reasonCode:null, at:nowTs - 16 * 60_000 }
    }
    const implSlice = {
      ...failed, ...ordinary, key:'slice-impl', label:'issue-35-ui', head:'ee55ff66', pr:null, tier:'L2', stage:1, runScope:'current'
    }
    const revSlice = {
      ...failed, ...ordinary, key:'slice-review', label:'issue-35-rev', head:'1122aabb', pr:null, tier:'L3', stage:3, runScope:'current',
      verify:'pass', crossReview:'pending', verifyHead:'1122aabb',
      lastRound:{ round:2, head:'1122aabb', status:'STARTED', verdict:'PENDING', reasonCode:null, at:nowTs - 18 * 60_000 }
    }
    const ciWaitSlice = {
      ...passed,
      key:'slice-ci-wait', label:'issue-35-wait', head:'3344ccdd', pr:36, tier:'L2', stage:4, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'3344ccdd', receiptHead:'3344ccdd',
      ci:{ status:'waiting', at:nowTs - 26 * 60_000, armedAt:nowTs - 26 * 60_000 },
      lastRound:{ round:1, head:'3344ccdd', status:'VERIFIED', verdict:'PASS', reasonCode:null, at:nowTs - 28 * 60_000 }
    }
    const doneSlice = {
      ...passed,
      key:'slice-done', label:'issue-35-done', head:'90a43bc1', pr:34, tier:'L2', stage:5, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'90a43bc1', receiptHead:'90a43bc1',
      ci:{ status:'ready', at:nowTs - 40 * 60_000, armedAt:null }
    }
    const archSlice = {
      ...failed, ...ordinary, key:'slice-arch', label:'issue-34-old', head:'77889900', pr:null, tier:null, stage:null, runScope:'current'
    }
    snapshot.at = nowTs
    snapshot.goal = '多任务并发交付：待处理优先分层与紧凑进展视图验收'
    snapshot.slices = [{ ...mainSlice }, qSlice, ciOldSlice, implSlice, revSlice, ciWaitSlice, doneSlice, archSlice]
    snapshot.externalAlerts = [
      { slice:'slice-ext', kind:'gate2', label:'issue-39-ext', reason:'other-run' },
      { slice:'slice-independent', kind:'circuit', label:'独立验收工作树', reason:'unassigned-worktree' }
    ]
    snapshot.roster = [
      { key:'m-q', slice:'slice-q', label:'issue-35-ask', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'waiting', since:nowTs - 20 * 60_000, retired:false, jump:'terminal' },
      { key:'m-impl-1', slice:'slice-impl', label:'issue-35-ui', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'done', since:nowTs - 40 * 60_000, retired:true, jump:null },
      { key:'m-impl', slice:'slice-impl', label:'issue-35-ui', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'working', since:nowTs - 25 * 60_000, retired:false, jump:'terminal' },
      { key:'m-rev-live', slice:'slice-review', label:'issue-35-rev', role:'reviewer', engine:'codex', model:'gpt-6.3-astra', state:'working', since:nowTs - 18 * 60_000, retired:false, jump:'terminal' },
      { key:'m-done', slice:'slice-done', label:'issue-35-done', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'done', since:nowTs - 50 * 60_000, retired:true, jump:null }
    ]
    snapshot.tasks = [
      { id:'t-q', title:'确认旧版回调字段兼容', summary:'等待主管答复接口范围', state:'waiting', members:['m-q'], dependsOn:[], at:nowTs - 20 * 60_000, completedAt:null },
      { id:'t-unmapped', title:'预发镜像容器拉取受阻', summary:'预发镜像源返回 503', state:'blocked', members:[], dependsOn:[], at:nowTs - 15 * 60_000, completedAt:null },
      { id:'t-impl-1', title:'初版首页分层布局', summary:'窄栏校验未通过', state:'failed', members:['m-impl-1'], dependsOn:[], at:nowTs - 40 * 60_000, completedAt:nowTs - 30 * 60_000 },
      { id:'t-impl', priorTaskIds:['t-impl-1'], title:'首页分层布局与窄栏适配', summary:'正在完成紧凑进行中行与窄栏验证', state:'running', members:['m-impl'], dependsOn:[], at:nowTs - 25 * 60_000, completedAt:null },
      { id:'t-rev', title:'跨家族终审核验', summary:'独立终审进行中', state:'running', members:['m-rev-live'], dependsOn:[], at:nowTs - 18 * 60_000, completedAt:null },
      { id:'t-done', title:'协议与证据底座收口', summary:'已完成本地验证与终审', state:'done', members:['m-done'], dependsOn:[], at:nowTs - 50 * 60_000, completedAt:nowTs - 40 * 60_000 }
    ]
    snapshot.board = [
      { ...postDefaults, id:'p-layered-ask', sequence:1, at:nowTs - 6 * 60_000, type:'question', subject:'确认旧版回调字段', body:'请确认旧版回调字段是否继续兼容？', from:'@implementer', to:'@main', member:'m-q', recipient:'m-main', taskId:'t-q', dispatchId:'d-q', outcome:null },
      { ...postDefaults, id:'p-layered-esc', sequence:2, at:nowTs - 9 * 60_000, type:'escalation', subject:'预发环境受阻上报', body:'预发镜像源返回 503，无法拉取验证容器', from:'@implementer', to:'@main', member:null, recipient:'m-main', taskId:'t-unmapped', dispatchId:'d-unmapped', outcome:'blocked' },
      { ...postDefaults, id:'p-layered-ci', sequence:3, at:nowTs - 22 * 60_000, type:'handoff', subject:'旧 HEAD CI 就绪', body:'[ready] 旧 HEAD 00112233 检查通过', from:'@watch-pr', to:'@main', member:null, recipient:'m-main', taskId:null, dispatchId:null, sliceKey:'slice-ci-old', outcome:null },
      { ...postDefaults, id:'p-layered-done', sequence:4, at:nowTs - 40 * 60_000, type:'worker_done', subject:'底座交付完成', body:'[done] 协议与证据底座已完成验证并提交。', from:'@implementer', to:'@main', member:'m-done', recipient:'m-main', taskId:'t-done', dispatchId:'d-done', outcome:'succeeded' }
    ]
    snapshot.threads = [
      { id:'th-q', subject:'确认旧版回调字段', posts:['p-layered-ask'] },
      { id:'th-esc', subject:'预发环境受阻上报', posts:['p-layered-esc'] },
      { id:'th-ci', subject:'CI 监听', posts:['p-layered-ci'] },
      { id:'th-done', subject:'底座交付完成', posts:['p-layered-done'] }
    ]
    snapshot.timeline = [
      { slice:'slice-ci-old', at:nowTs - 22 * 60_000, kind:'ci-ready', head:'00112233', round:null },
      { slice:'slice-ci-old', at:nowTs - 14 * 60_000, kind:'commit', head:'cc33dd44', round:null },
      { slice:'slice-ci-old', at:nowTs - 14 * 60_000, kind:'pr', head:'cc33dd44', round:null },
      { slice:'slice-impl', at:nowTs - 3 * 60_000, kind:'commit', head:'ee55ff66', round:null },
      { slice:'slice-review', at:nowTs - 24 * 60_000, kind:'verify-pass', head:'1122aabb', round:null },
      { slice:'slice-ci-wait', at:nowTs - 30 * 60_000, kind:'commit', head:'3344ccdd', round:null },
      { slice:'slice-ci-wait', at:nowTs - 26 * 60_000, kind:'pr', head:'3344ccdd', round:null },
      { slice:'slice-done', at:nowTs - 40 * 60_000, kind:'ci-ready', head:'90a43bc1', round:null }
    ]
    snapshot.decisions = []
    break
  }
  case 'parallel-branches': {
    noAlert()
    const nowTs = Date.now()
    const baseSlice = {
      ...passed, key:'slice-base', label:'issue-40-base', head:'10aa20bb', pr:40, tier:'L2', stage:5, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'10aa20bb', receiptHead:'10aa20bb',
      ci:{ status:'closed', at:nowTs - 40 * 60_000, armedAt:null, merged:true }
    }
    const parASlice = {
      ...failed, ...ordinary, key:'slice-par-a', label:'issue-41-tree', head:'21cc32dd', pr:null, tier:'L2', stage:2, runScope:'current',
      verify:'pending', verifyHead:'21cc32dd',
      verifyChecks:[
        { name:'doctor', status:'PASS', exitCode:0, durationMs:38, head:'21cc32dd' },
        { name:'drive', status:'RUNNING', exitCode:null, durationMs:null, head:'21cc32dd', startedAt:nowTs - 3 * 60_000 }
      ]
    }
    const parBSlice = {
      ...failed, ...ordinary, key:'slice-par-b', label:'issue-42-motion', head:'32ee43ff', pr:null, tier:'L2', stage:3, runScope:'current',
      verify:'pass', verifyHead:'32ee43ff', crossReview:'pending',
      verifyChecks:[{ name:'doctor', status:'PASS', exitCode:0, durationMs:40, head:'32ee43ff' }],
      lastRound:{ round:1, head:'32ee43ff', status:'STARTED', verdict:'PENDING', reasonCode:null, at:nowTs - 5 * 60_000 }
    }
    const seqSlice = {
      ...failed, ...ordinary, key:'slice-seq', label:'issue-43-docs', head:'43aa54bb', pr:null, tier:'L1', stage:1, runScope:'current'
    }
    const succSlice = {
      ...failed, ...ordinary, key:'slice-succ', label:'issue-44-retry', head:'54cc65dd', pr:null, tier:'L2', stage:1, runScope:'current'
    }
    const unclear1Slice = {
      ...failed, ...ordinary, key:'slice-unc-1', label:'issue-45-audit', head:'65ee76ff', pr:null, tier:'L2', stage:1, runScope:'current'
    }
    const unclear2Slice = {
      ...failed, ...ordinary, key:'slice-unc-2', label:'issue-46-css', head:'76aa87bb', pr:null, tier:'L2', stage:1, runScope:'current'
    }
    const gateSlice = {
      ...passed, key:'slice-gate', label:'issue-47-gate', head:'87cc98dd', pr:47, tier:'L3', stage:5, runScope:'current',
      verify:'pass', crossReview:'pass', verifyHead:'87cc98dd', receiptHead:'87cc98dd',
      lastRound:{ round:1, head:'87cc98dd', status:'VERIFIED', verdict:'PASS', reasonCode:null, at:nowTs - 7 * 60_000 },
      ci:{ status:'ready', at:nowTs - 6 * 60_000, armedAt:null },
      implicitDecisions:['窄侧栏支持收起队列保留待办跳点。'],
      notCovered:['未在极小窗口组合下测试系统放大字体。']
    }
    const archSlice = {
      ...failed, ...ordinary, key:'slice-par-arch', label:'issue-39-old', head:'98ee09ff', pr:null, tier:null, stage:null, runScope:'current'
    }
    snapshot.at = nowTs
    snapshot.goal = '多任务并行分支、顺序依赖、接替与关系不明反例验收'
    snapshot.slices = [{ ...mainSlice }, baseSlice, parASlice, parBSlice, seqSlice, succSlice, unclear1Slice, unclear2Slice, gateSlice, archSlice]
    snapshot.alerts = [{ slice:'slice-gate', kind:'gate2' }]
    snapshot.roster = [
      { key:'m-base', slice:'slice-base', label:'issue-40-base', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'done', since:nowTs - 50 * 60_000, retired:true, jump:null },
      { key:'m-par-a', slice:'slice-par-a', label:'issue-41-tree', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'working', since:nowTs - 12 * 60_000, retired:false, jump:'terminal' },
      { key:'m-par-b', slice:'slice-par-b', label:'issue-42-motion', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'done', since:nowTs - 12 * 60_000, retired:false, jump:'terminal' },
      { key:'m-par-b-rev', slice:'slice-par-b', label:'issue-42-motion', role:'reviewer', engine:'antigravity', model:'gemini-4-neon', state:'working', since:nowTs - 5 * 60_000, retired:false, jump:'terminal' },
      { key:'m-seq', slice:'slice-seq', label:'issue-43-docs', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'waiting', since:nowTs - 4 * 60_000, retired:false, jump:null },
      { key:'m-succ-1', slice:'slice-succ', label:'issue-44-retry', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'done', since:nowTs - 28 * 60_000, retired:true, jump:null },
      { key:'m-succ-2', slice:'slice-succ', label:'issue-44-retry', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'working', since:nowTs - 9 * 60_000, retired:false, jump:'terminal' },
      { key:'m-unc-1', slice:'slice-unc-1', label:'issue-45-audit', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'working', since:nowTs - 14 * 60_000, retired:false, jump:null },
      { key:'m-unc-2', slice:'slice-unc-2', label:'issue-46-css', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'working', since:nowTs - 13 * 60_000, retired:false, jump:null },
      { key:'m-gate', slice:'slice-gate', label:'issue-47-gate', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'done', since:nowTs - 30 * 60_000, retired:true, jump:null }
    ]
    snapshot.tasks = [
      { id:'t-base', title:'共享底座数据层', summary:'已合入主干', state:'completed', members:['m-base'], dependsOn:[], at:nowTs - 50 * 60_000, completedAt:nowTs - 40 * 60_000,
        detail:{ sliceKey:'slice-base', attemptMember:'m-base', goal:'共享底座数据层', report:'已合入主干。', gateQuestion:null, canPreviewReview:false, recentPosts:[] } },
      { id:'t-par-a', title:'纵向执行树样式与交互', summary:'验证运行中', state:'running', members:['m-par-a'], dependsOn:['t-base'], at:nowTs - 12 * 60_000, completedAt:null,
        detail:{ sliceKey:'slice-par-a', attemptMember:'m-par-a', goal:'实现纵向执行树与检查回看', report:null, gateQuestion:null, canPreviewReview:true, recentPosts:['p-par-a-1'] } },
      { id:'t-par-b', title:'局部过渡动画与减弱动效', summary:'独立终审中', state:'running', members:['m-par-b'], dependsOn:['t-base'], at:nowTs - 12 * 60_000, completedAt:null,
        detail:{ sliceKey:'slice-par-b', attemptMember:'m-par-b', goal:'实现仅状态变化触发的局部过渡', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:['p-par-b-1'] } },
      { id:'t-seq', title:'更新验证路线与文档', summary:'依赖执行树完成后补充文档', state:'running', members:['m-seq'], dependsOn:['t-par-a'], at:nowTs - 4 * 60_000, completedAt:null,
        detail:{ sliceKey:'slice-seq', attemptMember:'m-seq', goal:'在执行树稳定后补齐验证路线', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:[] } },
      { id:'t-succ-1', title:'初版窄栏折叠尝试', summary:'首次尝试失败退出', state:'failed', members:['m-succ-1'], dependsOn:[], at:nowTs - 28 * 60_000, completedAt:nowTs - 20 * 60_000,
        detail:{ sliceKey:'slice-succ', attemptMember:'m-succ-1', goal:'初版窄栏折叠', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:[] } },
      { id:'t-succ-2', priorTaskIds:['t-succ-1'], title:'补齐窄栏折叠交互', summary:'第 2 次执行中', state:'running', members:['m-succ-2'], dependsOn:[], at:nowTs - 9 * 60_000, completedAt:null,
        detail:{ sliceKey:'slice-succ', attemptMember:'m-succ-2', goal:'补齐窄栏折叠交互', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:[] } },
      { id:'t-unc-1', title:'无依赖独立巡检 A', summary:'无共同上游关系', state:'running', members:['m-unc-1'], dependsOn:[], at:nowTs - 14 * 60_000, completedAt:null,
        detail:{ sliceKey:'slice-unc-1', attemptMember:'m-unc-1', goal:'独立巡检任务 A', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:[] } },
      { id:'t-unc-2', title:'无依赖独立样式 B', summary:'无共同上游关系', state:'running', members:['m-unc-2'], dependsOn:[], at:nowTs - 13 * 60_000, completedAt:null,
        detail:{ sliceKey:'slice-unc-2', attemptMember:'m-unc-2', goal:'独立样式任务 B', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:[] } },
      { id:'t-partial', title:'待补齐工作树归属任务', summary:'尚无工作树与执行记录', state:'running', members:[], dependsOn:['t-base'], at:nowTs - 10 * 60_000, completedAt:null,
        detail:{ sliceKey:null, attemptMember:null, goal:'等待绑定隔离工作树', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:[] } },
      { id:'t-gate', title:'确认 Gate 2 放行范围', summary:'证据齐备待放行', state:'completed', members:['m-gate'], dependsOn:[], at:nowTs - 30 * 60_000, completedAt:nowTs - 6 * 60_000,
        detail:{ sliceKey:'slice-gate', attemptMember:'m-gate', goal:'确认 Gate 2 放行', report:'已完成验审并等待放行。', gateQuestion:null, canPreviewReview:false, recentPosts:[] } }
    ]
    snapshot.board = [
      { ...postDefaults, id:'p-par-a-1', sequence:1, at:nowTs - 11 * 60_000, type:'dispatch', subject:'派发分支 A', body:'启动纵向执行树实现。',
        from:'@main', to:'@implementer', member:'m-main', recipient:'m-par-a', taskId:'t-par-a', dispatchId:'d-par-a', sliceKey:'slice-par-a', outcome:null },
      { ...postDefaults, id:'p-par-b-1', sequence:2, at:nowTs - 11 * 60_000, type:'dispatch', subject:'派发分支 B', body:'启动局部过渡动画实现。',
        from:'@main', to:'@implementer', member:'m-main', recipient:'m-par-b', taskId:'t-par-b', dispatchId:'d-par-b', sliceKey:'slice-par-b', outcome:null },
      { ...postDefaults, id:'p-par-b-rev', sequence:null, kind:'review', at:nowTs - 5 * 60_000, type:'STARTED', round:1, head:'32ee43ff',
        subject:'独立终审', body:'antigravity · gemini-4-neon', from:'@reviewer', to:'@project', member:'m-par-b-rev', recipient:null, taskId:null, dispatchId:'d-par-b-rev', sliceKey:'slice-par-b', outcome:'PENDING' }
    ]
    snapshot.threads = [{ id:'th-par', subject:'并行交付线程', posts:['p-par-a-1', 'p-par-b-1'] }]
    snapshot.timeline = [
      { slice:'slice-par-a', at:nowTs - 7 * 60_000, kind:'commit', head:'21cc32dd', round:null },
      { slice:'slice-par-b', at:nowTs - 8 * 60_000, kind:'commit', head:'32ee43ff', round:null },
      { slice:'slice-par-b', at:nowTs - 6 * 60_000, kind:'verify-pass', head:'32ee43ff', round:null },
      { slice:'slice-par-b', at:nowTs - 5 * 60_000, kind:'review-start', head:'32ee43ff', round:1 },
      { slice:'slice-gate', at:nowTs - 6 * 60_000, kind:'ci-ready', head:'87cc98dd', round:null }
    ]
    snapshot.decisions = []
    break
  }
  case 'dirty-redispatch': {
    noAlert()
    const nowTs = Date.now()
    const head = 'c792d4f6'
    const dirtySlice = {
      ...failed, ...ordinary,
      key:'slice-dirty', label:'panel-progress-r2', head, pr:51, tier:'L2', stage:4, runScope:'current',
      implementation:2, review:1, failures:0,
      verify:'invalid', verifyHead:head,
      verifyChecks:[
        { name:'doctor', status:'PASS', exitCode:0, durationMs:41, head },
        { name:'drive', status:'PASS', exitCode:0, durationMs:892, head }
      ],
      crossReview:'unknown', reviewRestartRequired:true, receiptHead:null,
      lastRound:{ round:1, head, status:'VERIFIED', verdict:'PASS', reasonCode:null, at:nowTs - 42 * 60_000 },
      ci:{ status:'waiting', at:nowTs - 40 * 60_000, armedAt:nowTs - 40 * 60_000 },
      deliveryGaps:['工作树有未提交的产品改动，验审回执待重新核验']
    }
    snapshot.at = nowTs
    snapshot.goal = '交付进展第二阶段：实际界面、交互与完整验收'
    snapshot.slices = [{ ...mainSlice }, dirtySlice]
    snapshot.roster = [
      {
        key:'m-dirty-impl', slice:'slice-dirty', label:'panel-progress-r2', role:'implementer',
        engine:'antigravity', model:'gemini-4-neon',
        modelEvidence:{ configured:{ engine:'antigravity', model:'gemini-4-neon', effort:'xhigh' } },
        state:'working', since:nowTs - 18 * 60_000, retired:false, jump:'terminal'
      }
    ]
    snapshot.tasks = [{
      id:'t-dirty', title:'交付进展改版 · 第二阶段', summary:'正在同一隔离工作树继续实现界面与交互。',
      state:'running', members:['m-dirty-impl'], dependsOn:[], at:nowTs - 18 * 60_000, completedAt:null,
      detail:{
        sliceKey:'slice-dirty', attemptMember:'m-dirty-impl',
        goal:'Kickoff Bar (Orca Delivery Contract)',
        report:null, gateQuestion:null, canPreviewReview:false, recentPosts:['p-dirty-1']
      }
    }]
    snapshot.board = [
      { ...postDefaults, id:'p-dirty-1', sequence:1, at:nowTs - 18 * 60_000, type:'dispatch', subject:'第二阶段继续开发',
        body:'在同一隔离工作树继续第二阶段界面实现，完成后提交并重新验证终审。',
        from:'@main', to:'@implementer', member:'m-main', recipient:'m-dirty-impl', taskId:'t-dirty', dispatchId:'d-dirty', sliceKey:'slice-dirty', outcome:null }
    ]
    snapshot.threads = [{ id:'th-dirty', subject:'第二阶段继续开发', posts:['p-dirty-1'] }]
    snapshot.timeline = [
      { slice:'slice-dirty', at:nowTs - 45 * 60_000, kind:'commit', head, round:null },
      { slice:'slice-dirty', at:nowTs - 44 * 60_000, kind:'verify-pass', head, round:null },
      { slice:'slice-dirty', at:nowTs - 42 * 60_000, kind:'review-pass', head, round:1 },
      { slice:'slice-dirty', at:nowTs - 40 * 60_000, kind:'pr', head, round:null }
    ]
    snapshot.decisions = []
    break
  }
  case 'slice2-execution': {
    noAlert()
    const nowTs = Date.now()
    const dispatchedAt = nowTs - 43 * 60_000
    const s1Head = '6f5d9d70'
    const s2Head = '7a8b9c0d'
    const s1 = {
      ...passed,
      key:'slice-s1', label:'swarm-r2-state', head:s1Head, pr:61, tier:'L2', stage:5,
      verify:'pass', verifyHead:s1Head, crossReview:'pass', receiptHead:s1Head,
      lastRound:{ round:2, head:s1Head, status:'VERIFIED', verdict:'PASS', reasonCode:null, at:nowTs - 12 * 60_000 },
      ci:{ status:'ready', at:nowTs - 8 * 60_000, armedAt:nowTs - 14 * 60_000 },
      decisions:3
    }
    const s2 = {
      ...passed, ...ordinary,
      key:'slice-s2', label:'swarm-r2-ui', head:s2Head, pr:null, tier:'L2', stage:1,
      runScope:'current', verify:'unknown', verifyHead:null, crossReview:'unknown', receiptHead:null,
      lastRound:null, ci:null, blockingFindings:[], decisions:2
    }
    snapshot.at = nowTs
    snapshot.goal = 'Pstack Swarm 第二轮修复 · 双切片执行视图验收'
    snapshot.slices = [{ ...mainSlice }, s1, s2]
    snapshot.alerts = [{ slice:'slice-s1', kind:'gate2' }]
    snapshot.roster = [
      { key:'m-s1', slice:'slice-s1', label:'swarm-r2-state', role:'implementer', engine:'codex', model:'gpt-6.2-sol', state:'done', since:nowTs - 70 * 60_000, retired:true, jump:null },
      { key:'m-s2', slice:'slice-s2', label:'swarm-r2-ui', role:'implementer', engine:'antigravity', model:'gemini-4-neon', state:'working', since:null, observedAt:nowTs - 20 * 60_000, retired:false, jump:'terminal' }
    ]
    snapshot.tasks = [
      {
        id:'t-s1', title:'Slice 1 状态收口（PR #61 待放行）', summary:'本地验证、独立终审与 CI 均已通过', state:'waiting',
        members:['m-s1'], dependsOn:[], at:nowTs - 70 * 60_000, completedAt:null,
        detail:{
          sliceKey:'slice-s1', attemptMember:'m-s1', goal:'收口状态模型与 40 项状态文案', report:'已完成状态收口并等待合并确认。', gateQuestion:null, canPreviewReview:false, recentPosts:[],
          attempt:{
            dispatchId:'ctx-s1', dispatchedAt:nowTs - 70 * 60_000, worktreeKey:'slice-s1',
            events:[
              { kind:'report', at:nowTs - 10 * 60_000, outcome:'succeeded' },
              { kind:'pr', at:nowTs - 11 * 60_000, pr:61 },
              { kind:'review-pass', at:nowTs - 12 * 60_000, head:s1Head, round:2 },
              { kind:'verify-pass', at:nowTs - 15 * 60_000, head:s1Head },
              { kind:'dispatch', at:nowTs - 70 * 60_000 }
            ],
            previous:[]
          }
        }
      },
      {
        id:'t-s2-old', title:'初版交互稳定尝试', summary:'首轮尝试提前退出', state:'failed',
        members:['m-s2-old'], dependsOn:[], at:dispatchedAt - 30 * 60_000, completedAt:dispatchedAt - 5 * 60_000
      },
      {
        id:'t-s2', title:'Slice 2 交互稳定与下拉框修复', summary:'正在执行中', state:'running',
        members:['m-s2'], dependsOn:['t-s1'], at:dispatchedAt, completedAt:null,
        detail:{
          sliceKey:'slice-s2', attemptMember:'m-s2', goal:'消除悬停闪烁、稳定工作树下拉框并自动撤下旧读取错误', report:null, gateQuestion:null, canPreviewReview:false, recentPosts:[],
          attempt:{
            dispatchId:'ctx-s2', dispatchedAt, worktreeKey:'slice-s2',
            events:[{ kind:'dispatch', at:dispatchedAt }],
            previous:[{ taskId:'t-s2-old', dispatchId:'ctx-s2-old', outcome:'failed', completedAt:dispatchedAt - 5 * 60_000 }]
          }
        }
      }
    ]
    snapshot.board = [
      { ...postDefaults, id:'p-s2-disp', sequence:1, at:dispatchedAt, type:'dispatch', subject:'派发 Slice 2',
        body:'基于 Slice 1 继续完成 UI 交互稳定与错误恢复修复。',
        from:'@main', to:'@implementer', member:'m-main', recipient:'m-s2', taskId:'t-s2', dispatchId:'ctx-s2', sliceKey:'slice-s2', outcome:null }
    ]
    snapshot.threads = [{ id:'th-s2', subject:'双切片执行流', posts:['p-s2-disp'] }]
    snapshot.timeline = [
      { slice:'slice-s1', at:nowTs - 15 * 60_000, kind:'verify-pass', head:s1Head, round:null },
      { slice:'slice-s1', at:nowTs - 12 * 60_000, kind:'review-pass', head:s1Head, round:2 },
      { slice:'slice-s1', at:nowTs - 8 * 60_000, kind:'ci-ready', head:s1Head, round:null }
    ]
    snapshot.decisions = []
    break
  }
}
const fullPost = '完整中文交接\n- 已核对审查结果。\n- ' + '确认记录已脱敏。'.repeat(100) +
  '\n<script>window.__xss=2</script>\n- 保留最后一项。'
let current = null
window.proof = { prepared:0, cancelled:0, submitted:0, opened:0, focused:0, reports:0, details:0 }
window.postDetailAvailable = true
window.pushStatusOnlySnapshot = () => {
  snapshot.revision += 1
  if (snapshot.members[0]) {
    snapshot.members[0].state = snapshot.members[0].state === 'working' ? 'waiting' : 'working'
  }
  const next = structuredClone(snapshot)
  listeners.get('swarm.snapshot')?.(next)
}
window.replaySnapshot = (nextSnap, fixedNow = null) => {
  if (fixedNow !== null && Number.isFinite(fixedNow)) __fixedClock = fixedNow
  const next = structuredClone(nextSnap)
  next.revision = Math.max((snapshot.revision ?? 0) + 1, (next.revision ?? 0) + 1)
  Object.keys(snapshot).forEach((key) => { delete snapshot[key] })
  Object.assign(snapshot, next)
  listeners.get('swarm.snapshot')?.(structuredClone(snapshot))
}
window.seedBulkPosts = (extraCount = 12) => {
  snapshot.revision += 1
  const next = structuredClone(snapshot)
  for (let i = 0; i < extraCount; i += 1) {
    next.board.push({
      ...postDefaults,
      id: 'p-bulk-' + (i + 1),
      sequence: 10 + i,
      at: base - (i + 1) * 10_000,
      type: 'message',
      subject: '历史交接记录 #' + (i + 1),
      body: '历史阶段同步记录 #' + (i + 1) + '：已核对 src/views/board.ts 的增量渲染与滚动位置保护逻辑，保持焦点与 DOM 节点稳定。',
      from: '@implementer',
      to: '@main',
      member: 'member',
      recipient: 'm-main',
      taskId: 'task-3',
      dispatchId: 'd-3',
      outcome: null
    })
  }
  snapshot.board = next.board
  listeners.get('swarm.snapshot')?.(next)
}
window.pushNewPosts = (count = 2) => {
  snapshot.revision += 1
  const next = structuredClone(snapshot)
  for (let i = 0; i < count; i += 1) {
    const seq = 100 + snapshot.revision * 10 + i
    next.board.push({
      ...postDefaults,
      id: 'p-live-' + seq,
      sequence: seq,
      at: base + 60_000 + snapshot.revision * 1000 + i * 500,
      type: 'message',
      subject: '实时增量交接 #' + seq,
      body: '增量快照到达：第 ' + (i + 1) + ' 条新消息已送达，校验滚动位置与键盘焦点不被打断。',
      from: '@implementer',
      to: '@main',
      member: 'member',
      recipient: 'm-main',
      taskId: 'task-3',
      dispatchId: 'd-3',
      outcome: null
    })
  }
  snapshot.board = next.board
  listeners.get('swarm.snapshot')?.(next)
}
window.resetSnapshot = () => {
  snapshot.revision += 1
  snapshot.board = snapshot.board.filter((p) => !p.id.startsWith('p-bulk-') && !p.id.startsWith('p-live-'))
  const next = structuredClone(snapshot)
  listeners.get('swarm.snapshot')?.(next)
}
window.orca = { plugin: {
  on(name, fn) { listeners.set(name, fn) },
  async request(name, data) {
    if (name === 'swarm.get') return structuredClone(snapshot)
    if (name === 'swarm.refresh') {
      if (scenario === 'delivery-circuit') {
        Object.assign(snapshot, structuredClone(archivedDelivery['delivery-circuit-done']))
        snapshot.revision += 1
      }
      if (scenario === 'pending-order') {
        snapshot.revision += 1
        const question = snapshot.board.find((post) => post.id === 'pending-ask')
        if (question) Object.assign(question, { id:'pending-new', sequence:7, body:'刷新后应打开的新问题。' })
      }
      if (scenario === 'layered' || scenario === 'task-details') {
        snapshot.revision += 1
        snapshot.at = (snapshot.at ?? Date.now()) + 120_000
      }
      return structuredClone(snapshot)
    }
    if (name === 'swarm.openCanvas') {
      window.proof.opened += 1
      if (Object.keys(data).length) {
        const navigation = {intent:data,stream:snapshot.stream,project:snapshot.project,revision:snapshot.revision,expiresAt:Date.now()+15_000}
        sessionStorage.setItem('canvasIntent', JSON.stringify(navigation))
        listeners.get('swarm.intent')?.(navigation)
      }
      return { opened:true }
    }
    if (name === 'swarm.consumeIntent') {
      const intent = sessionStorage.getItem('canvasIntent')
      sessionStorage.removeItem('canvasIntent')
      return intent ? JSON.parse(intent) : null
    }
    if (name === 'swarm.openReport') {
      const opened = data.revision === snapshot.revision && snapshot.slices.some((slice) => slice.key === data.key && slice.reportRef)
      if (opened) window.proof.reports += 1
      return { opened }
    }
    if (name === 'swarm.post.detail') {
      window.proof.details += 1
      if ((scenario === 'task-coverage' || scenario === 'task-overflow') && data.revision === snapshot.revision &&
          snapshot.board.some(({ id }) => id === data.postId) && taskViews.details[data.postId]) {
        return { available:true, body:taskViews.details[data.postId], truncated:false }
      }
      return window.postDetailAvailable && data.revision === snapshot.revision && data.postId === 'p-2'
        ? { available:true, body:fullPost, truncated:false }
        : { available:false, body:null, truncated:false }
    }
    if (name === 'swarm.routes') {
      window.routesCalls += 1
      const result = window.routesUnavailable ? null : data.taskId ? actualRoutes : projectRoutes
      if (window.deferRoutes) return new Promise((resolve) => window.routeReplies.push(() => resolve(result)))
      return structuredClone(result)
    }
    if (name === 'swarm.select') {
      snapshot.pinned = data.key
      snapshot.revision += 1
      const result = structuredClone(snapshot)
      listeners.get('swarm.snapshot')(result)
      return result
    }
    if (name === 'swarm.selectRun') {
      if (scenario === 'task-coverage') {
        Object.assign(snapshot, structuredClone(taskViews.views[data.runId ?? 'all']))
        snapshot.revision += 1
        const result = structuredClone(snapshot)
        listeners.get('swarm.snapshot')(result)
        return result
      }
      if (scenario === 'model-evidence' && modelViews.views[data.runId]) {
        Object.assign(snapshot, structuredClone(modelViews.views[data.runId]))
        snapshot.slices[1].runScope = data.runId === modelViews.retired ? 'other' : 'current'
        snapshot.revision += 1
        const result = structuredClone(snapshot)
        listeners.get('swarm.snapshot')(result)
        return result
      }
      snapshot.selectedRun = data.runId
      snapshot.revision += 1
      snapshot.goal = data.runId === 'retired' ? '查看历史运行：Slice A 协议与脱敏边界' : '交付 Antigravity 风格的四视图 Swarm 面板并保持 L3 解锁与脱敏边界'
      const result = structuredClone(snapshot)
      listeners.get('swarm.snapshot')(result)
      return result
    }
    if (name === 'swarm.focus' && data.revision === snapshot.revision && ['member', 'm-main', 'm-impl', 'm-rev-live', 'm-par-a', 'm-par-b', 'm-par-b-rev', 'm-succ-2', 'm-dirty-impl'].includes(data.key)) {
      window.proof.focused += 1
      return { result:'terminal' }
    }
    if (name === 'swarm.focus' && scenario === 'd11-replay') {
      window.focusRequests ??= []
      window.focusRequests.push(data)
      if (window.focusTargetMissing || data.revision !== snapshot.revision) return { result:'unavailable' }
      if (data.key === 'replay-lead-workspace') return { result:'workspace' }
      if (data.key === 'm-lc-impl') return { result:'terminal' }
      return { result:'unavailable' }
    }
    if (name === 'swarm.unlock.prepare' && data.key === 'slice' && data.revision === snapshot.revision) {
      window.proof.prepared += 1
      current = 'synthetic-' + window.proof.prepared
      queueMicrotask(() => listeners.get('swarm.unlock.challenge')({token:current,key:'slice',
        project:'orca-pstack-panel',worktree:'演示工作树',head,expiresAt:Date.now()+60000}))
      return 'armed'
    }
    if (name === 'swarm.unlock.cancel' && current === data.token) {
      current = null
      window.proof.cancelled += 1
      return 'cancelled'
    }
    if (name === 'swarm.unlock.confirm' && current === data.token && data.confirmed === true && data.reason === '演示理由已写明验证边界') {
      current = null
      window.proof.submitted += 1
      window.proof.unlockAction = data.action
      return 'done'
    }
    throw new Error('Unexpected fixture request: ' + name)
  }
}}
`
function fixtureResponse(body, type) {
  return new Response(body, { headers: { 'content-type': type, 'cache-control': 'no-store' } })
}

const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/' || path === '/canvas') return fixtureResponse(path === '/' ? panel.html : canvas.html, 'text/html; charset=utf-8')
    if (path === '/panel.js' || path === '/swarm-canvas.js') return fixtureResponse(path === '/panel.js' ? panel.bundle : canvas.bundle, 'text/javascript')
    if (path === '/mock.js') return fixtureResponse(script, 'text/javascript; charset=utf-8')
    if (path === '/panel.css') return fixtureResponse(Bun.file('src/panel.css'), 'text/css; charset=utf-8')
    return new Response(null, { status: 404 })
  }
})
console.log(JSON.stringify({ url: server.url.href, nonce }))
