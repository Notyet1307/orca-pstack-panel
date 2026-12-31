import { basename, isAbsolute, join, normalize } from 'node:path'
import { execFile } from 'node:child_process'
import { reportedPr } from './delivery-pr.ts'
import { corroboratedVersion, reportedVersion } from './delivery-versions.ts'
import { archivedReviewVerdict, historicalCircuit } from './evidence.ts'
import type { Metrics } from './evidence.ts'
import { kitEnvironment, PROFILE, SANDBOX } from './kit.ts'
import { gitHash, gitRef, json, readFile } from './local.ts'
import type { DispatchIdentity } from './local.ts'
import { detailFor, taskRole, taskTitle } from './orchestration.ts'
import type { MemberObservation, RunObservation, WorkerEvidence } from './orchestration.ts'
import { asRecord, taskOutcome, timestamp } from './protocol.ts'
import type { BoardPost, DeliveryAcceptance, DeliveryAttempt, DeliveryRecord, DeliveryReview, SwarmTask } from './protocol.ts'
import { redact } from './redaction.ts'
import { isExecuting } from './graph-state.ts'
import { atDeliveryHead, sameVersion } from './views/delivery-state.ts'

type Row = Record<string, unknown>
type Key = (value: string) => string
const REVIEW_READ_LIMIT = 24
export const DELIVERY_TASK_LIMIT = 384

export type DeliveryInput = {
  run: RunObservation
  row: Row
  task: SwarmTask
  member?: MemberObservation
  members: readonly MemberObservation[]
  root: string | null
  explore: boolean
  currentHead: string | null
  creatorDispatch?: string
  circuitMetrics?: Metrics
  rescueHistory?: readonly DispatchIdentity[]
  ambiguousAssignment?: boolean
  identityDisputed?: boolean
  linkedPr?: number | null
  workerEvidence?: WorkerEvidence
  reports: ReadonlyMap<string, { post: BoardPost; body: unknown }>
}

export const taskResult = (row: Row) => typeof row.result === 'string' ? json(row.result) : asRecord(row.result)
const specText = (row: Row) => typeof row.spec === 'string' ? row.spec.slice(0, 32 * 1024) : ''
const reviewHeader = /^# Fresh Cross-Family Read-Only Review \(L[123]\)\s*$/m
const hash = '(?:[a-f0-9]{40}|[a-f0-9]{64})'
const reportBasename = (id: string, head: string) => `cross-review-report-${head.slice(0, 12)}-${id}.md`

