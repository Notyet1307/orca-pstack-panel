import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boundReportPath, circuitFailures, healthStatus, parseMetrics, readEvidence, reviewEvents } from './evidence.ts'
import { createApplicabilityReader } from './kit.ts'
import { attachWatchers, auditFiles, cliArguments, cliEnvironment, gitCheckout, ignoreReposPath, isPstackProject, readFile, readHead, readIgnoredProjects } from './local.ts'

const head = 'a'.repeat(40)
const previous = 'b'.repeat(40)
const verifiedAt = new Date(Date.now() - 5000).toISOString()
const review = 'a1b2c3d4e5f6'

async function fixture(run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'swarm-evidence-')))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('read-only CLI commands use a separate argument and an allowlisted environment', () => {
  assert.deepEqual(cliArguments({ kind: 'trees', projectPath: '/repo; touch file' }), [
    'worktree', 'list', '--repo', 'path:/repo; touch file', '--limit', '100', '--environment', 'local', '--json'
  ])
  assert.deepEqual(Object.keys(cliEnvironment()).sort(), ['HOME', 'LANG', 'PATH'])
  assert.throws(() => cliArguments({ kind: 'gates', id: '--run=unbound' }))
  assert.throws(() => cliArguments({ kind: 'trees', projectPath: '../repo' }))
})

test('linked worktree HEAD follows loose, packed and detached refs and rejects foreign Git metadata', () => fixture(async (base) => {
  const project = join(base, 'main')
  const tree = join(base, 'slice')
  const common = join(project, '.git')
  const gitdir = join(common, 'worktrees/slice')
  const ref = 'refs/heads/team/slice'
  await mkdir(gitdir, { recursive: true })
  await mkdir(join(common, 'refs/heads/team'), { recursive: true })
  await mkdir(tree)
  await writeFile(join(tree, '.git'), `gitdir: ${gitdir}\n`)
  await writeFile(join(gitdir, 'gitdir'), `${tree}/.git\n`)
  await writeFile(join(gitdir, 'commondir'), '../..\n')
  await writeFile(join(gitdir, 'HEAD'), `ref: ${ref}\n`)
  await writeFile(join(common, 'packed-refs'), `# pack-refs\n${previous} ${ref}\n`)
  const checkout = await gitCheckout(project, tree)
  if (!checkout) throw new Error('linked worktree did not resolve')
  assert.equal((await readHead(checkout)).head, previous)
  await writeFile(join(common, ref), `${head}\n`)
  assert.equal((await readHead(checkout)).head, head)
  await writeFile(join(gitdir, 'HEAD'), `${previous}\n`)
  assert.equal((await readHead(checkout)).head, previous)
  await writeFile(join(gitdir, 'HEAD'), 'ref: refs/heads/../../../secret\n')
  assert.equal((await readHead(checkout)).head, null)
  await writeFile(join(gitdir, 'gitdir'), `${base}/other/.git\n`)
  assert.equal(await gitCheckout(project, tree), null)
}))

test('watching the parent notices audit creation and atomic receipt replacement and releases on abort', { concurrency: false }, () => fixture(async (root) => {
  const audit = join(root, '.audit')
  const runs = join(audit, 'verify-runs')
  const controller = new AbortController()
  try {
    let changes = 0
    const mount = async (directory: string) => {
      const ready = join(directory, '.watch-ready')
      await attachWatchers([{ root, path: audit }, { root, path: audit, audit: true },
        { root, path: runs, verifyRuns: true }, { root, path: ready }],
        () => { changes += 1 }, controller.signal)
      const start = changes
      for (let i = 0; i < 200 && changes === start; i++) {
        await writeFile(ready, String(i))
        await delay(10)
      }
      assert.ok(changes > start, 'watcher did not mount')
      await delay(50)
    }
    await mount(root)
    const beforeCreation = changes
    await mkdir(audit)
    for (let i = 0; i < 200 && changes === beforeCreation; i++) await delay(10)
    assert.ok(changes > beforeCreation, 'watch did not observe .audit creation')
    await mount(audit)
    const start = changes
    await writeFile(join(audit, '.pending'), '{}')
    await rename(join(audit, '.pending'), join(audit, 'cross-review-active.json'))
    for (let i = 0; i < 200 && changes === start; i++) await delay(10)
    assert.ok(changes > start, 'watch did not observe activity replacement')
    assert.ok((await auditFiles(root)).includes('cross-review-active.json'))
    await delay(30)
    const beforeUpdate = changes
    await writeFile(join(audit, 'cross-review-active.json'), '{"state":"RUNNING"}')
    for (let i = 0; i < 200 && changes === beforeUpdate; i++) await delay(10)
    assert.ok(changes > beforeUpdate, 'watch did not observe the in-place activity update')
    await mkdir(runs)
    for (const path of [join(audit, 'watch-pr-receipt.json'), join(runs, 'drive.json')]) {
      await writeFile(path, '{}')
      await mount(path.endsWith('drive.json') ? runs : audit)
      const beforeWrite = changes
      await writeFile(path, '{"changed":true}')
      for (let i = 0; i < 200 && changes === beforeWrite; i++) await delay(10)
      assert.ok(changes > beforeWrite, 'watch did not observe the in-place evidence update')
    }
    controller.abort()
    await delay(30)
    const stopped = changes
    await rm(join(audit, 'cross-review-active.json'))
    await delay(30)
    assert.equal(changes, stopped)
  } finally {
    controller.abort()
  }
}))

test('audit reads refuse traversal, symlinked projects files and external directory aliases', () => fixture(async (root) => {
  const project = join(root, 'project')
  const external = join(root, 'other')
  await mkdir(project)
  await mkdir(external)
  await writeFile(join(external, 'private.json'), '{"password":"test-secret"}')
  await symlink(external, join(project, '.audit'))
  await symlink(join(external, 'private.json'), join(project, 'symlink.json'))
  assert.equal(await readFile(project, join(project, '.audit/private.json')), null)
  assert.equal(await readFile(project, join(project, 'symlink.json')), null)
  assert.equal(await readFile(project, join(external, 'private.json')), null)
}))

