import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { boundReportPath, parseMetrics, readEvidence } from './evidence.ts'
import { watchPrReadiness } from './orchestration.ts'
import { emptyEvidence, emptySnapshot } from './protocol.ts'
import type { BoardPost, Member, ReviewRound, RosterMember, Slice, Snapshot, SwarmTask, VerifyCheck } from './protocol.ts'
import {
  buildProgressLedger,
  computePopoverPlacement,
  countVisibleUnlockGraphemes,
  deriveHeaderSourceModel,
  deriveIdleWorktreesFold,
  deriveInspectorVisibility,
  deriveMotionBudget,
  deriveOwnershipCapsules,
  deriveRootCauseModel,
  deriveTaskExecution,
  deriveOtherActiveTasks,
  deriveStageRulerModel,
  initialOnDemandInspectorState,
  isUnlockReasonVisiblyValid,
  normalizePrimaryTab,
  reduceOnDemandInspector,
  resolveInspectedStage
} from './swarm-ui.ts'
import type { InspectorScope, OnDemandInspectorAction, PopoverRect, RootCauseModel } from './swarm-ui.ts'
import { buildDeliveryDetail, buildDeliveryEntries } from './views/task-detail.ts'
import type { DeliveryEntry, ExecutionStageNode } from './views/task-detail.ts'

const NOW = Date.UTC(2025, 11, 25, 8)
const MINUTE = 60_000
const HEAD = 'abcd1234'
const OLD_HEAD = 'defa5678'
const FULL_HEAD = HEAD.repeat(5)
const PREVIOUS_HEAD = OLD_HEAD.repeat(5)
const WATCH_AT = NOW - MINUTE
const DIRTY_GAP = '工作树有未提交的产品改动'

function worktree(overrides: Partial<Slice> = {}): Slice {
  return {
    ...emptyEvidence(), key: 'branch', label: 'feature', main: false, head: HEAD, tier: 'L2', stage: 1, pr: null,
    verify: 'unknown', crossReview: 'unknown', failures: null, failuresLowerBound: null,
    lastRound: null, receiptHead: null, verifyHead: null, review: null, implementation: null,
    unlocksUsed: null, unlockLimit: 2, runScope: 'current', report: null, unlockable: false, decisions: 0,
    ...overrides
  }
}

function evidenceSlice(evidence: Awaited<ReturnType<typeof readEvidence>>, overrides: Partial<Slice>): Slice {
  return worktree({ ...evidence, decisions: evidence.decisions.length, ...overrides })
}

function snapshot(slice: Slice | null = null, overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    ...emptySnapshot(), availability: 'ready', at: NOW, metrics: 'available', orchestration: 'available',
    slices: slice ? [slice] : [], ...overrides
  }
}

function task(overrides: Partial<SwarmTask> = {}): SwarmTask {
  return {
    id: 'task', title: '改版', summary: '', state: 'running', members: ['worker'], dependsOn: [],
    at: NOW - 30 * MINUTE, completedAt: null, ...overrides
  }
}

function taskDetail(overrides: Partial<NonNullable<SwarmTask['detail']>> = {}): NonNullable<SwarmTask['detail']> {
  return {
    sliceKey: 'branch', attemptMember: 'worker', goal: '', report: null, gateQuestion: null,
    canPreviewReview: false, recentPosts: [], ...overrides
  }
}

function member(overrides: Partial<RosterMember> = {}): RosterMember {
  return {
    key: 'worker', label: 'worker', role: 'implementer', slice: 'branch', state: 'working',
    retired: false, engine: 'codex', model: 'current-model', since: NOW - 30 * MINUTE, jump: 'terminal', ...overrides
  }
}

function entry(slice: Slice | null, overrides: Partial<DeliveryEntry> = {}): DeliveryEntry {
  return {
    slice, id: 'branch', lane: 'active', title: '改版', worktreeLabel: slice?.label ?? null,
    attention: 'normal', tone: 'neutral', progress: null, unmapped: null, task: null, intervention: null,
    latestAt: NOW - MINUTE, waitingSince: null, ended: false, result: null, priority: 0,
    guidance: { owner: '执行者', action: '完成后提交并验证', isWaitingOnHuman: false, decisionHeadline: null, decisionKind: null },
    participants: { implementer: undefined, reviewer: undefined, watchPr: undefined, coordinator: undefined, member: undefined },
    jumpMember: null, ...overrides
  }
}

function post(overrides: Partial<BoardPost> = {}): BoardPost {
  return {
    id: 'post', at: NOW - MINUTE, sequence: 1, kind: 'inbox', type: 'reply', subject: '', body: '',
    from: '@worker', to: '@main', member: 'worker', recipient: null,
    taskId: 'task', dispatchId: 'dispatch', sliceKey: 'branch', head: null, round: null, outcome: null,
    reasonCode: null, truncated: false, tamperKind: null, unlock: null, ...overrides
  }
}

function check(name: string, overrides: Partial<VerifyCheck> = {}): VerifyCheck {
  return { name, status: 'PASS', head: HEAD, exitCode: 0, durationMs: 5, ...overrides }
}