function reviewSpec(row: Row) {
  const spec = specText(row).split(/^## Mandatory Instructions\b/m, 1)[0] ?? ''
  if (!spec.startsWith('# Fresh Cross-Family Read-Only Review') || !reviewHeader.test(spec)) return null
  const match = (pattern: RegExp) => {
    const lines = [...spec.matchAll(pattern)]
    return lines.length === 1 ? lines[0] : undefined
  }
  const id = match(/^- Review ID: `([a-f0-9]{12})`\s*$/gm)?.[1]
  const head = match(new RegExp('^- Candidate HEAD: `(' + hash + ')`\\s*$', 'gm'))?.[1]
  const root = match(/^- Repository: `([^`\r\n]+)`\s*$/gm)?.[1]
  const base = match(new RegExp('^- Diff base: `(' + hash + ')` \\(target `([^`\\r\\n]+)`\\)\\s*$', 'gm'))
  const agents = match(/^- Author agent: `([\w-]+)` \| Reviewer agent: `([\w-]+)`\s*$/gm)
  const round = Number(match(/^- Review round: `#(\d{1,3})`(?: .*)?$/gm)?.[1]) || null
  const digest = match(/^- Authorized scope: use the frozen Spec above \(SHA-256 `([a-f0-9]{64})`\)\.?\s*$/gm)?.[1]
  const prior = match(/^- Prior review report: `([^`\r\n]+)`\s*$/gm)?.[1]
  return id && head && root && base && agents && agents[1] !== agents[2] && digest
    ? { id, head, root, base: base[2], author: agents[1], reviewer: agents[2], digest, round,
      prior: prior && basename(prior) } : null
}

type ReviewSpec = NonNullable<ReturnType<typeof reviewSpec>>
export type DeliverySources = {
  reports: ReadonlyMap<string, 'pass' | 'fail'>
  prClaims?: Map<string, DeliveryPrClaim>
  slicePrs?: Map<string, Pick<DeliveryRecord, 'pr' | 'prScoped'>>
  project?: { records: DeliveryRecord[]; tasks: SwarmTask[]; blockers: BoardPost[]; uncertainSlices: Set<string> }
}

const reportKey = (spec: ReviewSpec) => `${spec.head}:${spec.id}`

function reviewMetrics(metrics: Metrics) {
  const index = new Map<string, Row[]>()
  for (const row of metrics.rows) {
    if (typeof row.repo !== 'string' || typeof row.review_id !== 'string') continue
    const identity = JSON.stringify([row.repo, row.review_id])
    const rows = index.get(identity) ?? []
    rows.push(row)
    index.set(identity, rows)
  }
  return index
}

function matchesSpec(metric: Row, spec: ReviewSpec) {
  return metric.head === spec.head && metric.spec_sha256 === spec.digest &&
    metric.base_ref === spec.base && metric.author_agent === spec.author && metric.reviewer_agent === spec.reviewer
}

export async function readDeliverySources(home: string, runs: readonly RunObservation[], metrics: Metrics): Promise<DeliverySources> {
  const index = reviewMetrics(metrics)
  const matching = runs.flatMap((run) => {
    const workspaceByTask = new Map(run.members.filter(({ task }) => task).map(({ task, workspace }) => [task, workspace]))
    return run.tasks.flatMap((row) => {
      const spec = reviewSpec(row)
      const workspace = typeof row.id === 'string' ? workspaceByTask.get(row.id) : undefined
      const path = workspace?.includes('::') ? workspace.slice(workspace.indexOf('::') + 2) : null
      return spec && path === spec.root && path && isAbsolute(path) && normalize(path) === path &&
        index.get(JSON.stringify([path, spec.id]))?.some((metric) =>
          metric.status !== 'STARTED' && matchesSpec(metric, spec)) ? [spec] : []
    })
  })
  const candidates = [...new Map(matching.map((spec) => [reportKey(spec), spec])).values()].slice(0, REVIEW_READ_LIMIT)
  const reports = new Map<string, 'pass' | 'fail'>()
  const cache = join(home, '.cache/orca-pstack-kit', 'reports')
  await Promise.all(candidates.map(async (spec) => {
    const name = `${spec.head.slice(0, 12)}-${spec.id}.md`
    const archived = await readFile(cache, join(cache, name), 256 * 1024)
    const verdict = archived ? archivedReviewVerdict(archived.text) : null
    if (verdict) reports.set(reportKey(spec), verdict)
  }))
  return { reports }
}

type OwnedReview = { input: DeliveryInput; parent: DeliveryInput; spec: ReviewSpec; review: DeliveryReview; marker?: Row }

function bindReview(input: DeliveryInput, parent: DeliveryInput, spec: ReviewSpec, sources: DeliverySources | undefined,
  metricIndex: ReadonlyMap<string, Row[]>, key: Key): OwnedReview | null {
  const { row, member, run, root, task } = input
  if (!member || input.identityDisputed || parent.identityDisputed || !root || spec.root !== root ||
      run.id !== parent.run.id || parent.explore) return null
  const creatorHandle = row.created_by_terminal_handle
  if (typeof creatorHandle !== 'string') return null
  const authors = parent.members.filter((candidate) => {
    if (candidate.workspace !== member.workspace || (input.creatorDispatch && candidate.dispatch !== input.creatorDispatch)) return false
    const detail = detailFor(candidate, parent.workerEvidence)
    if (detail === null) return false
    if (!candidate.transferred) return candidate.handles.includes(creatorHandle)
    const history = candidate.history
    if (!history?.next || history.terminal !== creatorHandle || task.at === null ||
        (!input.creatorDispatch && parent.members.length !== 1)) return false
    const start = detail?.startedAt ?? candidate.dispatchedAt ?? (candidate === parent.member ? parent.task.at : null)
    const end = detail?.completedAt ?? (candidate === parent.member ? parent.task.completedAt : null)
    const successorStart = detailFor(history.next, parent.workerEvidence)?.startedAt ?? history.next.dispatchedAt
    const latest = typeof row.created_at === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.created_at) ? task.at + 999 : task.at
    return start !== null && end !== null && latest >= start && task.at <= end &&
      (successorStart === undefined || task.at < successorStart || (task.at === successorStart && input.creatorDispatch === candidate.dispatch))
  })
  if (authors.length !== 1) return null
  const author = authors[0]!
  const rows = metricIndex.get(JSON.stringify([root, spec.id])) ?? []
  const exact = (metric: Row) => matchesSpec(metric, spec) && (metric.dispatch_id == null || metric.dispatch_id === member.dispatch)
  const started = rows.filter((item) => item.status === 'STARTED' && item.verdict === 'PENDING')
  if (!started.length || rows.some((item) => !exact(item))) return null
  const terminal = rows.filter((item) => item.status !== 'STARTED')
  const marker = terminal[0]
  const closed = marker && terminal.every((item) => item.status === marker.status && item.verdict === marker.verdict &&
    item.tree_unchanged === marker.tree_unchanged)
  const archivedVerdict = sources?.reports.get(reportKey(spec))
  const delivered = input.reports.get(member.dispatch)
  const startAt = timestamp(started[0]?.verified_at)
  if (startAt === null || (task.at !== null && startAt + 1000 < task.at)) return null
  const path = taskResult(row).reportPath
  const outcome = marker?.status === 'VERIFIED' && marker.verdict === 'PASS' && marker.tree_unchanged === true ? 'pass'
    : marker?.status === 'REJECTED' && marker.verdict === 'FAIL' ? 'fail' : null
  const verified = closed && outcome !== null && archivedVerdict === outcome && delivered && delivered.post.at + 1000 >= startAt &&
    (timestamp(marker.verified_at) ?? -Infinity) + 1000 >= (task.completedAt ?? delivered.post.at) &&
    typeof path === 'string' && basename(path) === reportBasename(spec.id, spec.head)
  const status = verified ? outcome : member.settled || terminal.length ? 'unconfirmed' : 'pending'
  return {
    input, parent, spec, marker: verified && !input.ambiguousAssignment && terminal.length === 1 ? marker : undefined,
    review: {
      id: spec.id, taskId: task.id, dispatchId: key(`dispatch:${run.id}:${member.dispatch}`),
      member: key(`roster:${run.id}:${member.dispatch}`), attemptId: key(`dispatch:${run.id}:${author.dispatch}`),
      head: spec.head, round: spec.round,
      at: timestamp((marker ?? started[0]).verified_at), status,
      applicability: 'unknown', postId: delivered?.post.id ?? null,
      ...(delivered?.post.body && { reportSummary: redact(delivered.post.body, 240) }),
      reason: verified ? redact(marker?.reason, 240) || null : status === 'unconfirmed' ? '报告、结论或提交尚未互证' : null
    }
  }
}

function execution(input: DeliveryInput, member: MemberObservation, reviews: readonly DeliveryReview[], key: Key): DeliveryAttempt {
  const { run, task, reports } = input
  const delivery = reports.get(member.dispatch)
  const post = delivery?.post
  const selected = member === input.member
  const dispatchId = key(`dispatch:${run.id}:${member.dispatch}`)
  const attempt = task.detail?.attempt
  const commits = selected && attempt?.dispatchId === dispatchId ? [...new Set(attempt.events.flatMap(({ kind, head }) =>
    kind === 'commit' && head && /^[a-f0-9]{7,64}$/i.test(head) ? [head.toLowerCase()] : []))] : []
  const reviewHeads = reviews.filter(({ attemptId }) => attemptId === dispatchId).map(({ head }) => head)
  const reported = corroboratedVersion(reportedVersion(delivery?.body), [...commits, ...reviewHeads])
  return {
    taskId: task.id, title: task.title, dispatchId, member: key(`roster:${run.id}:${member.dispatch}`),
    startedAt: (selected ? task.detail?.attempt?.dispatchedAt : undefined) ?? member.dispatchedAt ?? (selected ? task.at : null),
    completedAt: selected ? task.completedAt : null,
    ended: member.settled || (selected && task.completedAt !== null),
    version: { reported, commits },
    outcome: member.outcome ?? (selected && taskOutcome(task) === 'failed' ? 'failed' : 'unknown'),
    report: post && (post.outcome === 'succeeded' || post.outcome === 'failed') ?
      { state: 'delivered', postId: post.id, at: post.at, summary: post.body, outcome: post.outcome } :
      { state: member.settled || (selected && task.completedAt !== null) ? 'unconfirmed' : 'pending' }
  }
}

function stoppingReview(input: DeliveryInput, attempt: DeliveryAttempt, reviews: readonly OwnedReview[], metrics: Metrics) {
  if (!input.member?.settled || input.member.outcome === 'succeeded' || input.ambiguousAssignment || input.identityDisputed ||
      taskOutcome(input.task) !== 'failed' || attempt.report.state !== 'delivered' ||
      attempt.report.outcome !== 'failed' || attempt.completedAt === null) return
  const rounds = reviews.filter(({ parent, review }) => parent === input && review.attemptId === attempt.dispatchId)
    .sort((a, b) => (b.review.at ?? -1) - (a.review.at ?? -1))
  const latest = rounds[0]
  if (!latest?.marker || latest.review.status !== 'fail' || latest.review.at === null ||
      latest.review.at > attempt.report.at + 999 || latest.review.at === rounds[1]?.review.at ||
      latest.review.at > attempt.completedAt + 999 || rounds.some(({ review }) => review.at === null ||
        (attempt.startedAt !== null && review.at + 999 < attempt.startedAt))) return
  const owned = new Set(rounds.flatMap(({ marker, review }) => marker && review.status === 'fail' ? [marker] : []))
  const stop = historicalCircuit(input.circuitMetrics ?? metrics, latest.marker, owned)
  if (stop) attempt.circuitStop = { ...stop, reviewId: latest.review.id }
}

function rescueInstructions(spec: string, report: string) {
  const lines = spec.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (/^Read .+ before anything else\.$/.test(lines[0] ?? '')) lines.shift()
  if (lines[0] === '## Kickoff Bar (Orca Delivery Contract)') {
    lines.shift()
    if (lines[0]?.startsWith('- Read ')) lines.shift()
  }
  if (/^- Assignment: `kind=rescue`, `tier=L[123]`(?:, issue=`#\d+`)?\.$/.test(lines[0] ?? '')) {
    lines.shift()
    while (/^- (Verification|Cross-family review)/.test(lines[0] ?? '')) lines.shift()
    if (lines[1] !== `承接 ${report}`) return null
  } else if (lines[0] === `kind=rescue 承接 ${report}`) lines.shift()
  else return null
  return lines[0]
}

