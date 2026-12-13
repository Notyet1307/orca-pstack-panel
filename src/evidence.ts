import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { auditFiles, gitHash, json, readFile } from './local.ts'
import { asRecord, recordList, timestamp } from './protocol.ts'
import type { Assessment, Decision, Health, TimelineEvent, Tier } from './protocol.ts'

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

export type Metrics = { rows: Record<string, unknown>[]; state: 'available' | 'partial' | 'unknown' }

export function parseMetrics(file: { text: string; partial: boolean } | null): Metrics {
  if (!file) return { rows: [], state: 'unknown' }
  const lines = file.text.split('\n')
  if (file.partial) lines.shift()
  let malformed = false
  const rows = lines.flatMap((line) => {
    if (!line.trim()) return []
    const row = json(line)
    if (typeof row.repo === 'string' && timestamp(row.verified_at) !== null) return [row]
    malformed = true
    return []
  })
  return { rows, state: file.partial || malformed ? 'partial' : 'available' }
}

const ignored = new Set(['CIRCUIT_ACK', 'CIRCUIT_UNLOCK', 'STARTED', 'FORMAT_ERROR', 'INCOMPLETE',
  'VERIFIED', 'UNVERIFIED_PASS', 'TAMPERED', 'HEAD_MISMATCH', 'SAME_FAMILY'])

function isMetricPass(row: Record<string, unknown>): boolean {
  return row.status === 'VERIFIED' && row.verdict === 'PASS' && row.tree_unchanged === true
}

function metricFailure(row: Record<string, unknown>): boolean {
  return !ignored.has(String(row.status)) && (row.verdict === 'FAIL' ||
    (row.status === 'REJECTED' && row.verdict === 'MISSING_REPORT'))
}

function reviewId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{12}$/.test(value)
}

function countFailures(rows: Record<string, unknown>[], resetOnUnlock: boolean): number {
  const seen = new Set<string>()
  let count = 0
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]
    if (row.status === 'VERIFIED' && row.verdict === 'PASS') break
    if (resetOnUnlock && (row.status === 'CIRCUIT_UNLOCK' || row.status === 'CIRCUIT_ACK')) break
    if (!metricFailure(row)) continue
    const id = typeof row.review_id === 'string' ? row.review_id.trim() : ''
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    count += 1
  }
  return count
}

export function circuitFailures(metrics: Metrics, root: string): number | null {
  return metrics.state === 'available' ? countFailures(metrics.rows.filter((row) => row.repo === root), true) : null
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
    const [rawTime, phase, decision, , , result] = columns
    const at = timestamp(rawTime)
    if (columns.length !== 6 || at === null || !decision.trim()) return []
    return [{ slice, at, phase: phaseNames.has(phase) ? phase : '记录', result: decisionResults.get(result.toLowerCase()) ?? '已记录' }]
  })
}

function verification(receipt: Record<string, unknown>, head: string | null): Assessment {
  if (Object.keys(receipt).length === 0) return 'unknown'
  if (!gitHash(receipt.product_head)) return 'invalid'
  if (receipt.product_head !== head) return 'stale'
  const checks = recordList(receipt.checks)
  if (receipt.generator !== 'orca-kit verify' || timestamp(receipt.verified_at) === null || !checks.length ||
      checks.some((check) => !Number.isInteger(check.exit_code) ||
        (check.exit_code === 0 ? check.status !== 'PASS' : check.status !== 'FAIL'))) return 'invalid'
  const passed = checks.every((check) => check.exit_code === 0)
  return passed && receipt.status === 'PASS' ? 'pass' : !passed && receipt.status === 'FAIL' ? 'fail' : 'invalid'
}