function rejected(head = HEAD, at = NOW - 5 * MINUTE): ReviewRound {
  return { round: 1, head, at, status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL' }
}

function stageByKey(snap: Snapshot, delivery: DeliveryEntry) {
  const model = deriveStageRulerModel(snap, delivery)
  return { ...model, byKey: Object.fromEntries(model.stages.map((stage) => [stage.key, stage])) }
}

function assertKind<K extends RootCauseModel['kind']>(cause: RootCauseModel, kind: K): Extract<RootCauseModel, { kind: K }> {
  assert.equal(cause.kind, kind)
  return cause as Extract<RootCauseModel, { kind: K }>
}

test('stage ruler is deterministic without a worktree and keeps six discrete labels', () => {
  const model = deriveStageRulerModel(snapshot(), entry(null))
  assert.equal(model.currentStageIndex, 0)
  assert.deepEqual(model.stages.map(({ key, label, state }) => [key, label, state]), [
    ['dispatch', '派工', 'pending'], ['implementation', '开发', 'pending'],
    ['verification', '检查', 'pending'], ['review', '独审', 'pending'],
    ['ci', 'PR/CI', 'pending'], ['merge', '合入', 'pending']
  ])
  assert.ok(model.stages.every(({ digest }) => digest.head === null && !digest.canOpenReport && digest.post === null))
  const bare = worktree({ stage: null, head: null })
  assert.deepEqual(deriveStageRulerModel(snapshot(bare), entry(bare)).stages.map((item) => item.state),
    model.stages.map((item) => item.state))
})

test('exploration suppresses PR and merge even with historical PR data and shows review only with evidence', () => {
  const explore = worktree({ explore: true, stage: 2, verify: 'pass', pr: 84, ci: { status: 'ready', at: NOW, armedAt: NOW } })
  const model = stageByKey(snapshot(explore), entry(explore))
  for (const key of ['review', 'ci', 'merge']) {
    assert.equal(model.byKey[key]?.state, 'na')
    assert.equal(model.byKey[key]?.digest.statusLabel, '不适用')
    assert.equal(model.byKey[key]?.digest.head, null)
  }
  assert.doesNotMatch(JSON.stringify(model), /PR #/)
  const inconsistentResult = deriveStageRulerModel(snapshot(explore), entry(explore, { result: 'merged' }))
  assert.equal(inconsistentResult.currentStageIndex, 2)
  assert.equal(inconsistentResult.stages[5]?.state, 'na')
  const historical = { ...explore, mergeRestriction: '之前的 PR 有审批限制',
    ci: { status: 'restricted', at: NOW, armedAt: NOW } } satisfies Slice
  assert.equal(deriveRootCauseModel(snapshot(historical), entry(historical)).kind, 'normal')
  const reviewed = { ...explore, stage: 3, crossReview: 'pass' } satisfies Slice
  assert.equal(stageByKey(snapshot(reviewed), entry(reviewed)).byKey.review?.state, 'pass')
})

test('local Gate 2 skips CI while a known PR keeps its bound CI evidence', () => {
  const local = worktree({ stage: 5, verify: 'pass', crossReview: 'pass' })
  const model = stageByKey(snapshot(local), entry(local))
  assert.equal(model.currentStageIndex, 5)
  assert.equal(model.byKey.verification?.state, 'pass')
  assert.equal(model.byKey.review?.state, 'pass')
  assert.equal(model.byKey.ci?.state, 'na')
  assert.equal(model.byKey.merge?.state, 'wait')
  assert.doesNotMatch(JSON.stringify(model), /PR #/)

  const pr = { ...local, pr: 78, ci: { status: 'ready', at: NOW - MINUTE, armedAt: NOW - 5 * MINUTE } } satisfies Slice
  const admitted = stageByKey(snapshot(pr), entry(pr))
  assert.equal(admitted.byKey.ci?.state, 'pass')
  assert.ok(admitted.byKey.ci?.digest.lines.includes('PR #78'))
  const changed = snapshot(pr, { timeline: [{ head: HEAD, slice: pr.key, at: NOW, round: null, kind: 'commit' }] })
  assert.equal(stageByKey(changed, entry(pr)).byKey.ci?.state, 'wait')
  const verified = { ...local, stage: 3 }
  assert.equal(stageByKey(snapshot(verified), entry(verified, { result: 'verified' })).byKey.ci?.state, 'na')
})

test('dirty worktree stays at development, shows check applicability, and requires fresh review', () => {
  const slice = worktree({
    stage: 2, verify: 'invalid', verifyHead: HEAD, reviewRestartRequired: true, deliveryGaps: [DIRTY_GAP],
    verifyChecks: [check('doctor'), check('drive', { status: 'RUNNING', exitCode: null })]
  })
  const live = snapshot(slice, { roster: [member()] })
  const idle = snapshot(slice)
  assert.equal(stageByKey(live, entry(slice)).byKey.implementation?.state, 'running')
  const ruler = stageByKey(idle, entry(slice))
  assert.equal(ruler.currentStageIndex, 1)
  assert.equal(ruler.byKey.implementation?.state, 'wait')
  assert.equal(ruler.byKey.verification?.state, 'wait')
  assert.ok(ruler.byKey.verification?.digest.lines.includes('有未提交改动'))
  assert.equal(ruler.byKey.review?.state, 'pending')
  assert.ok(ruler.byKey.review?.digest.lines.includes('提交验证后需重新终审'))
  assert.ok(ruler.byKey.verification?.digest.lines.some((line) => /drive · RUNNING.*原提交运行中/.test(line)))
})

test('a real report reference opens for the review stage on the ready current worktree', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lg-fusion-report-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const audit = join(root, '.audit')
  const reviewId = 'deadbeef1234'
  const roundFile = `cross-review-pre-${FULL_HEAD.slice(0, 12)}-${reviewId}.json`
  const reportFile = `cross-review-report-${FULL_HEAD.slice(0, 12)}-${reviewId}.md`
  await mkdir(audit)
  await writeFile(join(audit, reportFile), [
    '# Review Report', '## BLOCKING', '- src/example.ts:1: 缺少空输入校验。',
    'INDEPENDENT_VERIFICATION: EXECUTED PASS (node --test)', 'CROSS_REVIEW_VERDICT: FAIL'
  ].join('\n'))
  await writeFile(join(audit, roundFile), JSON.stringify({
    repo: root, review_id: reviewId, head: FULL_HEAD, tier: 'L2', author_agent: 'codex', reviewer_agent: 'antigravity',
    created_at: new Date(NOW - 5 * MINUTE).toISOString(), report_path: join(audit, reportFile)
  }))
  const evidence = await readEvidence(root, 'branch', FULL_HEAD, parseMetrics({ text: '', partial: false }))
  assert.ok(evidence.reportRef)
  assert.equal(evidence.reportRef.head, FULL_HEAD)
  assert.equal(await boundReportPath(root, evidence.reportRef), `.audit/${reportFile}`)
  const reportPost = post({ id: 'review-note', from: '@reviewer', head: HEAD })
  const slice = evidenceSlice(evidence, { stage: 3, head: FULL_HEAD.slice(0, 8), reviewMessageId: reportPost.id })
  const snap = snapshot(slice, { board: [reportPost] })
  const delivery = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all.find((row) => row.slice?.key === slice.key)!
  assert.ok(delivery)
  const digest = stageByKey(snap, delivery).byKey.review!.digest
  assert.equal(digest.canOpenReport, true)
  assert.equal(digest.post, reportPost)
  assert.equal(digest.head, HEAD)
  assert.equal(stageByKey({ ...snap, availability: 'unavailable' }, delivery).byKey.review?.digest.canOpenReport, false)
  for (const head of [OLD_HEAD, HEAD.slice(0, 4), null]) {
    assert.equal(stageByKey(snap, { ...delivery, slice: { ...slice, head } }).byKey.review?.digest.canOpenReport, false)
  }
})

test('merged marks all applicable stages passed and circuit-breaking pins the ruler to independent review', () => {
  const merged = worktree({ stage: 5, pr: 44 })
  const result = deriveStageRulerModel(snapshot(merged), entry(merged, { result: 'merged', ended: true }))
  assert.equal(result.currentStageIndex, 5)
  assert.ok(result.stages.every((stage) => stage.state === 'pass'))
  const breaker = worktree({ stage: 2, circuitOpen: true, failures: 3, crossReview: 'fail' })
  const blocked = stageByKey(snapshot(breaker), entry(breaker))
  assert.equal(blocked.currentStageIndex, 3)
  assert.equal(blocked.byKey.review?.state, 'danger')
  assert.ok(blocked.byKey.review?.digest.lines.includes('3/3'))
})

test('inspection follows the current stage until pinned and resets for a different branch or scope', () => {
  const first = resolveInspectedStage('project/run', 'first', 2)
  const pinned = resolveInspectedStage('project/run', 'first', 2, first, { type: 'inspect', stageIndex: 4 })
  assert.equal(pinned.currentStageIndex, 2)
  assert.equal(pinned.inspectedStageIndex, 4)
  assert.equal(pinned.isInspectingOther, true)
  const advancing = resolveInspectedStage('project/run', 'first', 3, pinned)
  assert.equal(advancing.inspectedStageIndex, 4)
  assert.equal(resolveInspectedStage('project/run', 'first', 3, advancing, { type: 'reset' }).inspectedStageIndex, 3)
  assert.equal(resolveInspectedStage('project/run', 'second', 1, pinned, { type: 'inspect', stageIndex: 4 }).inspectedStageIndex, 1)
  assert.equal(resolveInspectedStage('another/run', 'first', 0, pinned).inspectedStageIndex, 0)
  assert.equal(resolveInspectedStage('project/run', 'first', 3, first, { type: 'inspect', stageIndex: 8 }).inspectedStageIndex, 3)
})

test('circuit is the first cause and only a ready source may offer unlock', () => {
  const slice = worktree({
    circuitOpen: true, failures: 3, crossReview: 'fail', lastRound: rejected(), blockingFindings: ['审批范围冲突'], unlocksUsed: 1
  })
  const delivery = entry(slice, { task: task({ detail: taskDetail({ gateQuestion: '可以合入吗？' }) }) })
  const live = assertKind(deriveRootCauseModel(snapshot(slice), delivery), 'circuit')
  assert.equal(live.requiresHuman, true)
  assert.equal(live.canOfferUnlock, true)
  assert.equal(live.summary, '审批范围冲突')
  assert.equal(live.streakLabel, '3/3')
  assert.match(live.unlockQuotaLabel, /剩余 1 次/)
  for (const availability of ['unavailable', 'loading', 'no-project', 'non-pstack'] as const) {
    assert.equal(assertKind(deriveRootCauseModel(snapshot(slice, { availability }), delivery), 'circuit').canOfferUnlock, false)
  }
  const early = { ...slice, failures: 2, lastRound: { ...rejected(), reasonCode: 'PREMISE_SUSPECT' } }
  const premise = assertKind(deriveRootCauseModel(snapshot(early), entry(early)), 'circuit')
  assert.match(premise.circuitReason, /共享前提冲突.*提前熔断/)
  assert.equal(premise.streakLabel, '2/3')
})

test('first cause exposes Gate 1, local Gate 2, open questions and genuine CI blockers', () => {
  const gate1 = worktree({ stage: 0, tier: 'L3' })
  const gate2 = worktree({ stage: 5, verify: 'pass', crossReview: 'pass', implicitDecisions: ['使用本机基线'], notCovered: ['远端发布'] })
  assert.equal(assertKind(deriveRootCauseModel(snapshot(gate1), entry(gate1)), 'human-decision').decision, 'gate1')
  const local = assertKind(deriveRootCauseModel(snapshot(gate2), entry(gate2)), 'human-decision')
  assert.equal(local.decision, 'gate2')
  assert.deepEqual(local.implicitDecisions, ['使用本机基线'])
  assert.deepEqual(local.notCovered, ['远端发布'])
  const ask = post({ id: 'ask', type: 'question', questionState: 'open', body: '可以改变顺序吗？' })
  const t = task({ detail: taskDetail({ gateQuestion: ask.body, recentPosts: [ask.id] }) })
  const questioned = assertKind(deriveRootCauseModel(snapshot(gate1, { board: [ask] }), entry(gate1, { task: t })), 'human-decision')
  assert.equal(questioned.decision, 'question')
  assert.equal(questioned.post, ask)
  assert.equal(questioned.summary, ask.body)
  const ci = worktree({ stage: 4, pr: 19, mergeRestriction: '需批准', ci: { status: 'restricted', at: NOW, armedAt: NOW } })
  const block = post({ id: 'ci', body: 'CI 需要维护者批准' })
  const blocked = entry(ci, { intervention: { post: block, task: null, slice: ci, label: 'CI 受阻', detail: block.body, tone: 'danger' } })
  assert.equal(assertKind(deriveRootCauseModel(snapshot(ci), blocked), 'human-decision').post, block)
  const waiting = { ...ci, mergeRestriction: null, ci: { status: 'waiting', at: NOW, armedAt: NOW } } satisfies Slice
  assert.equal(deriveRootCauseModel(snapshot(waiting), entry(waiting)).kind, 'normal')
})

test('watch-pr readiness triggers Gate 2 only with applicable local evidence and CI on the current commit', () => {
  const pr = 42
  const readiness = watchPrReadiness({
    generation: 1, pr_ref: 'https://github.com/owner/repo/pull/42', head_sha: FULL_HEAD, status: 'already_settled',
    reason: 'all_checks_green', ci_settled: true, required_checks_passed: true, merge_ready: true,
    merge_state_status: 'CLEAN', review_requirements_satisfied: true, checked_at: NOW - 2 * MINUTE
  }, null, pr, 'owner/repo', FULL_HEAD)
  assert.equal(readiness.status, 'ready')
  const slice = worktree({ stage: 5, pr, verify: 'pass', verifyHead: HEAD, crossReview: 'pass', receiptHead: HEAD,
    ci: { status: readiness.status, at: readiness.at, armedAt: readiness.armedAt } })
  const inspect = (candidate: Slice, timeline: Snapshot['timeline'] = []) => {
    const snap = snapshot(candidate, { alerts: [{ slice: candidate.key, kind: 'gate2' }], timeline })
    const delivery = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all
      .find((row) => row.slice?.key === candidate.key)!
    assert.ok(delivery)
    return { cause: deriveRootCauseModel(snap, delivery), ruler: stageByKey(snap, delivery) }
  }

  const ready = inspect(slice)
  assert.equal(assertKind(ready.cause, 'human-decision').decision, 'gate2')
  assert.equal(ready.ruler.currentStageIndex, 5)
  assert.equal(ready.ruler.byKey.merge?.state, 'wait')

  const behind = inspect({ ...slice, verify: 'stale', crossReview: 'stale', baselineStatus: 'base_behind', verifyChecks: [check('doctor')] })
  assert.match(assertKind(behind.cause, 'verify-issue').lines.join(' '), /待同步目标分支/)
  assert.equal(behind.ruler.currentStageIndex, 2)
  assert.equal(behind.ruler.byKey.merge?.state, 'pending')

  const edits = inspect({ ...slice, verify: 'invalid', crossReview: 'invalid', deliveryGaps: [DIRTY_GAP], verifyChecks: [check('doctor')] })
  assert.equal(assertKind(edits.cause, 'verify-issue').summary, '有未提交改动')
  assert.equal(edits.ruler.currentStageIndex, 1)
  assert.equal(edits.ruler.byKey.merge?.state, 'pending')

  const returned = inspect({ ...slice, crossReview: 'fail', failures: 1, lastRound: rejected(),
    blockingFindings: ['缺少边界校验'] })
  assert.equal(assertKind(returned.cause, 'rework').summary, '缺少边界校验')
  assert.equal(returned.ruler.currentStageIndex, 3)
  assert.equal(returned.ruler.byKey.merge?.state, 'pending')

  const newer = [{ slice: slice.key, head: HEAD, at: NOW - MINUTE, round: null, kind: 'commit' }] satisfies Snapshot['timeline']
  for (const unresolved of [inspect(slice, newer), inspect({ ...slice, ci: undefined })]) {
    assert.equal(assertKind(unresolved.cause, 'normal').summary, '本版验收未完成')
    assert.match(unresolved.cause.nextStageHint ?? '', /CI 结果待确认/)
    assert.doesNotMatch(unresolved.cause.summary, /放行|合入/)
    assert.equal(unresolved.ruler.currentStageIndex, 4)
    assert.equal(unresolved.ruler.byKey.ci?.state, 'wait')
    assert.equal(unresolved.ruler.byKey.merge?.state, 'pending')
  }

  const unverified = inspect({ ...slice, verify: 'unknown', verifyHead: null, crossReview: 'unknown', receiptHead: null })
  assert.equal(assertKind(unverified.cause, 'normal').summary, '本版验收未完成')
  assert.match(unverified.cause.nextStageHint ?? '', /待本地检查.*待独立审查/)
  assert.equal(unverified.ruler.currentStageIndex, 2)
  assert.equal(unverified.ruler.byKey.merge?.state, 'pending')

  const reviewingR2 = inspect({
    ...slice,
    crossReview: 'pending',
    lastRound: { round: 2, head: HEAD, at: NOW - MINUTE, status: 'STARTED', verdict: 'PENDING', reasonCode: null }
  })
  const reviewingCause = assertKind(reviewingR2.cause, 'normal')
  assert.equal(reviewingCause.summary, '本版验收未完成')
  assert.equal(reviewingCause.nextStageHint, '待独立审查')
  assert.equal(reviewingR2.ruler.byKey.review?.state, 'running')
  assert.equal(reviewingR2.ruler.byKey.merge?.state, 'pending')

  const reviewingNoRound = inspect({
    ...slice,
    crossReview: 'pending',
    lastRound: { round: null, head: HEAD, at: NOW - MINUTE, status: 'STARTED', verdict: 'PENDING', reasonCode: null }
  })
  assert.equal(assertKind(reviewingNoRound.cause, 'normal').summary, '本版验收未完成')
})

function rejectionPosts(round: ReviewRound) {
  const review = post({ id: 'r1', kind: 'review', type: round.status, outcome: round.verdict, reasonCode: round.reasonCode,
    at: round.at!, round: round.round, head: round.head, taskId: null, dispatchId: 'review-dispatch', from: '@reviewer', member: 'reviewer' })
  const reason = post({ id: 'reason', type: 'worker_done', body: '缺少空输入校验', at: round.at! + 1, head: round.head,
    taskId: null, dispatchId: 'review-dispatch', from: '@reviewer', member: 'reviewer' })
  const ack = post({ id: 'ack', body: '已接手本轮返工。', head: round.head, at: round.at! + 2 })
  return { review, reason, ack }
}

test('current and prior rejected rounds preserve the bound acknowledgment and distinct heads', () => {
  const round = rejected()
  const { review, reason, ack } = rejectionPosts(round)
  const samePhrase = post({ id: 'old-ack', body: ack.body, head: HEAD, dispatchId: 'old', member: 'prior-worker', at: ack.at - 1 })
  const late = post({ id: 'late', body: ack.body, head: HEAD, at: NOW })
  const bound = task({ members: ['prior-worker', 'worker'], detail: taskDetail({ recentPosts: [ack.id] }) })
  const slice = worktree({
    stage: 3, lastRound: round, verify: 'pass', crossReview: 'fail', failures: 1,
    blockingFindings: [reason.body], reviewMessageId: reason.id
  })
  const roster = [member(), member({ key: 'reviewer', role: 'reviewer' })]
  const snap = snapshot(slice, { tasks: [bound], board: [review, reason, samePhrase, ack], roster })
  const current = assertKind(deriveRootCauseModel(snap, entry(slice, { task: bound })), 'rework')
  assert.equal(current.rejectedHead, HEAD)
  assert.equal(current.currentHead, HEAD)
  assert.equal(current.rejectedRoundLabel, 'R1 退回')
  assert.equal(current.streakLabel, '1/3 · 距熔断余 2 次')
  assert.equal(current.summary, reason.body)
  assert.equal(current.post, reason)
  assert.deepEqual(current.reworkAck, { actor: 'codex', at: ack.at, post: ack })

  const fresh = { ...slice, stage: 2, head: OLD_HEAD, verify: 'pending', crossReview: 'stale', reviewMessageId: null, blockingFindings: [],
    verifyChecks: [check('drive', { status: 'RUNNING', exitCode: null, head: OLD_HEAD })] } satisfies Slice
  const newer = snapshot(fresh, { ...snap, slices: [fresh], board: [late, ...snap.board],
    timeline: [{ slice: fresh.key, head: OLD_HEAD, kind: 'commit', at: NOW - MINUTE, round: null }] })
  const newEntry = entry(fresh, { task: bound })
  const detail = buildDeliveryDetail(newer, newEntry)
  assert.equal(detail.previousHead, HEAD)
  const previous = assertKind(deriveRootCauseModel(newer, newEntry, detail), 'rework')
  assert.deepEqual(deriveRootCauseModel(newer, newEntry), previous)
  assert.equal(previous.rejectedHead, HEAD)
  assert.equal(previous.currentHead, OLD_HEAD)
  assert.equal(previous.dirtyWorktree, false)
  assert.equal(previous.summary, reason.body)
  assert.equal(previous.post, reason)
  assert.equal(previous.reworkAck?.post, ack)
  assert.match(previous.action, /当前提交正在重跑/)
  assert.equal(JSON.stringify(previous).match(/"id":"ack"/g)?.length, 1)
  assert.equal(JSON.stringify(previous).match(/"id":"reason"/g)?.length, 1)
  const ruler = stageByKey(newer, newEntry)
  assert.equal(ruler.byKey.implementation?.state, 'rework')
  assert.equal(ruler.byKey.verification?.state, 'running')
  assert.ok(ruler.byKey.implementation?.digest.lines.includes('R1 退回'))

  const withCi = { ...fresh, stage: 5, pr: 42, ci: { status: 'ready', at: NOW, armedAt: NOW - MINUTE } } satisfies Slice
  const ciSnapshot = { ...newer, slices: [withCi], alerts: [{ slice: withCi.key, kind: 'gate2' }] } satisfies Snapshot
  const ciEntry = { ...newEntry, slice: withCi }
  assert.equal(assertKind(deriveRootCauseModel(ciSnapshot, ciEntry), 'rework').rejectedHead, HEAD)
  assert.equal(stageByKey(ciSnapshot, ciEntry).currentStageIndex, 2)
  const l3 = { ...withCi, tier: 'L3' } satisfies Slice
  const planning = { ...ciSnapshot, slices: [l3], alerts: [{ slice: l3.key, kind: 'gate1' }] } satisfies Snapshot
  const planningEntry = { ...ciEntry, slice: l3 }
  assert.equal(assertKind(deriveRootCauseModel(planning, planningEntry), 'human-decision').decision, 'gate1')
  assert.equal(stageByKey(planning, planningEntry).byKey.implementation.digest.lines.length, 0)

  const dirty = { ...fresh, verify: 'invalid', verifyHead: OLD_HEAD, deliveryGaps: [DIRTY_GAP], reviewRestartRequired: true } satisfies Slice
  const dirtyCause = assertKind(deriveRootCauseModel({ ...newer, slices: [dirty] }, entry(dirty, { task: bound })), 'rework')
  assert.equal(dirtyCause.dirtyWorktree, true)
  assert.equal(dirtyCause.rejectedHead, HEAD)
  assert.equal(dirtyCause.currentHead, OLD_HEAD)
  assert.match(dirtyCause.action, /提交修复后/)
  const sameHead = { ...dirty, head: HEAD, verifyHead: HEAD, crossReview: 'unknown', failures: null } satisfies Slice
  const sameHeadCause = assertKind(deriveRootCauseModel({ ...snap, slices: [sameHead] }, entry(sameHead, { task: bound })), 'rework')
  assert.equal(sameHeadCause.dirtyWorktree, true)
  assert.equal(sameHeadCause.rejectedRoundLabel, 'R1 退回')
  assert.equal(sameHeadCause.streakLabel, null)
})

async function localEvidence(
  t: TestContext, verify: 'unknown' | 'stale' | 'pending' | 'pass' | 'dirty',
  review?: 'rejected' | 'stale' | 'pass'
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lg-fusion-pr-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const audit = join(root, '.audit')
  await mkdir(audit)
  const receipt = (head: string) => JSON.stringify({
    generator: 'orca-kit verify', product_head: head, status: 'PASS',
    verified_at: NOW - (head === FULL_HEAD ? 4 : 12) * MINUTE,
    checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }]
  })
  if (verify === 'pending') {
    await mkdir(join(audit, 'verify-runs'))
    await writeFile(join(audit, 'verify-runs/doctor.json'), JSON.stringify({
      name: 'doctor', product_head: FULL_HEAD, status: 'RUNNING', exit_code: null, started_at: NOW - 4 * MINUTE
    }))
  } else if (verify === 'unknown') {
    await writeFile(join(audit, 'dispatch-context.json'), JSON.stringify({ tier: 'L2', required_checks: ['doctor'] }))
  } else {
    await writeFile(join(audit, 'verify-receipt.json'), receipt(verify === 'stale' ? PREVIOUS_HEAD : FULL_HEAD))
  }
  let text = ''
  if (review) {
    const head = review === 'pass' ? FULL_HEAD : PREVIOUS_HEAD
    const verifiedAt = NOW - (review === 'pass' ? 2 : 8) * MINUTE
    const suffix = `${head.slice(0, 12)}-deadbeef1234`
    const pre = {
      repo: root, review_id: 'deadbeef1234', head, tier: 'L2', author_agent: 'codex', reviewer_agent: 'antigravity',
      created_at: verifiedAt - MINUTE, report_path: join(audit, `cross-review-report-${suffix}.md`),
      tree_sha256: 'c'.repeat(64), verify_receipt_sha256: createHash('sha256').update(receipt(head)).digest('hex')
    }
    const verdict = review === 'rejected' ? 'FAIL' : 'PASS'
    await writeFile(join(audit, `cross-review-pre-${suffix}.json`), JSON.stringify(pre))
    await writeFile(pre.report_path, `INDEPENDENT_VERIFICATION: EXECUTED PASS (node --test)\nCROSS_REVIEW_VERDICT: ${verdict}\n`)
    text = JSON.stringify({ ...pre, status: verdict === 'FAIL' ? 'REJECTED' : 'VERIFIED', verdict,
      tree_unchanged: true, verified_at: verifiedAt })
    if (verdict === 'PASS') await writeFile(join(audit, 'cross-review-receipt.json'), text)
  }
  return readEvidence(root, 'branch', FULL_HEAD, parseMetrics({ text, partial: false }), verify === 'dirty' ? {
    mainHead: PREVIOUS_HEAD, linkedPR: true, signal: new AbortController().signal,
    readApplicability: async () => ({ schema_version: 1, product_head: FULL_HEAD, worktree_dirty: true,
      verify: 'diagnostic_dirty', cross_review: 'diagnostic_dirty' })
  } : undefined)
}