test('a receipt binds the exact project, HEAD, round, tree fingerprint and verify bytes', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  await mkdir(audit)
  const verifyPath = join(audit, 'verify-receipt.json')
  const receiptPath = join(audit, 'cross-review-receipt.json')
  const prePath = join(audit, `cross-review-pre-${head.slice(0, 12)}-${review}.json`)
  const reportPath = join(audit, `cross-review-report-${head.slice(0, 12)}-${review}.md`)
  const vr = JSON.stringify({
    product_head: head, generator: 'orca-kit verify', status: 'PASS', verified_at: verifiedAt,
    checks: [{ name: 'test /private/verify/check', exit_code: 0, duration_ms: 42, status: 'PASS', command: ['show-password'] }]
  })
  const pre = {
    review_id: review, repo: root, head, created_at: verifiedAt, tier: 'L3', author_agent: 'codex',
    reviewer_agent: 'antigravity', report_path: reportPath, tree_sha256: 'c'.repeat(64),
    verify_receipt_sha256: createHash('sha256').update(vr).digest('hex')
  }
  const receipt = { ...pre, verdict: 'PASS', tree_unchanged: true, verified_at: verifiedAt }
  const passReport = 'IMPLICIT_DECISIONS: sk-private\nNOT_COVERED_BY_TESTS: /secret/path\nINDEPENDENT_VERIFICATION: pass\nCROSS_REVIEW_VERDICT: PASS\n'
  await Promise.all([
    writeFile(verifyPath, vr), writeFile(prePath, JSON.stringify(pre)), writeFile(receiptPath, JSON.stringify(receipt)),
    writeFile(reportPath, passReport),
    writeFile(join(audit, 'decisions.tsv'), `ts\tphase\tdecision\twhy\tevidence\tresult\n${verifiedAt}\tdesign\tsk-hidden\twhy\t/file\tPASS\n`)
  ])
  const metrics = parseMetrics({ text: '', partial: false })
  const matched = await readEvidence(root, 'tree', head, metrics)
  assert.equal(matched.crossReview, 'pass')
  assert.equal(matched.verify, 'pass')
  assert.equal(matched.review, 1)
  assert.deepEqual(matched.verifySummary, { name: 'test [本机路径]', exitCode: 0, durationMs: 42, head: 'aaaaaaaa' })
  assert.deepEqual(matched.implicitDecisions, ['[已脱敏]'])
  assert.deepEqual(matched.notCovered, ['[本机路径]'])
  assert.deepEqual(matched.independentVerification, { kind: 'unknown', summary: 'pass' })
  assert.equal(matched.diffScope, null)
  assert.equal(matched.decisions[0].decision, '[已脱敏]')
  assert.equal(matched.decisions[0].why, 'why')
  assert.deepEqual(matched.decisions.map(({ phase, result }) => ({ phase, result })), [{ phase: 'design', result: '通过' }])
  assert.ok(!JSON.stringify(matched).match(/sk-private|sk-hidden|\/secret\/path|show-password/))
  for (const prefix of [
    '文档提及 <script>\n',
    '文档提及 `<script>`\n',
    '<script>\n',
    '- ```行内代码``` after the span\n',
    '    ```只是缩进代码\n',
    '<script>\n```\nCROSS_REVIEW_VERDICT: FAIL\n</script>\n'
  ]) {
    await writeFile(reportPath, prefix + passReport + '另有行内结束标签示例 </script>\n')
    const afterPrefix = await readEvidence(root, 'tree', head, metrics)
    assert.equal(afterPrefix.crossReview, 'pass', prefix)
    assert.deepEqual(afterPrefix.implicitDecisions, matched.implicitDecisions)
    assert.deepEqual(afterPrefix.notCovered, matched.notCovered)
  }
  await writeFile(reportPath, passReport)
  const stale = await readEvidence(root, 'tree', previous, metrics)
  assert.equal(stale.crossReview, 'stale')
  assert.equal(stale.verify, 'stale')
  assert.equal(stale.receiptHead, head.slice(0, 8))
  assert.equal(stale.verifyHead, head.slice(0, 8))
  assert.deepEqual(stale.verifySummary, matched.verifySummary)
  assert.equal(stale.reportRef, null)
  await writeFile(receiptPath, JSON.stringify({ ...receipt,
    implicit_decisions: ['明确边界', '二', '三', '四', '五', '六'],
    not_covered_by_tests: 'receipt clue', independent_verification: 'ENV_BLOCKED: 无外部服务'
  }))
  const passRow = {
    ...pre, status: 'VERIFIED', verdict: 'PASS', tree_unchanged: true, verified_at: verifiedAt,
    not_covered_by_tests: 'metrics clue', prod_added: 0, prod_files: 2
  }
  const withMetrics = async (...rows: (typeof passRow)[]) =>
    readEvidence(root, 'tree', head, parseMetrics({ text: rows.map((row) => JSON.stringify(row)).join('\n'), partial: false }))
  const enriched = await withMetrics(passRow)
  assert.deepEqual(enriched.implicitDecisions, ['明确边界', '二', '三', '四', '五'])
  assert.deepEqual(enriched.notCovered, ['metrics clue'])
  assert.deepEqual(enriched.independentVerification, { kind: 'env-blocked', summary: '无外部服务' })
  assert.deepEqual(enriched.diffScope, { added: 0, files: 2 })
  const unrelated = { ...passRow, review_id: '0123456789ab', verified_at: new Date(Date.parse(verifiedAt) + 10).toISOString() }
  const wrong = await withMetrics(unrelated)
  assert.deepEqual(wrong.notCovered, ['receipt clue'])
  assert.equal(wrong.diffScope, null)
  const interleaved = await withMetrics(passRow, unrelated)
  assert.deepEqual(interleaved.notCovered, enriched.notCovered)
  assert.deepEqual(interleaved.diffScope, enriched.diffScope)
  await writeFile(receiptPath, JSON.stringify({ ...receipt, tree_unchanged: false }))
  assert.equal((await readEvidence(root, 'tree', head, metrics)).crossReview, 'invalid')
  await writeFile(receiptPath, JSON.stringify(receipt))
  await writeFile(verifyPath, vr + '\n')
  assert.equal((await readEvidence(root, 'tree', head, metrics)).crossReview, 'invalid')
  await writeFile(verifyPath, vr)
  await writeFile(prePath, JSON.stringify({ ...pre, verify_receipt_sha256: null }))
  await writeFile(receiptPath, JSON.stringify({ ...receipt, verify_receipt_sha256: null }))
  assert.equal((await readEvidence(root, 'tree', head, metrics)).crossReview, 'invalid')
  await writeFile(receiptPath, JSON.stringify(receipt))
  await writeFile(prePath, JSON.stringify({ ...pre, repo: join(root, 'other') }))
  assert.equal((await readEvidence(root, 'tree', head, metrics)).crossReview, 'invalid')
}))

test('failure excerpts require a bound regular report and only read explicit blocking items', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  await mkdir(audit)
  const suffix = head.slice(0, 12) + '-' + review
  const prePath = join(audit, 'cross-review-pre-' + suffix + '.json')
  const reportPath = join(audit, 'cross-review-report-' + suffix + '.md')
  const pre = { repo: root, head, review_id: review, report_path: reportPath, created_at: verifiedAt,
    tier: 'L3', author_agent: 'codex', reviewer_agent: 'antigravity' }
  const ref = { head, reviewId: review }
  const metrics = parseMetrics({ text: '', partial: false })
  const read = () => readEvidence(root, 'tree', head, metrics)
  const text = [
    '~~~~markdown', '## BLOCKING', '- 伪造语句', '~~~', '- 仍在围栏', '~~~~',
    '- ~~~markdown', '  ## BLOCKING', '  - 列表围栏里的假项目', '  ~~~',
    '## Non-Blocking / Secondary Notes', '- 次要意见', '### BLOCKING', '- 次要子标题',
    '## BLOCKING', '<script>', '- 脚本里的假项目', '</script>',
    '- 核对[输入](/var/private-target)与![截图](/opt/picture)。后续说明不摘取。',
    '1. 隔离 /Users/sample/repo /private/sample/item /tmp/sample/file ghp_fixture。',
    '- ' + '长'.repeat(200), '- 超过三项', '## Other', '- 无关内容', 'CROSS_REVIEW_VERDICT: FAIL'
  ].join('\n')
  await writeFile(reportPath, text)
  assert.equal((await read()).reportRef, null)
  for (const mismatch of [{ report_path: join(audit, '..', 'unbound.md') }, { review_id: 'a'.repeat(12) }, { head: previous }]) {
    await writeFile(prePath, JSON.stringify({ ...pre, ...mismatch }))
    assert.deepEqual((await read()).blockingFindings, [])
    assert.equal(await boundReportPath(root, ref), null)
  }
  await writeFile(prePath, JSON.stringify(pre))
  const evidence = await read()
  assert.deepEqual(evidence.reportRef, ref)
  assert.equal(evidence.crossReview, 'fail')
  assert.equal(evidence.blockingFindings[0], '核对输入与截图。')
  assert.match(evidence.blockingFindings[1], /隔离 ~\/repo \[本机路径\] \[本机路径\] \[已脱敏\]/)
  assert.equal([...evidence.blockingFindings[2]].length, 120)
  assert.equal(evidence.blockingFindings.length, 3)
  assert.equal(await boundReportPath(root, ref), '.audit/cross-review-report-' + suffix + '.md')
  await writeFile(reportPath, '## Secondary\n- 无关意见\nCROSS_REVIEW_VERDICT: FAIL')
  assert.deepEqual((await read()).blockingFindings, [])
  await writeFile(reportPath, [
    '提及 `<script>`', '## BLOCKING',
    '- ```handlers[name](ctx)``` 和 matrix[i][j]。后续说明。',
    '- 核对 `/Users/alice` 和 `/private/tmp/private-file`。',
    '- 保留（输入/输出）与 /pstack-blast-radius，同时核对 **目录**/tmp/fixture。',
    'CROSS_REVIEW_VERDICT: FAIL'
  ].join('\n'))
  const excerpts = await read()
  assert.equal(excerpts.crossReview, 'fail')
  assert.deepEqual(excerpts.blockingFindings, [
    'handlers[name](ctx) 和 matrix[i][j]。',
    '核对 [本机路径] 和 [本机路径]。',
    '保留（输入/输出）与 /pstack-blast-radius，同时核对 目录[本机路径]。'
  ])
  const outside = join(root, 'unbound.md')
  await writeFile(outside, text)
  await rm(reportPath)
  await symlink(outside, reportPath)
  assert.equal((await read()).reportRef, null)
  assert.deepEqual((await read()).blockingFindings, [])
  assert.equal(await boundReportPath(root, ref), null)
}))

