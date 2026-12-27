import { createHash } from 'node:crypto'
import { parseMetrics } from '../evidence.ts'
import { readOrchestration, readWorkerEvidence, workerDetailTargets } from '../orchestration.ts'
import { readInbox, swarmView } from '../swarm.ts'
import { emptyEvidence } from '../protocol.ts'
import type { Slice, TimelineEvent } from '../protocol.ts'
import type { DeliverySources } from '../deliveries.ts'
import type { CliQuery } from '../local.ts'
import type { WorktreeView } from '../swarm.ts'

export function deliveryCatalogFixture(historyCount = 47, {
  repository = 'demo/change', project = 'demo', root = '/fixture/delivery-catalog'
} = {}) {
  const key = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)
  const at = Date.UTC(2025, 0, 1)
  const run = 'run_archive'
  const workspace = `${project}::${root}`
  const head = 'a157bc2345'.repeat(4)
  const reviewId = 'fa71db451004'
  const digest = 'a'.repeat(64)
  const base = 'da'.repeat(20)
  const prUrl = ['https:', '', 'github.com', repository, 'pull', '101'].join('/')
  const title = '边界交付候选'
  const reviewer = '独立终审 Cross-Family Review'
  const task = (id: string, label: string, start = at) => ({
    id, run_id: run, parent_id: null as string | null, task_title: label, status: 'completed', worktreeId: workspace,
    deps: '[]', created_at: start, completed_at: start + 10_000, created_by_terminal_handle: '', spec: '',
    result: {} as Record<string, unknown>
  })
  const parent = task('task_candidate', title)
  const review = task('task_review', reviewer, at + 1000)
  review.parent_id = parent.id
  review.created_by_terminal_handle = 'tty_candidate'
  review.spec = [
    '# Fresh Cross-Family Read-Only Review (L2)', '',
    `- Repository: \`${root}\``, `- Review ID: \`${reviewId}\``, `- Candidate HEAD: \`${head}\``,
    `- Diff base: \`${base}\` (target \`main\`)`, '- Author agent: `codex` | Reviewer agent: `antigravity`',
    '- Review round: `#1`', `- Authorized scope: use the frozen Spec above (SHA-256 \`${digest}\`).`, '',
    '## Mandatory Instructions'
  ].join('\n')
  const unrelated = Array.from({ length: historyCount }, (_, i) => task(`task_archive_${i}`, `普通归档记录 ${i + 1}`))
  const input = {
    rows: [...unrelated, parent, review], mail: [] as Record<string, unknown>[], wrongCreator: false,
    successor: null as ReturnType<typeof task> | null, omitWorkerDetails: false, disputedTransfer: false,
    incompleteInventory: false, priorOwner: null as ReturnType<typeof task> | null, rescue: false,
    timeline: undefined as TimelineEvent[] | undefined,
    followUps: new Map<string, string>(),
    reusedTerminals: new Map<string, string>(),
    livePr: null as number | null,
    liveCi: undefined as Slice['ci']
  }
  const terminal = 'tty_shared'
  const endpoint = 'orca_session_id:d1252950-01a2-4efe-9123-102938475601'
  const transferResource = { worktreeId: workspace, terminalHandle: terminal, endpointIncarnation: endpoint,
    ownerDispatchId: 'ctx_successor', priorOwnerDispatchIds: ['ctx_candidate'], originDispatchId: 'ctx_candidate' }
  const worker = (row: typeof parent) => {
    const kind = row.id.slice(5)
    const prior = input.successor && row === parent
    const successor = input.successor === row
    const terminalHandle = prior ? null : successor ? terminal : input.reusedTerminals.get(row.id) ?? `tty_${kind}`
    return {
      runId: run, taskId: row.id, dispatchId: `ctx_${kind}`, dispatchStatus: row.status,
      dispatchedAt: row.created_at, agentTerminalHandle: terminalHandle,
      resource: successor ? transferResource : { worktreeId: workspace, ...(terminalHandle && { terminalHandle }),
        ...(input.reusedTerminals.has(row.id) && { ownerDispatchId: `ctx_${kind}`, endpointIncarnation: endpoint }) },
      projection: { runId: run, taskId: row.id, dispatchId: `ctx_${kind}`,
        host: { id: 'local' }, workspace: { id: workspace }, stage: { activity: row.status === 'running' ? 'working' : 'done' },
        ...(prior && { resource: { state: 'transferred' } })
      }
    }
  }
  function report(row: typeof parent, body: string, reportPath?: string, outcome = 'succeeded') {
    const { dispatchId, agentTerminalHandle: sender } = worker(row)
    const messageId = `fixture-report-${dispatchId}`
    row.result = { provenance: 'worker_report', messageId, reportedBy: sender, completedBy: sender, outcome, reportPath }
    input.mail.push({
      id: messageId, run_id: run, created_at: row.completed_at - 100, sequence: input.mail.length + 1,
      from_handle: sender, to_handle: `run:${run}`, type: 'worker_done', subject: '执行回报',
      body, payload: { taskId: row.id, dispatchId, outcome }
    })
  }
  report(parent, `交付提交 ${head.slice(0, 8)}。${prUrl}`)
  report(review, '独审报告已送达', `${root}/.audit/cross-review-report-${head.slice(0, 12)}-${reviewId}.md`)
  const metric = {
    repo: root, head, review_id: reviewId, base_ref: 'main', spec_sha256: digest,
    author_agent: 'codex', reviewer_agent: 'antigravity', tree_unchanged: true
  }
  const metrics = parseMetrics({ partial: false, text: [
    { ...metric, status: 'STARTED', verdict: 'PENDING', verified_at: at + 1500 },
    { ...metric, status: 'VERIFIED', verdict: 'PASS', verified_at: at + 11_500 }
  ].map((row) => JSON.stringify(row)).join('\n') })
  function handoff(tag: 'ci-blocked' | 'ready', version?: string, owner: typeof parent | null = parent, pr = 101) {
    const sequence = input.mail.length + 1
    const message = {
      id: 'mail_' + sequence, run_id: run, created_at: at + 15_000 + sequence, sequence,
      from_handle: owner ? worker(owner).agentTerminalHandle : 'tty_watch', to_handle: 'run:' + run,
      type: 'handoff', subject: '[' + tag + '] ' + (owner ? 'PR ' : repository) + '#' + pr,
      body: (version ? 'HEAD ' + version + ' ' : '') + (tag === 'ready' ? 'CI green' : 'build failed'),
      payload: owner ? { taskId: owner.id, dispatchId: worker(owner).dispatchId } : null
    }
    input.mail.push(message)
    return message
  }
  async function cli(query: CliQuery): Promise<Record<string, unknown>> {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers: input.rows.map(worker) }
    if (query.kind === 'runs') return { runs: [{ id: run, created_at: at }] }
    if (query.kind === 'run') return { run: { id: run, created_at: at, objective: '归档项目' } }
    if (query.kind === 'tasks') return { runId: run, tasks: input.rows }
    if (query.kind === 'gates') return { runId: run, gates: [] }
    if (query.kind === 'inbox') return { runId: run, messages: input.mail }
    if (query.kind === 'worker') {
      if (input.omitWorkerDetails) throw new Error('worker detail unavailable')
      const row = input.rows.find((candidate) => worker(candidate).dispatchId === query.dispatch)
      if (!row) return {}
      const found = worker(row)
      const prior = input.successor && row === parent
      const transfer = prior || row === input.successor
      const reused = input.reusedTerminals.has(row.id)
      return {
        projection: found.projection,
        worker: { dispatchId: found.dispatchId, worktreeId: workspace, stage: 'settled',
          agentTerminalHandle: found.agentTerminalHandle ?? terminal },
        ...(transfer && { terminalResource: transferResource }),
        ...(reused && { terminalResource: found.resource }),
        ...(prior && { handedOnTo: input.disputedTransfer ? 'ctx_unrelated' : 'ctx_successor' }),
        dispatch: { id: found.dispatchId, runId: run, taskId: row.id, dispatchedAt: row.created_at, completedAt: row.completed_at,
          followUpOf: input.followUps.get(row.id),
          status: row.status, ...(transfer && { assigneeHandle: terminal, processIncarnation: endpoint }),
          ...(reused && { assigneeHandle: found.agentTerminalHandle, processIncarnation: endpoint }),
          ...(row === review && { creatorDispatchId: input.wrongCreator ? 'ctx_someone_else' : 'ctx_candidate' }) }
      }
    }
    return {}
  }
  async function projectView(selected: boolean, active = false, proofs?: DeliverySources,
    owner = parent, liveHead = head.slice(0, 8)) {
    const signal = new AbortController().signal
    const source = await readOrchestration(cli, project, signal)
    const workerEvidence = await readWorkerEvidence(cli, workerDetailTargets(source.runs), signal)
    const inbox = await readInbox(cli, run, signal)
    const sources: DeliverySources = {
      reports: new Map([[`${head}:${reviewId}`, 'pass']]), prClaims: new Map(), ...proofs
    }
    const trees = new Map<string, WorktreeView>()
    if (active) {
      const slice: Slice = { ...emptyEvidence(), key: key(workspace), label: '交付树', main: false, head: liveHead,
        pr: input.livePr, ci: input.liveCi,
        tier: 'L2', stage: 3, verify: 'unknown', crossReview: 'unknown', implementation: 1, review: null,
        failures: null, failuresLowerBound: null, lastRound: null, receiptHead: null, verifyHead: null, unlocksUsed: 0,
        unlockLimit: 2, runScope: 'current', decisions: 0, report: null, unlockable: false }
      trees.set(workspace, { path: root, label: slice.label, jump: 'workspace', runScope: 'current',
        delivery: { dispatch: { run, task: owner.id, dispatch: worker(owner).dispatchId, rescue: input.rescue },
          history: input.priorOwner ? [{ run, task: input.priorOwner.id, dispatch: worker(input.priorOwner).dispatchId }] : [],
          slice, reviewUnstarted: false, timeline: input.timeline, exclusiveAttempt: !!input.timeline } })
    }
    const slices = [...trees.values()].flatMap(({ delivery }) => delivery ? [delivery.slice] : [])
    const view = swarmView(source, selected ? run : null, trees, metrics, new Map([[run, inbox]]),
      key, !input.incompleteInventory, undefined, { repository, slices }, workerEvidence, undefined, sources)
    return { view, sources, slices }
  }
  return { at, root, run, project, parent, review, input, title, head, reviewId, base, metrics, report, task, projectView, handoff, cli }
}