function workerStage(slice: Slice, hasCommit: boolean) {
  if (slice.ci?.status === 'ready') return 5
  if (slice.pr != null) return 4
  if (slice.crossReview === 'fail') return 1
  if (slice.crossReview === 'pending' || slice.crossReview === 'pass' || slice.verify === 'pass') return 3
  if (slice.verify === 'fail' || slice.verify === 'pending' || hasCommit) return 2
  return slice.head === null ? null : 1
}

function deliveryView(
  evidence: Awaited<ReturnType<typeof readEvidence>>, status: 'unconfirmed' | 'waiting' | 'ready' | 'restricted' | null,
  board: BoardPost[] = [], at = NOW
) {
  const pr = status === null ? null : 42
  const watch = pr === null ? null : watchPrReadiness({
    generation: 1, pr_ref: 'owner/repo#42', head_sha: status === 'unconfirmed' ? PREVIOUS_HEAD : FULL_HEAD,
    status: status === 'waiting' ? 'armed' : 'already_settled', checked_at: WATCH_AT, armed_at: WATCH_AT,
    ci_settled: true, required_checks_passed: true, merge_ready: status !== 'restricted'
  }, null, pr, 'owner/repo', FULL_HEAD)
  assert.equal(watch?.status ?? null, status)
  const slice = evidenceSlice(evidence, { pr, mergeRestriction: watch?.mergeRestriction ?? null,
    ci: watch ? { status: watch.status, at: watch.at, armedAt: watch.armedAt } : undefined })
  const timeline = [...evidence.timeline]
  if (slice.verify !== 'unknown') timeline.push({ slice: slice.key, head: HEAD, kind: 'commit', at: NOW - 5 * MINUTE, round: null })
  if (pr) timeline.push({ slice: slice.key, head: null, kind: 'pr', at: null, round: null })
  const ready = watch?.status === 'ready'
  if (ready) timeline.push({ slice: slice.key, head: HEAD, kind: 'ci-ready', at: watch.at, round: null })
  slice.stage = workerStage(slice, timeline.some((row) => row.kind === 'commit' && row.head === slice.head))
  const snap = snapshot(slice, {
    at, timeline, board, alerts: ready ? [{ slice: slice.key, kind: 'gate2' }] : [],
    roster: [member({ since: WATCH_AT }), member({ key: 'reviewer', role: 'reviewer', state: 'done', retired: true })],
    tasks: [task({ detail: taskDetail({ recentPosts: board.filter((row) => row.member === 'worker').map((row) => row.id) }) })]
  })
  const delivery = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all.find((row) => row.slice?.key === slice.key)!
  assert.ok(delivery)
  const detail = buildDeliveryDetail(snap, delivery)
  const cause = deriveRootCauseModel(snap, delivery, detail)
  const ruler = stageByKey(snap, delivery)
  return { slice, cause, ruler, review: detail.review, snap, delivery }
}

