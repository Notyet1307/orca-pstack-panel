import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { auditFiles, canonicalDirectory, gitHash, gitRef, isCheckName, json, normalizeIssueRef,
  readDispatchContext, readFile, readVerifyRuns, WATCH_PR_RECEIPT } from './local.ts'
import { authorizationBlock } from './kit.ts'
import type { ReadApplicability } from './kit.ts'
import { asRecord, CIRCUIT_LIMIT, recordList, timestamp } from './protocol.ts'
import type { Assessment, BoardPost, Decision, EvidenceSummary, Health, ReportRef, ReviewAttribution, ReviewRound, Snapshot, TimelineEvent, Tier, VerifyCheck, IndependentExecution, IndependentResult } from './protocol.ts'
import { publicLabel, redact, redactText } from './redaction.ts'

export function parseTier(value: unknown): Tier | null {
  return value === 'L1' || value === 'L2' || value === 'L3' ? value : null
}

export { publicLabel as safeLabel } from './redaction.ts'

export function healthStatus(value: Record<string, unknown>, now: number): Health {
  const at = timestamp(value.checked_at)
  if (at === null || at > now || !['PASS', 'FAIL'].includes(String(value.status))) return 'unknown'
  if (now - at > 24 * 60 * 60 * 1000) return 'stale'
  if (value.status === 'FAIL' || value.orca_ready_ok === false) return 'fail'
  return value.orca_ready_ok === true ? 'pass' : 'unknown'
}

export type Metrics = {
  rows: Record<string, unknown>[]
  state: Snapshot['metrics']
  reason: Snapshot['metricsReason']
  intactFrom: number
}

export function parseMetrics(file: { text: string; partial: boolean } | null): Metrics {
  if (!file) return { rows: [], state: 'unknown', reason: null, intactFrom: 0 }
  const lines = file.text.split('\n')
  if (file.partial) lines.shift()
  const rows: Metrics['rows'] = []
  let reason: Metrics['reason'] = file.partial ? 'size-limit' : null
  let intactFrom = 0
  for (const line of lines) {
    if (!line.trim()) continue
    const row = json(line)
    if (typeof row.repo === 'string' && row.repo.trim() && timestamp(row.verified_at) !== null) rows.push(row)
    else {
      reason = 'malformed'
      intactFrom = rows.length
    }
  }
  return { rows, state: reason ? 'partial' : 'available', reason, intactFrom }
}

export async function scopeMetrics(metrics: Metrics, root: string, issue: string | undefined): Promise<Metrics> {
  if (issue === undefined) return { rows: [], state: 'unknown', reason: null, intactFrom: 0 }
  const pathFor = (row: Metrics['rows'][number]) => String(row.repo).trim()
  const matchesIssue = (row: Metrics['rows'][number]) => !issue || normalizeIssueRef(row.issue_ref) === issue
  const paths = new Set(metrics.rows.filter(matchesIssue).map(pathFor).filter(isAbsolute))
  const matching = new Set(await Promise.all([...paths].map(async (path) =>
    path === root || (await canonicalDirectory(path) ?? resolve(path)) === root ? path : null)))
  const matches = (row: Metrics['rows'][number]) => matchesIssue(row) && matching.has(pathFor(row))
  return { ...metrics, rows: metrics.rows.filter(matches).map((row) => row.repo === root ? row : { ...row, repo: root }),
    intactFrom: metrics.rows.slice(0, metrics.intactFrom).filter(matches).length }
}

type ReviewRule = { subject: string; effect: 'start' | 'fail' | 'void' | 'pass' | 'reset'; reasonCode?: string }
const missingIndependent = 'MISSING_EXPLICIT_INDEPENDENT_VERIFICATION'
const reviewRules = new Map<string, ReviewRule>([
  ['STARTED/PENDING', { subject: '终审发起', effect: 'start' }],
  ['REJECTED/FAIL', { subject: '终审未通过', effect: 'fail', reasonCode: 'FAIL' }],
  ['REJECTED/MISSING_REPORT', { subject: '终审对账缺失报告', effect: 'fail', reasonCode: 'MISSING_REPORT' }],
  ['INCOMPLETE/MISSING_REPORT', { subject: '终审未提交报告', effect: 'void', reasonCode: 'MISSING_REPORT' }],
  ['FORMAT_ERROR/MISSING_VERDICT', { subject: '终审报告缺少结论', effect: 'void', reasonCode: 'MISSING_VERDICT' }],
  ['FORMAT_ERROR/MISSING_L3_AUDIT_LINES', { subject: '终审报告缺少 L3 审计行', effect: 'void', reasonCode: 'MISSING_L3_AUDIT_LINES' }],
  [`FORMAT_ERROR/${missingIndependent}`, { subject: '终审报告缺少显式独立验证声明', effect: 'void', reasonCode: missingIndependent }],
  ['TAMPERED', { subject: '终审期间工作树被改动', effect: 'void', reasonCode: 'TAMPERED' }],
  ['HEAD_MISMATCH', { subject: '终审期间 HEAD 变化', effect: 'void', reasonCode: 'HEAD_MISMATCH' }],
  ['SAME_FAMILY', { subject: '终审双方属于同一家族', effect: 'void', reasonCode: 'SAME_FAMILY' }],
  ['UNVERIFIED_PASS', { subject: '终审报告通过待核验', effect: 'void', reasonCode: 'UNVERIFIED_PASS' }],
  ['VERIFIED/PASS', { subject: '终审核验通过', effect: 'pass' }],
  ['CIRCUIT_UNLOCK', { subject: '已记录解除熔断', effect: 'reset' }],
  ['CIRCUIT_ACK', { subject: '已确认解除熔断', effect: 'reset' }]
])

function reviewCodes(row: Record<string, unknown>) {
  return {
    status: publicLabel(row.status, '').toUpperCase(),
    verdict: row.verdict === missingIndependent ? missingIndependent : publicLabel(row.verdict, '').toUpperCase() || null
  }
}

function isCircuitReset(status: string) {
  return reviewRules.get(status)?.effect === 'reset'
}

function isPassMarker(status: string, verdict: string | null) {
  return status === 'VERIFIED' && verdict === 'PASS'
}

const nonBreakerStatuses = new Set(['CIRCUIT_ACK', 'CIRCUIT_UNLOCK', 'STARTED', 'FORMAT_ERROR',
  'INCOMPLETE', 'VERIFIED', 'UNVERIFIED_PASS', 'TAMPERED'])
const noPremise = /^(?:NONE|N\/A|NULL|FALSE|无|没有|否|无前提冲突|无共享前提\S*|没有共享前提\S*)(?:\s*(?:$|[.:;,—–\-，。：；、(（].*))$/i

function activePremise(value: unknown): boolean {
  const text = typeof value === 'string' ? value.trim() : ''
  return !!text && !/^<[^<>]+>$/.test(text) && !noPremise.test(text)
}

function reviewAttribution(row: Record<string, unknown>): ReviewAttribution | null {
  const newFindingsCount = count(row.new_findings_count)
  const resolved = row.prior_blocking_resolved
  const priorBlockingResolved = typeof resolved === 'boolean' ? resolved : count(resolved)
  const premiseSuspect = activePremise(row.premise_suspect) ? redact(row.premise_suspect, 240) || null : null
  return newFindingsCount !== null || priorBlockingResolved !== null || premiseSuspect
    ? { newFindingsCount, priorBlockingResolved, premiseSuspect } : null
}

function metricFailure(status: string, verdict: string | null): boolean {
  return !nonBreakerStatuses.has(status) && (verdict === 'FAIL' || (status === 'REJECTED' && verdict === 'MISSING_REPORT'))
}

function reviewId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{12}$/.test(value)
}