test('the circuit unique failure streak survives new HEADs and resets after verified PASS or explicit reset evidence', () => {
  const root = '/repo'
  const mk = (i: number, overrides = {}) => ({
    repo: root, head: i % 2 ? head : previous, review_id: String(i).padStart(12, '0'),
    status: 'REJECTED', verdict: 'FAIL', tree_unchanged: true, verified_at: verifiedAt, ...overrides
  })
  const rows = [mk(1), mk(1), mk(2), mk(3, { repo: '/other' }), mk(4, { status: 'TAMPERED' }), mk(5)]
  const read = (list: Record<string, unknown>[]) => parseMetrics({ text: list.map((row) => JSON.stringify(row)).join('\n'), partial: false })
  assert.equal(circuitFailures(read(rows), root), 3)
  assert.equal(circuitFailures(read(rows), '/repo-without-review-history'), 0)
  const legacy = [mk(1), mk(1), mk(2)].map(({ review_id, ...row }) => row)
  assert.equal(circuitFailures(read(legacy), root), 3)
  assert.equal(circuitFailures(read([...legacy, mk(6, { status: 'VERIFIED', verdict: 'PASS', review_id: undefined })]), root), 0)
  assert.equal(circuitFailures(read([...rows, mk(6, { status: 'VERIFIED', verdict: 'PASS' })]), root), 0)
  assert.equal(circuitFailures(read([...rows, mk(6, { status: 'CIRCUIT_UNLOCK', verdict: 'RESET' }), mk(7)]), root), 1)
  assert.equal(circuitFailures(parseMetrics(null), root), null)
  assert.equal(healthStatus({}, Date.now()), 'unknown')
  assert.equal(healthStatus({ status: 'PASS', orca_ready_ok: true, checked_at: verifiedAt }, Date.now() + 90_000_000), 'stale')
})

test('pstack admission checks bounded file contents and refuses linked markers and config files', () => fixture(async (home) => {
  const project = join(home, 'project')
  const elsewhere = join(home, 'elsewhere')
  const ignore = ignoreReposPath(home)
  await mkdir(project)
  await mkdir(join(elsewhere, 'workflows'), { recursive: true })
  await mkdir(join(home, '.config/orca-pstack-kit'), { recursive: true })
  await writeFile(join(elsewhere, 'AGENTS.md'), 'Orca + pstack')
  await writeFile(join(elsewhere, 'workflows/pr-delivery-guardrail.yml'), '')
  await symlink(join(elsewhere, 'AGENTS.md'), join(project, 'AGENTS.md'))
  await symlink(elsewhere, join(project, '.pstack'))
  await symlink(elsewhere, join(project, '.github'))
  assert.equal(await isPstackProject(project, await readIgnoredProjects(home)), false)
  await rm(join(project, 'AGENTS.md'))
  await writeFile(join(project, 'AGENTS.md'), 'orca-kit'.padEnd(16 * 1024 + 1))
  assert.equal(await isPstackProject(project, await readIgnoredProjects(home)), false)
  await rm(join(project, '.github'))
  await mkdir(join(project, '.github/workflows'), { recursive: true })
  await writeFile(join(project, '.github/workflows/pr-delivery-guardrail.yml'), '')
  assert.equal(await isPstackProject(project, await readIgnoredProjects(home)), true)
  await rm(join(project, '.github'), { recursive: true })
  await rm(join(project, '.pstack'))
  await mkdir(join(project, '.pstack'))
  assert.equal(await isPstackProject(project, await readIgnoredProjects(home)), true)
  await writeFile(ignore, ' # ignore comment\n ~  # current home\n ~/project # path under current home\n')
  assert.deepEqual(await readIgnoredProjects(home), new Set([home, project]))
  assert.equal(await isPstackProject(project, await readIgnoredProjects(home)), false)
  await rm(ignore)
  await symlink(join(elsewhere, 'AGENTS.md'), ignore)
  assert.equal(await readIgnoredProjects(home), null)
  assert.equal(await isPstackProject(project, await readIgnoredProjects(home)), false)
}))

test('every review outcome matches kit streak resets, discarded rounds and unlock counts', () => fixture(async (root) => {
  const cases = [
    ['STARTED', 'PENDING', 'start', null],
    ['REJECTED', 'FAIL', 'fail', 'FAIL'],
    ['REJECTED', 'MISSING_REPORT', 'fail', 'MISSING_REPORT'],
    ['INCOMPLETE', 'MISSING_REPORT', 'void', 'MISSING_REPORT'],
    ['FORMAT_ERROR', 'MISSING_VERDICT', 'void', 'MISSING_VERDICT'],
    ['FORMAT_ERROR', 'MISSING_L3_AUDIT_LINES', 'void', 'MISSING_L3_AUDIT_LINES'],
    ['TAMPERED', 'NONE', 'void', 'TAMPERED'],
    ['HEAD_MISMATCH', 'NONE', 'void', 'HEAD_MISMATCH'],
    ['SAME_FAMILY', 'NONE', 'void', 'SAME_FAMILY'],
    ['UNVERIFIED_PASS', 'PASS', 'void', 'UNVERIFIED_PASS'],
    ['VERIFIED', 'PASS', 'pass', null],
    ['CIRCUIT_UNLOCK', 'RESET', 'reset', null],
    ['CIRCUIT_ACK', 'RESET', 'reset', null]
  ] as const
  const row = (index: number, status: string, verdict: string, extra = {}) => ({
    repo: root, head, status, verdict, tree_unchanged: true,
    verified_at: Date.parse(verifiedAt) + index,
    review_id: String(index).padStart(12, '0'), ...extra
  })
  const fail = row(1, 'REJECTED', 'FAIL')
  const baseline = [row(0, 'CIRCUIT_ACK', 'RESET'), fail, fail]
  const read = (...rows: unknown[]) => parseMetrics({ text: rows.map((item) => JSON.stringify(item)).join('\n'), partial: false })
  for (const [status, verdict, effect, reasonCode] of cases) {
    const next = row(2, status, verdict, {
      tamper_kind: 'untracked_only', reason: 'Bearer private-token /Users/fixture/evidence', action: 'handoff sk-private-secret',
      unlock_number: 2, force_human: true
    })
    const metrics = read(...baseline, next)
    const event = reviewEvents(metrics, root).at(-1)
    assert.deepEqual([event?.details.status, event?.details.verdict, event?.effect, event?.details.reasonCode],
      [status, verdict, effect, reasonCode])
    assert.equal(circuitFailures(metrics, root), effect === 'fail' ? 2 : effect === 'pass' || effect === 'reset' ? 0 : 1)
    const slice = await readEvidence(root, 'fixture', head, metrics)
    assert.equal(slice.unlocksUsed, effect === 'pass' ? 0 : effect === 'reset' ? 2 : 1)
    assert.equal(slice.lastRound?.status, effect === 'reset' ? 'REJECTED' : status)
    if (status === 'TAMPERED') assert.equal(event?.tamperKind, 'untracked_only')
    if (effect === 'reset') {
      assert.equal(event?.details.round, null)
      assert.deepEqual(event?.unlock, { reason: '[已脱敏] ~/evidence', action: 'handoff [已脱敏]', unlockNumber: 2, forceHuman: true })
    }
  }
  assert.equal(reviewEvents(read(row(1, 'VERIFIED', 'PASS', { tree_unchanged: false })), root).length, 0)
  const unlock = row(2, 'CIRCUIT_UNLOCK', 'RESET', { reason: '超'.repeat(200) })
  assert.equal(reviewEvents(read(unlock), root)[0].truncated, true)
  const changedHead = row(3, 'REJECTED', 'FAIL', { head: previous })
  assert.equal(circuitFailures(read(fail, changedHead), root), 2)
  assert.equal(reviewEvents(read(fail, unlock, changedHead), root).at(-1)?.details.round, 2)
  assert.equal(reviewEvents(read(fail, row(2, 'VERIFIED', 'PASS'), changedHead), root).at(-1)?.details.round, 1)

  const failed = JSON.stringify(fail)
  const tail = JSON.stringify(changedHead)
  for (const [input, partial, reason] of [[`clipped\n${tail}`, true, 'size-limit'], [`${failed}\n{corrupt\n${tail}`, false, 'malformed']] as const) {
    const metrics = parseMetrics({ text: input, partial })
    const slice = await readEvidence(root, 'fixture', head, metrics)
    assert.equal(metrics.state, 'partial')
    assert.equal(metrics.reason, reason)
    assert.equal(slice.failures, null)
    assert.equal(slice.failuresLowerBound, 1)
    assert.equal(slice.unlocksUsed, null)
  }
}))