export function deliveryRevisionFixture(options?: Parameters<typeof deliveryCatalogFixture>[1]) {
  const f = deliveryResumptionFixture(options)
  const initial = f.input.rows.find(({ id }) => id === 'task_second_initial')!
  const reportBody = (task: typeof f.parent, body: string) => {
    f.input.mail.find(({ id }) => id === task.result.messageId)!.body = body
  }
  const pr = (number: number) => ['https:', '', 'github.com', options?.repository ?? 'demo/change', 'pull', number].join('/')
  const rejected = '4'.repeat(7)
  const intermediate = 'd7ab3c02'.repeat(5)
  reportBody(f.parent, `已提交，候选 ${f.firstPass.head.slice(0, 7)}，冻结基线 ${f.base.slice(0, 7)}。${pr(101)}`)
  reportBody(initial, `候选 ${rejected} 基于 ${f.firstPass.head.slice(0, 7)}。独审退回，保留原文`)
  reportBody(f.rescue, `已修复，从候选 ${f.final.head.slice(0, 7)} 向冻结基线 ${f.firstPass.head.slice(0, 7)} 提交 ${pr(102)}`)
  const slice = createHash('sha256').update(`${f.project}::${f.root}`).digest('hex').slice(0, 24)
  f.input.timeline = [
    { kind: 'commit', head: f.final.head, at: f.rescue.created_at + 3000, slice, round: null },
    { kind: 'verify-pass', head: f.firstPass.head, at: f.rescue.created_at - 500, slice, round: null },
    { kind: 'commit', head: intermediate, at: f.rescue.created_at + 1000, slice, round: null }
  ]
  return { ...f, initial, rejected, intermediate, reportBody, pr }
}