function failureStreak(rows: Metrics['rows'], resetOnUnlock: boolean, counted?: Metrics['rows']) {
  const seen = new Set<string>()
  let failures = 0
  let premise = false
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]
    const { status, verdict } = reviewCodes(row)
    if (isPassMarker(status, verdict) || (resetOnUnlock && isCircuitReset(status))) break
    if (!metricFailure(status, verdict)) continue
    const id = typeof row.review_id === 'string' ? row.review_id.trim() : ''
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    counted?.push(row)
    if (failures === 0) premise = activePremise(row.premise_suspect)
    failures += 1
  }
  return { failures, circuitOpen: failures >= CIRCUIT_LIMIT || (failures >= 2 && premise) }
}

// Replay only through the stopping review. A later unlock or pass changes the live gate, not this event.
export function historicalCircuit(metrics: Metrics, stop: Metrics['rows'][number], owned: ReadonlySet<Metrics['rows'][number]>) {
  const end = metrics.rows.indexOf(stop)
  if (metrics.state !== 'available' || end < 0) return
  const rows = metrics.rows.slice(0, end + 1).filter((row) => row.repo === stop.repo)
  const counted: Metrics['rows'] = []
  const { failures, circuitOpen } = failureStreak(rows, true, counted)
  if (!circuitOpen || counted[0] !== stop || counted.some((row) => !owned.has(row) ||
      normalizeIssueRef(row.issue_ref) !== normalizeIssueRef(stop.issue_ref))) return
  return { failures, premise: reviewAttribution(stop)?.premiseSuspect ?? null }
}

export function circuitState(metrics: Metrics) {
  return metrics.state === 'available' ? failureStreak(metrics.rows, true) : null
}

export function circuitFailures(metrics: Pick<Metrics, 'rows' | 'state'>, root: string): number | null {
  return metrics.state === 'available' ? failureStreak(metrics.rows.filter((row) => row.repo === root), true).failures : null
}

export function countUnlocks(rows: Metrics['rows']): number {
  let count = 0
  for (const row of rows) {
    const { status, verdict } = reviewCodes(row)
    if (isPassMarker(status, verdict)) count = 0
    else if (isCircuitReset(status)) count += 1
  }
  return count
}

export function reviewEvents(metrics: Metrics, root: string, roundById?: ReadonlyMap<string, number>) {
  const seen = new Set<string>()
  const assigned = new Map<string, number>()
  let failures = 0
  return metrics.rows.flatMap((row, index) => {
    if (row.repo !== root) return []
    const { status, verdict } = reviewCodes(row)
    const rule = reviewRules.get(`${status}/${verdict}`) ?? reviewRules.get(status)
    const at = timestamp(row.verified_at)
    const id = reviewId(row.review_id) ? row.review_id : null
    const countedId = typeof row.review_id === 'string' ? row.review_id.trim() : ''
    const round = metrics.state === 'available' && rule?.effect !== 'reset'
      ? (id ? roundById?.get(id) ?? assigned.get(id) ?? failures + 1 : failures + 1) : null
    if (id && round !== null) assigned.set(id, round)
    if (isPassMarker(status, verdict)) {
      failures = 0
      seen.clear()
    } else if (metricFailure(status, verdict) && (!countedId || !seen.has(countedId))) {
      failures += 1
      if (countedId) seen.add(countedId)
    }
    if (!rule || at === null || (rule.effect === 'pass' && row.tree_unchanged !== true)) return []

    const reason = redactText(row.reason, 384)
    const action = redactText(row.action, 384)
    const unlock: BoardPost['unlock'] = rule.effect === 'reset' ? {
      reason: reason.text || null, action: action.text || null,
      unlockNumber: typeof row.unlock_number === 'number' && Number.isSafeInteger(row.unlock_number) && row.unlock_number > 0
        ? row.unlock_number : null,
      forceHuman: typeof row.force_human === 'boolean' ? row.force_human : null
    } : null
    const details: ReviewRound = {
      round, head: gitHash(row.head) ? row.head.slice(0, 8) : null, status, verdict, reasonCode: rule.reasonCode ?? null, at,
      attribution: reviewAttribution(row),
      ...processViolation(row.review_process_violation, verdict),
      ...(verdict === 'FAIL' && reason.text && { rejectionReason: reason.text })
    }
    return [{
      id, index, at, details, effect: rule.effect, subject: rule.subject, unlock,
      tamperKind: status === 'TAMPERED' ? publicLabel(row.tamper_kind, '') || null : null,
      truncated: unlock !== null && (reason.truncated || action.truncated),
      dispatch: typeof row.dispatch_id === 'string' ? row.dispatch_id : null,
      engine: publicLabel(row.reviewer_agent, '') || null, model: row.model ?? row.reviewer_model
    }]
  })
}

const phaseNames = new Set(['start', 'frame', 'boundary', 'scope', 'design', 'architecture', 'harness', 'implementation',
  'test', 'verify', 'verification', 'review', 'delivery', 'release', 'fix', 'gate1', 'gate2'])
const decisionResults = new Map([
  ['pass', '通过'], ['fail', '失败'], ['open', '待跟进'], ['blocked', '阻塞'],
  ['not_run', '未执行'], ['inconclusive', '未确定'], ['tests green', '测试通过'], ['reverted', '已撤回']
])

function decisionsFrom(text: string, slice: string): Decision[] {
  const [header, ...lines] = text.trimEnd().split(/\r?\n/)
  if (header !== 'ts\tphase\tdecision\twhy\tevidence\tresult') return []
  return lines.flatMap((line) => {
    const columns = line.split('\t')
    const [rawTime, phase, decision, why, , result] = columns
    const at = timestamp(rawTime)
    if (columns.length !== 6 || at === null || !decision.trim()) return []
    return [{
      slice, at, phase: phaseNames.has(phase) ? phase : '记录',
      decision: redact(decision, 80), why: redact(why, 120),
      result: decisionResults.get(result.toLowerCase()) ?? '已记录'
    }]
  })
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function verifyChecks(receipt: Record<string, unknown>): VerifyCheck[] {
  return recordList(receipt.checks).flatMap((check) => {
    const { status, exit_code } = check
    if (status === 'RUNNING' ? exit_code !== null
      : !Number.isSafeInteger(exit_code) || status !== (exit_code === 0 ? 'PASS' : 'FAIL')) return []
    if (status !== 'PASS' && status !== 'FAIL' && status !== 'RUNNING') return []
    const head = check.product_head ?? receipt.product_head
    return [{
      name: redact(check.name, 96) || null, status, exitCode: typeof exit_code === 'number' ? exit_code : null,
      durationMs: count(check.duration_ms), head: gitHash(head) ? head.slice(0, 8) : null,
      ...(status === 'RUNNING' ? { startedAt: timestamp(check.started_at) } : {})
    }]
  })
}

function diagnostic(row: Record<string, unknown>) {
  return row.diagnostic_only === true || row.allow_dirty === true
}

function receiptBinding(
  row: Record<string, unknown>, recordedHead: unknown, tree: unknown, head: string | null,
  state: unknown, ancestor: unknown
): Assessment {
  if (!Object.keys(row).length) return 'unknown'
  if (diagnostic(row) || state === 'diagnostic_dirty' || !gitHash(recordedHead)) return 'invalid'
  if (ancestor === 'base_behind' || state === 'baseline_stale' || state === 'head_mismatch') return 'stale'
  if (state === 'pending_unverified' || (ancestor === 'unverifiable' && gitHash(tree))) return 'pending'
  if (recordedHead === head || state === 'tree_reused') return 'pass'
  return state === undefined && gitHash(tree) ? 'pending' : 'stale'
}

function checkNames(value: unknown, stale = false): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const names: unknown[] = stale ? value.map((item) => asRecord(item).name) : value
  return names.every(isCheckName) ? names : null
}