test('applicability binds amended receipts, baseline, active rounds and named checks', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  await mkdir(audit)
  const anchor = head
  const candidate = previous
  const tree = 'c'.repeat(40)
  const suffix = anchor.slice(0, 12) + '-' + review
  const reportPath = join(audit, `cross-review-report-${suffix}.md`)
  const activePath = join(audit, 'cross-review-active.json')
  const doctor = { name: 'doctor', status: 'PASS', exit_code: 0 }
  const drive = { name: 'drive', status: 'PASS', exit_code: 0 }
  const verifyReceipt = { product_head: anchor, product_tree: tree, generator: 'orca-kit verify',
    status: 'PASS', verified_at: verifiedAt, checks: [doctor, drive] }
  const verifyBytes = JSON.stringify(verifyReceipt)
  const pre = { review_id: review, repo: root, head: anchor, git_tree: tree, created_at: verifiedAt, tier: 'L3',
    author_agent: 'codex', reviewer_agent: 'antigravity', report_path: reportPath, tree_sha256: 'd'.repeat(64),
    verify_receipt_sha256: createHash('sha256').update(verifyBytes).digest('hex') }
  const receipt = { ...pre, verified_at: verifiedAt, verdict: 'PASS', tree_unchanged: true,
    independent_execution: 'EXECUTED', independent_result: 'PASS' }
  const writeVerify = (data: object) => writeFile(join(audit, 'verify-receipt.json'), JSON.stringify(data))
  const writeReview = (data: object) => writeFile(join(audit, 'cross-review-receipt.json'), JSON.stringify(data))
  const app = { schema_version: 1, product_head: candidate, product_tree: tree,
    verify: 'tree_reused', cross_review: 'tree_reused', ancestor_status: 'remote_unverified',
    delivery_gaps: ['REMOTE_BASE_UNVERIFIED: restore access to the target remote and rerun pr-check'] }
  const metrics = parseMetrics({ text: '', partial: false })
  const read = (applicability = app) => readEvidence(root, 'tree', candidate, metrics, {
    mainHead: anchor, signal: new AbortController().signal, readApplicability: async () => applicability
  })
  await Promise.all([
    writeVerify(verifyReceipt), writeReview(receipt),
    writeFile(join(audit, `cross-review-pre-${suffix}.json`), JSON.stringify(pre)),
    writeFile(reportPath, 'IMPLICIT_DECISIONS: bounded\nNOT_COVERED_BY_TESTS: remote\nCROSS_REVIEW_VERDICT: PASS\n')
  ])
  const noApp = await readEvidence(root, 'tree', candidate, metrics)
  assert.equal(noApp.verify, 'pending')
  assert.equal(noApp.crossReview, 'pending')
  const wrongHead = await read({ ...app, product_head: anchor })
  assert.equal(wrongHead.verify, 'pending')
  assert.equal(wrongHead.crossReview, 'pending')
  const reused = await read()
  assert.equal(reused.verify, 'pass')
  assert.equal(reused.crossReview, 'pass')
  assert.deepEqual(reused.verifyChecks.map(({ name, status }) => [name, status]), [['doctor', 'PASS'], ['drive', 'PASS']])
  assert.equal(reused.verifyReusedFrom, anchor.slice(0, 8))
  assert.equal(reused.reviewReusedFrom, anchor.slice(0, 8))
  assert.ok(reused.reportRef)
  assert.equal(await boundReportPath(root, reused.reportRef), `.audit/cross-review-report-${suffix}.md`)
  assert.deepEqual(reused.deliveryGaps, [])
  assert.equal(reused.baselineStatus, 'remote_unverified')

  await writeReview({ ...receipt, head: candidate, verified_via_tree_of: anchor })
  assert.equal((await read({ ...app, cross_review: 'exact_head' })).crossReview, 'pass')
  const signed = await readEvidence(root, 'tree', candidate, metrics)
  assert.equal(signed.verify, 'pending')
  assert.equal(signed.crossReview, 'pass')
  assert.equal(signed.reportRef?.anchorHead, anchor)
  const third = 'e'.repeat(40)
  const intermediateMetrics = parseMetrics({ text: JSON.stringify({
    ...receipt, head: candidate, status: 'VERIFIED', prod_added: 7, prod_files: 2
  }), partial: false })
  const amendedAgain = await readEvidence(root, 'tree', third, intermediateMetrics, {
    mainHead: anchor, signal: new AbortController().signal,
    readApplicability: async () => ({ ...app, product_head: third })
  })
  assert.equal(amendedAgain.crossReview, 'pass')
  assert.equal(amendedAgain.reportRef?.anchorHead, anchor)
  assert.deepEqual(amendedAgain.diffScope, { added: 7, files: 2 })
  const stale = await read({ ...app, verify: 'baseline_stale', cross_review: 'baseline_stale' })
  assert.equal(stale.verify, 'stale')
  assert.equal(stale.crossReview, 'stale')
  const behind = await read({ ...app, ancestor_status: 'base_behind' })
  assert.equal(behind.verify, 'stale')
  assert.equal(behind.crossReview, 'stale')
  const exact = { ...app, product_head: anchor, verify: 'exact_head', cross_review: 'exact_head' }
  const readExact = (applicability = exact) => readEvidence(root, 'tree', anchor, metrics, {
    mainHead: anchor, signal: new AbortController().signal, readApplicability: async () => applicability
  })
  await writeReview(receipt)
  assert.equal((await readExact({ ...exact, ancestor_status: 'base_behind' })).crossReview, 'stale')
  await writeReview({ ...receipt, allow_dirty: true })
  assert.equal((await readExact()).crossReview, 'invalid')
  await writeReview(receipt)
  await writeVerify({ ...verifyReceipt, diagnostic_only: true })
  assert.equal((await readExact()).verify, 'invalid')
  await writeVerify(verifyReceipt)
  for (const state of ['STARTING', 'RUNNING', 'UNKNOWN', 'FINISHED']) {
    await writeFile(activePath, JSON.stringify({ review_id: '0123456789ab', head: anchor, state, report_path: reportPath }))
    assert.equal((await readExact()).crossReview, 'pending', state)
  }
  for (const state of ['REJECTED', 'VERIFIED']) {
    await writeFile(activePath, JSON.stringify({ review_id: '0123456789ab', head: anchor, state, report_path: reportPath }))
    assert.equal((await readEvidence(root, 'tree', anchor, metrics)).crossReview, 'pending', state)
  }
  await writeFile(activePath, '{')
  assert.equal((await readExact()).crossReview, 'invalid')
  await rm(join(audit, 'cross-review-receipt.json'))
  await writeFile(activePath, JSON.stringify({ review_id: review, head: anchor, state: 'RUNNING', report_path: reportPath }))
  const running = await readExact({ ...exact, cross_review: 'missing',
    delivery_gaps: ['Missing required cross-review receipt', 'REMOTE_BASE_UNVERIFIED: offline fixture'] })
  assert.equal(running.crossReview, 'pending')
  assert.deepEqual(running.deliveryGaps, [])
  await rm(activePath)
  await writeReview(receipt)

  for (const [status, exit_code, assessment] of [['FAIL', 1, 'fail'], ['RUNNING', null, 'pending']] as const) {
    await writeVerify({ ...verifyReceipt, status: 'FAIL', checks: [doctor, { ...drive, status, exit_code }] })
    const evidence = await readExact()
    assert.equal(evidence.verify, assessment)
    assert.equal(evidence.verifySummary?.name, 'drive')
    assert.equal(evidence.verifySummary?.exitCode, exit_code)
    assert.deepEqual(evidence.verifyChecks.map(({ name, status }) => [name, status]), [['doctor', 'PASS'], ['drive', status]])
  }
  await writeVerify(verifyReceipt)
  for (const tier of ['L2', 'L3']) {
    await writeFile(join(audit, `cross-review-pre-${suffix}.json`), JSON.stringify({ ...pre, tier }))
    for (const [independent_execution, independent_result] of [
      ['ENV_BLOCKED', 'NOT_RUN'], ['STATIC_ONLY', 'NOT_RUN'], ['UNREPORTED', 'NOT_RUN'],
      ['EXECUTED', 'INCONCLUSIVE'], ['EXECUTED', 'FAIL']
    ]) {
      await writeReview({ ...receipt, tier, independent_execution, independent_result, prod_added: 3, prod_files: 1 })
      const evidence = await readExact({ ...exact, delivery_gaps: ['extra gap /private/example'] })
      assert.equal(evidence.crossReview, 'pass')
      assert.equal(evidence.independentVerification?.execution, independent_execution)
      assert.equal(evidence.independentVerification?.result, independent_result)
      assert.deepEqual(evidence.diffScope, { added: 3, files: 1 })
      assert.ok(evidence.deliveryGaps.some((gap) => gap.includes(independent_execution)))
      assert.ok(evidence.deliveryGaps.includes('extra gap [本机路径]'))
    }
    await writeReview({ ...receipt, tier, explore: true })
    assert.ok((await readExact()).deliveryGaps.some((gap) => gap.includes('探索')))
  }
}))