export function deliveryFollowUpFixture(options?: Parameters<typeof deliveryCatalogFixture>[1]) {
  const f = deliveryRevisionFixture(options)
  const next = f.task('task_followup', '追加修复', f.at + 75_000)
  f.input.rows.push(next)
  f.input.reusedTerminals.set(f.rescue.id, 'tty_second_rescue')
  f.input.reusedTerminals.set(next.id, 'tty_second_rescue')
  f.input.followUps.set(next.id, 'ctx_second_rescue')
  const latest = f.addReview(next, 1, 6, 'pass')
  f.input.rows.find(({ id }) => id === 'task_review_6')!.created_by_terminal_handle = 'tty_second_rescue'
  f.report(next, `已推送 ${latest.head}，${f.pr(102)}`)
  for (const row of [f.rescue, next]) {
    const mail = f.input.mail.find(({ id }) => id === row.result.messageId)!
    Object.assign(row, { dispatch_id: (mail.payload as { dispatchId: string }).dispatchId })
    Object.assign(mail.payload as object, { delivery_contract: 'current_delivery' })
  }
  return { ...f, next, latest }
}

export function deliveryTransferFixture() {
  const fixture = deliveryCatalogFixture(0)
  const { input, parent, review, at } = fixture
  const successor = fixture.task('task_successor', '后续实施', at + 20_000)
  input.rows.push(successor)
  input.successor = successor
  review.created_by_terminal_handle = 'tty_shared'
  input.mail[0]!.from_handle = 'tty_shared'
  parent.result.reportedBy = parent.result.completedBy = 'tty_shared'
  return fixture
}