const prStates = [[null, 'pending'], ['unconfirmed', 'wait'], ['waiting', 'running'], ['ready', 'pass']] as const

for (const [verify, checkState, index] of [['stale', 'wait', 2], ['pending', 'running', 2], ['pass', 'pass', 3]] as const) {
  test(`R1 rework stays attached to the next commit with local checks ${verify}, with and without a PR`, async (t) => {
    const evidence = await localEvidence(t, verify, 'rejected')
    assert.equal(evidence.verify, verify)
    assert.equal(evidence.crossReview, 'stale')
    const { review, reason, ack } = rejectionPosts(evidence.lastRound!)
    for (const [status, ciState] of prStates) {
      const view = deliveryView(evidence, status, [review, reason, ack])
      const { ruler, slice } = view
      assert.equal(slice.stage, status === null ? index : status === 'ready' ? 5 : 4)
      const cause = assertKind(view.cause, 'rework')
      assert.deepEqual(deriveRootCauseModel(view.snap, view.delivery), cause)
      assert.equal(cause.rejectedRoundLabel, 'R1 退回')
      assert.equal(cause.streakLabel, '1/3 · 距熔断余 2 次')
      assert.deepEqual([cause.rejectedHead, cause.currentHead, cause.dirtyWorktree], [OLD_HEAD, HEAD, false])
      assert.equal(cause.summary, reason.body)
      assert.equal(cause.post, reason)
      assert.deepEqual(cause.reworkAck, { actor: 'codex', at: ack.at, post: ack })
      assert.equal(JSON.stringify(cause).match(/"id":"reason"/g)?.length, 1)
      assert.equal(JSON.stringify(cause).match(/"id":"ack"/g)?.length, 1)
      assert.equal(ruler.currentStageIndex, index)
      assert.equal(ruler.byKey.implementation.state, 'rework')
      assert.equal(ruler.byKey.verification.state, checkState)
      assert.equal(ruler.byKey.ci.state, ciState)
      assert.equal(ruler.byKey.merge.state, 'pending')
    }
  })
}

test('PR readiness never advances a new commit past stale or unstarted review', async (t) => {
  for (const review of ['stale', undefined] as const) {
    const evidence = await localEvidence(t, 'pass', review)
    assert.equal(evidence.verify, 'pass')
    assert.equal(evidence.failures, 0)
    for (const [status, state] of [...prStates, ['restricted', 'danger'] as const]) {
      const view = deliveryView(evidence, status)
      assert.equal(view.review?.kind, review ?? 'not-started')
      assert.equal(view.slice.stage, status === null ? 3 : status === 'ready' ? 5 : 4)
      assert.equal(view.ruler.currentStageIndex, 3)
      assert.equal(view.ruler.byKey.review.state, 'wait')
      assert.equal(view.ruler.byKey.ci.state, state)
      assert.equal(view.ruler.byKey.merge.state, 'pending')
      assert.notEqual(view.cause.kind, 'rework')
    }
  }
})

test('local receipts pass before watch-pr confirms this HEAD, and only a bound green PR reaches Gate 2', async (t) => {
  const evidence = await localEvidence(t, 'pass', 'pass')
  assert.deepEqual([evidence.verify, evidence.crossReview, evidence.deliveryGaps], ['pass', 'pass', []])
  for (const [status, state] of prStates) {
    if (!status) continue
    const { ruler, cause } = deliveryView(evidence, status)
    assert.equal(ruler.currentStageIndex, status === 'ready' ? 5 : 4)
    assert.equal(ruler.byKey.ci.state, state)
    assert.equal(ruler.byKey.merge.state, status === 'ready' ? 'wait' : 'pending')
    if (status === 'ready') assert.equal(assertKind(cause, 'human-decision').decision, 'gate2')
    else assert.equal(cause.kind, 'normal')
  }
})

test('local failures, gaps and invalid receipts keep the ruler on the affected phase regardless of PR readiness', async (t) => {
  const passed = await localEvidence(t, 'pass', 'pass')
  const cases: [Partial<typeof passed>, number][] = [
    [{ baselineStatus: 'base_behind' }, 2],
    [{ baselineStatus: 'baseline_stale' }, 2],
    [{ verifyChecks: [check('doctor', { status: 'FAIL', exitCode: 1 })] }, 2],
    [{ deliveryGaps: ['缺失检查 · drive'] }, 2],
    [{ deliveryGaps: ['交付需有独立验证实跑通过的回执'] }, 3],
    [{ independentVerification: { kind: 'env-blocked', execution: 'ENV_BLOCKED', summary: '运行环境不可用' } }, 3],
    [{ crossReview: 'invalid' }, 3]
  ]
  for (const status of ['unconfirmed', 'waiting', 'ready'] as const) {
    for (const [gap, index] of cases) {
      const { ruler, cause } = deliveryView({ ...passed, ...gap }, status)
      assert.equal(cause.kind, 'verify-issue')
      assert.equal(ruler.currentStageIndex, index)
      assert.equal(ruler.byKey.merge.state, 'pending')
    }
  }
})

test('PR-linked development and uncommitted edits stall at 20 minutes of silence', async (t) => {
  const at = WATCH_AT + 20 * MINUTE
  for (const [verify, review] of [['unknown'], ['dirty'], ['dirty', 'pass']] as const) {
    const evidence = await localEvidence(t, verify, review)
    if (verify === 'dirty') assert.match(evidence.deliveryGaps.join(' '), /未提交的产品改动/)
    for (const status of ['waiting', 'ready', 'unconfirmed'] as const) {
      const { cause, ruler, slice, snap, delivery } = deliveryView(evidence, status, [], at)
      assert.equal(slice.stage, status === 'ready' ? 5 : 4)
      assert.equal(deriveRootCauseModel(snap, delivery, undefined, at - 1).kind, verify === 'dirty' ? 'verify-issue' : 'normal')
      assert.equal(stageByKey({ ...snap, at: at - 1 }, delivery).byKey.implementation.state, 'running')
      const stall = assertKind(cause, 'stall')
      assert.equal(stall.stageKey, 'implementation')
      assert.equal(stall.stalledDurationMs, 20 * MINUTE)
      assert.equal(ruler.currentStageIndex, 1)
      assert.equal(ruler.byKey.implementation.state, 'stall')
      assert.equal(ruler.byKey.ci.state, status === 'ready' ? 'pass' : status === 'waiting' ? 'running' : 'wait')
    }
  }
})

test('verification issues preserve each result, recorded head, gaps, and exit codes', () => {
  const slice = worktree({
    stage: 2, verify: 'fail', verifyHead: HEAD,
    verifyChecks: [check('doctor'), check('drive', { status: 'FAIL', exitCode: 17 }),
      check('lint', { head: OLD_HEAD, status: 'FAIL', exitCode: 3 })],
    deliveryGaps: ['缺失检查 · routes', '过期检查 · lint'],
    independentVerification: { kind: 'env-blocked', summary: '缺运行环境', execution: 'ENV_BLOCKED' }
  })
  const cause = assertKind(deriveRootCauseModel(snapshot(slice), entry(slice)), 'verify-issue')
  assert.deepEqual(cause.checks.map(({ name, status, applicability, check }) => [name, status, applicability, check?.head ?? null]), [
    ['drive', 'FAIL', 'current', HEAD], ['lint', 'FAIL', 'previous', OLD_HEAD], ['routes', null, 'missing', null]
  ])
  assert.match(cause.lines.join('\n'), /drive · FAIL · 退出码 17/)
  assert.match(cause.lines.join('\n'), /lint · FAIL · 退出码 3/)
  assert.match(cause.lines.join('\n'), /routes · 检查未齐/)
  assert.match(cause.lines.join('\n'), /过期检查 · lint/)
  assert.match(cause.lines.join('\n'), /ENV_BLOCKED · 缺运行环境/)
  const bareBlock = { ...slice, independentVerification: { kind: 'env-blocked', execution: 'ENV_BLOCKED', summary: '' } } satisfies Slice
  assert.ok(assertKind(deriveRootCauseModel(snapshot(bareBlock), entry(bareBlock)), 'verify-issue').gaps.includes('ENV_BLOCKED'))
  assert.doesNotMatch(cause.lines.join('\n'), /doctor.*失败/)

  const invalid = worktree({ verify: 'invalid', verifyHead: HEAD, verifyChecks: [check('doctor')] })
  assert.equal(assertKind(deriveRootCauseModel(snapshot(invalid), entry(invalid)), 'verify-issue').checks[0]?.applicability, 'invalid')
  const editing = { ...invalid, stage: 2, deliveryGaps: [DIRTY_GAP],
    verifyChecks: [check('drive', { status: 'FAIL', exitCode: 2 }), check('doctor')] }
  const dirty = assertKind(deriveRootCauseModel(snapshot(editing), entry(editing)), 'verify-issue')
  assert.equal(dirty.summary, '有未提交改动')
  assert.equal(dirty.dirtyWorktree, true)
  assert.equal(dirty.checks[0]?.status, 'FAIL')
  assert.match(dirty.lines.join('\n'), /退出码 2/)
  assert.equal(stageByKey(snapshot(editing), entry(editing)).byKey.verification?.state, 'wait')
  const stale = worktree({ stage: 2, verify: 'stale', verifyChecks: [check('drive')], deliveryGaps: ['过期检查 · drive'] })
  assert.equal(assertKind(deriveRootCauseModel(snapshot(stale), entry(stale)), 'verify-issue').checks[0]?.applicability, 'stale')
})