test('bound verification distinguishes check gaps from malformed receipts and merges pr-check gaps', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  await mkdir(audit)
  const path = join(audit, 'verify-receipt.json')
  const base = {
    product_head: head, generator: 'orca-kit verify', verified_at: verifiedAt, status: 'FAIL',
    checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }]
  }
  const stale = { name: 'drive', stale_head: previous, exit_code: 0 }
  const app = { schema_version: 1, product_head: head, verify: 'exact_head', cross_review: 'missing' }
  const metrics = parseMetrics({ text: '', partial: false })
  const read = (delivery_gaps: string[] = [], verify = app.verify, cross_review_errors: string[] = []) =>
    readEvidence(root, 'tree', head, metrics, {
      mainHead: head, signal: new AbortController().signal,
      readApplicability: async () => ({ ...app, verify, delivery_gaps, cross_review_errors })
    })
  const write = (fields: object) => writeFile(path, JSON.stringify({ ...base, ...fields }))

  for (const [fields, label] of [
    [{ missing_checks: ['drive'] }, '缺失检查 · drive'],
    [{ stale_checks: [stale] }, '过期检查 · drive']
  ] as const) {
    await write(fields)
    const evidence = await read()
    assert.equal(evidence.verify, 'fail')
    assert.deepEqual(evidence.deliveryGaps, [label])
    assert.deepEqual(evidence.verifyChecks.map(({ name, status }) => [name, status]), [['doctor', 'PASS']])
    assert.deepEqual(evidence.timeline.map(({ kind }) => kind), ['verify-fail'])
    await write({ ...fields, status: 'PASS' })
    const forged = await read(['MISSING_CHECKS=drive'])
    assert.equal(forged.verify, 'invalid')
    assert.deepEqual(forged.deliveryGaps, [])
  }
  for (const fields of [
    { missing_checks: 'drive' }, { missing_checks: [3] }, { missing_checks: [' '] },
    { stale_checks: stale }, { stale_checks: [{}] }, { stale_checks: [{ name: '' }] }
  ]) {
    await write(fields)
    assert.equal((await read()).verify, 'invalid', JSON.stringify(fields))
  }

  const reviewGaps = [
    'Stale cross-review receipt: recorded candidate HEAD/tree does not match the target HEAD',
    'Pending newer unverified cross-review round (review_id=aabbccddeeff)',
    'Cross-review receipt verify_receipt_sha256 mismatch (rerun review after verifying)'
  ]
  const attributed = 'Review authorization changed'
  const checkErrors = [
    "Verification receipt status must be PASS (got 'FAIL')",
    'Verification check[1] must have a command, exit_code=0 and status=PASS'
  ]
  const upstream = [
    'MISSING_CHECKS=drive,unit',
    "MISSING_CHECKS=['drive', 'unit']",
    `STALE_CHECKS=[{'name': 'drive', 'stale_head': '${previous}', 'exit_code': 0}]`,
    ...checkErrors, ...reviewGaps, attributed,
    'REMOTE_BASE_UNVERIFIED: offline fixture', 'BASE_BEHIND: old base',
    'Missing required cross-review receipt', 'Missing required verification receipt',
    'extra gap /private/example', 'extra gap /private/other'
  ]
  const expected = ['缺失检查 · unit', '过期检查 · drive', 'extra gap [本机路径]']
  await write({ missing_checks: ['drive', 'unit'], stale_checks: [stale] })
  assert.deepEqual((await read(upstream, app.verify, [attributed])).deliveryGaps, expected)
  assert.deepEqual((await read(upstream, 'baseline_stale')).deliveryGaps, [])
  const changed = await readEvidence(root, 'tree', head, metrics, {
    mainHead: head, signal: new AbortController().signal,
    readApplicability: async () => {
      await write({ status: 'PASS' })
      return { ...app, delivery_gaps: upstream }
    }
  })
  assert.equal(changed.verify, 'pending')
  assert.deepEqual(changed.deliveryGaps, ['本机验审适用性待复核'])

  const legacy = await read(upstream, app.verify, [attributed])
  assert.equal(legacy.verify, 'fail')
  assert.deepEqual(legacy.deliveryGaps, expected)
  assert.deepEqual((await read(reviewGaps)).deliveryGaps, [])
  assert.equal((await read()).verify, 'pass')

  for (const [status, exit_code, assessment] of [['FAIL', 1, 'fail'], ['RUNNING', null, 'pending']] as const) {
    await write({ checks: [...base.checks, { name: 'drive', status, exit_code }], missing_checks: ['drive'] })
    const activeCheck = await read(['MISSING_CHECKS=drive', ...checkErrors])
    assert.equal(activeCheck.verify, assessment)
    assert.deepEqual(activeCheck.deliveryGaps, [])
  }
  await write({ checks: [{ name: 'doctor', status: 'FAIL', exit_code: 1 }] })
  assert.deepEqual((await read(checkErrors)).deliveryGaps, [])
}))