export function deliveryResumptionFixture(options?: Parameters<typeof deliveryCatalogFixture>[1]) {
  const f = deliveryCatalogFixture(0, options)
  f.metrics.rows[1] = { ...f.metrics.rows[1], status: 'REJECTED', verdict: 'FAIL' }
  const proofs: DeliverySources = { reports: new Map(), prClaims: new Map() }
  const reports = new Map<string, 'pass' | 'fail'>([[`${f.head}:${f.reviewId}`, 'fail']])
  const addReview = (parent: typeof f.parent, round: number, n: number, verdict: 'pass' | 'fail', prior?: string,
    head = String(n).repeat(40)) => {
    const title = f.review.task_title
    const row = f.task(`task_review_${n}`, title, parent.created_at + round * 1000)
    const id = `b${n}`.repeat(6)
    const path = `cross-review-report-${head.slice(0, 12)}-${id}.md`
    row.parent_id = parent.id
    row.created_by_terminal_handle = `tty_${parent.id.slice(5)}`
    row.spec = f.review.spec.replace(f.head, head).replace(f.reviewId, id).replace('#1', `#${round}`)
      .replace('## Mandatory Instructions', prior ? `- Prior review report: \`.audit/${prior}\`\n\n## Mandatory Instructions` : '## Mandatory Instructions')
    f.input.rows.push(row)
    f.report(row, '独审报告已送达', `${f.root}/.audit/${path}`)
    f.metrics.rows.push({
      ...f.metrics.rows[0], review_id: id, head, verified_at: row.created_at + 200
    }, {
      ...f.metrics.rows[1], review_id: id, head, verified_at: row.completed_at + 200,
      status: verdict === 'pass' ? 'VERIFIED' : 'REJECTED', verdict: verdict.toUpperCase()
    })
    reports.set(`${head}:${id}`, verdict)
    return { id, head, path }
  }
  const firstPass = addReview(f.parent, 2, 2, 'pass')
  f.input.mail[0]!.body = String(f.input.mail[0]!.body).replace(f.head.slice(0, 8), firstPass.head.slice(0, 8))
  const first = f.task('task_second_initial', '第二项交付', f.at + 25_000)
  first.status = 'failed'
  f.input.rows.push(first)
  f.report(first, '实施未完成', undefined, 'failed')
  addReview(first, 1, 3, 'fail')
  const rejected = addReview(first, 2, 4, 'fail')
  const rescue = f.task('task_second_rescue', '第二项接手', f.at + 50_000)
  rescue.spec = `kind=rescue 承接 ${rejected.path}`
  f.input.rows.push(rescue)
  const final = addReview(rescue, 3, 5, 'pass', rejected.path)
  const secondPr = ['https:', '', 'github.com', options?.repository ?? 'demo/change', 'pull', '102'].join('/')
  f.report(rescue, `已推送 ${final.head}，${secondPr}`)
  return { ...f, firstPass, rescue, final, addReview, proofs: { ...proofs, reports } }
}