function verification(
  receipt: Record<string, unknown>, checks: VerifyCheck[], binding: Assessment,
  missing: string[] | null, stale: string[] | null
): Assessment {
  if (binding !== 'pass') return binding
  if (receipt.generator !== 'orca-kit verify' || timestamp(receipt.verified_at) === null || !checks.length ||
      !Array.isArray(receipt.checks) || checks.length !== receipt.checks.length || !missing || !stale) return 'invalid'
  const hasGaps = missing.length > 0 || stale.length > 0
  if (hasGaps && receipt.status !== 'FAIL') return 'invalid'
  if (checks.some((check) => check.status === 'FAIL')) return 'fail'
  if (checks.some((check) => check.status === 'RUNNING')) return 'pending'
  if (hasGaps) return 'fail'
  return receipt.status === 'PASS' ? 'pass' : 'invalid'
}

function* reportLines(text: string) {
  const lines = text.split(/\r\n?|\n/)
  const scriptEnds = lines.flatMap((line, index) => /^\s*<\/script\s*>\s*$/i.test(line) ? [index] : [])
  let scriptEnd = 0
  let fence = ''
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const line = raw.trim()
    const candidate = fence ? line : line.replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    const mark = candidate.match(/^(`{3,}|~{3,})(.*)$/)
    if (fence) {
      if (mark?.[1].startsWith(fence) && !mark[2].trim()) fence = ''
      continue
    }
    if (line.startsWith('>') || /^(?: {4}|\t)/.test(raw)) continue
    if (mark && (mark[1].startsWith('~') || !mark[2].includes('`'))) {
      fence = mark[1]
      continue
    }
    if (/^<script\b[^<>]*>/i.test(line)) {
      if (/<\/script\s*>$/i.test(line)) continue
      while (scriptEnd < scriptEnds.length && scriptEnds[scriptEnd] < index) scriptEnd += 1
      if (scriptEnd < scriptEnds.length) {
        index = scriptEnds[scriptEnd]
        continue
      }
    }
    yield line
  }
}

function plainReportText(text: string): string {
  return text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)|(?<![A-Za-z\d_.\]])!?\[([^[\]]*)\](?:\((?:[^()\n]|\([^()\n]*\))*\)|\[[^[\]]*\])/g,
      (match, code, label) => code ? match : label)
    .replace(/<\/?[a-z][^<>]*>/gi, ' ')
    .trim()
}

function redactReportText(text: unknown, limit: number): string {
  return redact(text, limit).replace(/[`*]+/g, '').trim()
}

function processViolation(value: unknown, verdict: string | null): { processViolation?: string } {
  if (verdict !== 'FAIL' || !activePremise(value)) return {}
  const reason = redactReportText(value, 240)
  return reason ? { processViolation: reason } : {}
}

function reportSummary(text: string) {
  const verdicts: string[] = []
  const legacy: string[] = []
  const fields = new Map<string, string>()
  const blockers: string[] = []
  let blocking = false
  let excludedLevel = 0
  for (const raw of reportLines(text)) {
    const heading = raw.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
    const marker = raw.match(/^\*{0,2}(BLOCKING|NON[- ]BLOCKING|SECONDARY)(?:[^:]*:|\*{1,2})\**\s*$/i)?.[1]
    const section = heading?.[2] ?? marker
    if (section) {
      const level = heading?.[1].length ?? 6
      blocking = false
      if (excludedLevel && level > excludedLevel) continue
      excludedLevel = /^(?:NON[- ]BLOCKING|SECONDARY)\b/i.test(section) ? level : 0
      blocking = /^BLOCKING(?:\s*[:(]|\s+(?:FINDINGS|ISSUES)\b|$)/i.test(section)
      continue
    }
    const clean = raw.trim().replace(/^[-*]\s+/, '').replace(/^[`*]{1,2}|[`*]{1,2}$/g, '')
    const verdict = clean.match(/^CROSS_REVIEW_VERDICT:\s*(PASS|FAIL)\s*$/)?.[1]
    const oldVerdict = clean.match(/^VERDICT:\s*(PASS|FAIL)\s*$/)?.[1]
    const field = clean.match(/^[`*]{0,2}(IMPLICIT_DECISIONS|NOT_COVERED_BY_TESTS|INDEPENDENT_VERIFICATION|REVIEW_PROCESS_VIOLATION)[`*]{0,2}:[`*]{0,2}\s*(\S.*)$/)
    if (verdict) verdicts.push(verdict)
    if (oldVerdict) legacy.push(oldVerdict)
    if (field) fields.set(field[1].toLowerCase(), field[2])
    if (verdict || oldVerdict) blocking = false
    const point = blocking && blockers.length < 3 && !field && !verdict && !oldVerdict
      ? raw.match(/^(?:[-*+]|\d+[.)])\s+(.+)$/)?.[1] : undefined
    if (point) {
      const first = plainReportText(point).match(/^.*?(?:[。！？]|[.!?](?=\s|$)|$)/)?.[0]
      const chars = [...redactReportText(first, 480)]
      if (chars.length) blockers.push(chars.length <= 120 ? chars.join('') : chars.slice(0, 119).join('') + '…')
    }
  }
  const all = verdicts.length ? verdicts : legacy
  const reviewAccessViolation = /^(?:审查员|审查者|审查代理)\s*(?:已|在本轮审查中)?\s*(?:越权读取|违反了?访问限制)|^(?:reviewer|review agent)\s+(?:violated (?:the )?(?:review )?access (?:restriction|boundary)|read (?:a )?restricted (?:file|input) without authori[sz]ation)\b/i
  const violation = processViolation(fields.get('review_process_violation') ??
    blockers.find((line) => reviewAccessViolation.test(line)), all.includes('FAIL') ? 'FAIL' : null)
  return {
    verdict: all.includes('FAIL') ? 'fail' : all.includes('PASS') ? 'pass' : 'invalid',
    structuredVerdict: verdicts.length && verdicts.every((value) => value === verdicts[0])
      ? verdicts[0] === 'PASS' ? 'pass' : 'fail' : null,
    fields, blockers, ...violation
  } as const
}

export function archivedReviewVerdict(text: string) {
  return reportSummary(text).structuredVerdict
}

function boundPre(root: string, name: string, pre: Record<string, unknown>) {
  const at = timestamp(pre.created_at)
  const tier = parseTier(pre.tier)
  if (at === null || !tier || pre.repo !== root || !gitHash(pre.head) || !reviewId(pre.review_id) ||
      typeof pre.author_agent !== 'string' || typeof pre.reviewer_agent !== 'string' ||
      pre.author_agent === pre.reviewer_agent) return null
  const short = pre.head.slice(0, 12)
  const id = pre.review_id
  const relativePath = '.audit/cross-review-report-' + short + '-' + id + '.md'
  const path = join(root, relativePath)
  if (name !== 'cross-review-pre-' + short + '-' + id + '.json' || pre.report_path !== path) return null
  return { id, short, head: pre.head, at, tier, path, relativePath, pre }
}

export async function boundReportPath(root: string, ref: ReportRef): Promise<string | null> {
  const anchor = ref.anchorHead ?? ref.head
  if (!gitHash(ref.head) || !gitHash(anchor) || !reviewId(ref.reviewId)) return null
  const name = 'cross-review-pre-' + anchor.slice(0, 12) + '-' + ref.reviewId + '.json'
  const pre = boundPre(root, name, json((await readFile(root, join(root, '.audit', name)))?.text))
  if (pre?.head !== anchor || !await readFile(root, pre.path)) return null
  return pre.relativePath
}