test('same HEAD dirt and unavailable or blocked Kit revoke matching receipts on the next read', () => fixture(async (home) => {
  const kit = join(home, 'ops/orca-pstack-kit/bin/orca-kit')
  await mkdir(join(kit, '..'), { recursive: true })
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await writeFile(kit, 'fixture', { mode: 0o755 })
  await symlink(kit, join(home, '.local/bin/orca-kit'))
  const root = join(home, 'tree')
  await mkdir(root)
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd: root, env: cliEnvironment(home), encoding: 'utf8'
  }).trim()
  git('init', '-q')
  await writeFile(join(root, 'README.md'), 'clean\n')
  git('add', 'README.md')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture')
  const candidate = git('rev-parse', 'HEAD')
  const audit = join(root, '.audit')
  await mkdir(audit)
  const verify = JSON.stringify({ generator: 'orca-kit verify', product_head: candidate,
    verified_at: verifiedAt, status: 'PASS', checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }] })
  const suffix = candidate.slice(0, 12) + '-' + review
  const report = join(audit, `cross-review-report-${suffix}.md`)
  const pre = { review_id: review, repo: root, head: candidate, created_at: verifiedAt, tier: 'L2',
    author_agent: 'codex', reviewer_agent: 'antigravity', report_path: report, tree_sha256: 'd'.repeat(64),
    verify_receipt_sha256: createHash('sha256').update(verify).digest('hex') }
  await Promise.all([
    writeFile(join(audit, 'verify-receipt.json'), verify),
    writeFile(join(audit, `cross-review-pre-${suffix}.json`), JSON.stringify(pre)),
    writeFile(join(audit, 'cross-review-receipt.json'), JSON.stringify({
      ...pre, verified_at: verifiedAt, verdict: 'PASS', tree_unchanged: true
    })),
    writeFile(report, 'CROSS_REVIEW_VERDICT: PASS\n')
  ])
  let calls = 0
  let blocked = false
  const reader = createApplicabilityReader(home, (_file, args, opts, callback) => {
    if (args[2] === '/usr/bin/git') return execFile(args[2], args.slice(3), opts, callback)
    calls += 1
    callback(blocked ? Object.assign(new Error(), { code: 2 }) : null, JSON.stringify({
      applicability: { schema_version: 1, product_head: blocked ? null : candidate,
        verify: 'exact_head', cross_review: 'exact_head' },
      delivery_gaps: blocked ? ['DISPATCH_AUTHORIZATION_INVALID: fixture path /private/secret'] : []
    }), '')
  })
  const metrics = parseMetrics({ text: '', partial: false })
  const options = { mainHead: previous, signal: new AbortController().signal, readApplicability: reader }
  const read = () => readEvidence(root, 'tree', candidate, metrics, options)
  async function expect(assessment: string) {
    const evidence = await read()
    assert.deepEqual([evidence.verify, evidence.crossReview], [assessment, assessment])
    return evidence
  }
  await expect('pass')
  await writeFile(join(audit, 'scratch.txt'), 'audit only')
  await expect('pass')
  assert.equal(calls, 1)
  await writeFile(join(root, 'README.md'), 'dirty')
  await expect('invalid')
  git('add', 'README.md')
  await expect('invalid')
  git('restore', '--staged', '--worktree', 'README.md')
  await expect('pass')
  git('mv', 'README.md', '.audit/moved.md')
  await expect('invalid')
  git('mv', '.audit/moved.md', 'README.md')
  await expect('pass')
  await writeFile(join(root, 'new.txt'), 'product')
  await expect('invalid')
  await rm(join(root, 'new.txt'))
  await expect('pass')
  const missing = await readEvidence(root, 'tree', candidate, metrics, {
    ...options, readApplicability: async () => null
  })
  assert.deepEqual([missing.verify, missing.crossReview], ['pending', 'pending'])
  const missingContext = await readEvidence(root, 'tree', candidate, metrics, { ...options, requiresDispatch: true })
  assert.deepEqual([missingContext.verify, missingContext.crossReview], ['invalid', 'invalid'])
  assert.match(missingContext.deliveryGaps.join(' '), /DISPATCH_AUTHORIZATION_MISSING/)
  await writeFile(join(audit, 'dispatch-context.json'), '{"tier":"L2","issue_ref":null}')
  await expect('pass')
  blocked = true
  reader.invalidate?.()
  const authorization = await expect('invalid')
  assert.match(authorization.deliveryGaps.join(' '), /DISPATCH_AUTHORIZATION_INVALID/)
  assert.doesNotMatch(authorization.deliveryGaps.join(' '), /private|secret/)
  await writeFile(join(audit, 'dispatch-context.json'), '{"tier":"broken"}')
  await expect('invalid')
}))

test('dirt revokes existing receipts but preserves unstarted and rejected review states', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  const suffix = head.slice(0, 12) + '-' + review
  const report = join(audit, `cross-review-report-${suffix}.md`)
  await mkdir(audit)
  await writeFile(join(audit, 'verify-receipt.json'), JSON.stringify({
    generator: 'orca-kit verify', product_head: head, verified_at: verifiedAt,
    status: 'PASS', checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }]
  }))
  const read = (metrics = parseMetrics({ text: '', partial: false })) => readEvidence(root, 'tree', head, metrics, {
    mainHead: previous, signal: new AbortController().signal,
    readApplicability: async () => ({
      schema_version: 1, product_head: head, worktree_dirty: true,
      verify: 'diagnostic_dirty', cross_review: 'diagnostic_dirty'
    })
  })
  const unstarted = await read()
  assert.deepEqual([unstarted.verify, unstarted.crossReview], ['invalid', 'unknown'])
  assert.match(unstarted.deliveryGaps.join(' '), /未提交的产品改动/)

  const round = { review_id: review, head, repo: root, tier: 'L2', report_path: report }
  await Promise.all([
    writeFile(join(audit, `cross-review-pre-${suffix}.json`), JSON.stringify({
      ...round, author_agent: 'codex', reviewer_agent: 'pi', created_at: verifiedAt
    })),
    writeFile(join(audit, 'cross-review-active.json'), JSON.stringify({ ...round, state: 'REJECTED' })),
    writeFile(report, '## Blocking Findings\n- Update the documented boundary.\n\nCROSS_REVIEW_VERDICT: FAIL\n')
  ])
  const rejected = await read(parseMetrics({ text: JSON.stringify({
    ...round, status: 'REJECTED', verdict: 'FAIL', verified_at: verifiedAt
  }), partial: false }))
  assert.deepEqual([rejected.verify, rejected.crossReview], ['invalid', 'fail'])
  assert.deepEqual(rejected.blockingFindings, ['Update the documented boundary.'])
  assert.equal(rejected.lastRound?.status, 'REJECTED')
}))

test('breaker uses the newest counted failure and scopes resets, quota and rounds to the issue', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  await mkdir(audit)
  const context = join(audit, 'dispatch-context.json')
  await writeFile(context, '{"issue_ref":" # 31A "}')
  const row = (id: number, issue: string, extra = {}) => ({ repo: root, review_id: String(id).padStart(12, '0'),
    issue_ref: issue, status: 'REJECTED', verdict: 'FAIL', verified_at: verifiedAt, ...extra })
  const read = (...rows: ReturnType<typeof row>[]) => readEvidence(root, 'tree', head,
    parseMetrics({ text: rows.map((item) => JSON.stringify(item)).join('\n'), partial: false }))
  const first = row(1, '31a', { premise_suspect: 'The gate assumes a cached verdict always applies.' })
  const foreign = row(3, '#30')
  for (const premise_suspect of ['NONE', '<placeholder>', '无前提冲突', undefined]) {
    const evidence = await read(first, row(2, '#31a', { premise_suspect }), foreign)
    assert.equal(evidence.failures, 2)
    assert.equal(evidence.circuitOpen, false)
    assert.equal(evidence.events.at(-1)?.details.round, 2)
  }
  const second = row(2, '#31a', { premise_suspect: 'The cache outlives the verification inputs.' })
  const evidence = await read(first, second, second, row(4, '#30', { status: 'VERIFIED', verdict: 'PASS' }),
    row(5, '#30', { status: 'CIRCUIT_UNLOCK' }), row(6, '#30', { status: 'CIRCUIT_ACK' }))
  assert.deepEqual([evidence.failures, evidence.circuitOpen, evidence.unlocksUsed], [2, true, 0])
  for (const [premise_suspect, circuitOpen] of [['NONE', false], ['Newest failure questions the premise', true]] as const) {
    const tail = [first, row(2, '#31a', { premise_suspect }), foreign].map((entry) => JSON.stringify(entry)).join('\n')
    const partial = parseMetrics({ text: `{corrupt\n${tail}`, partial: false })
    const partialEvidence = await readEvidence(root, 'tree', head, partial)
    assert.deepEqual([partialEvidence.failures, partialEvidence.failuresLowerBound, partialEvidence.circuitOpen,
      partialEvidence.unlocksUsed], [null, 2, circuitOpen, null])
  }
  await writeFile(context, '{"issue_ref":31}')
  const damaged = await read(first, second, foreign)
  assert.deepEqual([damaged.failures, damaged.circuitOpen, damaged.unlocksUsed], [null, false, null])
}))