test('stall threshold uses the newest branch event at 19, 20 and 28 minutes', () => {
  const slice = worktree({ stage: 2, verify: 'pending', verifyHead: HEAD, verifyChecks: [
    check('drive', { status: 'RUNNING', exitCode: null, startedAt: NOW - 20 * MINUTE })
  ] })
  const active = member({ since: NOW - 21 * MINUTE })
  const snap = snapshot(slice, {
    roster: [active], timeline: [
      { slice: slice.key, head: HEAD, at: NOW - 25 * MINUTE, round: null, kind: 'commit' },
      { slice: 'other-branch', head: HEAD, at: NOW, round: null, kind: 'verify-pass' }
    ]
  })
  const delivery = entry(slice, { latestAt: NOW - 28 * MINUTE, jumpMember: active })
  const model = (at?: number) => deriveRootCauseModel(snap, delivery, undefined, at)
  assert.equal(model(NOW - MINUTE).kind, 'normal')
  const twenty = assertKind(model(), 'stall')
  assert.equal(twenty.stalledDurationMs, 20 * MINUTE)
  assert.equal(twenty.stalledMinutesLabel, '20m')
  assert.equal(twenty.stageLabel, '检查')
  assert.equal(twenty.lastEventAt, NOW - 20 * MINUTE)
  assert.equal(twenty.disclaimer, '尚无失败退出码，长耗时不等同于失败')
  assert.equal(twenty.isStaticStall, true)
  assert.equal(twenty.canLocateTerminal, true)
  assert.equal(assertKind(model(NOW + 8 * MINUTE), 'stall').stalledMinutesLabel, '28m')
  assert.equal(stageByKey(snap, delivery).byKey.verification?.state, 'stall')
  assert.equal(stageByKey({ ...snap, at: null }, delivery).byKey.verification?.state, 'running')
  assert.equal(deriveRootCauseModel({ ...snap, roster: [member({ since: NOW - MINUTE })] }, delivery).kind, 'normal')
  assert.equal(deriveRootCauseModel(snap, { ...delivery, latestAt: NOW - MINUTE }).kind, 'normal')
  assert.equal(deriveRootCauseModel({ ...snap, timeline: [{ slice: slice.key, head: HEAD, at: NOW, round: null, kind: 'commit' }] }, delivery).kind, 'normal')
})

test('dispatch-required check gaps stay visible during progress without taking over development or running checks', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lg-fusion-evidence-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const audit = join(root, '.audit')
  const runs = join(audit, 'verify-runs')
  await mkdir(runs, { recursive: true })
  await writeFile(join(audit, 'dispatch-context.json'), JSON.stringify({ tier: 'L2', required_checks: ['doctor', 'drive'] }))
  const at = NOW - 25 * MINUTE
  const metrics = parseMetrics({ text: '', partial: false })
  const bound = task({ at, detail: taskDetail() })
  const roster = [member({ since: at })]
  const readSlice = async (stage: Slice['stage']) => evidenceSlice(await readEvidence(root, 'branch', FULL_HEAD, metrics), { stage })
  const view = (slice: Slice, now: number) => {
    const snap = snapshot(slice, { tasks: [bound], roster, at: now })
    const delivery = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all.find((item) => item.task?.id === bound.id)!
    assert.ok(delivery)
    return { cause: deriveRootCauseModel(snap, delivery), ruler: stageByKey(snap, delivery) }
  }

  const coding = await readSlice(1)
  assert.deepEqual(coding.deliveryGaps, ['缺失检查 · doctor、drive'])
  const planning = view({ ...coding, stage: 0, tier: 'L3' }, at + 5 * MINUTE)
  assert.equal(assertKind(planning.cause, 'human-decision').decision, 'gate1')
  assert.equal(planning.ruler.byKey.verification?.state, 'pending')
  const active = view(coding, at + 5 * MINUTE)
  assert.equal(active.cause.kind, 'normal')
  assert.equal(active.ruler.currentStageIndex, 1)
  assert.equal(active.ruler.byKey.implementation?.state, 'running')
  assert.equal(active.ruler.byKey.verification?.state, 'pending')
  assert.ok(active.ruler.byKey.verification?.digest.lines.includes('drive · 检查未齐'))
  const stalledCoding = view(coding, NOW)
  assert.equal(assertKind(stalledCoding.cause, 'stall').stageKey, 'implementation')
  assert.equal(stalledCoding.ruler.currentStageIndex, 1)
  assert.equal(stalledCoding.ruler.byKey.implementation?.state, 'stall')

  const idle = view(await readSlice(2), NOW)
  assert.equal(assertKind(idle.cause, 'verify-issue').checks.length, 2)
  assert.equal(idle.ruler.currentStageIndex, 2)
  assert.equal(idle.ruler.byKey.verification?.state, 'wait')

  await writeFile(join(runs, 'doctor.json'), JSON.stringify({
    name: 'doctor', product_head: FULL_HEAD, status: 'RUNNING', exit_code: null, started_at: new Date(at).toISOString()
  }))
  const checking = await readSlice(2)
  assert.deepEqual(checking.deliveryGaps, ['缺失检查 · drive'])
  assert.equal(checking.verify, 'pending')
  assert.equal(checking.verifyChecks[0]?.startedAt, at)
  const activeCheck = view(checking, at + 5 * MINUTE)
  assert.equal(activeCheck.cause.kind, 'normal')
  assert.equal(activeCheck.ruler.byKey.verification?.state, 'running')
  assert.ok(activeCheck.ruler.byKey.verification?.digest.lines.includes('drive · 检查未齐'))
  const stalledCheck = view(checking, NOW)
  assert.equal(assertKind(stalledCheck.cause, 'stall').stageKey, 'verification')
  assert.equal(stalledCheck.ruler.currentStageIndex, 2)
  assert.equal(stalledCheck.ruler.byKey.verification?.state, 'stall')

  const failed = view({ ...checking, verifyChecks: [...checking.verifyChecks, check('lint', { status: 'FAIL', exitCode: 12 })] }, NOW)
  assert.match(assertKind(failed.cause, 'verify-issue').lines.join(' '), /lint · FAIL · 退出码 12/)
  assert.equal(failed.ruler.byKey.verification?.state, 'danger')
  const stale = view({ ...checking, baselineStatus: 'baseline_stale' }, NOW)
  assert.ok(assertKind(stale.cause, 'verify-issue').checks.some((row) => row.applicability === 'baseline-stale'))
})

test('only active development, checks, or review can stall; failures and finished entries take precedence', () => {
  const at = NOW - 30 * MINUTE
  const slice = worktree()
  const delivery = entry(slice, { latestAt: at })
  assert.equal(deriveRootCauseModel(snapshot(slice), delivery).kind, 'normal')
  const active = snapshot(slice, { roster: [member()] })
  assert.equal(assertKind(deriveRootCauseModel(active, delivery), 'stall').stageKey, 'implementation')
  assert.equal(deriveRootCauseModel(active, { ...delivery, ended: true }).kind, 'normal')
  assert.equal(deriveRootCauseModel(active, { ...delivery, task: task({ state: 'failed' }) }).kind, 'normal')
  assert.equal(deriveRootCauseModel(active, { ...delivery, lane: 'passed' }).kind, 'normal')
  const failed = { ...slice, verify: 'fail' } satisfies Slice
  assert.equal(deriveRootCauseModel(snapshot(failed, { roster: [member()] }), entry(failed, { latestAt: at })).kind, 'verify-issue')
  const reviewing = worktree({ stage: 3, verify: 'pass', crossReview: 'pending',
    lastRound: { ...rejected(HEAD, at), status: 'STARTED', verdict: 'PENDING', reasonCode: null } })
  const reviewEntry = entry(reviewing, { latestAt: at })
  const reviewCause = assertKind(deriveRootCauseModel(snapshot(reviewing), reviewEntry), 'stall')
  assert.equal(reviewCause.stageKey, 'review')
  assert.equal(reviewCause.canLocateTerminal, false)
  const behind = { ...reviewing, stage: 2 }
  const stalledReview = stageByKey(snapshot(behind), { ...reviewEntry, slice: behind })
  assert.equal(stalledReview.currentStageIndex, 3)
  assert.equal(stalledReview.byKey.review?.state, 'stall')
  const unknownStart = { ...reviewing, lastRound: { ...reviewing.lastRound!, at: null } }
  assert.equal(deriveRootCauseModel(snapshot(unknownStart), { ...reviewEntry, slice: unknownStart, latestAt: null }).kind, 'normal')
})

test('header reserves its unavailable banner and freeze for unavailable only', () => {
  for (const availability of ['ready', 'loading', 'no-project', 'non-pstack', 'unavailable'] as const) {
    const model = deriveHeaderSourceModel(snapshot(null, { availability }))
    const unavailable = availability === 'unavailable'
    assert.equal(model.showUnavailableBanner, unavailable)
    assert.equal(model.freezeWriteAndMotion, unavailable)
    assert.equal(Boolean(model.unavailableText), unavailable)
    assert.equal(Boolean(model.compactPill), availability === 'ready')
  }
})