function rescueTarget(spec: string, report: string) {
  const claim = /^接手 (task_[\w-]+) \((ctx_[\w-]+)\)[。.]?$/.exec(rescueInstructions(spec, report) ?? '')
  if (!claim || spec.match(/\bkind\s*=/g)?.length !== 1 || spec.match(/cross-review-report-/g)?.length !== 1) return null
  return { task: claim[1], dispatch: claim[2] }
}

function resumption(input: DeliveryInput, prior: DeliveryInput, reviews: readonly OwnedReview[],
  before: DeliveryAttempt | undefined, after: DeliveryAttempt | undefined): boolean {
  if (!input.member || !prior.member || input.run !== prior.run ||
      input.task.dependsOn.includes(prior.task.id) || taskOutcome(prior.task) === 'active' ||
      input.task.at === null || prior.task.completedAt === null || input.task.at < prior.task.completedAt ||
      input.task.at <= (prior.task.at ?? -1)) return false
  if (input.identityDisputed || prior.identityDisputed) return false
  const stop = before?.circuitStop
  if (!stop && prior.member.history?.next === input.member) return true
  const spec = specText(input.row)
  if (!/(?:^|[\s`])kind\s*=\s*rescue(?=[\s`,]|$)/im.test(spec)) return false
  const newest = reviews.filter((item) => item.parent === prior && item.review.status === 'fail')
    .sort((a, b) => (b.review.round ?? -1) - (a.review.round ?? -1) || (b.review.at ?? -1) - (a.review.at ?? -1))[0]
  if (!newest) return false
  const report = reportBasename(newest.spec.id, newest.spec.head)
  if (!spec.includes(report) || spec !== input.row.spec) return false
  const { run, task, dispatch, workspace } = prior.member
  const references = spec.matchAll(/(?:接手\s+|承接\s+|(?=task_[\w-]+\s*\(ctx_))(task_[\w-]+)(?:\s*\((ctx_[\w-]+)\))?/g)
  for (const [, namedTask, namedDispatch] of references) {
    if (namedTask !== task || (namedDispatch && namedDispatch !== dispatch)) return false
  }
  const target = rescueTarget(spec, report)
  if (stop && input.task.parentId && input.task.parentId !== prior.task.id) return false
  const linkedReviews = reviews.filter((item) => item.parent === input && item.review.attemptId === after?.dispatchId &&
    item.spec.prior === report)
  if (!stop && linkedReviews.length) return true
  const reviewed = linkedReviews.some((item) => item.marker)
  if (!target && !reviewed) return false
  if (input.ambiguousAssignment || prior.ambiguousAssignment || !input.root || !prior.root ||
      !input.run.tasksKnown || !after || !before || before.report.state !== 'delivered' || before.report.outcome !== 'failed' ||
      !prior.member.settled || taskOutcome(prior.task) !== 'failed' || newest.review.attemptId !== before.dispatchId ||
      after.startedAt == null || after.startedAt < prior.task.completedAt || before.report.at > after.startedAt ||
      detailFor(input.member, input.workerEvidence)?.followUpOf !== undefined || (stop && stop.reviewId !== newest.review.id)) return false
  const startedAt = after.startedAt
  const pending = linkedReviews.filter(({ input: child, review }) => !child.ambiguousAssignment &&
    review.status === 'pending' && !review.postId && sameVersion(review.head, input.currentHead) &&
    review.at !== null && review.at >= startedAt && taskOutcome(child.task) === 'active' && child.task.completedAt === null)
  const waiting = stop && input.member.state === 'waiting' && !input.member.offline && pending.length === 1
  const running = !input.member.settled && (isExecuting(input.member) || waiting) && !after.ended && after.report.state === 'pending' &&
    /^(dispatched|running|working|in_progress|started)$/i.test(input.task.state)
  const reported = after.ended && input.member.settled && after.report.state === 'delivered' &&
    after.report.outcome === after.outcome && taskOutcome(input.task) === (after.outcome === 'failed' ? 'failed' : 'passed')
  if (!running && !reported) return false
  const identities = input.rescueHistory?.filter((row) => row.task === task || row.dispatch === dispatch) ?? []
  const sameTree = workspace === input.member.workspace
  if (identities.length && (!sameTree || identities.length !== 1 || identities[0].run !== run ||
      identities[0].task !== task || identities[0].dispatch !== dispatch)) return false
  if (reviewed && reported) return true
  if (!target || target.task !== task || target.dispatch !== dispatch || !input.rescueHistory) return false
  return sameTree ? identities.length === 1 : !!stop && !!prior.task.detail?.sliceKey && prior.root !== input.root
}

type DeliveryPrClaim = { number: number; dispatchId: string; reportAt: number }
type PrOwners = {
  reports: { record: DeliveryRecord; claim: DeliveryPrClaim }[]
  links: DeliveryRecord[]
  disputed: boolean
}

function deliveryDeclaration(input: DeliveryInput, attempt: DeliveryAttempt | undefined, repository: string) {
  if (attempt?.report.state !== 'delivered' || attempt.report.outcome !== 'succeeded' ||
      attempt.outcome === 'failed' || taskOutcome(input.task) !== 'passed' || !input.member) return null
  const raw = input.reports.get(input.member.dispatch)?.body
  return typeof raw === 'string' ? reportedPr(raw, repository, attempt.version?.reported != null) : null
}

function attributePrs(records: DeliveryRecord[], byTask: ReadonlyMap<string, DeliveryInput>, repository: string | null,
  claims?: Map<string, DeliveryPrClaim>) {
  claims?.clear()
  if (!repository) return
  const byNumber = new Map<number, PrOwners>()
  const owners = (number: number) => {
    const entry: PrOwners = byNumber.get(number) ?? { reports: [], links: [], disputed: false }
    byNumber.set(number, entry)
    return entry
  }
  for (const record of records) {
    const input = byTask.get(record.taskId)!
    const attempt = record.attempts.find(({ dispatchId }) => dispatchId === record.currentAttemptId)
    if (record.kind !== 'implementation' || !input.member || !attempt) continue
    if (attempt.report.state !== 'delivered') {
      if (input.linkedPr != null && attempt.outcome !== 'failed') owners(input.linkedPr).links.push(record)
      continue
    }
    const declaration = deliveryDeclaration(input, attempt, repository)
    if (!declaration) continue
    if (declaration.kind === 'delivered') {
      const claim = { number: declaration.number, dispatchId: attempt.dispatchId, reportAt: attempt.report.at }
      owners(claim.number).reports.push({ record, claim })
    } else if (declaration.kind === 'conflict') {
      for (const number of declaration.disputed) owners(number).disputed = true
      record.gaps.push('本次交付的 PR 归属存在冲突')
    } else if (declaration.kind === 'unknown') {
      record.gaps.push('本次交付的 PR 归属待核实')
    }
  }
  for (const [number, { reports, links, disputed }] of byNumber) {
    for (const { record, claim } of reports) {
      if (disputed || reports.length !== 1) {
        record.gaps.push('本次交付的 PR 归属存在冲突')
        continue
      }
      record.pr = number
      record.gaps.push('目标分支接收记录待核实')
      claims?.set(record.taskId, claim)
    }
    for (const record of links) {
      if (!disputed && !reports.length && links.length === 1) record.pr = number
      else record.gaps.push('本次交付的 PR 归属待核实')
    }
  }
}

function followUpPredecessors(roots: readonly DeliveryInput[], attempts: ReadonlyMap<DeliveryInput, DeliveryAttempt[]>,
  reviews: readonly OwnedReview[], repository: string | null) {
  const byDispatch = new Map(roots.flatMap((input) => input.member ? [[input.member.dispatch, input] as const] : []))
  const pointers = new Map<DeliveryInput, DeliveryInput>()
  const references = new Map<DeliveryInput, number>()
  const gaps = new Set<DeliveryInput>()
  for (const input of roots) {
    const dispatch = input.member ? detailFor(input.member, input.workerEvidence)?.followUpOf : undefined
    if (dispatch === undefined) continue
    gaps.add(input)
    const prior = dispatch && byDispatch.get(dispatch)
    if (!prior || input.run !== prior.run) continue
    pointers.set(input, prior)
    references.set(prior, (references.get(prior) ?? 0) + 1)
  }
  const proof = (input: DeliveryInput) => {
    if (!repository || !input.member || input.explore || input.identityDisputed || !input.root) return null
    const attempt = attempts.get(input)?.find(({ member }) => member === input.task.detail?.attemptMember)
    const version = attempt?.version?.reported
    if (!version || !attempt || !reviews.some(({ parent, review }) => parent === input &&
        review.attemptId === attempt.dispatchId && review.head === version)) return null
    const pr = deliveryDeclaration(input, attempt, repository)
    return pr?.kind === 'delivered' ? pr.number : null
  }
  const previous = new Map<DeliveryInput, DeliveryInput>()
  for (const [input, prior] of pointers) {
    const visited = new Set([input])
    let ancestor: DeliveryInput | undefined = prior
    while (ancestor && !visited.has(ancestor) && references.get(ancestor) === 1) {
      visited.add(ancestor)
      ancestor = pointers.get(ancestor)
    }
    if (ancestor || !input.member || !prior.member || input.task.dependsOn.includes(prior.task.id) ||
        input.root !== prior.root || input.member.workspace !== prior.member.workspace ||
        input.member.transferred || input.member.history?.prior.length ||
        input.task.at === null || prior.task.completedAt === null || input.task.at < prior.task.completedAt ||
        input.task.at <= (prior.task.at ?? -1)) continue
    const number = proof(input)
    if (number !== null && number === proof(prior)) {
      previous.set(input, prior)
      gaps.delete(input)
    }
  }
  return { previous, gaps }
}

type GitReception = {
  head: string
  parents: string[]
  at: number
  subject: string
}
type TargetHistory = { target: string; rows: readonly GitReception[] }
type ReceptionProof = {
  taskId: string
  dispatchId: string
  target: string
  before: string
  after: string
  sourceHead: string
  sourceBase: string
  at: number
} & (
  | { method: 'merge'; pr: number }
  | { method: 'squash'; pr: number; original: TargetHistory }
  | { method: 'rebase'; pr: number; original: TargetHistory; commits: readonly { from: string; to: string }[] }
  | { method: 'fast-forward'; pr: null }
)

export function parseTargetHistory(target: string, text: string): TargetHistory | null {
  if (!gitRef(target)) return null
  const lines = text.trimEnd().split('\n').filter(Boolean)
  const rows = lines.flatMap((line) => {
    const [head, parents, epoch, ...subject] = line.split('\t')
    const ancestry = parents?.split(' ').filter(Boolean)
    const at = timestamp(Number(epoch) * 1000)
    return gitHash(head) && ancestry?.every(gitHash) && at !== null
      ? [{ head, parents: ancestry, at, subject: subject.join('\t') }] : []
  })
  if (!rows.length || rows.length !== lines.length || rows.slice(1).some(({ head }, i) => rows[i]!.parents[0] !== head)) return null
  return { target, rows }
}

export function readDeliveryHistory(home: string, root: string, branch: string, signal: AbortSignal) {
  const target = `refs/remotes/origin/${branch}`
  if (!gitRef(target)) return Promise.resolve(null)
  return new Promise<TargetHistory | null>((resolve) => {
    execFile(SANDBOX, ['-p', `${PROFILE} (deny file-write*) (allow file-write* (literal "/dev/null"))`,
      '/usr/bin/git', '--no-replace-objects',
      'log', '--first-parent', '--max-count=256', '--format=%H%x09%P%x09%ct%x09%s', target, '--'],
    { cwd: root, env: kitEnvironment(home), signal, shell: false, timeout: 1800, maxBuffer: 256 * 1024, encoding: 'utf8' },
    (error, stdout) => resolve(error ? null : parseTargetHistory(target, stdout)))
  })
}

function receivedRange(history: TargetHistory, before: string, after: string): string[] | null {
  const start = history.rows.findIndex(({ head }) => head === after)
  if (start < 0 || before === after) return null
  for (let i = start; i < history.rows.length; i++) {
    if (history.rows[i]!.parents[0] === before) return history.rows.slice(start, i + 1).map(({ head }) => head).reverse()
    if (history.rows[i]!.parents[0] !== history.rows[i + 1]?.head) return null
  }
  return null
}

export function resolveDeliveryReception(record: DeliveryRecord, proof: ReceptionProof, history: TargetHistory): DeliveryAcceptance | null {
  const { method, taskId, dispatchId, target, before, after, sourceHead, sourceBase, pr, at } = proof
  const attempt = record.attempts.find((item) => item.taskId === record.taskId && item.dispatchId === dispatchId)
  if (record.kind !== 'implementation' || taskId !== record.taskId || target !== history.target ||
      record.pr !== pr || record.currentAttemptId !== dispatchId || !attempt ||
      !sameVersion(record.reportedHead, sourceHead) ||
      attempt.report.state !== 'delivered' || attempt.report.outcome !== 'succeeded' || timestamp(at) === null ||
      at + 1000 < attempt.report.at || ![before, after, sourceHead, sourceBase].every(gitHash)) return null
  const reception = history.rows.find(({ head }) => head === after)
  const received = receivedRange(history, before, after)
  if (!reception || !received || at + 1000 < reception.at) return null
  if (method === 'merge' && (received.length !== 1 || reception.parents.length !== 2 || reception.parents[1] !== sourceHead)) return null
  if (method === 'fast-forward' && (sourceBase !== before || sourceHead !== after)) return null
  if (method === 'squash' || method === 'rebase') {
    const original = receivedRange(proof.original, sourceBase, sourceHead)
    if (!original || !received.every((head) => history.rows.find((row) => row.head === head)?.parents.length === 1)) return null
    if (method === 'squash' && received.length !== 1) return null
    if (method === 'rebase' && (proof.commits.length !== original.length || proof.commits.length !== received.length ||
      proof.commits.some(({ from, to }, i) => from !== original[i] || to !== received[i]))) return null
  }
  return { method, pr, target, sourceHead, acceptedHead: method === 'merge' ? sourceHead : after, targetHead: after, at,
    ...(method === 'squash' || method === 'rebase' ? { sourceBase, targetBase: before } : {}),
    ...(method === 'rebase' ? { rewritten: [...proof.commits] } : {}) }
}

export function applyDeliveryReceptions(records: DeliveryRecord[], claims: ReadonlyMap<string, DeliveryPrClaim>, history: TargetHistory | null) {
  if (!history) return
  const byPr = new Map<number, GitReception[]>()
  for (const row of history.rows) {
    const match = /^Merge pull request #(\d+) from [\w.-]+\/[^\s]+$/.exec(row.subject)
    if (!match || row.parents.length !== 2) continue
    const number = Number(match[1])
    const merges = byPr.get(number) ?? []
    merges.push(row)
    byPr.set(number, merges)
  }
  for (const record of records) {
    const claim = claims.get(record.taskId)
    if (!claim || !record.reportedHead) continue
    const merges = byPr.get(claim.number)
    if (merges?.length !== 1) continue
    const [merge] = merges
    const [base, sourceHead] = merge.parents
    if (!sourceHead || sourceHead === base || merge.at < claim.reportAt - 1000) continue
    if (!base) continue
    record.acceptance = resolveDeliveryReception(record, {
      method: 'merge', taskId: record.taskId, dispatchId: claim.dispatchId, pr: claim.number,
      target: history.target, sourceHead, sourceBase: base, before: base, after: merge.head, at: merge.at
    }, history)
    if (!record.acceptance) continue
    record.gaps = record.gaps.filter((gap) => gap !== '目标分支接收记录待核实')
    if (record.currentHead && sameVersion(record.currentHead, sourceHead)) {
      Object.assign(record, atDeliveryHead(record, sourceHead))
    }
  }
}

export function deriveDeliveryRecords(inputs: readonly DeliveryInput[], sources: DeliverySources | undefined, metrics: Metrics,
  repository: string | null, key: Key) {
  const byTask = new Map(inputs.map((input) => [input.task.id, input]))
  const metricIndex = reviewMetrics(metrics)
  const reviewIds = new Map<string, number>()
  const possible = inputs.flatMap((input) => {
    const spec = reviewSpec(input.row)
    if (!spec) return []
    reviewIds.set(spec.id, (reviewIds.get(spec.id) ?? 0) + 1)
    return [{ input, spec }]
  })
  const specs = new Map(possible.map(({ input, spec }) => [input, spec]))
  const reviews = possible.flatMap(({ input, spec }) => {
    const parent = input.task.parentId ? byTask.get(input.task.parentId) : undefined
    if (!parent || parent === input || reviewHeader.test(specText(parent.row)) || reviewIds.get(spec.id) !== 1) return []
    const bound = bindReview(input, parent, spec, sources, metricIndex, key)
    return bound ? [bound] : []
  })
  const ownedReviews = new Set(reviews.map(({ input }) => input))
  const roots = inputs.filter((input) => !ownedReviews.has(input))
  const reviewsByParent = new Map<DeliveryInput, DeliveryReview[]>()
  for (const { parent, review } of reviews) {
    const rounds = reviewsByParent.get(parent) ?? []
    rounds.push(review)
    reviewsByParent.set(parent, rounds)
  }
  const attemptsByInput = new Map(roots.map((input) => [input,
    input.members.map((member) => execution(input, member, reviewsByParent.get(input) ?? [], key))]))
  const selectedAttempt = (input: DeliveryInput) => attemptsByInput.get(input)?.find(({ dispatchId }) => dispatchId === input.task.detail?.attempt?.dispatchId)
  for (const input of roots) {
    const attempt = selectedAttempt(input)
    if (attempt) stoppingReview(input, attempt, reviews, metrics)
  }
  const followUps = followUpPredecessors(roots, attemptsByInput, reviews, repository)
  const transfers = new Map(roots.flatMap((input) => input.member?.history?.next ? [[input.member.history.next, input] as const] : []))
  const failedParents = [...new Set(reviews.filter(({ review }) => review.status === 'fail').map(({ parent }) => parent))]
  const priorByTask = new Map<DeliveryInput, DeliveryInput>()
  for (const input of roots) {
    if (input.explore || (!input.member || !input.members.length)) continue
    const transferred = transfers.get(input.member)
    const followed = followUps.previous.get(input)
    const resumed = [...new Set([...failedParents, ...(transferred ? [transferred] : [])])]
      .filter((prior) => prior !== input && resumption(input, prior, reviews, selectedAttempt(prior), selectedAttempt(input)))
    const candidates = [...new Set([...resumed, ...(followed ? [followed] : [])])]
    if (candidates.length === 1) priorByTask.set(input, candidates[0]!)
  }
  const successorCounts = new Map<DeliveryInput, number>()
  for (const prior of priorByTask.values()) successorCounts.set(prior, (successorCounts.get(prior) ?? 0) + 1)
  const previous = new Map([...priorByTask].filter(([, prior]) => successorCounts.get(prior) === 1))
  for (const [next, prior] of previous) {
    const stop = selectedAttempt(prior)?.circuitStop
    if (stop) stop.resumedBy = selectedAttempt(next)?.dispatchId
  }
  const predecessors = new Set(previous.values())
  const records = roots.filter((input) => !predecessors.has(input)).map((input): DeliveryRecord => {
    const chain = [input]
    for (let prior = previous.get(input); prior && chain.length < roots.length; prior = previous.get(prior)) {
      chain.unshift(prior)
    }
    const currentAttemptId = input.member ? key(`dispatch:${input.run.id}:${input.member.dispatch}`) : null
    const rounds = [...chain].reverse().flatMap((part) => (reviewsByParent.get(part) ?? [])
      .sort((a, b) => (b.round ?? -1) - (a.round ?? -1) || (b.at ?? -1) - (a.at ?? -1) || a.id.localeCompare(b.id)))
    const attempts = chain.flatMap((part) => {
      const prior = previous.get(part)
      const followUpOf = prior && prior === followUps.previous.get(part) ? prior.task.detail?.attempt?.dispatchId : null
      return (attemptsByInput.get(part) ?? []).map((attempt) => followUpOf && attempt.member === part.task.detail?.attemptMember
        ? { ...attempt, followUpOf } : attempt)
    })
    const attempt = attempts.find(({ dispatchId }) => dispatchId === currentAttemptId)
    const reportedHead = attempt?.version?.reported ?? null
    const current = input.task.detail?.sliceKey ? input.currentHead : reportedHead
    const orphan = !input.explore && (input.identityDisputed || taskRole(taskTitle(input.row)) === 'reviewer' ||
      reviewHeader.test(specText(input.row)))
    const orphanSpec = orphan ? specs.get(input) : undefined
    const gaps = [
      ...(input.identityDisputed ? ['任务或派工记录互相冲突'] : orphan ? [input.task.parentId && !byTask.has(input.task.parentId)
        ? '父任务未读取或归属冲突' : '审查派工、父任务或送审版本待核实'] : []),
      ...(rounds.some((review) => review.status === 'unconfirmed') ? ['部分审查报告待核实'] : []),
      ...(input.rescueHistory && !previous.has(input) ? ['救援派工与原任务的交接待核实'] : []),
      ...(chain.some((part) => followUps.gaps.has(part)) ? ['续派与前次交付的归属待核实'] : []),
      ...(!input.member && input.members.length > 1 ? ['缺少可确认的当前实施派工'] : [])
    ]
    return atDeliveryHead({
      id: chain[0]!.task.id, taskId: input.task.id, runId: key(input.run.id),
      kind: input.explore ? 'explore' : orphan ? 'unresolved' : 'implementation',
      attempts,
      currentAttemptId,
      ...(orphanSpec && { unresolvedReview: { id: orphanSpec.id, head: orphanSpec.head, round: orphanSpec.round } }),
      reviews: rounds, currentHead: current, reportedHead, pr: null, prScoped: true, acceptance: null, gaps
    }, current)
  })
  attributePrs(records, byTask, repository, sources?.prClaims)
  for (const record of records) {
    if (record.pr === null && !byTask.get(record.taskId)?.currentHead && record.reviews.some(({ status }) => status === 'pass')) {
      record.gaps.push('本地验收或目标分支接收记录待核实')
    }
  }
  return records
}