test('the applicability reader runs the trusted local kit with no network Git transports and caches by inputs', () => fixture(async (home) => {
  const bin = join(home, 'ops/orca-pstack-kit/bin')
  const installed = join(home, '.local/bin')
  const executable = join(bin, 'orca-kit')
  const root = join(home, 'repo')
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(installed, { recursive: true }), mkdir(root)])
  await writeFile(executable, 'test fixture')
  await chmod(executable, 0o755)
  await symlink(executable, join(installed, 'orca-kit'))
  let calls = 0
  let code = 1
  let base: string[] = []
  const read = createApplicabilityReader(home, (file, args, options, callback) => {
    if (args[2] === '/usr/bin/git') {
      assert.equal(file, '/usr/bin/sandbox-exec')
      assert.deepEqual(args.slice(3), ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-uall', '-z'])
      assert.equal(options.env?.GIT_OPTIONAL_LOCKS, '0')
      callback(null, '', '')
      return
    }
    calls += 1
    assert.equal(file, '/usr/bin/sandbox-exec')
    assert.deepEqual(args, ['-p', '(version 1) (allow default) (deny network*)', executable, 'pr-check', '--repo', root, '--head', head,
      ...base,
      '--frozen-manifest', join(root, '.audit/verify-receipt.json'),
      '--cross-review-receipt', join(root, '.audit/cross-review-receipt.json'),
      '--require-manifest', '--require-pass', '--require-cross-review'])
    assert.equal(options.shell, false)
    assert.equal(options.cwd, root)
    assert.equal(options.env?.GIT_ALLOW_PROTOCOL, 'file')
    assert.equal(options.env?.GIT_OPTIONAL_LOCKS, '0')
    assert.equal(options.env?.GH_TOKEN, undefined)
    assert.equal(options.env?.SSH_AUTH_SOCK, undefined)
    callback(code ? Object.assign(new Error('pr-check returned gaps'), { code }) : null, JSON.stringify({
      applicability: { schema_version: 1, product_head: head, verify: 'tree_reused' },
      delivery_gaps: ['MISSING_CHECKS=drive', 'Review authorization changed'],
      checks: { cross_review_receipt: { errors: ['Review authorization changed'] } }
    }), '')
  })
  const { signal } = new AbortController()
  const inputs = { root, head, mainHead: head, fingerprint: 'v1', hasVerify: true, hasReview: true }
  const first = await Promise.all([read(inputs, signal), read(inputs, signal)])
  assert.deepEqual(first[0]?.delivery_gaps, ['MISSING_CHECKS=drive', 'Review authorization changed'])
  assert.deepEqual(first[0]?.cross_review_errors, ['Review authorization changed'])
  assert.deepEqual(first[0], first[1])
  assert.equal(calls, 1)
  assert.equal((await read({ ...inputs, mainHead: previous }, signal))?.verify, 'tree_reused')
  assert.equal(calls, 2)
  assert.equal((await read({ ...inputs, fingerprint: 'v2' }, signal))?.product_head, head)
  assert.equal(calls, 3)
  await chmod(executable, 0o775)
  assert.equal(await read({ ...inputs, fingerprint: 'v2' }, signal), null)
  assert.equal(calls, 3)
  await chmod(executable, 0o755)
  code = 124
  assert.equal(await read({ ...inputs, fingerprint: 'v3' }, signal), null)
  code = 0
  assert.equal((await read({ ...inputs, fingerprint: 'v3' }, signal))?.verify, 'tree_reused')
  assert.equal(calls, 5)
  base = ['--base', 'refs/heads/release/train']
  assert.equal((await read({ ...inputs, fingerprint: 'v3', baseRef: base[1] }, signal))?.verify, 'tree_reused')
  assert.equal(calls, 6)
  assert.equal(await read({ ...inputs, fingerprint: 'v3', baseRef: 'refs/heads/../--pr' }, signal), null)
  assert.equal(calls, 6)
}))

test('a declared stacked baseline ref invalidates applicability without moving main or the candidate', () => fixture(async (root) => {
  const commonGit = join(root, '.git')
  const ref = join(commonGit, 'refs/heads/release/train')
  const audit = join(root, '.audit')
  await Promise.all([mkdir(join(commonGit, 'refs/heads/release'), { recursive: true }), mkdir(audit)])
  await Promise.all([
    writeFile(ref, head),
    writeFile(join(audit, 'dispatch-context.json'), JSON.stringify({ base_branch: 'refs/heads/release/train' })),
    writeFile(join(audit, 'verify-receipt.json'), JSON.stringify({
      product_head: head, generator: 'orca-kit verify', status: 'PASS', verified_at: verifiedAt,
      explicit_base_ref: 'refs/heads/release/train', target_branch: 'refs/heads/release/train',
      checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }]
    }))
  ])
  const fingerprints: string[] = []
  const options = {
    mainHead: head, commonGit, signal: new AbortController().signal,
    async readApplicability({ fingerprint, baseRef }: { fingerprint: string; baseRef?: string }) {
      assert.equal(baseRef, 'refs/heads/release/train')
      fingerprints.push(fingerprint)
      return { schema_version: 1, product_head: head, verify: fingerprints.length === 1 ? 'exact_head' : 'baseline_stale' }
    }
  }
  const read = () => readEvidence(root, 'tree', head, parseMetrics({ text: '', partial: false }), options)
  const before = await read()
  assert.equal(before.verify, 'pass')
  assert.deepEqual(before.baselineRefs, [ref])
  await writeFile(ref, previous)
  assert.equal((await read()).verify, 'stale')
  assert.notEqual(fingerprints[0], fingerprints[1])
}))

test('an active round suppresses older reports while keeping conclusions from its own report', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  const suffix = `${head.slice(0, 12)}-${review}`
  const reportPath = join(audit, `cross-review-report-${suffix}.md`)
  const active = { review_id: review, head, report_path: reportPath, started_at: verifiedAt }
  const activePath = join(audit, 'cross-review-active.json')
  const writeActive = (state: string, identity = active) => writeFile(activePath, JSON.stringify({ ...identity, state }))
  const read = (metrics = parseMetrics({ text: '', partial: false })) => readEvidence(root, 'tree', head, metrics, {
    mainHead: previous, signal: new AbortController().signal,
    readApplicability: async () => ({ schema_version: 1, product_head: head, cross_review: 'missing' })
  })
  const failText = '## BLOCKING\n- 当前轮次发现阻塞项。\nCROSS_REVIEW_VERDICT: FAIL\n'
  await mkdir(audit)
  await writeFile(join(audit, `cross-review-pre-${suffix}.json`), JSON.stringify({
    ...active, repo: root, author_agent: 'codex', reviewer_agent: 'antigravity', tier: 'L3', created_at: verifiedAt
  }))
  for (const [state, reportText, expected] of [
    ['RUNNING', failText, 'fail'],
    ['FINISHED', failText, 'fail'],
    ['RUNNING', '报告编写中', 'pending'],
    ['FINISHED', '报告缺少结论', 'invalid'],
    ['FINISHED', 'CROSS_REVIEW_VERDICT: PASS\n', 'pending']
  ]) {
    await Promise.all([writeActive(state), writeFile(reportPath, reportText)])
    const evidence = await read()
    assert.equal(evidence.crossReview, expected, state + ' ' + reportText)
    assert.equal(evidence.failures, 0)
    assert.equal(evidence.reportRef?.reviewId, review)
  }
  await writeFile(reportPath, failText)
  await writeActive('STARTING', { ...active, review_id: '0123456789ab' })
  const rejected = parseMetrics({ text: JSON.stringify({
    ...active, repo: root, tier: 'L3', status: 'REJECTED', verdict: 'FAIL', verified_at: Date.now()
  }), partial: false })
  const next = await read(rejected)
  assert.equal(next.crossReview, 'pending')
  assert.equal(next.report, null)
  assert.equal(next.reportRef, null)
  assert.deepEqual(next.blockingFindings, [])
  assert.equal(next.lastRound?.status, 'STARTED')
  assert.equal(next.failures, 1)
}))

