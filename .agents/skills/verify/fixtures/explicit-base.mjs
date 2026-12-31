import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseMetrics, readEvidence } from '../../../../src/evidence.ts'
import { createApplicabilityReader, kitEnvironment, PROFILE, SANDBOX, trustedKit } from '../../../../src/kit.ts'
import { HOME } from '../../../../src/local.ts'

export async function explicitBaseFixtures(output) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'panel-explicit-base-')))
  try {
    const installed = await trustedKit(HOME)
    assert.ok(installed, 'Drive requires the trusted local orca-kit')
    const kit = join(home, 'ops/orca-pstack-kit/bin/orca-kit')
    await mkdir(dirname(kit), { recursive: true })
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await cp(installed, kit)
    await cp(join(dirname(installed), '../orca_kit'), join(dirname(kit), '../orca_kit'), { recursive: true })
    await symlink(kit, join(home, '.local/bin/orca-kit'))
    const root = join(home, 'candidate')
    const remote = join(home, 'origin.git')
    await mkdir(root)
    const env = { ...kitEnvironment(home), GIT_CONFIG_NOSYSTEM: '1' }
    const run = (file, args, statuses = [0]) => {
      const proc = spawnSync(SANDBOX, ['-p', PROFILE, file, ...args], { cwd: root, env, encoding: 'utf8', timeout: 10_000 })
      assert.ok(statuses.includes(proc.status), proc.error ?? proc.stderr ?? proc.stdout)
      return proc.stdout.trim()
    }
    const git = (...args) => run('/usr/bin/git', args)
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Panel fixture')
    git('config', 'user.email', 'panel@example.test')
    git('init', '-q', '--bare', remote)
    git('remote', 'add', 'origin', remote)
    const commit = async (body) => {
      await writeFile(join(root, 'product.txt'), body)
      git('add', 'product.txt')
      git('commit', '-qm', body)
      return git('rev-parse', 'HEAD')
    }
    await writeFile(join(root, '.gitignore'), '/.audit/\n')
    git('add', '.gitignore')
    const shared = await commit('shared')
    const local = await commit('local')
    git('switch', '-qc', 'remote-fixture', shared)
    const tracked = await commit('remote')
    git('push', '-q', 'origin', 'HEAD:refs/heads/main')
    git('switch', '-qc', 'candidate', 'main')
    const localAdvance = await commit('candidate parent')
    const head = await commit('candidate')

    const audit = join(root, '.audit')
    const verifyPath = join(audit, 'verify-receipt.json')
    const reviewPath = join(audit, 'cross-review-receipt.json')
    const activePath = join(audit, 'cross-review-active.json')
    const writeJson = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n')
    await mkdir(audit)
    const context = (base_branch, required_checks = ['doctor']) =>
      writeJson(join(audit, 'dispatch-context.json'), { tier: 'L2', base_branch, required_checks })
    await context('main')
    const verify = (...args) => run(kit, ['verify', '--check-name', 'doctor', ...args, '--', '/usr/bin/git', 'diff', '--check', 'HEAD^'])
    verify('--base', 'main')
    const verification = await readFile(verifyPath, 'utf8')
    const manifest = JSON.parse(verification)
    const review_id = 'a11b22c33d44'
    const report_path = join(audit, `cross-review-report-${head.slice(0, 12)}-${review_id}.md`)
    const prePath = report_path.replace('report-', 'pre-').replace(/\.md$/, '.json')
    const pre = {
      repo: root, head, review_id, report_path, created_at: manifest.verified_at,
      author_agent: 'codex', author_model: 'gpt-6.3-astra', tier: 'L2',
      reviewer_agent: 'antigravity', reviewer_model: 'gemini-4-neon-xhigh',
      git_tree: manifest.product_tree, tree_sha256: 'a'.repeat(64),
      verify_receipt_sha256: createHash('sha256').update(verification).digest('hex'),
      explicit_base_ref: manifest.explicit_base_ref, target_branch: manifest.target_branch,
      base_commit: manifest.base_commit, base_tree: manifest.base_tree
    }
    const declaration = 'EXECUTED PASS (git diff --check HEAD^ exited 0 in the fixture)'
    const review = {
      ...pre, verdict: 'PASS', tree_unchanged: true, verified_at: manifest.verified_at,
      independent_verification: declaration, independent_execution: 'EXECUTED', independent_result: 'PASS'
    }
    await writeJson(prePath, pre)

    const gate = (withReview, ...args) => JSON.parse(run(kit, [
      'pr-check', '--head', head, '--frozen-manifest', verifyPath,
      ...(withReview ? ['--cross-review-receipt', reviewPath] : []), ...args,
      '--require-manifest', '--require-pass', '--require-cross-review'
    ], [0, 1]))
    const calls = []
    const readApplicability = createApplicabilityReader(home, (file, args, options, callback) => {
      execFile(file, args, options, (error, stdout, stderr) => {
        if (args[3] === 'pr-check') calls.push({ base: args.includes('--base') ? args[args.indexOf('--base') + 1] : null, result: JSON.parse(stdout) })
        callback(error, stdout, stderr)
      })
    })
    const metrics = parseMetrics({ text: '', partial: false })
    const read = (candidate = head, options = {}) => readEvidence(root, 'slice-a', candidate, metrics, {
      mainHead: local, commonGit: join(root, '.git'), readApplicability, requiresDispatch: true,
      signal: new AbortController().signal, ...options
    })
    const activity = { head, review_id, report_path, started_at: manifest.verified_at }
    const settle = (state) => writeJson(activePath, { ...activity, state })
    await settle('RUNNING')
    const activeGate = gate(false, '--base', 'main')
    const active = await read()
    const report = `INDEPENDENT_VERIFICATION: ${declaration}\nCROSS_REVIEW_VERDICT: PASS\n`
    await writeFile(report_path, report)
    await writeJson(reviewPath, review)
    await settle('VERIFIED')
    const implicitGate = gate(true)
    const explicitGate = gate(true, '--base', 'main')
    const complete = await read()
    if (output) await Promise.all([
      writeFile(join(output, 'fixture-verify-receipt.json'), verification),
      writeJson(join(output, 'fixture-cross-review-receipt.json'), review),
      writeJson(join(output, 'fixture-pr-check.json'), { head, local, tracked, implicitGate, explicitGate, activeGate, panel: calls })
    ])

    assert.deepEqual([implicitGate.applicability.verify, implicitGate.applicability.cross_review], ['baseline_stale', 'baseline_stale'])
    assert.deepEqual([explicitGate.applicability.verify, explicitGate.applicability.cross_review], ['exact_head', 'exact_head'])
    assert.equal(explicitGate.delivery_ready, true)
    assert.deepEqual([activeGate.applicability.verify, activeGate.verdict_state], ['exact_head', 'NOT_READY'])
    assert.deepEqual([active.verify, active.crossReview], ['pass', 'pending'], 'local verification during independent review')
    assert.deepEqual([complete.verify, complete.crossReview], ['pass', 'pass'], 'local verification and independent review')
    assert.equal(calls.at(-1).base, 'refs/heads/main')

    const expect = async (label, expected, candidate = head, options = {}) => {
      const evidence = await read(candidate, options)
      assert.deepEqual([evidence.verify, evidence.crossReview], expected, label)
      return evidence
    }
    await expect('linked PR keeps the remote target', ['stale', 'stale'], head, { linkedPR: true })
    assert.equal(calls.at(-1).result.applicability.target_branch, 'origin/main')
    await context('')
    const missingPR = await expect('linked PR cannot use a receipt as its target', ['pending', 'pending'], head, { linkedPR: true })
    assert.match(missingPR.deliveryGaps.join(' '), /关联 PR 的目标基线待核验/)
    await context('refs/heads/missing')
    const unresolved = await expect('target ref cannot be resolved', ['pending', 'pending'])
    assert.equal(unresolved.baselineStatus, null)
    assert.match(unresolved.deliveryGaps.join(' '), /无法核验目标基线/)
    await context('main')

    await writeJson(reviewPath, { ...review, target_branch: 'origin/main', explicit_base_ref: 'origin/main',
      base_commit: tracked, base_tree: git('rev-parse', `${tracked}^{tree}`) })
    const oldReview = await expect('old review binding cannot stale the current verification', ['pass', 'stale'])
    assert.equal(oldReview.baselineStatus, null)
    assert.equal(oldReview.reviewTargetStatus, 'stale')
    await writeJson(reviewPath, { ...review, explicit_base_ref: 'other' })
    const conflictingReview = await expect('review target disagrees with its explicit ref', ['pass', 'pending'])
    assert.match(conflictingReview.deliveryGaps.join(' '), /终审回执的显式目标/)
    await writeJson(reviewPath, { ...review, verify_receipt_sha256: 'b'.repeat(64) })
    await expect('review is not paired with the verify bytes', ['pass', 'invalid'])
    await writeJson(reviewPath, review)
    await writeJson(verifyPath, { ...manifest, explicit_base_ref: 'other' })
    const conflictingVerify = await read()
    assert.notEqual(conflictingVerify.verify, 'pass')
    assert.notEqual(conflictingVerify.crossReview, 'pass')
    assert.match(conflictingVerify.deliveryGaps.join(' '), /验单的显式目标/)
    await writeFile(verifyPath, verification)

    await context('main', [])
    await rm(verifyPath)
    await rm(join(audit, 'verify-runs'), { recursive: true })
    const { verify_receipt_sha256, ...unpairedPre } = pre
    await writeJson(prePath, unpairedPre)
    await writeJson(reviewPath, { ...review, verify_receipt_sha256: undefined })
    const standalone = await expect('standalone review uses its own explicit target', ['unknown', 'pass'])
    assert.equal(calls.at(-1).result.applicability.cross_review, 'exact_head')
    assert.equal(calls.at(-1).result.verdict_state, 'NOT_READY')
    await writeJson(prePath, pre)
    await writeJson(reviewPath, review)
    await writeFile(verifyPath, verification)
    await context('main')

    await writeFile(join(root, 'product.txt'), 'dirty')
    await expect('dirty product revokes cached evidence', ['invalid', 'invalid'])
    git('restore', 'product.txt')
    await expect('restored tree checks applicability again', ['pass', 'pass'])
    git('update-ref', 'refs/heads/main', localAdvance)
    const advanced = await expect('target advances without moving candidate', ['stale', 'stale'])
    assert.equal(advanced.baselineStatus, 'baseline_stale')
    git('update-ref', 'refs/heads/main', tracked)
    const behind = await expect('candidate falls behind a divergent local target', ['stale', 'stale'])
    assert.equal(behind.baselineStatus, 'base_behind')
    git('update-ref', 'refs/heads/main', local)

    const driveRun = join(audit, 'verify-runs/drive.json')
    const capturedRun = join(audit, 'fixture-live-drive.json')
    run(kit, ['verify', '--check-name', 'drive', '--base', 'main', '--', '/bin/cp', driveRun, capturedRun], [0, 1])
    const runningBytes = await readFile(capturedRun, 'utf8')
    assert.equal(JSON.parse(runningBytes).status, 'RUNNING')
    await rm(verifyPath)
    await writeFile(driveRun, runningBytes)
    const runningCheck = async (candidate, label) => {
      const evidence = await read(candidate)
      assert.equal(evidence.baselineStatus, null, label)
      assert.equal(evidence.verify, 'pending', label)
      assert.deepEqual(evidence.verifyChecks.map(({ name, status, head }) => [name, status, head]),
        [['drive', 'RUNNING', candidate.slice(0, 8)]], label)
      assert.equal(calls.at(-1).base, 'refs/heads/main', label)
      return evidence
    }
    const running = await runningCheck(head, 'live verification with a settled review receipt')
    await rm(reviewPath)
    await writeFile(report_path, 'CROSS_REVIEW_VERDICT: FAIL\n')
    await settle('REJECTED')
    const rejected = await runningCheck(head, 'live verification with a rejected review')
    await writeFile(report_path, report)
    await writeJson(reviewPath, review)
    await settle('VERIFIED')
    git('commit', '--allow-empty', '-qm', 'same product tree')
    const sameTree = git('rev-parse', 'HEAD')
    const runningReused = await runningCheck(sameTree, 'live verification on a reused product tree')
    git('update-ref', 'refs/heads/main', localAdvance)
    assert.equal((await read(sameTree)).verifyChecks.length, 0, 'a running check cannot be reused after its target advances')
    git('update-ref', 'refs/heads/main', local)
    await rm(driveRun)
    await writeFile(verifyPath, verification)
    const reused = await expect('same-tree reuse', ['pass', 'pass'], sameTree)
    assert.equal(reused.verifyReusedFrom, head.slice(0, 8))
    assert.equal(reused.reviewReusedFrom, head.slice(0, 8))
    git('update-ref', '-d', 'refs/heads/main')
    await expect('cached target ref was deleted', ['pending', 'pending'], sameTree)
    git('update-ref', 'refs/heads/main', local)
    const changed = await commit('candidate contents changed')
    const stale = await expect('changed candidate is stale', ['stale', 'stale'], changed)

    git('switch', '-q', 'remote-fixture')
    const prHead = await commit('PR candidate')
    verify()
    await expect('ordinary PR verification with an old local review', ['pass', 'stale'], prHead, { linkedPR: true })
    assert.equal(calls.at(-1).result.applicability.base_commit, tracked)
    git('update-ref', 'refs/heads/origin/main', local)
    await context('refs/remotes/origin/main')
    verify('--base', 'refs/remotes/origin/main')
    const remoteVerification = await readFile(verifyPath, 'utf8')
    const remoteManifest = JSON.parse(remoteVerification)
    const remoteRound = 'a11b22c33d45'
    const remoteSuffix = prHead.slice(0, 12) + '-' + remoteRound
    const remoteReport = join(audit, 'cross-review-report-' + remoteSuffix + '.md')
    const remotePre = {
      ...pre, head: prHead, review_id: remoteRound, report_path: remoteReport, created_at: remoteManifest.verified_at,
      explicit_base_ref: remoteManifest.explicit_base_ref, target_branch: remoteManifest.target_branch,
      git_tree: remoteManifest.product_tree, base_commit: remoteManifest.base_commit, base_tree: remoteManifest.base_tree,
      verify_receipt_sha256: createHash('sha256').update(remoteVerification).digest('hex')
    }
    await writeFile(remoteReport, await readFile(report_path))
    await writeJson(join(audit, 'cross-review-pre-' + remoteSuffix + '.json'), remotePre)
    await writeJson(reviewPath, { ...review, ...remotePre, verified_at: remoteManifest.verified_at })
    await writeJson(activePath, { head: prHead, review_id: remoteRound, report_path: remoteReport,
      state: 'VERIFIED', started_at: remoteManifest.verified_at })
    const remoteProof = await expect('explicit remote with a shadowing local branch', ['pass', 'pass'], prHead)
    assert.equal(calls.at(-1).result.applicability.base_commit, tracked)
    assert.equal(calls.at(-1).result.applicability.target_branch, 'refs/remotes/origin/main')
    if (output) await writeJson(join(output, 'fixture-pr-check.json'), { head, local, tracked, implicitGate, explicitGate, activeGate, panel: calls })

    return Object.fromEntries([
      ['reviewing', head, active], ['complete', head, complete], ['old-review', head, oldReview],
      ['unresolved', head, unresolved], ['changed', changed, stale], ['remote', prHead, remoteProof],
      ['advanced', head, advanced], ['behind', head, behind],
      ['missing-pr', head, missingPR], ['conflicting-review', head, conflictingReview],
      ['standalone-review', head, standalone], ['running', head, running],
      ['running-rejected', head, rejected], ['running-reused', sameTree, runningReused]
    ].map(([label, candidate, evidence]) => {
      const { verify, crossReview, verifyChecks, verifySummary, verifyHead, receiptHead, lastRound, baselineStatus,
        reviewTargetStatus, deliveryGaps, timeline } = evidence
      return ['explicit-base-' + label, { head: candidate.slice(0, 8), verify, crossReview, verifyChecks,
        verifySummary, verifyHead, receiptHead, lastRound, baselineStatus, reviewTargetStatus, deliveryGaps, timeline }]
    }))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}