test('header summarizes live main, run and task coverage, and partial sources without fake main state', () => {
  const main: Member = member({ role: 'main', key: 'main', slice: 'main' })
  const ready = snapshot(null, {
    members: [main], runs: Array.from({ length: 16 }, (_, i) => ({ id: `run-${i}`, label: '运行', at: NOW, retired: false })),
    runCount: 31, taskScope: { limit: 48, total: 52, readFailures: 0 },
    tasks: Array.from({ length: 48 }, (_, i) => task({ id: `task-${i}` })),
    inboxScope: { loadedRuns: 16, totalRuns: 31, truncated: true, postsLimited: true },
    orchestration: 'partial', metrics: 'unknown', inventoryTruncated: true
  })
  const compact = deriveHeaderSourceModel(ready).compactPill!
  assert.equal(compact.mainLabel, '主控执行中')
  assert.equal(compact.runCoverage.label, '16/31')
  assert.equal(compact.taskCoverage.label, '48/52')
  assert.equal(compact.hasPartialWarning, true)
  assert.match(compact.summary, /主控执行中.*16\/31.*48\/52.*数据不完整/)
  assert.match(compact.popoverLines.join('\n'), /编排来源覆盖不全/)
  assert.match(compact.popoverLines.join('\n'), /工作树清单已截断/)
  assert.match(compact.popoverLines.join('\n'), /任务窗口已截断/)
  const disconnected = deriveHeaderSourceModel({ ...ready,
    members: [{ ...main, state: 'unknown' }],
    roster: [{ ...main, label: 'main', retired: false, state: 'working', offline: true, activityUnverified: true }]
  }).compactPill!
  assert.equal(disconnected.mainLabel, '主控会话可识别')
  assert.equal(disconnected.mainWorking, false)
  const unbound = deriveHeaderSourceModel({ ...ready, members: [{ ...main, engine: null, model: null, state: 'unknown', jump: null }] }).compactPill!
  assert.equal(unbound.mainLabel, '主控会话未附着')
  assert.doesNotMatch(unbound.summary + unbound.popoverLines.join(), /未知/)
  assert.equal(deriveHeaderSourceModel(snapshot()).compactPill?.hasPartialWarning, false)
})

test('history coverage and a finished coordinator do not produce a pending decision', () => {
  const runCoverage = { identified: 33, identifiedComplete: true, recent: 16, gatesChecked: 20, gatesComplete: false }
  const source = snapshot(null, {
    members: [member({ role: 'main', key: 'main', slice: 'main', state: 'done' })],
    runCount: 33, runCoverage, taskScope: { limit: 48, total: 3, readFailures: 0 },
    tasks: Array.from({ length: 3 }, (_, i) => task({ id: `task_${i}` })),
    inboxScope: { loadedRuns: 1, totalRuns: 1, truncated: false }
  })
  const partial = deriveHeaderSourceModel(source).compactPill!
  assert.equal(partial.mainLabel, '主控已结束')
  assert.equal(partial.mainWorking, false)
  assert.equal(partial.runCoverage.label, '16/33')
  assert.equal(partial.taskCoverage.label, '3/3')
  assert.equal(partial.decisionCount, 0)
  assert.equal(partial.hasPartialWarning, false)
  assert.match(partial.popoverLines.join('\n'), /待办范围未核全/)
  assert.match(partial.popoverLines.join('\n'), /运行消息 · 1\/1 次运行/)
  const open = deriveHeaderSourceModel({ ...source, projectDecisions: [{
    id: 'old-gate', kind: 'gate1', runId: 'older', taskId: 'old-task', sliceKey: null, label: '历史工作树'
  }] }).compactPill!
  assert.equal(open.decisionCount, 1)
  assert.doesNotMatch(open.summary, /需要我处理/)

  const slice = worktree({ tier: 'L3' })
  const currentGate = {
    ...source, slices: [slice],
    tasks: [task({ detail: taskDetail({ sliceKey: slice.key, gateQuestion: '等待范围确认' }) })]
  }
  assert.equal(deriveHeaderSourceModel(currentGate).compactPill?.decisionCount, 0)
  const corroborated: Snapshot = { ...currentGate, alerts: [{ slice: slice.key, kind: 'gate1' }] }
  assert.equal(deriveHeaderSourceModel(corroborated).compactPill?.decisionCount, 1)
  assert.equal(deriveHeaderSourceModel({ ...corroborated, projectDecisions: [] }).compactPill?.decisionCount, 0)
})

test('ownership rejects historical attempts and preserves explicit role and review preview', () => {
  const slice = worktree()
  const old = member({ key: 'old', model: 'prior-model', retired: true })
  const roster = [old, member()]
  const missing = task({ members: ['old', 'worker'], detail: taskDetail({ attemptMember: null, canPreviewReview: true }) })
  const snap = snapshot(slice, { roster, tasks: [missing] })
  const entries = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all
  const current = entries.find((row) => row.task?.id === missing.id)!
  assert.ok(current)
  const capsules = deriveOwnershipCapsules(snap, current)
  assert.equal(capsules[0]?.summary, '归属未确认')
  assert.equal(capsules[1]?.summary, '预计')
  assert.equal(capsules[1]?.previewTaskId, missing.id)
  assert.doesNotMatch(JSON.stringify(capsules), /prior-model/)
  const watch = member({ key: 'watch', role: 'watch-pr' })
  const main = member({ key: 'main', role: 'main' })
  const participants = { ...current.participants, implementer: old, watchPr: watch, coordinator: main }
  const explicit = deriveOwnershipCapsules(snap, { ...current, participants })
  assert.deepEqual(explicit.map((capsule) => capsule.label), ['执行', '终审', 'PR 监听', '主控'])
  assert.equal(explicit[0]?.summary, '归属未确认')
  const explore = { ...slice, explore: true }
  assert.equal(deriveOwnershipCapsules(snap, { ...current, slice: explore, participants })[1]?.summary, '探索模式不适用')
})

test('ownership retains retired participants bound to the current review and completed PR', () => {
  const reviewAt = NOW - 2 * MINUTE
  const reviewer = member({ key: 'reviewer', role: 'reviewer', engine: 'antigravity', model: 'review-model',
    state: 'done', retired: true, since: reviewAt - MINUTE })
  const watch = member({ key: 'watch', role: 'watch-pr', state: 'done', retired: true, since: reviewAt })
  const implementer = member({ state: 'done', retired: true })
  const reviewed = post({ id: 'verified', member: reviewer.key, from: '@reviewer', type: 'worker_done',
    dispatchId: 'review-dispatch', taskId: 'review-task', head: HEAD, at: reviewAt, outcome: 'succeeded' })
  const merged = worktree({ stage: 5, verify: 'pass', verifyHead: HEAD, crossReview: 'pass', review: 1,
    lastRound: { ...rejected(HEAD, reviewAt), status: 'VERIFIED', verdict: 'PASS', reasonCode: null },
    reviewMessageId: reviewed.id, pr: 42, ci: { status: 'ready', at: NOW - MINUTE, armedAt: reviewAt, merged: true } })
  const reported = task({ state: 'completed', completedAt: reviewAt, detail: taskDetail() })
  const capsules = (slice: Slice, roster: RosterMember[], tasks: SwarmTask[], board: BoardPost[]) => {
    const snap = snapshot(slice, { tasks, roster, board })
    const delivery = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all.find((item) => item.slice?.key === slice.key)!
    assert.ok(delivery)
    return { delivery, ownership: deriveOwnershipCapsules(snap, delivery) }
  }

  const completed = capsules(merged, [implementer, reviewer, watch], [reported], [reviewed])
  assert.equal(completed.delivery.result, 'merged')
  assert.deepEqual(completed.ownership.map(({ role, memberKey }) => [role, memberKey]), [
    ['implementer', implementer.key], ['reviewer', reviewer.key], ['watch-pr', watch.key]
  ])
  assert.match(completed.ownership[1]!.summary, /antigravity · review-model/)
  const worktreeOnly = capsules(merged, [implementer, reviewer, watch], [], [reviewed])
  assert.equal(worktreeOnly.delivery.task, null)
  assert.equal(worktreeOnly.ownership[0]?.memberKey, implementer.key)

  const returned = { ...reviewed, id: 'returned', body: '缺少检查项', outcome: 'failed' }
  const rejectedSlice = worktree({ stage: 3, verify: 'pass', crossReview: 'fail', review: 1, failures: 1,
    lastRound: rejected(HEAD, reviewAt), reviewMessageId: returned.id, blockingFindings: [returned.body] })
  const active = task({ detail: taskDetail() })
  const retry = capsules(rejectedSlice, [member(), reviewer], [active], [returned])
  assert.equal(retry.delivery.ended, false)
  assert.equal(retry.ownership[1]?.memberKey, reviewer.key)
  const reviewOnOldHead = { ...rejectedSlice, head: OLD_HEAD, crossReview: 'stale' } satisfies Slice
  const onNewHead = capsules(reviewOnOldHead, [member(), reviewer], [active], [returned])
  assert.equal(onNewHead.ownership[1]?.summary, '归属未确认')
})