test('dispatch policy and inactive rounds retire old reports while preserving review history', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  await mkdir(audit)
  const suffix = `${head.slice(0, 12)}-${review}`
  const path = join(audit, `cross-review-report-${suffix}.md`)
  const pre = {
    review_id: review, head, repo: root, report_path: path, created_at: verifiedAt,
    author_agent: 'codex', reviewer_agent: 'antigravity', tier: 'L2', policy_revision: 1, issue_ref: '31b'
  }
  const context = { tier: 'L2', policy_revision: 1, issue_ref: '#31b' }
  const setContext = (changes: object) => writeFile(join(audit, 'dispatch-context.json'), JSON.stringify({ ...context, ...changes }))
  const setActive = (state: string) => writeFile(join(audit, 'cross-review-active.json'), JSON.stringify({ ...pre, state }))
  const setPre = (fields: object = {}) => writeFile(join(audit, `cross-review-pre-${suffix}.json`), JSON.stringify({ ...pre, ...fields }))
  const metrics = parseMetrics({ text: '', partial: false })
  const read = (rows = metrics) => readEvidence(root, 'tree', head, rows)
  await setPre()
  await setContext({})
  await setActive('FINISHED')
  await writeFile(path, 'CROSS_REVIEW_VERDICT: PASS\n')
  assert.equal((await read()).report?.verdict, 'pass')
  for (const changes of [{ tier: 'L3' }, { policy_revision: 2 }, { issue_ref: '#32' }]) {
    await setContext(changes)
    const evidence = await read()
    assert.equal(evidence.tier, changes.tier ?? 'L2')
    assert.equal(evidence.report, null)
    assert.equal(evidence.reportRef, null)
    assert.equal(evidence.reviewRestartRequired, true)
    assert.ok(evidence.timeline.some(({ kind }) => kind === 'review-start'))
  }
  await setContext({ tier: 'L3' })
  const reconciled = parseMetrics({ text: JSON.stringify({
    ...pre, status: 'UNVERIFIED_PASS', verdict: 'PASS', verified_at: Date.now()
  }), partial: false })
  const restarted = await read(reconciled)
  assert.equal(restarted.reviewRestartRequired, true)
  assert.equal(restarted.crossReview, 'unknown')
  assert.equal(restarted.lastRound?.status, 'UNVERIFIED_PASS')
  assert.equal(restarted.report, null)
  await setContext({})
  for (const state of ['CANCELLED', 'FAILED_START', 'SUPERSEDED']) {
    await setActive(state)
    assert.equal((await read()).reviewRestartRequired, true, state)
    assert.equal((await read()).report, null, state)
    await setActive('FINISHED')
    await setPre({ state })
    assert.equal((await read()).reviewRestartRequired, true, `pre ${state}`)
    await setPre()
  }

  const formatError = { ...pre, status: 'FORMAT_ERROR', verdict: 'MISSING_EXPLICIT_INDEPENDENT_VERIFICATION', verified_at: Date.now() }
  const formatMetrics = parseMetrics({ text: JSON.stringify(formatError), partial: false })
  for (const [state, rows] of [['REJECTED', metrics], ['FINISHED', formatMetrics]] as const) {
    await setActive(state)
    const evidence = await read(rows)
    assert.equal(evidence.lastRound?.verdict, formatError.verdict)
    assert.equal(evidence.failures, 0)
  }

  const attributed = parseMetrics({ partial: false, text: JSON.stringify({
    ...formatError, new_findings_count: 0, prior_blocking_resolved: false,
    premise_suspect: '/Users/private/account/plan ghp_example-secret ' + '前提'.repeat(200)
  }) })
  const [event] = reviewEvents(attributed, root)
  assert.equal(event.details.attribution?.newFindingsCount, 0)
  assert.equal(event.details.attribution?.priorBlockingResolved, false)
  const premise = event.details.attribution?.premiseSuspect ?? ''
  assert.match(premise, /\[已脱敏\]/)
  assert.doesNotMatch(premise, /Users\/private|ghp_example/)
  assert.ok(Buffer.byteLength(premise) <= 240)
}))

test('dispatch is available before receipts and only matching live runs surface without an aggregate', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  const runs = join(audit, 'verify-runs')
  await mkdir(runs, { recursive: true })
  const context = join(audit, 'dispatch-context.json')
  const metrics = parseMetrics({ text: '', partial: false })
  const read = () => readEvidence(root, 'tree', head, metrics)
  await writeFile(context, JSON.stringify({ tier: 'L3', required_checks: ['drive', 'unit'] }))
  assert.deepEqual((await read()).deliveryGaps, ['缺失检查 · drive、unit'])
  const drive = { name: 'drive', product_head: head, status: 'RUNNING', exit_code: null }
  await writeFile(join(runs, 'drive.json'), JSON.stringify(drive))
  await writeFile(join(runs, 'doctor.json'), JSON.stringify({ ...drive, name: 'doctor', status: 'PASS', exit_code: 0 }))
  await writeFile(join(runs, 'unit.json'), JSON.stringify({ ...drive, name: 'unit', product_head: previous }))
  await writeFile(join(runs, 'wrong.json'), JSON.stringify({ ...drive, name: 'wrong', exit_code: 0 }))
  let evidence = await read()
  assert.equal(evidence.verify, 'pending')
  assert.deepEqual(evidence.verifyChecks.map(({ name, status }) => [name, status]), [['drive', 'RUNNING']])
  assert.deepEqual(evidence.deliveryGaps, ['缺失检查 · unit'])
  assert.ok(!evidence.timeline.some(({ kind }) => kind === 'verify-pass'))

  const baseline = { product_tree: '1'.repeat(40), base_commit: '2'.repeat(40), base_tree: '3'.repeat(40), target_branch: 'refs/heads/main' }
  await writeFile(context, JSON.stringify({ tier: 'L3', base_branch: 'main', required_checks: ['drive'] }))
  await rm(join(runs, 'unit.json'))
  await writeFile(join(runs, 'drive.json'), JSON.stringify({ ...drive, ...baseline, product_head: previous, target_branch: 'main' }))
  const sameTree = (base_commit: string, target_branch = baseline.target_branch) => readEvidence(root, 'tree', head, metrics, {
    mainHead: head, signal: new AbortController().signal,
    readApplicability: async ({ baseRef }) => {
      assert.equal(baseRef, 'refs/heads/main')
      return { schema_version: 1, product_head: head, ...baseline, base_commit, target_branch }
    }
  })
  assert.equal((await sameTree(baseline.base_commit)).verify, 'pending')
  assert.equal((await sameTree(previous)).verify, 'unknown')
  assert.equal((await sameTree(baseline.base_commit, 'refs/remotes/origin/main')).verify, 'unknown')

  const external = join(root, 'external.json')
  await writeFile(external, JSON.stringify({ ...drive, name: 'hardlink' }))
  await link(external, join(runs, 'hardlink.json'))
  await symlink(external, join(runs, 'symlink.json'))
  assert.deepEqual((await read()).verifyChecks, [])

  const renamed = join(audit, 'moved')
  await rename(runs, renamed)
  await symlink(renamed, runs, 'dir')
  evidence = await read()
  assert.equal(evidence.verify, 'unknown')
  assert.deepEqual(evidence.verifyChecks, [])
}))

test('explore is recognized from context before receipts and from historical review receipts', () => fixture(async (root) => {
  const audit = join(root, '.audit')
  await mkdir(audit)
  const metrics = parseMetrics({ text: '', partial: false })
  const read = () => readEvidence(root, 'tree', head, metrics)
  const context = join(audit, 'dispatch-context.json')
  await writeFile(context, JSON.stringify({ tier: 'explore' }))
  assert.equal((await read()).explore, true)
  await writeFile(join(audit, 'verify-receipt.json'), JSON.stringify({
    product_head: head, generator: 'orca-kit verify', verified_at: verifiedAt, status: 'PASS',
    checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }]
  }))
  assert.equal((await read()).verify, 'pass')
  assert.equal((await read()).explore, true)
  await rm(context)
  await writeFile(join(audit, 'cross-review-receipt.json'), JSON.stringify({ head, explore: true }))
  assert.equal((await read()).explore, true)
}))