function reportSummary(text: string) {
  const verdicts: string[] = []
  const legacy: string[] = []
  const fields = new Set<string>()
  let fence = ''
  for (const raw of text.split('\n')) {
    const mark = raw.trim().match(/^`{3,}|^~{3,}/)?.[0]
    if (mark) {
      if (!fence) fence = mark
      else if (mark.startsWith(fence)) fence = ''
      continue
    }
    if (fence) continue
    const clean = raw.trim().replace(/^[-*]\s+/, '').replace(/^[`*]{1,2}|[`*]{1,2}$/g, '')
    const verdict = clean.match(/^CROSS_REVIEW_VERDICT:\s*(PASS|FAIL)\s*$/)?.[1]
    const oldVerdict = clean.match(/^VERDICT:\s*(PASS|FAIL)\s*$/)?.[1]
    const field = clean.match(/^[`*]{0,2}(IMPLICIT_DECISIONS|NOT_COVERED_BY_TESTS|INDEPENDENT_VERIFICATION)[`*]{0,2}:[`*]{0,2}\s*\S/)
    if (verdict) verdicts.push(verdict)
    if (oldVerdict) legacy.push(oldVerdict)
    if (field) fields.add(field[1])
  }
  const all = verdicts.length ? verdicts : legacy
  return {
    verdict: all.includes('FAIL') ? 'fail' : all.includes('PASS') ? 'pass' : 'invalid',
    fields
  } as const
}

function reviewReceipt(
  receipt: Record<string, unknown>, pre: Record<string, unknown>, head: string | null, verifyDigest: string | null,
  report: ReturnType<typeof reportSummary> | null
): Assessment {
  if (Object.keys(receipt).length === 0) return 'unknown'
  if (!gitHash(receipt.head)) return 'invalid'
  if (receipt.head !== head) return 'stale'
  if (!reviewId(receipt.review_id) || receipt.review_id !== pre.review_id || !report ||
      receipt.report_path !== pre.report_path || receipt.verdict !== 'PASS' ||
      receipt.tree_unchanged !== true || (timestamp(receipt.verified_at) ?? -1) < (timestamp(pre.created_at) ?? 0) ||
      receipt.author_agent !== pre.author_agent || receipt.reviewer_agent !== pre.reviewer_agent ||
      receipt.author_agent === receipt.reviewer_agent || receipt.tier !== pre.tier ||
      !/^[a-f\d]{64}$/.test(String(receipt.tree_sha256)) || receipt.tree_sha256 !== pre.tree_sha256 ||
      receipt.verify_receipt_sha256 !== pre.verify_receipt_sha256 ||
      (receipt.verify_receipt_sha256 != null && receipt.verify_receipt_sha256 !== verifyDigest) ||
      report.verdict !== 'pass' ||
      (receipt.tier === 'L3' && (!report.fields.has('IMPLICIT_DECISIONS') || !report.fields.has('NOT_COVERED_BY_TESTS')))) return 'invalid'
  return 'pass'
}

function preDispatchId(pre: Record<string, unknown>): string | null {
  const dispatch = asRecord(pre.dispatch)
  const result = asRecord(dispatch.result)
  const id = result.dispatch_id ?? result.dispatchId ?? dispatch.dispatchId
  return typeof id === 'string' && id ? id : null
}