function auditExcerpts(value: unknown) {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/) : []
  const excerpts = items.slice(0, 5).flatMap((item) => {
    const text = typeof item === 'string' ? redactReportText(plainReportText(item), 320) : ''
    return text ? [text] : []
  })
  return excerpts.length ? excerpts : null
}

function independentVerification(value: unknown): EvidenceSummary['independentVerification'] {
  if (typeof value !== 'string' || !value.trim()) return null
  const prefix = value.trim().match(/^(EXECUTED|ENV_BLOCKED)(?=$|[\s:：(/—-])/)?.[1]
  const kind = prefix === 'EXECUTED' ? 'executed' : prefix === 'ENV_BLOCKED' ? 'env-blocked' : 'unknown'
  const summary = redactReportText(plainReportText(prefix ? value.trim().slice(prefix.length).replace(/^\s*[:：—-]\s*/, '') : value), 400)
  return { kind, summary }
}

function reviewExcerpts(receipt: Record<string, unknown>, metric: Record<string, unknown>, report: ReturnType<typeof reportSummary>) {
  const field = <T>(name: string, read: (value: unknown) => T | null) =>
    read(metric[name]) ?? read(receipt[name]) ?? read(report.fields.get(name))
  const measure = (source: Record<string, unknown>) => {
    const added = count(source.prod_added)
    const files = count(source.prod_files)
    return added === null || files === null ? null : { added, files }
  }
  const legacy = field('independent_verification', independentVerification)
  let independent = legacy
  if (Object.hasOwn(receipt, 'independent_execution') || Object.hasOwn(receipt, 'independent_result')) {
    const execution = receipt.independent_execution as IndependentExecution
    const result = receipt.independent_result as IndependentResult
    independent = {
      kind: execution === 'EXECUTED' ? 'executed' : execution === 'ENV_BLOCKED' ? 'env-blocked' : 'unknown',
      summary: legacy?.summary ?? '',
      execution: ['EXECUTED', 'ENV_BLOCKED', 'STATIC_ONLY', 'UNREPORTED'].includes(execution) ? execution : 'UNREPORTED',
      result: ['PASS', 'FAIL', 'INCONCLUSIVE', 'NOT_RUN'].includes(result) ? result : 'NOT_RUN'
    }
  }
  return {
    implicitDecisions: receipt.tier === 'L3' ? field('implicit_decisions', auditExcerpts) ?? [] : [],
    notCovered: receipt.tier === 'L3' ? field('not_covered_by_tests', auditExcerpts) ?? [] : [],
    independentVerification: independent,
    diffScope: measure(metric) ?? measure(receipt) ?? measure(asRecord(receipt.diff_scope))
  }
}

function upstreamCheckNames(kind: string, value: string): string[] {
  if (kind === 'STALE_CHECKS' && value.startsWith('[{') && value.endsWith('}]')) {
    return [...value.matchAll(/[{,]\s*['"]name['"]:\s*(['"])([^'"]+)\1\s*(?=[,}])/g)]
      .map((match) => match[2]).filter(isCheckName)
  }
  const quoted = value.startsWith('[') && value.endsWith(']')
  return (quoted ? value.slice(1, -1) : value).split(',').map((name) => {
    const token = name.trim()
    return quoted ? token.match(/^(['"])([^'"]+)\1$/)?.[2] : token
  }).filter(isCheckName)
}

function verificationGaps(missing: string[] | null, stale: string[] | null, runs: unknown, upstream: unknown) {
  const missingNames = new Set(missing)
  const staleNames = new Set(stale)
  const other: string[] = []
  for (const gap of Array.isArray(upstream) ? upstream : []) {
    if (typeof gap !== 'string' ||
        /^(REMOTE_BASE_UNVERIFIED:|BASE_BEHIND:|Missing required (?:cross-review|verification) receipt)/.test(gap)) continue
    const match = gap.match(/^(MISSING_CHECKS|STALE_CHECKS)=(.*)$/)
    const names = match ? upstreamCheckNames(match[1], match[2]) : []
    if (match && names.length) {
      const target = match[1] === 'MISSING_CHECKS' ? missingNames : staleNames
      for (const name of names) target.add(name)
    } else other.push(gap)
  }
  const checks: string[] = []
  for (const name of staleNames) missingNames.delete(name)
  for (const { name, status } of recordList(runs)) {
    if (isCheckName(name) && (status === 'FAIL' || status === 'RUNNING')) missingNames.delete(name)
  }
  for (const [label, names] of [['缺失检查', missingNames], ['过期检查', staleNames]] as const) {
    if (names.size) checks.push(`${label} · ${[...new Set([...names].map((name) => redact(name, 128)))].join('、')}`)
  }
  return { checks, other }
}

function deliveryGaps(
  checkGaps: ReturnType<typeof verificationGaps>, receipt: Record<string, unknown>,
  independent: EvidenceSummary['independentVerification'], receiptsPassed: boolean, reviewErrors: unknown
) {
  const gaps = [...checkGaps.checks]
  if (receipt.explore === true) gaps.push('探索轮次无法交付')
  const { execution, result = 'NOT_RUN' } = independent ?? {}
  const missingIndependentPass = execution && (execution !== 'EXECUTED' || result !== 'PASS')
  if (missingIndependentPass) gaps.push(`独立验证 ${execution} / ${result}`)
  const hasCheckGaps = checkGaps.checks.length > 0
  const reviewGaps = new Set(Array.isArray(reviewErrors) ? reviewErrors : [])
  const other = checkGaps.other.filter((gap) => {
    if (hasCheckGaps && (gap === "Verification receipt status must be PASS (got 'FAIL')" ||
        /^Verification (?:check\[\d+\] must have a command,|receipt checks must be a nonempty list$)/.test(gap))) return false
    if (receiptsPassed) return true
    return hasCheckGaps && !reviewGaps.has(gap) &&
      !/^(?:(?:Stale |Cannot read |L3 )?Cross-review (?:receipt|pairing)|Pending (?:newer )?unverified cross-review round|Verification and cross-review receipts)\b/i.test(gap)
  })
  for (const gap of other.slice(0, 8)) {
    if (gap.startsWith('EXPLORE_MODE_NOT_DELIVERABLE:')) gaps.push('探索轮次无法交付')
    else if (/^L[23] delivery requires independent execution/.test(gap)) {
      if (!missingIndependentPass) gaps.push('交付需有独立验证实跑通过的回执')
    } else gaps.push(redact(gap, 240))
  }
  return [...new Set(gaps.filter(Boolean))]
}

function reviewReceipt(
  receipt: Record<string, unknown>, pre: Record<string, unknown>, verifyDigest: string | null,
  report: ReturnType<typeof reportSummary> | null, binding: Assessment
): Assessment {
  if (binding !== 'pass') return binding
  if (diagnostic(pre) || !reviewId(receipt.review_id) || receipt.review_id !== pre.review_id || !report ||
      receipt.report_path !== pre.report_path || receipt.verdict !== 'PASS' ||
      receipt.tree_unchanged !== true || (timestamp(receipt.verified_at) ?? -1) < (timestamp(pre.created_at) ?? 0) ||
      receipt.author_agent !== pre.author_agent || receipt.reviewer_agent !== pre.reviewer_agent ||
      receipt.author_agent === receipt.reviewer_agent || receipt.tier !== pre.tier ||
      !/^[a-f\d]{64}$/.test(String(receipt.tree_sha256)) || receipt.tree_sha256 !== pre.tree_sha256 ||
      (receipt.git_tree !== undefined && (!gitHash(receipt.git_tree) || receipt.git_tree !== pre.git_tree)) ||
      receipt.verify_receipt_sha256 !== pre.verify_receipt_sha256 ||
      (receipt.verify_receipt_sha256 != null && receipt.verify_receipt_sha256 !== verifyDigest) ||
      report.verdict !== 'pass' ||
      (receipt.tier === 'L3' && (!report.fields.has('implicit_decisions') || !report.fields.has('not_covered_by_tests')))) return 'invalid'
  return 'pass'
}

function preDispatchId(pre: Record<string, unknown>): string | null {
  const dispatch = asRecord(pre.dispatch)
  const result = asRecord(dispatch.result)
  const id = result.dispatch_id ?? result.dispatchId ?? dispatch.dispatchId
  return typeof id === 'string' && id ? id : null
}

function fileDigest(file: Awaited<ReturnType<typeof readFile>>) {
  return file && createHash('sha256').update(file.bytes).digest('hex')
}

async function activePresent(audit: string, path: string) {
  return await canonicalDirectory(audit) === audit && await lstat(path).then(() => true, () => false)
}

async function readWatchPrReceipt(root: string, audit: string) {
  const path = join(audit, WATCH_PR_RECEIPT)
  const file = await readFile(root, path, 32 * 1024)
  if (!file) {
    const isMissing = (error: unknown) => asRecord(error).code === 'ENOENT'
    const missing = await lstat(audit).then(
      (directory) => directory.isDirectory() && lstat(path).then(() => false, isMissing), isMissing
    )
    return { watchPrReceipt: null, watchPrReceiptKnown: missing }
  }
  try {
    const parsed: unknown = JSON.parse(file.text)
    const receipt = asRecord(parsed)
    if (receipt !== parsed) return { watchPrReceipt: null, watchPrReceiptKnown: false }
    const worktree = receipt.worktree
    const bound = worktree == null || (typeof worktree === 'string' && (worktree === root || await canonicalDirectory(worktree) === root))
    return { watchPrReceipt: bound ? receipt : {}, watchPrReceiptKnown: true }
  } catch {
    return { watchPrReceipt: null, watchPrReceiptKnown: false }
  }
}

const baselineKeys = ['product_tree', 'base_commit', 'base_tree'] as const

function sameVerifyBaseline(run: Record<string, unknown>, app: Record<string, unknown>, baseRef?: string) {
  const target = run.target_branch
  const matchingLocalTarget = baseRef && app.target_branch === baseRef && dispatchedLocalRef(baseRef, target) === baseRef
  return typeof target === 'string' && (target === app.target_branch || matchingLocalTarget) &&
    baselineKeys.every((key) => gitHash(run[key]) && run[key] === app[key])
}

type EvidenceOptions = {
  mainHead: string | null
  readApplicability: ReadApplicability
  requiresDispatch?: boolean
  linkedPR?: boolean
  signal: AbortSignal
  gitFingerprint?: string
  commonGit?: string
}

function dispatchedLocalRef(dispatchBase: unknown, target: unknown) {
  if (typeof target !== 'string') return undefined
  const ref = target.startsWith('refs/') ? target : `refs/heads/${target}`
  if (!ref.startsWith('refs/heads/') || !gitRef(ref)) return undefined
  const branch = ref.slice('refs/heads/'.length)
  // A short name with a slash may also name a remote-tracking ref.
  const matches = dispatchBase === ref || (dispatchBase === branch && !branch.includes('/'))
  return matches && branch !== 'HEAD' && !gitHash(branch) ? ref : undefined
}

function runningLocalBase(dispatchBase: unknown, runs: Record<string, unknown>[], head: string | null) {
  const current = runs.filter((run) => run.product_head === head)
  const relevant = current.length ? current : runs
  const base = dispatchedLocalRef(dispatchBase, relevant[0]?.target_branch)
  return base && relevant.every((run) =>
    dispatchedLocalRef(dispatchBase, run.target_branch) === base && baselineKeys.every((key) => gitHash(run[key])))
    ? base : undefined
}

function conflictingExplicitTarget({ explicit_base_ref: explicit, target_branch: target }: Record<string, unknown>) {
  if (explicit == null) return false
  if (typeof explicit !== 'string' || typeof target !== 'string' || !explicit || !target) return true
  if (explicit === target) return false
  if (explicit.startsWith('refs/') === target.startsWith('refs/')) return true
  const qualified = explicit.startsWith('refs/') ? explicit : target
  const short = qualified === explicit ? target : explicit
  return !gitRef(qualified) || qualified.replace(/^refs\/(?:heads|remotes)\//, '') !== short
}

function declaredBaselineRefs(common: string | undefined, hints: unknown[]) {
  if (!common) return []
  const refs = hints.flatMap((hint) => gitHash(hint) || typeof hint !== 'string'
    ? [] : hint.startsWith('refs/') ? [hint] : [`refs/heads/${hint}`, `refs/remotes/${hint}`])
  return [...new Set(refs.filter(gitRef).map((ref) => join(common, ref)))]
}

export async function readEvidence(root: string, slice: string, head: string | null, metrics: Metrics, options?: EvidenceOptions) {
  const audit = join(root, '.audit')
  const activePath = join(audit, 'cross-review-active.json')
  const files = await auditFiles(root)
  const verifyPath = join(audit, 'verify-receipt.json')
  const receiptPath = join(audit, 'cross-review-receipt.json')
  const [verifyFile, receiptFile, initialActive, context] = await Promise.all([
    readFile(root, verifyPath),
    readFile(root, receiptPath),
    readFile(root, activePath),
    readDispatchContext(root)
  ])
  let activeFile = initialActive
  let hasActive = !!activeFile || files.includes('cross-review-active.json') || await activePresent(audit, activePath)
  const verificationReceipt = json(verifyFile?.text)
  const receipt = json(receiptFile?.text)
  const aggregatePresent = !!verifyFile || await activePresent(audit, verifyPath)
  const readRuns = async () => (await readVerifyRuns(root)).filter((run) => gitHash(run.product_head) && !diagnostic(run))
  const runs = aggregatePresent ? [] : await readRuns()
  const verifyDigest = fileDigest(verifyFile)
  const baseEvidence = verificationReceipt.generator === 'orca-kit verify' ? verificationReceipt
    : !aggregatePresent && !runs.length && receipt.verdict === 'PASS' && receipt.tree_unchanged === true &&
      receipt.verify_receipt_sha256 == null ? receipt : null
  const dispatchBase = context?.data.base_branch
  const declaredBase = baseEvidence && !diagnostic(baseEvidence) && baseEvidence.explicit_base_ref === baseEvidence.target_branch
    ? dispatchedLocalRef(dispatchBase, baseEvidence.explicit_base_ref) : undefined
  const localBase = declaredBase ?? runningLocalBase(dispatchBase, runs, head)
  const baseRef = options?.linkedPR ? undefined : localBase
  const conflictingVerifyTarget = conflictingExplicitTarget(verificationReceipt)
  const conflictingReviewTarget = conflictingExplicitTarget(receipt)
  const commonGit = options?.commonGit
  const baselineRefs = declaredBaselineRefs(commonGit, [
    context?.data.base_branch, baseRef, verificationReceipt.explicit_base_ref, receipt.explicit_base_ref,
    ...runs.map((run) => run.target_branch)
  ])
  const matches = files.filter((name) => /^cross-review-pre-[a-f\d]{12}-[a-f\d]{12}\.json$/.test(name))
  const preFiles = await Promise.all(matches.map((name) => readFile(root, join(audit, name))))
  const rounds = matches.flatMap((name, index) => {
    const round = boundPre(root, name, json(preFiles[index]?.text))
    return round ? [round] : []
  }).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  let app: Record<string, unknown> = {}
  let changed = false
  let scopedContext = context
  const dispatchBlock = (current: typeof context) => current === null ? 'DISPATCH_AUTHORIZATION_INVALID'
    : options?.requiresDispatch && !current.file ? 'DISPATCH_AUTHORIZATION_MISSING' : null
  let block: string | null = dispatchBlock(context)
  const needsApplicability = !!options && !!(verifyFile || receiptFile || hasActive)
  const needsRunBaseline = runs.some((run) => run.product_head !== head)
  if (head && options && context && !block && (!hasActive || activeFile) && (needsApplicability || needsRunBaseline)) {
    const baselineInputs = commonGit ? await Promise.all(baselineRefs.map((path) => readFile(commonGit, path, 4096))) : []
    const fingerprint = createHash('sha256').update(JSON.stringify([
      options.gitFingerprint, hasActive, matches, [verifyFile, receiptFile, activeFile, context.file, ...preFiles, ...baselineInputs]
        .map(fileDigest)
    ])).digest('hex')
    const result = await options.readApplicability({
      root, head, mainHead: options.mainHead, fingerprint, hasVerify: !!verifyFile, hasReview: !!receiptFile, baseRef
    }, options.signal).catch(() => null)
    const [afterVerify, afterReview, afterActive, afterContext, afterRuns] = await Promise.all([
      readFile(root, verifyPath), readFile(root, receiptPath), readFile(root, activePath), readDispatchContext(root),
      runs.length ? readRuns() : runs
    ])
    activeFile = afterActive
    hasActive = !!activeFile || await activePresent(audit, activePath)
    const contextChanged = !afterContext || fileDigest(afterContext.file) !== fileDigest(context.file)
    changed = contextChanged || fileDigest(afterVerify) !== verifyDigest || fileDigest(afterReview) !== fileDigest(receiptFile) ||
      fileDigest(afterActive) !== fileDigest(initialActive) || JSON.stringify(afterRuns) !== JSON.stringify(runs)
    if (contextChanged) scopedContext = afterContext
    block = dispatchBlock(afterContext)
    if (result?.schema_version === 1) {
      block ??= authorizationBlock(result.delivery_gaps) ?? authorizationBlock([result.delivery_block]) ??
        (result.delivery_block === 'PR_CHECK_BLOCKED' ? result.delivery_block : null)
      if (!changed && result.product_head === head) app = result
    }
  }
  const dirty = app.worktree_dirty === true || (app.verify === 'diagnostic_dirty' && app.cross_review === 'diagnostic_dirty')
  // Without a dispatch target, Kit may choose a saved receipt's explicit target.
  const receiptSelectedTarget = !String(scopedContext?.data.base_branch ?? '').trim() &&
    (verificationReceipt.explicit_base_ref != null || receipt.explicit_base_ref != null)
  const checkedLocalTarget = typeof app.target_branch === 'string' &&
    (app.target_branch.startsWith('refs/heads/') || app.target_branch === localBase?.slice('refs/heads/'.length))
  const missingPRTarget = options?.linkedPR && (receiptSelectedTarget || checkedLocalTarget)
  const ancestor = missingPRTarget ? 'unverifiable' : app.ancestor_status
  const targetBranch = typeof app.target_branch === 'string' && app.target_branch.length <= 160 &&
    gitRef(`refs/heads/${app.target_branch.replace(/^refs\/(?:heads|remotes)\//, '')}`) &&
    options?.linkedPR && !missingPRTarget && !block ? publicLabel(app.target_branch, '') || undefined : undefined
  const unresolvedTarget = ancestor === 'unverifiable'
  const reviewBaselineStale = !unresolvedTarget && app.cross_review === 'baseline_stale'
  const runningChecks = head && !changed ? runs.filter((run) =>
    run.product_head === head || (!block && !dirty && !unresolvedTarget &&
      ancestor !== 'base_behind' && sameVerifyBaseline(run, app, baseRef))) : []
  const checks = verifyChecks(aggregatePresent ? verificationReceipt : { product_head: head, checks: runningChecks.map((run) =>
    ({ ...run, product_head: head })) })
  const bindingState = (kind: 'verify' | 'cross_review') => {
    if (!options) return undefined
    if (block || dirty || app[kind] === 'diagnostic_dirty') return 'diagnostic_dirty'
    if (unresolvedTarget || (kind === 'verify' && conflictingVerifyTarget)) return 'pending_unverified'
    if (kind === 'cross_review' && conflictingReviewTarget && (app[kind] === 'exact_head' || app[kind] === 'tree_reused')) {
      return 'pending_unverified'
    }
    if (['exact_head', 'tree_reused', 'baseline_stale', 'head_mismatch'].includes(String(app[kind]))) return app[kind]
    return 'pending_unverified'
  }
  const verifyBinding = receiptBinding(verificationReceipt, verificationReceipt.product_head,
    verificationReceipt.product_tree, head, bindingState('verify'), ancestor)
  const missing = checkNames(verificationReceipt.missing_checks)
  const stale = checkNames(verificationReceipt.stale_checks, true)
  const receiptStatus = verifyFile && !Object.keys(verificationReceipt).length ? 'invalid'
    : changed && verifyBinding === 'pass' ? 'pending' : verification(verificationReceipt, checks, verifyBinding, missing, stale)
  const explore = [context?.data, scopedContext?.data, receipt].some((data) => data?.explore === true || data?.tier === 'explore')
  const required = !aggregatePresent && !explore ? checkNames(scopedContext?.data.required_checks) : null
  const checkGaps = !aggregatePresent
    ? verificationGaps(required, null, runningChecks, null)
    : verifyBinding === 'pass' && !changed && receiptStatus !== 'invalid'
    ? verificationGaps(missing, stale, verificationReceipt.checks, app.delivery_gaps) : { checks: [], other: [] }
  const verify = runningChecks.length ? 'pending'
    : receiptStatus === 'pass' && checkGaps.checks.length ? 'fail' : receiptStatus
  const verifyReusedFrom = verify === 'pass' && app.verify === 'tree_reused' && gitHash(verificationReceipt.product_head)
    && verificationReceipt.product_head !== head ? verificationReceipt.product_head.slice(0, 8) : null
  const timeline: TimelineEvent[] = []
  const verifyAt = timestamp(verificationReceipt.verified_at)
  if (verifyAt !== null && head && (verify === 'pass' || verify === 'fail')) {
    timeline.push({ slice, at: verifyAt, kind: verify === 'pass' ? 'verify-pass' : 'verify-fail', head: head.slice(0, 8), round: null })
  }
  const latest = rounds.at(-1)
  const active = json(activeFile?.text)
  const unsettled = ['STARTING', 'RUNNING', 'UNKNOWN', 'FINISHED'].includes(String(active.state))
  const retiredStates = ['CANCELLED', 'FAILED_START', 'SUPERSEDED']
  const settledStates = ['VERIFIED', 'REJECTED', ...retiredStates]
  const malformedActive = hasActive && (!reviewId(active.review_id) || !gitHash(active.head) ||
    typeof active.report_path !== 'string' || (!unsettled && !settledStates.includes(String(active.state))))
  const activePending = unsettled || (reviewId(receipt.review_id) && !diagnostic(active) &&
    (active.state === 'REJECTED' || (active.state === 'VERIFIED' && active.review_id !== receipt.review_id)))

  const movedAnchor = gitHash(receipt.verified_via_tree_of) ? receipt.verified_via_tree_of : null
  const anchor = movedAnchor ?? receipt.head
  const reviewBinding = receiptBinding(receipt, receipt.head, receipt.git_tree, head, bindingState('cross_review'), ancestor)
  const bound = reviewBinding === 'pass' ? rounds.find((round) => round.id === receipt.review_id && round.head === anchor) : null
  const newerPre = bound && latest && latest.id !== bound.id && latest.at >= bound.at && !diagnostic(latest.pre) &&
    !settledStates.includes(String(latest.pre.state))
  const current = latest?.head === head ? latest : null
  const activeMatches = current && active.review_id === current.id && active.head === current.head && active.report_path === current.path
  const contextTier = parseTier(scopedContext?.data.tier)
  const tierRank = (tier: Tier) => Number(tier[1])
  const authorizationChanged = !!current && !!scopedContext?.file && (
    (!explore && contextTier !== null && tierRank(current.tier) < tierRank(contextTier)) ||
    (current.pre.policy_revision ?? 1) !== (scopedContext.data.policy_revision ?? 1) ||
    (scopedContext.issue !== '' && normalizeIssueRef(current.pre.issue_ref) !== scopedContext.issue)
  )
  const reviewRestartRequired = !receiptFile && (authorizationChanged ||
    retiredStates.includes(String(active.state)) || retiredStates.includes(String(current?.pre.state)))
  const latestCurrent = reviewRestartRequired ? null
    : activePending ? (activeMatches ? current : null) : newerPre ? current : bound ?? current
  const latestReportFile = latestCurrent && !changed && !malformedActive ? await readFile(root, latestCurrent.path) : null
  const report = latestReportFile ? reportSummary(latestReportFile.text) : null
  const reportAssessment: Assessment = report?.verdict === 'fail' ? 'fail'
    : report?.verdict === 'invalid' && (!unsettled || active.state === 'FINISHED') ? 'invalid' : 'pending'
  const reviewIntegrity = reviewReceipt(receipt, bound?.pre ?? {}, verifyDigest, report, reviewBinding)
  let receiptAssessment = reviewIntegrity
  if (receiptAssessment === 'pass' && (verifyFile || receipt.verify_receipt_sha256 != null)) {
    const signedReuse = !options && movedAnchor && receipt.head === head && receiptStatus === 'pending' && verifyBinding === 'pending' &&
      app.verify === undefined && verificationReceipt.product_tree === receipt.git_tree && gitHash(receipt.git_tree) &&
      verification(verificationReceipt, checks, 'pass', missing, stale) === 'pass'
    receiptAssessment = (receiptStatus === 'pass' || signedReuse) && receipt.verify_receipt_sha256 === verifyDigest ? 'pass'
      : receiptStatus === 'pending' || receiptStatus === 'stale' ? receiptStatus : 'invalid'
  }

  const held = activePending || newerPre || changed
  const reviewTargetPending = !!receiptFile && reviewBinding === 'pending' && !held &&
    (unresolvedTarget || conflictingReviewTarget)
  const reviewTargetStatus: EvidenceSummary['reviewTargetStatus'] = reviewBaselineStale ? 'stale'
    : reviewTargetPending ? 'pending' : undefined
  const staleBaseline = ancestor === 'base_behind' || reviewBaselineStale
  const invalidEvidence = malformedActive || reviewBinding === 'invalid' || (receiptFile && !Object.keys(receipt).length)
  let crossReview: Assessment
  if (invalidEvidence) crossReview = 'invalid'
  else if (staleBaseline && reviewBinding === 'stale') crossReview = 'stale'
  else if (reviewRestartRequired) crossReview = 'unknown'
  else if (!receiptFile && latestCurrent && !changed) crossReview = reportAssessment
  else if (held) crossReview = 'pending'
  else crossReview = receiptAssessment === 'unknown' && latest ? 'stale' : receiptAssessment
  const reviewReusedFrom = crossReview === 'pass' && bound && bound.head !== head ? bound.head.slice(0, 8) : null

  const roundById = new Map<string, number>()
  const scoped = await scopeMetrics(metrics, root, scopedContext?.issue)
  const scopedMetrics = scoped.rows
  const circuit = circuitState(scoped)
  const latestMetrics = latestCurrent ? scopedMetrics.filter((row) => row.review_id === latestCurrent.id &&
    (row.head === head || row.head === latestCurrent.head || (latestCurrent === bound && row.head === receipt.head)) &&
    row.tier === latestCurrent.tier && (timestamp(row.verified_at) ?? -1) >= latestCurrent.at).reverse() : []
  const settledMetric = latestMetrics.find((row) => row.status !== 'STARTED')
  const rejected = (activeMatches && active.state === 'REJECTED') || latestCurrent?.pre.state === 'REJECTED'
  const independentDeclaration = report?.fields.get('independent_verification') ?? ''
  const independentFormatError = !receiptFile && !!latestCurrent && (
    (settledMetric?.status === 'FORMAT_ERROR' && settledMetric.verdict === missingIndependent) ||
    (!settledMetric && rejected && report?.verdict === 'pass' && latestCurrent.tier !== 'L1' &&
      !/^(?:EXECUTED\s+(?:PASS|FAIL|INCONCLUSIVE)|ENV_BLOCKED)(?=\s|\(|$)/i.test(independentDeclaration))
  )
  if (independentFormatError) crossReview = 'pending'
  if (crossReview === 'pending' && !held && settledMetric?.status === 'REJECTED' && settledMetric.verdict === 'FAIL') crossReview = 'fail'
  const verifiedMetric = latestMetrics.find((row) => row.status === 'VERIFIED' &&
    row.verdict === 'PASS' && row.tree_unchanged === true)
  const excerpts = reviewIntegrity === 'pass' && (receipt.tier === 'L2' || receipt.tier === 'L3') && bound && report && latestCurrent === bound
    ? reviewExcerpts(receipt, verifiedMetric ?? {}, report)
    : { implicitDecisions: [], notCovered: [], independentVerification: null, diffScope: null }
  const summary = checks.find((check) => check.status === 'FAIL') ?? checks.find((check) => check.status === 'RUNNING') ?? checks[0]
  const baselineStatus: EvidenceSummary['baselineStatus'] = ancestor === 'base_behind' ? 'base_behind'
    : !unresolvedTarget && (app.verify === 'baseline_stale' || (!aggregatePresent && !runningChecks.length && reviewBaselineStale)) ? 'baseline_stale'
    : ancestor === 'remote_unverified' ? 'remote_unverified' : null
  for (const entry of rounds) {
    const round = scoped.state === 'available' ? failureStreak(scopedMetrics.filter((row) =>
      row.review_id !== entry.id && (timestamp(row.verified_at) ?? Infinity) <= entry.at), false).failures + 1 : null
    if (round !== null) roundById.set(entry.id, round)
    timeline.push({ slice, at: entry.at, kind: 'review-start', head: entry.short.slice(0, 8), round })
  }
  const events = reviewEvents(scoped, root, roundById)
  if (latestCurrent && report?.verdict === 'fail') {
    const violation = report.processViolation ? { processViolation: report.processViolation } : {}
    const rejected = [...events].reverse().find((event) => event.id === latestCurrent.id &&
      event.details.head === latestCurrent.head.slice(0, 8) && event.effect === 'fail')
    if (rejected) Object.assign(rejected.details, violation,
      report.blockers[0] ? { rejectionReason: report.blockers[0] } : {})
  }
  const roundsById = new Map(rounds.map((round) => [round.id, round]))
  const settled = new Map<string, TimelineEvent>()
  for (const event of events) {
    if (!event.id) continue
    const entry = roundsById.get(event.id)
    const row = scopedMetrics[event.index]
    const verifiedBinding = entry === bound && event.effect === 'pass' && (row.head === head || row.head === receipt.head)
    if (!entry || (entry.head !== row.head && !verifiedBinding) || row.tier !== entry.tier || event.at < entry.at) continue
    if (event.effect === 'fail' || event.effect === 'pass') {
      settled.set(entry.id, {
        slice, at: event.at, kind: event.effect === 'pass' ? 'review-pass' : 'review-fail',
        head: event.details.head, round: event.details.round
      })
    }
  }
  if (latestCurrent && crossReview === 'pass') {
    const at = timestamp(receipt.verified_at)
    if (at !== null && at >= latestCurrent.at) settled.set(latestCurrent.id, {
      slice, at, kind: 'review-pass', head: head?.slice(0, 8) ?? null, round: roundById.get(latestCurrent.id) ?? null
    })
  } else if (crossReview === 'invalid' && latestCurrent) {
    settled.delete(latestCurrent.id)
  }
  timeline.push(...settled.values())
  const activeStart = activePending && !malformedActive && reviewId(active.review_id) && gitHash(active.head)
    ? { id: active.review_id, head: active.head, at: latestCurrent?.at ?? timestamp(active.started_at) } : null
  const visibleStart = activeStart ?? latest
  let lastRound = events.reduce<ReviewRound | null>((last, event) =>
    event.effect !== 'reset' && (!activeStart || event.id === activeStart.id) &&
      (last?.at ?? -1) <= event.at ? event.details : last, null)
  if (visibleStart && (!lastRound || (lastRound.at ?? -1) < (visibleStart.at ?? -1))) {
    lastRound = {
      round: roundById.get(visibleStart.id) ?? null, head: visibleStart.head.slice(0, 8), status: 'STARTED',
      verdict: 'PENDING', reasonCode: null, at: visibleStart.at
    }
  }
  const receiptAt = timestamp(receipt.verified_at)
  if (crossReview === 'pass' && latestCurrent && receiptAt !== null && receiptAt >= (lastRound?.at ?? -1)) {
    lastRound = {
      round: roundById.get(latestCurrent.id) ?? null, head: head?.slice(0, 8) ?? null, status: 'VERIFIED',
      verdict: 'PASS', reasonCode: null, at: receiptAt, attribution: verifiedMetric ? reviewAttribution(verifiedMetric) : null
    }
  }
  if (independentFormatError && latestCurrent) {
    lastRound = {
      round: roundById.get(latestCurrent.id) ?? null, head: latestCurrent.head.slice(0, 8),
      status: 'FORMAT_ERROR', verdict: missingIndependent, reasonCode: missingIndependent,
      at: timestamp(settledMetric?.verified_at) ?? latestCurrent.at,
      attribution: settledMetric ? reviewAttribution(settledMetric) : null
    }
  }
  const intactTail = scoped.state === 'partial' ? scopedMetrics.slice(scoped.intactFrom) : []
  const tailStreak = intactTail.length ? failureStreak(intactTail, true) : null
  const applicabilityGap = needsApplicability
    ? block ? `本机交付检查受阻（${block}）`
      : dirty ? '工作树有未提交的产品改动，验审回执待重新核验'
      : conflictingVerifyTarget ? '验单的显式目标与记录的目标不一致，待核验'
      : missingPRTarget ? '关联 PR 的目标基线待核验'
      : unresolvedTarget ? '无法核验目标基线及其祖先关系'
      : !Object.keys(app).length ? '本机验审适用性待复核' : null
    : null
  const gaps = applicabilityGap ? [applicabilityGap, ...(!aggregatePresent ? checkGaps.checks : [])]
    : deliveryGaps(checkGaps, receipt, excerpts.independentVerification,
      receiptStatus === 'pass' && crossReview === 'pass', app.cross_review_errors)
  if (reviewTargetPending && conflictingReviewTarget && !unresolvedTarget) {
    gaps.push('终审回执的显式目标与记录的目标不一致，待核验')
  }
  const decisions: Decision[] = []
  for (const name of files.filter((name) => name.endsWith('.tsv'))) {
    const document = await readFile(root, join(audit, name))
    if (document) decisions.push(...decisionsFrom(document.text, slice))
  }
  return {
    ...excerpts,
    explore, reviewRestartRequired, ...await readWatchPrReceipt(root, audit),
    verifySummary: summary ? { name: summary.name, exitCode: summary.exitCode, durationMs: summary.durationMs, head: summary.head } : null,
    verifyChecks: checks, verifyReusedFrom, reviewReusedFrom, baselineStatus, reviewTargetStatus,
    deliveryGaps: gaps,
    baselineRefs, targetBranch,
    blockingFindings: crossReview === 'fail' || report?.verdict === 'fail' ? report?.blockers ?? [] : [],
    reportRef: head && latestCurrent && latestReportFile && (latestCurrent.head === head || crossReview === 'pass')
      ? { reviewId: latestCurrent.id, head, ...(latestCurrent.head === head ? {} : { anchorHead: latestCurrent.head }) }
      : null,
    latestReview: latestCurrent && { at: latestCurrent.at, dispatch: preDispatchId(latestCurrent.pre) },
    hasReviewHistory: hasActive || !!receiptFile || files.some((file) => file.startsWith('cross-review-pre-')) ||
      events.some((event) => event.effect !== 'reset'),
    tier: contextTier ?? latestCurrent?.tier ?? latest?.tier ?? null, review: latestCurrent ? roundById.get(latestCurrent.id) ?? null : null,
    dispatch: scopedContext?.current,
    dispatchTier: scopedContext?.data.explore === true || scopedContext?.data.tier === 'explore'
      ? 'explore' as const : contextTier,
    dispatchHistory: scopedContext?.history ?? [],
    circuitMetrics: scoped,
    issueRef: scopedContext?.issue,
    failures: circuit?.failures ?? null, circuitOpen: circuit?.circuitOpen ?? tailStreak?.circuitOpen ?? false,
    verify, crossReview, timeline, decisions,
    lastRound, events,
    lastUnlockAt: [...events].reverse().find((event) => event.effect === 'reset')?.at,
    receiptHead: receipt.verdict === 'PASS' && receipt.tree_unchanged === true && gitHash(receipt.head)
      ? receipt.head.slice(0, 8) : null,
    verifyHead: gitHash(verificationReceipt.product_head) ? verificationReceipt.product_head.slice(0, 8) : null,
    unlocksUsed: circuit ? countUnlocks(scopedMetrics) : null,
    failuresLowerBound: tailStreak?.failures ?? null,
    report: report ? {
      verdict: report.verdict, ...(report.processViolation && { processViolation: report.processViolation }), independent: report.fields.has('independent_verification'),
      decisions: report.fields.has('implicit_decisions'), gaps: report.fields.has('not_covered_by_tests')
    } : null,
    reviewDispatches: new Map(rounds.flatMap(({ pre }) => {
      const id = preDispatchId(pre)
      return id ? [[id, { agent: pre.reviewer_agent, model: pre.model, effort: pre.effort }] as const] : []
    })),
    reviewDispatchByReviewId: new Map(rounds.flatMap(({ id: reviewKey, pre }) => {
      const dispatchId = preDispatchId(pre)
      return dispatchId ? [[reviewKey, dispatchId] as const] : []
    }))
  }
}

export function commits(text: string, slice: string): TimelineEvent[] {
  return text.split('\n').slice(-30).flatMap((line) => {
    const match = line.match(/^[a-f\d]{40,64} ([a-f\d]{40,64}) .+ (\d{10}) [+-]\d{4}\tcommit(?: \([^)]+\))?:/)
    const at = match ? timestamp(Number(match[2]) * 1000) : null
    return match && at !== null ? [{ slice, at, kind: 'commit', head: match[1], round: null }] : []
  })
}