test('ownership normalization recognizes embedded Antigravity effort and displays actual conflicts', () => {
  const slice = worktree()
  const configured = { engine: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' }
  const runtime = { engine: 'antigravity', model: 'gemini-4-neon-xhigh', effort: null, reported: true }
  const t = task({ detail: taskDetail() })
  const capsules = (runner: RosterMember) => {
    const snap = snapshot(slice, { roster: [runner], tasks: [t] })
    const current = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all.find((row) => row.task?.id === t.id)!
    return deriveOwnershipCapsules(snap, current)[0]!
  }
  const same = capsules(member({ modelEvidence: { configured, runtime } }))
  assert.equal(same.provenanceState, 'confirmed')
  assert.ok(same.popoverRows.every((row) => row.sourceKind !== 'diff'))
  const conflict = capsules(member({ modelEvidence: { configured, runtime: { ...runtime, model: 'gemini-4-carbon-high' } } }))
  assert.equal(conflict.provenanceState, 'mismatch')
  assert.deepEqual(conflict.popoverRows.map(({ sourceKind, model, effort }) => [sourceKind, model, effort]), [
    ['actual', 'gemini-4-carbon-high', null], ['diff', 'gemini-4-neon', 'xhigh']
  ])
})

test('legacy members intent expands worktrees while keeping primary tabs stable', () => {
  assert.deepEqual(normalizePrimaryTab('members'), { tab: 'progress', expandWorktreesFold: true })
  assert.deepEqual(normalizePrimaryTab(undefined), { tab: 'progress', expandWorktreesFold: false })
  assert.deepEqual(normalizePrimaryTab('progress'), { tab: 'progress', expandWorktreesFold: false })
  assert.deepEqual(normalizePrimaryTab('board'), { tab: 'board', expandWorktreesFold: false })
})

test('evidence and source inspectors open on demand and clear on branch, task, tab, run or project switch', () => {
  const scope: InspectorScope = { projectKey: 'project', runId: 'run', tab: 'progress', entryId: 'task', sliceKey: 'branch' }
  const initial = initialOnDemandInspectorState(scope)
  assert.equal(initial.open, false)
  assert.equal(initial.kind, null)
  const headComparison = { rejectedHead: OLD_HEAD, currentHead: HEAD, dirtyWorktree: true }
  const actions: OnDemandInspectorAction[] = [{ type: 'open-evidence' }, { type: 'open-source', headComparison }]
  const scopeChanges: Partial<InspectorScope>[] = [
    { entryId: 'new-task' }, { sliceKey: 'new-branch' }, { tab: 'board' }, { runId: 'new-run' }, { projectKey: 'new-project' }
  ]
  for (const action of actions) {
    const opened = reduceOnDemandInspector(initial, action)
    assert.equal(opened.open, true)
    if (opened.kind === 'source') assert.deepEqual(opened.headComparison, headComparison)
    assert.equal(reduceOnDemandInspector(opened, { type: 'sync-context', scope: { ...scope } }), opened)
    for (const change of scopeChanges) {
      const next = { ...scope, ...change }
      assert.deepEqual(reduceOnDemandInspector(opened, { type: 'sync-context', scope: next }), initialOnDemandInspectorState(next))
    }
    assert.deepEqual(reduceOnDemandInspector(opened, { type: 'close' }), initial)
  }
  const routes = reduceOnDemandInspector(initial, { type: 'open-routes', previewTaskId: 'task' })
  assert.deepEqual(routes, { scope, open: true, kind: 'routes', previewTaskId: 'task', returnTo: initial })
  assert.equal(reduceOnDemandInspector(routes, { type: 'sync-context', scope: { ...scope, projectKey: 'new' } }).open, false)
})

test('return-list restores the explicit dispatch list through both general and task routes', () => {
  const initial = initialOnDemandInspectorState()
  const evidence = reduceOnDemandInspector(initial, { type: 'open-evidence' })
  const list = reduceOnDemandInspector(evidence, { type: 'open-default', drawerViewport: false })
  assert.deepEqual(list, { scope: null, open: true, kind: 'default' })
  const routes = reduceOnDemandInspector(list, { type: 'open-routes' })
  const preview = reduceOnDemandInspector(routes, { type: 'open-routes', previewTaskId: 'task' })
  assert.equal(reduceOnDemandInspector(preview, { type: 'close-routes' }), list)
  assert.deepEqual(reduceOnDemandInspector(preview, { type: 'close' }), initial)
})

test('the board dispatch list rests inline when wide and opens a modal only on request when narrow', () => {
  const scope: InspectorScope = { projectKey: 'project', runId: 'run', tab: 'board', entryId: null, sliceKey: 'branch' }
  const initial = initialOnDemandInspectorState(scope)
  const evidence = reduceOnDemandInspector(initial, { type: 'open-evidence' })
  const openWide = { type: 'open-default', drawerViewport: false } as const
  const widen = { type: 'sync-viewport', drawerViewport: false } as const
  const shrink = { type: 'sync-viewport', drawerViewport: true } as const

  assert.deepEqual(reduceOnDemandInspector(evidence, openWide), initial)
  const drawer = reduceOnDemandInspector(evidence, { type: 'open-default', drawerViewport: true })
  assert.equal(drawer.kind, 'default')
  assert.deepEqual(deriveInspectorVisibility(drawer, scope.tab, true), { inlineOpen: false, drawerOpen: true })
  const wide = reduceOnDemandInspector(drawer, widen)
  assert.deepEqual(wide, initial)
  assert.equal(reduceOnDemandInspector(wide, shrink), wide)
  assert.deepEqual(deriveInspectorVisibility(wide, scope.tab, false), { inlineOpen: true, drawerOpen: false })

  const routes = reduceOnDemandInspector(drawer, { type: 'open-routes' })
  const wideRoutes = reduceOnDemandInspector(routes, widen)
  assert.equal(wideRoutes.kind, 'routes')
  assert.deepEqual(reduceOnDemandInspector(wideRoutes, { type: 'close-routes' }), initial)

  assert.equal(reduceOnDemandInspector(evidence, widen), evidence)
  const progressList = reduceOnDemandInspector(initialOnDemandInspectorState({ ...scope, tab: 'progress' }), openWide)
  assert.equal(progressList.kind, 'default')
  assert.equal(reduceOnDemandInspector(progressList, widen), progressList)
})

test('the board dispatch drawer follows worktree selection within its current run and tab', () => {
  const scope: InspectorScope = { projectKey: 'project', runId: 'run', tab: 'board', entryId: null, sliceKey: 'branch' }
  const drawer = reduceOnDemandInspector(initialOnDemandInspectorState(scope), { type: 'open-default', drawerViewport: true })
  const nextScope = { ...scope, sliceKey: 'other-branch' }
  const selected = reduceOnDemandInspector(drawer, { type: 'sync-context', scope: nextScope })
  assert.deepEqual(selected, { scope: nextScope, open: true, kind: 'default' })
  assert.equal(reduceOnDemandInspector(selected, { type: 'sync-context', scope: { ...nextScope } }), selected)
  for (const change of [{ projectKey: 'other-project' }, { runId: 'other-run' }, { tab: 'progress' }] as const) {
    const moved = { ...nextScope, ...change }
    assert.deepEqual(reduceOnDemandInspector(selected, { type: 'sync-context', scope: moved }), initialOnDemandInspectorState(moved))
  }
})

test('responsive-return derives visibility at the current breakpoint and discards stale route returns', () => {
  const scope: InspectorScope = { projectKey: 'project', runId: 'run', tab: 'progress', entryId: 'task', sliceKey: 'branch' }
  const initial = initialOnDemandInspectorState(scope)
  for (const action of [{ type: 'open-evidence' }, { type: 'open-source' }] as const) {
    const before = reduceOnDemandInspector(initial, action)
    const routes = reduceOnDemandInspector(before, { type: 'open-routes' })
    const restored = reduceOnDemandInspector(routes, { type: 'close-routes' })
    assert.equal(restored, before)
    assert.deepEqual(deriveInspectorVisibility(restored, scope.tab, false), { drawerOpen: false, inlineOpen: true })
    assert.deepEqual(deriveInspectorVisibility(restored, scope.tab, true), { drawerOpen: true, inlineOpen: false })
    const closed = reduceOnDemandInspector(restored, { type: 'close' })
    assert.deepEqual(deriveInspectorVisibility(closed, scope.tab, true), { drawerOpen: false, inlineOpen: false })
    assert.deepEqual(deriveInspectorVisibility(closed, scope.tab, false), { drawerOpen: false, inlineOpen: false })
    assert.deepEqual(deriveInspectorVisibility(closed, 'board', false), { drawerOpen: false, inlineOpen: true })

    for (const change of [{ tab: 'board' }, { entryId: 'other-task' }, { sliceKey: 'other-branch' }] as const) {
      const nextScope = { ...scope, ...change }
      const moved = reduceOnDemandInspector(routes, { type: 'sync-context', scope: nextScope })
      assert.equal(moved.kind, 'routes')
      assert.deepEqual(reduceOnDemandInspector(moved, { type: 'close-routes' }), initialOnDemandInspectorState(nextScope))
    }
  }
})

test('worktree fold lists read-only main and unbound idle trees, with retired count and external alerts', () => {
  const main = worktree({ key: 'main', main: true, stage: null, tier: null })
  const bound = worktree({ key: 'bound' })
  const idle = worktree({ key: 'idle' })
  const busy = worktree({ key: 'busy' })
  const remoteGate = worktree({ key: 'other' })
  const externalAlerts = [{ slice: 'other', label: '另一运行', reason: 'other-run', kind: 'gate2' }] satisfies Snapshot['externalAlerts']
  const snap = snapshot(null, {
    slices: [main, bound, idle, busy, remoteGate], externalAlerts,
    roster: [member({ slice: busy.key }), member({ key: 'retired', slice: idle.key, retired: true, state: 'done' })]
  })
  const fold = deriveIdleWorktreesFold(snap, [entry(bound), entry(idle, { ended: true })])
  assert.deepEqual(fold.mainWorktrees.map((slice) => slice.key), ['main'])
  assert.deepEqual(fold.idleWorktrees.map((slice) => slice.key), ['idle'])
  assert.equal(fold.retiredMemberCount, 1)
  assert.deepEqual(fold.externalAlerts, externalAlerts)
})

test('only running twigs spin and unavailable, stalled, circuit open and ended tasks have zero motion', () => {
  const node: ExecutionStageNode = {
    id: 'parent', phase: 'verification', mark: 'run', label: '', result: '', defaultOpen: false,
    twigs: [
      { id: 'running', mark: 'run', label: '', status: '', tone: 'running' },
      { id: 'passed', mark: 'pass', label: '', status: '', tone: 'pass' }
    ], note: null, verifiedChip: null, reportAction: false, postAction: null
  }
  const tree: ExecutionStageNode[] = [node, { ...node, id: 'history', phase: 'history',
    twigs: [{ ...node.twigs[0]!, id: 'old-running' }] }]
  const slice = worktree()
  const snap = snapshot(slice)
  const delivery = entry(slice)
  const cause = deriveRootCauseModel(snap, delivery)
  assert.deepEqual(deriveMotionBudget(snap, delivery, tree, cause), { spinTwigIds: ['running'], glowStageKey: 'verification' })
  const stalledSnap = snapshot(slice, { roster: [member()] })
  const stale = assertKind(deriveRootCauseModel(stalledSnap, { ...delivery, latestAt: NOW - 30 * MINUTE }), 'stall')
  const empty = { spinTwigIds: [], glowStageKey: null }
  assert.deepEqual(deriveMotionBudget(snap, delivery, tree, stale), empty)
  assert.deepEqual(deriveMotionBudget({ ...snap, availability: 'unavailable' }, delivery, tree, cause), empty)
  assert.deepEqual(deriveMotionBudget(snap, { ...delivery, slice: { ...slice, circuitOpen: true } }, tree, cause), empty)
  assert.deepEqual(deriveMotionBudget(snap, { ...delivery, ended: true }, tree, cause), empty)
  assert.deepEqual(deriveMotionBudget(snap, { ...delivery, result: 'merged' }, tree, cause), empty)
})

test('unlock reason keeps the protocol rules and requires eight visible graphemes', () => {
  const family = '👨‍👩‍👧‍👦'
  for (const invalid of [null, '短', 'abcdefgh'.repeat(65), '-reason', '-abcdefgh', 'abc\u0001defgh',
    '\u200B'.repeat(8), '\u3164'.repeat(8), '\u2800'.repeat(8), '\u0081'.repeat(8),
    '\u200C\u200D\u200Babc\uFEFFdefg', family.repeat(3), 'e\u0301'.repeat(7), '🇨🇳'.repeat(4)]) {
    assert.equal(isUnlockReasonVisiblyValid(invalid), false, String(invalid))
  }
  assert.equal(countVisibleUnlockGraphemes(family.repeat(3)), 3)
  assert.equal(countVisibleUnlockGraphemes('e\u0301'.repeat(8)), 8)
  assert.equal(countVisibleUnlockGraphemes('e\u200B\u0301'.repeat(8)), 8)
  for (const valid of ['检查通过申请继续', 'abcdefgh', '测试 abcd 修复', family.repeat(8)]) {
    assert.ok(isUnlockReasonVisiblyValid(valid), valid)
  }
})

test('unlock validation falls back conservatively when Intl.Segmenter is absent', () => {
  const segmenter = Intl.Segmenter
  try {
    Reflect.set(Intl, 'Segmenter', undefined)
    assert.equal(countVisibleUnlockGraphemes('👨‍👩‍👧‍👦'.repeat(3)), 3)
    assert.equal(isUnlockReasonVisiblyValid('👩🏽‍🚀'.repeat(3)), false)
    assert.equal(isUnlockReasonVisiblyValid('\u200B'.repeat(8)), false)
    assert.equal(isUnlockReasonVisiblyValid('测试 abcd 修复'), true)
    assert.equal(countVisibleUnlockGraphemes('检查，核对。继续'), 8)
  } finally {
    Reflect.set(Intl, 'Segmenter', segmenter)
  }
})

function intersects(a: PopoverRect, b: PopoverRect): boolean {
  return a.left < b.left + b.width && a.left + a.width > b.left &&
    a.top < b.top + b.height && a.top + a.height > b.top
}

test('popover stays aligned, clamps to both sides, and flips at the bottom', () => {
  const triggerRect = { left: 180, top: 70, width: 50, height: 20 }
  const popoverSize = { width: 140, height: 90 }
  const viewport = { width: 400, height: 300 }
  const model = computePopoverPlacement({ triggerRect, popoverSize, viewport })
  assert.deepEqual(model.rect, { left: 180, top: 97, width: 140, height: 90, placement: 'bottom' })
  assert.deepEqual(model.morphFrom, { translateX: 0, translateY: -27, scaleX: 50 / 140, scaleY: 20 / 90 })
  assert.equal(computePopoverPlacement({ triggerRect: { ...triggerRect, left: 370 }, popoverSize, viewport }).rect.left, 252)
  assert.equal(computePopoverPlacement({ triggerRect: { ...triggerRect, left: -10 }, popoverSize, viewport }).rect.left, 8)
  const flipped = computePopoverPlacement({ triggerRect: { ...triggerRect, top: 250 }, popoverSize, viewport })
  assert.equal(flipped.rect.placement, 'top')
  assert.equal(flipped.rect.top, 153)
})

test('popover avoids protected controls even when both preferred placements are obstructed', () => {
  const triggerRect = { left: 80, top: 125, width: 60, height: 20 }
  const popoverSize = { width: 120, height: 60 }
  const viewport = { width: 300, height: 340 }
  const lower = { left: 90, top: 180, width: 70, height: 25 }
  const upper = { left: 75, top: 65, width: 55, height: 25 }
  const flip = computePopoverPlacement({ triggerRect, popoverSize, viewport, protectedRects: [lower] })
  assert.equal(flip.rect.placement, 'top')
  assert.equal(intersects(flip.rect, lower), false)
  const avoid = computePopoverPlacement({ triggerRect, popoverSize, viewport, protectedRects: [lower, upper] })
  assert.equal(avoid.rect.left, triggerRect.left)
  assert.equal(avoid.rect.width, popoverSize.width)
  assert.equal(avoid.rect.height, popoverSize.height)
  assert.equal(intersects(avoid.rect, lower), false)
  assert.equal(intersects(avoid.rect, upper), false)
  assert.ok(Object.values(avoid.morphFrom).every(Number.isFinite))

  const large = computePopoverPlacement({ triggerRect, viewport, popoverSize: { width: 500, height: 500 }, protectedRects: [lower] })
  assert.equal(large.rect.left, 8)
  assert.equal(large.rect.width, 284)
  assert.equal(intersects(large.rect, lower), false)
  const tiny = computePopoverPlacement({ triggerRect, viewport: { width: 0, height: 0 }, popoverSize })
  assert.ok(Object.values(tiny.morphFrom).every(Number.isFinite))
})

test('task execution separates selected work, owned events, observation and the 20-minute boundary', () => {
  const dispatched = NOW - 43 * MINUTE
  const first = task({ id: 'slice-1', title: '第一片', state: 'waiting', detail: taskDetail({ sliceKey: 'first' }) })
  const second = task({ id: 'slice-2', title: '第二片', at: dispatched, members: ['second-worker'],
    detail: taskDetail({ attemptMember: 'second-worker', attempt: {
      dispatchId: 'attempt-2', worktreeKey: 'branch', events: [{ kind: 'dispatch', at: dispatched }], previous: []
    } }) })
  const slice = worktree({ head: HEAD })
  const other = worktree({ key: 'first', head: HEAD, stage: 5, verify: 'pass', crossReview: 'pass' })
  const resting = entry(other, { id: first.id, task: first, guidance: {
    owner: '负责人', action: '等你确认合并', isWaitingOnHuman: true, decisionHeadline: '是否合并？', decisionKind: 'gate'
  } })
  const activity = entry(slice, { id: second.id, title: '第二片', task: second })
  const observer = member({ key: 'second-worker', since: null, observedAt: NOW - 20 * MINUTE })
  const snap = snapshot(slice, { slices: [other, slice], tasks: [first, second], roster: [observer] })
  const resultAt = (minutes: number) => deriveTaskExecution({ ...snap, at: dispatched + minutes * MINUTE }, activity)
  assert.equal(resultAt(19).stall, null)
  assert.equal(resultAt(20).stall?.minutes, 20)
  assert.equal(resultAt(43).stall?.label, '43 分钟没有新的推进记录')
  assert.match(resultAt(43).recentLabel ?? '', /最近记录 · .*已派工，尚无新提交/)
  assert.equal(resultAt(43).statusLabel, '执行者工作中')
  assert.equal(resultAt(43).activityAt, null)

  const refresh = { ...snap, roster: [{ ...observer, observedAt: NOW - 19 * MINUTE }],
    timeline: [{ slice: other.key, kind: 'commit', head: HEAD, at: NOW - MINUTE, round: null }]
  } satisfies Snapshot
  const active = deriveOtherActiveTasks(refresh, resting, [resting, activity])
  assert.deepEqual(active.map(({ taskId, entryId, title }) => [taskId, entryId, title]), [['slice-2', 'slice-2', '第二片']])
  assert.equal(active[0]?.observedAt, NOW - 19 * MINUTE)
  assert.equal(active[0]?.latest?.at, dispatched)
  assert.equal(active[0]?.stall?.label, '43 分钟没有新的推进记录')
  assert.equal(assertKind(deriveRootCauseModel(refresh, activity), 'stall').lastEventAt, dispatched)
  for (const [state, label] of [['waiting', '等待中'], ['blocked', '已阻塞'], ['unknown', '状态无法确认']] as const) {
    const model = deriveTaskExecution({ ...refresh, roster: [{ ...observer, state }] }, activity)
    assert.equal(model.statusLabel, label)
    assert.equal(model.stall, null)
  }
  assert.equal(deriveTaskExecution({ ...refresh, roster: [{ ...observer, offline: true }] }, activity).statusLabel, '已离线')

  const ownProgress = (kind: 'commit' | 'verify-start' | 'review-start' | 'merged', nextSlice = slice) =>
    deriveTaskExecution(refresh, { ...activity, slice: nextSlice, task: { ...second, detail: {
      ...second.detail!, attempt: { ...second.detail!.attempt!, events: [
        { kind, at: NOW - MINUTE, head: HEAD }, ...second.detail!.attempt!.events
      ] }
    } } })
  assert.equal(ownProgress('commit').latest?.at, NOW - MINUTE)
  assert.equal(ownProgress('commit').stall, null)
  assert.equal(ownProgress('verify-start', { ...slice, verify: 'pending', verifyChecks: [check('drive', { status: 'RUNNING' })] }).phase, 'checking')
  assert.equal(ownProgress('review-start', { ...slice, crossReview: 'pending' }).phase, 'reviewing')
  assert.equal(deriveTaskExecution(refresh, { ...activity, slice: { ...slice, circuitOpen: true } }).phase, 'paused')
  for (const evidence of [{ verify: 'fail' }, { crossReview: 'fail' }] satisfies Partial<Slice>[]) {
    assert.equal(deriveTaskExecution(refresh, { ...activity, slice: { ...slice, ...evidence } }).stall, null)
  }
  assert.equal(ownProgress('merged').latest?.kind, 'merged')
  const reportedFailure = { ...activity, task: { ...second, detail: {
    ...second.detail!, attempt: { ...second.detail!.attempt!, events: [
      { kind: 'report', at: NOW - 25 * MINUTE, outcome: 'failed' }, ...second.detail!.attempt!.events
    ] }
  } } } satisfies DeliveryEntry
  assert.equal(deriveTaskExecution(refresh, reportedFailure).stall, null)
  assert.deepEqual(deriveOtherActiveTasks(refresh, resting, [resting, reportedFailure]), [])
  const recycled = deriveTaskExecution(refresh, { ...activity, ended: true, slice: null, task: { ...second, detail: {
    ...second.detail!, attempt: { ...second.detail!.attempt!, worktreeRecycled: true }
  } } })
  assert.equal(recycled.statusLabel, '已结束')
  assert.match(recycled.worktreeVisibility ?? '', /交付结果待确认/)
})

test('after re-dispatch an earlier check pass cannot replace execution, but known current states are retained', () => {
  const at = NOW - 43 * MINUTE
  const slice = worktree({ stage: 3, verify: 'pass', crossReview: 'unknown', verifyHead: HEAD })
  const old = { taskId: 'old', dispatchId: 'old-dispatch', outcome: 'failed' as const, completedAt: at - MINUTE }
  const current = task({ id: 'new', at, state: 'dispatched',
    detail: taskDetail({ attempt: {
      dispatchId: 'new-dispatch', dispatchedAt: at, worktreeKey: slice.key,
      events: [{ kind: 'dispatch', at }], previous: [old]
    } }) })
  const snap = snapshot(slice, { roster: [member()], tasks: [current], timeline: [
    { slice: slice.key, at: at - 2 * MINUTE, kind: 'verify-pass', round: null, head: HEAD }
  ] })
  const dispatched = entry(slice, { id: current.id, task: current })
  const execution = deriveTaskExecution(snap, dispatched)
  assert.equal(execution.phase, 'execution')
  assert.equal(execution.stall?.label, '43 分钟没有新的推进记录')
  assert.equal(assertKind(deriveRootCauseModel(snap, dispatched), 'stall').lastEventAt, at)
  const reviewPassed = { ...dispatched, slice: { ...slice, crossReview: 'pass' as const } }
  assert.equal(deriveTaskExecution(snap, reviewPassed).phase, 'execution')
  const attempt = current.detail!.attempt!
  const finishedReview = { ...current, detail: { ...current.detail!, attempt: { ...attempt,
    events: [{ kind: 'review-pass' as const, head: HEAD, at: NOW - MINUTE }, ...attempt.events] } } }
  assert.equal(deriveTaskExecution(snap, { ...reviewPassed, task: finishedReview }).phase, 'result')
  assert.deepEqual(deriveOtherActiveTasks(snap, null, [dispatched]).map((item) => item.taskId), [current.id])
  const blocked = { ...dispatched, task: { ...current, state: 'blocked' } }
  assert.equal(deriveOtherActiveTasks({ ...snap, roster: [member({ state: 'blocked' })] }, null, [blocked])[0]?.statusLabel, '已阻塞')
})