export async function readEvidence(root: string, slice: string, head: string | null, metrics: Metrics) {
  const audit = join(root, '.audit')
  const files = await auditFiles(root)
  const [verifyFile, receiptFile] = await Promise.all([
    readFile(root, join(audit, 'verify-receipt.json')),
    readFile(root, join(audit, 'cross-review-receipt.json'))
  ])
  const verificationReceipt = json(verifyFile?.text)
  const receipt = json(receiptFile?.text)
  const verify = verifyFile && !Object.keys(verificationReceipt).length ? 'invalid' : verification(verificationReceipt, head)
  const verifyDigest = verifyFile ? createHash('sha256').update(verifyFile.bytes).digest('hex') : null
  const matches = files.filter((name) => /^cross-review-pre-[a-f\d]{12}-[a-f\d]{12}\.json$/.test(name))
  const rounds = []
  for (const name of matches) {
    const pre = json((await readFile(root, join(audit, name)))?.text)
    const at = timestamp(pre.created_at)
    const tier = parseTier(pre.tier)
    if (at === null || !tier || pre.repo !== root || !gitHash(pre.head) || !reviewId(pre.review_id) ||
        typeof pre.author_agent !== 'string' || typeof pre.reviewer_agent !== 'string' ||
        pre.author_agent === pre.reviewer_agent) continue
    const short = pre.head.slice(0, 12)
    const id = pre.review_id
    const path = join(audit, `cross-review-report-${short}-${id}.md`)
    if (name !== `cross-review-pre-${short}-${id}.json` || pre.report_path !== path) continue
    rounds.push({ id, short, head: pre.head, at, tier, path, pre })
  }
  rounds.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const timeline: TimelineEvent[] = []
  const verifyAt = timestamp(verificationReceipt.verified_at)
  if (verifyAt !== null && head && (verify === 'pass' || verify === 'fail')) {
    timeline.push({ slice, at: verifyAt, kind: verify === 'pass' ? 'verify-pass' : 'verify-fail', head: head.slice(0, 8), round: null })
  }
  const latest = rounds.at(-1)
  const latestCurrent = latest?.head === head ? latest : null
  const latestReportFile = latestCurrent ? await readFile(root, latestCurrent.path) : null
  const report = latestReportFile ? reportSummary(latestReportFile.text) : null
  let crossReview = reviewReceipt(receipt, latestCurrent?.pre ?? {}, head, verifyDigest, report)
  if (crossReview === 'pass' && (verifyFile || receipt.verify_receipt_sha256 != null) &&
      (verify !== 'pass' || receipt.verify_receipt_sha256 !== verifyDigest)) crossReview = 'invalid'
  if (latestCurrent && crossReview === 'unknown') crossReview = report?.verdict === 'fail' ? 'fail' : report?.verdict === 'invalid' ? 'invalid' : 'pending'
  if (!latestCurrent && latest && crossReview === 'unknown') crossReview = 'stale'
  if (receiptFile && Object.keys(receipt).length === 0) crossReview = 'invalid'

  const roundById = new Map<string, number>()
  const scopedMetrics = metrics.rows.filter((row) => row.repo === root)
  for (const entry of rounds) {
    const round = metrics.state === 'available' ? countFailures(scopedMetrics.filter((row) =>
      row.review_id !== entry.id && (timestamp(row.verified_at) ?? Infinity) <= entry.at), false) + 1 : null
    if (round !== null) roundById.set(entry.id, round)
    timeline.push({ slice, at: entry.at, kind: 'review-start', head: entry.short.slice(0, 8), round })
  }
  const roundsById = new Map(rounds.map((round) => [round.id, round]))
  const settled = new Map<string, TimelineEvent>()
  for (const row of scopedMetrics) {
    if (!reviewId(row.review_id)) continue
    const entry = roundsById.get(row.review_id)
    const at = timestamp(row.verified_at)
    if (!entry || entry.head !== row.head || row.tier !== entry.tier || at === null || at < entry.at) continue
    if (metricFailure(row) || isMetricPass(row)) {
      settled.set(entry.id, {
        slice, at, kind: isMetricPass(row) ? 'review-pass' : 'review-fail',
        head: entry.short.slice(0, 8), round: roundById.get(entry.id) ?? null
      })
    }
  }
  if (latestCurrent && crossReview === 'pass') {
    const at = timestamp(receipt.verified_at)
    if (at !== null && at >= latestCurrent.at) settled.set(latestCurrent.id, {
      slice, at, kind: 'review-pass', head: latestCurrent.short.slice(0, 8), round: roundById.get(latestCurrent.id) ?? null
    })
  } else if (crossReview === 'invalid' && latestCurrent) {
    settled.delete(latestCurrent.id)
  }
  timeline.push(...settled.values())
  const decisions: Decision[] = []
  for (const name of files.filter((name) => name.endsWith('.tsv'))) {
    const document = await readFile(root, join(audit, name))
    if (document) decisions.push(...decisionsFrom(document.text, slice))
  }
  return {
    tier: latest?.tier ?? null, review: latestCurrent ? roundById.get(latestCurrent.id) ?? null : null,
    failures: circuitFailures(metrics, root), verify, crossReview, timeline, decisions,
    report: report ? {
      verdict: report.verdict, independent: report.fields.has('INDEPENDENT_VERIFICATION'),
      decisions: report.fields.has('IMPLICIT_DECISIONS'), gaps: report.fields.has('NOT_COVERED_BY_TESTS')
    } : null,
    reviewDispatches: new Map(rounds.flatMap(({ pre }) => {
      const id = preDispatchId(pre)
      return id ? [[id, { engine: pre.reviewer_agent, model: pre.model }] as const] : []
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
    return match && at !== null ? [{ slice, at, kind: 'commit', head: match[1].slice(0, 8), round: null }] : []
  })
}
