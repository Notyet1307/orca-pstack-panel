import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { beePaletteFor, beePixels } from './bees.ts'
import {
  buildGraphScene,
  chronologicalBoard,
  computeStepDelayMs,
  formatDuration,
  initialUiState,
  normalizedRoster,
  reduceUiState,
  taskOutcome
} from './graph-state.ts'
import type { TabId, UiAction, UiState } from './graph-state.ts'
import { emptySnapshot } from './protocol.ts'
import type { BoardPost, Slice, Snapshot } from './protocol.ts'
import { tokenizeInline, tokenizeMessage } from './safe-text.ts'
import { headerStatus, memberStatusBadge, playbackTimerSignature, postMatchesMemberFilter, postReference, sliceStatus } from './swarm-ui.ts'

const postFields = {
  kind: 'inbox' as const, truncated: false, reasonCode: null, round: null, sliceKey: null, head: null, tamperKind: null, unlock: null
}
const sliceFields = {
  runScope: 'project' as const, failuresLowerBound: null, lastRound: null, receiptHead: null, verifyHead: null, unlocksUsed: null, unlockLimit: 2
}

test('exhaustive BFS proves Graph playback, tab, and unlock dialog state invariants', () => {
  const MAX_POSTS = 2
  const tabs: TabId[] = ['overview', 'board', 'members', 'graph']
  const start = initialUiState(MAX_POSTS)
  const queue: UiState[] = [start]
  const seen = new Set<string>([JSON.stringify(start)])

  const actions = (): UiAction[] => [
    ...tabs.map((tab): UiAction => ({ type: 'switchTab', tab })),
    { type: 'play' },
    { type: 'pause' },
    { type: 'tick' },
    { type: 'stepBack' },
    { type: 'stepForward' },
    { type: 'jumpStart' },
    { type: 'scrub', cursor: 0 },
    { type: 'scrub', cursor: 1 },
    { type: 'scrub', cursor: 2 },
    { type: 'snapshot', postCount: 0 },
    { type: 'snapshot', postCount: 1 },
    { type: 'snapshot', postCount: 2 },
    { type: 'selectNode', nodeId: 'member-a' },
    { type: 'selectNode', nodeId: null },
    { type: 'setMode', mode: 'hive' },
    { type: 'setMode', mode: 'mentions' },
    { type: 'reconcileSelection', visibleNodeIds: ['other'] },
    { type: 'unlockOpen' },
    { type: 'unlockCancel' },
    { type: 'unlockSubmit' },
    { type: 'unlockSettled' }
  ]

  const allActions = actions()
  while (queue.length) {
    const state = queue.shift()!
    assert.ok(state.cursor >= 0 && state.cursor <= state.postCount, 'CursorInBounds')
    if (state.playback === 'playing') {
      assert.ok(state.postCount > 0 && state.cursor < state.postCount, 'PlayingRequiresPostsAndNotPastEnd')
      assert.equal(state.tab, 'graph', 'PlayingOnlyOnGraphTab')
      assert.equal(state.unlockDialog, 'closed', 'DialogBlocksGraphPlayback')
    }
    if (state.playback === 'live') {
      assert.equal(state.cursor, state.postCount, 'LiveRequiresAtEnd')
    }
    if (state.postCount === 0) {
      assert.equal(state.selectedNodeId, null, 'SelectionClearedWhenEmpty')
    }
    for (const action of allActions) {
      if (state.unlockDialog === 'submitting' && action.type === 'unlockCancel') {
        const unchanged = reduceUiState(state, action)
        assert.equal(unchanged.unlockDialog, 'submitting', 'SubmittingCannotCancel')
        continue
      }
      const next = reduceUiState(state, action)
      const key = JSON.stringify(next)
      if (!seen.has(key)) {
        seen.add(key)
        queue.push(next)
      }
    }
  }
  assert.ok(seen.size > 40, `Expected broad state space exploration, got ${seen.size}`)
})

test('blast-radius safety: runtime UI modules contain zero innerHTML/eval sinks or external URLs', async () => {
  const dir = new URL('.', import.meta.url).pathname
  const entries = (await readdir(dir, { recursive: true })).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\s*\(|new\s+Function)\b/
  const svgNsAllowed = /^https?:\/\/www\.w3\.org\/2000\/svg$/
  for (const name of entries) {
    const content = await readFile(join(dir, name), 'utf8')
    assert.ok(!forbidden.test(content), `Forbidden DOM/eval sink found in src/${name}`)
    for (const match of content.matchAll(/https?:\/\/[^\s'"`)]+/g)) {
      if (svgNsAllowed.test(match[0])) continue
      if (name === 'redaction.ts') continue
      assert.fail(`Unexpected external URL ${match[0]} in src/${name}`)
    }
  }
})

test('safe-text keeps hostile HTML/script payloads inert while highlighting code paths', () => {
  const hostile = [
    '<img src=x onerror=alert(1)>',
    'Check `src/panel.ts` and src/swarm-ui.ts with <script>window.__xss=1</script>',
    '- <svg onload=alert(2)> updated src/bees.ts --strict'
  ].join('\n')
  const blocks = tokenizeMessage(hostile)
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].kind, 'line')
  assert.equal(blocks[0].spans.map((s) => s.value).join(''), '<img src=x onerror=alert(1)>')
  assert.equal(blocks[1].spans.some((s) => s.kind === 'code' && s.value === 'src/panel.ts'), true)
  assert.equal(blocks[1].spans.some((s) => s.kind === 'code' && s.value === 'src/swarm-ui.ts'), true)
  assert.equal(blocks[2].kind, 'bullet')
  assert.equal(blocks[2].spans.some((s) => s.kind === 'code' && s.value === 'src/bees.ts'), true)
  assert.equal(blocks[2].spans.some((s) => s.kind === 'code' && s.value === '--strict'), true)
  assert.deepEqual(tokenizeInline('plain text only'), [{ kind: 'text', value: 'plain text only' }])
})

test('bee sprites differentiate coordinator, sleeping state, and worker palettes deterministically', () => {
  assert.equal(beePaletteFor('main', 'a'), 'coordinator')
  assert.equal(beePaletteFor('reviewer', 'r1'), 'amber')
  assert.equal(beePaletteFor('watch-pr', 'w1'), 'lavender')
  const workerA = beePaletteFor('implementer', 'issue-1b')
  const workerB = beePaletteFor('implementer', 'issue-1b')
  assert.equal(workerA, workerB)
  const awake = beePixels('coordinator', { sleeping: false })
  const asleep = beePixels('coordinator', { sleeping: true })
  assert.ok(asleep.length > awake.length, 'Sleeping coordinator renders Zzz pixels')
})

test('graph scene handles mentions, hive tasks, broadcast expansion, hideInactive, and pacing', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 54_000,
    roster: [
      { key: 'm-main', slice: 's-main', label: 'main', role: 'main', engine: 'antigravity', model: 'gemini-4-neon', state: 'waiting', since: base, retired: false, jump: null },
      { key: 'm-impl', slice: 's-1', label: 'issue-1b', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: base, retired: false, jump: 'terminal' },
      { key: 'm-rev', slice: 's-1', label: 'issue-1b', role: 'reviewer', engine: 'codex', model: 'gpt-6.3-astra', state: 'done', since: base, retired: true, jump: null }
    ],
    tasks: [
      { id: 't-1', title: 'Build Swarm UI', summary: 'Implement 4 tabs', state: 'running', members: ['m-impl'], dependsOn: [], at: base, completedAt: null }
    ],
    board: [
      { ...postFields, id: 'p-3', sequence: 3, at: base + 54_000, type: 'message', subject: 'Broadcast', body: 'Status update', from: '@main', to: '@all', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
      { ...postFields, id: 'p-1', sequence: 1, at: base, type: 'dispatch', subject: 'Kickoff', body: 'Start issue-1b', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: null, outcome: null },
      { ...postFields, id: 'p-2', sequence: 2, at: base + 20_000, type: 'worker_done', subject: 'Done', body: 'Ready for review', from: '@implementer', to: '@main', member: 'm-impl', recipient: 'm-main', taskId: 't-1', dispatchId: null, outcome: 'succeeded' }
    ],
    graph: {
      nodes: [],
      edges: [],
      posts: [{ id: 'p-1', offsetMs: 0 }, { id: 'p-2', offsetMs: 20_000 }, { id: 'p-3', offsetMs: 54_000 }],
      spanMs: 54_000
    }
  }

  const ordered = chronologicalBoard(snapshot)
  assert.deepEqual(ordered.map((p) => p.sequence), [1, 2, 3])

  const mentionsState = { ...initialUiState(3), tab: 'graph' as const, mode: 'mentions' as const }
  const mentionsScene = buildGraphScene(snapshot, mentionsState)
  assert.equal(mentionsScene.nodes.length, 3)
  assert.equal(mentionsScene.edges.filter((e) => e.kind === 'mention').length, 2)
  assert.equal(mentionsScene.edges.filter((e) => e.kind === 'broadcast').length, 0)
  assert.equal(mentionsScene.nodes.find((n) => n.id === 'm-main')?.broadcastCount, 1)

  const expandedScene = buildGraphScene(snapshot, { ...mentionsState, expandAll: true })
  assert.equal(expandedScene.edges.filter((e) => e.kind === 'broadcast').length, 2)
  assert.equal(expandedScene.nodes.find((n) => n.id === 'm-main')?.broadcastCount, 0)

  const hiddenScene = buildGraphScene(snapshot, { ...mentionsState, hideInactive: true })
  assert.equal(hiddenScene.nodes.some((n) => n.id === 'm-rev'), false)

  const hiveScene = buildGraphScene(snapshot, { ...mentionsState, mode: 'hive' })
  assert.equal(hiveScene.nodes.some((n) => n.kind === 'task' && n.id === 't-1'), true)
  assert.equal(hiveScene.edges.some((e) => e.kind === 'assignment' && e.from === 'm-impl' && e.to === 't-1'), true)
  for (let i = 0; i < hiveScene.nodes.length; i += 1) {
    for (let j = i + 1; j < hiveScene.nodes.length; j += 1) {
      const a = hiveScene.nodes[i]
      const b = hiveScene.nodes[j]
      const overlapX = Math.abs(a.x - b.x) < (a.width + b.width) / 2
      const overlapY = Math.abs(a.y - b.y) < (a.height + b.height) / 2
      assert.ok(!(overlapX && overlapY), `Graph nodes ${a.id} and ${b.id} overlap`)
    }
  }

  assert.equal(computeStepDelayMs(snapshot.graph.posts, 1, 'even', 2), 450)
  assert.equal(computeStepDelayMs(snapshot.graph.posts, 1, 'realtime', 1), 2400)
  assert.equal(formatDuration(54_000), '54s')
  assert.equal(formatDuration(125_000), '2m 5s')
})

test('hive mode preserves >10 tasks with dependencies and clears selection on mode switch', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const tasks = Array.from({ length: 12 }, (_, idx) => ({
    id: `t-${idx + 1}`,
    title: `Task ${idx + 1}`,
    summary: `Summary ${idx + 1}`,
    state: 'running',
    members: ['m-impl'],
    dependsOn: idx === 11 ? ['t-1'] : [],
    at: base + idx * 1000,
    completedAt: null
  }))
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 20_000,
    roster: [
      { key: 'm-impl', slice: 's-1', label: 'issue-1b', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: base, retired: false, jump: 'terminal' }
    ],
    tasks,
    board: [
      { ...postFields, id: 'p-1', sequence: 1, at: base, type: 'dispatch', subject: 'Kickoff', body: 'Start', from: '@main', to: '@implementer', member: null, recipient: 'm-impl', taskId: 't-1', dispatchId: null, outcome: null }
    ],
    graph: { nodes: [], edges: [], posts: [{ id: 'p-1', offsetMs: 0 }], spanMs: 0 }
  }
  const hiveState = reduceUiState({ ...initialUiState(1), tab: 'graph', mode: 'hive' }, { type: 'selectNode', nodeId: 't-12' })
  assert.equal(hiveState.selectedNodeId, 't-12')
  const hiveScene = buildGraphScene(snapshot, hiveState)
  assert.equal(hiveScene.nodes.filter((n) => n.kind === 'task').length, 12)
  assert.equal(hiveScene.edges.some((e) => e.kind === 'dependency' && e.from === 't-1' && e.to === 't-12'), true)
  const backToMentions = reduceUiState(hiveState, { type: 'setMode', mode: 'mentions' })
  assert.equal(backToMentions.selectedNodeId, null)
})

test('normalizedRoster preserves live terminal focus in project view and avoids active coordinator on retired runs', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const projectWide: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base,
    selectedRun: null,
    runs: [{ id: 'r-old', label: 'Old Run', at: base, retired: true }],
    slices: [{ ...sliceFields, key: 's-1', label: 'main', main: true, head: '12345678', tier: 'L3', stage: 1, implementation: 1, review: null, failures: 0, verify: 'unknown', crossReview: 'unknown', decisions: 0, report: null, unlockable: false }],
    members: [{ key: 'live-term', slice: 's-1', role: 'implementer', engine: 'codex', model: 'gpt-6', state: 'working', since: base, jump: 'terminal' }],
    roster: [{ key: 'old-worker', slice: 's-old', label: 'old-tree', role: 'implementer', engine: 'codex', model: 'gpt-6', state: 'done', since: base, retired: true, jump: null }]
  }
  const merged = normalizedRoster(projectWide)
  assert.equal(merged.some((m) => m.key === 'live-term' && !m.retired && m.jump === 'terminal'), true)
  assert.equal(merged.some((m) => m.key === 'old-worker' && m.retired), true)

  const retiredSelected: Snapshot = {
    ...projectWide,
    selectedRun: 'r-old',
    board: [{ ...postFields, id: 'p-1', sequence: 1, at: base, type: 'message', subject: 'Note', body: 'Done', from: '@main', to: '@implementer', member: null, recipient: 'old-worker', taskId: null, dispatchId: null, outcome: null }]
  }
  const retiredRoster = normalizedRoster(retiredSelected)
  assert.equal(retiredRoster.filter((m) => !m.retired).length, 0)
  assert.equal(retiredRoster.some((m) => m.key === 'live-term'), false)
  assert.equal(retiredRoster.find((m) => m.key === 'synthetic:coordinator')?.state, 'unknown')
  assert.equal(merged.find((m) => m.key === 'synthetic:coordinator')?.state, 'unknown')
})

test('sliceStatus never reports Done 6/6 before Gate 2 release', () => {
  const mk = (overrides: Partial<Slice>): Slice => ({
    ...sliceFields, key: 's', label: 'slice', main: false, head: 'abcdef01', tier: 'L3', stage: 3,
    implementation: 1, review: 1, failures: 0, verify: 'pass', crossReview: 'pass',
    decisions: 0, report: null, unlockable: false, ...overrides
  })
  const stage3Pass = sliceStatus(mk({ stage: 3, verify: 'pass', crossReview: 'pass' }))
  assert.equal(stage3Pass.label, 'Active')
  assert.equal(stage3Pass.done, 4)

  const awaitingGate2 = sliceStatus(mk({ stage: 5, verify: 'pass', crossReview: 'pass' }))
  assert.equal(awaitingGate2.label, 'Gate 2')
  assert.equal(awaitingGate2.done, 5)

  const blocked = sliceStatus(mk({ stage: 3, crossReview: 'fail', failures: 3 }))
  assert.equal(blocked.label, 'Blocked')
  assert.equal(blocked.done, 3)

  const idle = { ...emptySnapshot(), availability: 'ready' as const, slices: [mk({ main: true, stage: null })] }
  assert.equal(headerStatus(idle).text, 'Idle')
  assert.equal(headerStatus({ ...idle, alerts: [{ slice: 's', kind: 'gate1' }] }).text, 'Live')
  assert.equal(headerStatus({ ...idle, availability: 'non-pstack' }).text, 'Idle')
  assert.equal(postReference({ sequence: 8, round: null }), '#8')
  assert.equal(postReference({ sequence: null, round: 2 }), '终审 R2')
  assert.equal(postReference({ sequence: null, round: null }), null)
})

test('same-worktree sibling sessions filter strictly by opaque member key, not display name', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const posts: BoardPost[] = [
    { ...postFields, id: 'p-0', sequence: 1, at: base, type: 'message', subject: 'Progress 0', body: 'Progress 0', from: '@implementer', to: '@main', member: 'roster-a', recipient: 'main-key', taskId: null, dispatchId: null, outcome: null },
    { ...postFields, id: 'p-1', sequence: 2, at: base + 1000, type: 'message', subject: 'Progress 1', body: 'Progress 1', from: '@implementer', to: '@main', member: 'roster-b', recipient: 'main-key', taskId: null, dispatchId: null, outcome: null }
  ]
  const onlyA = posts.filter((p) => postMatchesMemberFilter(p, { key: 'roster-a', label: '@issue-1b', isMain: false }))
  assert.deepEqual(onlyA.map((p) => p.id), ['p-0'])
})

test('a rejected dispatch remains blocked and system events do not count as passed tasks', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const task = {
    id: 'dispatch-1', title: 'Rejected dispatch', summary: 'codex', state: 'REJECTED',
    members: ['m-rev'], dependsOn: [], at: base, completedAt: base + 5000
  }
  assert.equal(taskOutcome(task), 'failed')
  for (const state of ['CIRCUIT_UNLOCK', 'CIRCUIT_ACK']) {
    assert.notEqual(taskOutcome({ state, completedAt: base }), 'passed')
  }
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 5000,
    roster: [{ key: 'm-rev', slice: 's-1', label: 'issue-1b', role: 'reviewer', engine: 'codex', model: 'gpt-6.3-astra', state: 'done', since: base, retired: false, jump: null }],
    tasks: [task],
    board: [{ ...postFields, id: 'p-1', sequence: null, at: base + 5000, type: 'REJECTED', subject: '终审未通过', body: 'codex', from: '@reviewer', to: '@project', member: 'm-rev', recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', kind: 'review', round: 3 }],
    graph: { nodes: [], edges: [], posts: [{ id: 'p-1', offsetMs: 0 }], spanMs: 0 }
  }
  const hive = buildGraphScene(snapshot, { ...initialUiState(1), tab: 'graph', mode: 'hive' })
  assert.equal(hive.nodes.find((n) => n.id === 'dispatch-1')?.status, 'blocked')
})

test('playbackTimerSignature stays unchanged across status-only snapshot pushes', () => {
  const playing = reduceUiState({ ...initialUiState(2), tab: 'graph' }, { type: 'play' })
  const posts = [{ id: 'p-1', offsetMs: 0 }, { id: 'p-2', offsetMs: 1000 }]
  const sig1 = playbackTimerSignature(playing, posts)
  const afterStatusPush = reduceUiState(playing, { type: 'snapshot', postCount: 2 })
  const sig2 = playbackTimerSignature(afterStatusPush, posts)
  assert.equal(sig1, sig2)
  const afterTick = reduceUiState(afterStatusPush, { type: 'tick' })
  assert.notEqual(playbackTimerSignature(afterTick, posts), sig1)
})

test('normalizedRoster preserves verified reviewer role and terminal jump when merging with generic roster rows', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base,
    selectedRun: null,
    slices: [{ ...sliceFields, key: 's-1', label: 'issue-1b', main: false, head: '12345678', tier: 'L3', stage: 3, implementation: 1, review: 1, failures: 0, verify: 'pass', crossReview: 'pending', decisions: 0, report: null, unlockable: false }],
    members: [{ key: 'same-key', slice: 's-1', role: 'reviewer', engine: 'codex', model: 'gpt-6.3-astra', state: 'working', since: base, jump: 'terminal' }],
    roster: [{ key: 'same-key', slice: 's-1', label: 'issue-1b', role: 'member', engine: 'codex', model: 'gpt-6.3-astra', state: 'working', since: null, retired: false, jump: 'workspace' }]
  }
  const merged = normalizedRoster(snapshot)
  const reviewer = merged.find((m) => m.key === 'same-key')
  assert.ok(reviewer)
  assert.equal(reviewer.role, 'reviewer')
  assert.equal(reviewer.jump, 'terminal')
  assert.equal(reviewer.since, base)
})

test('memberStatusBadge surfaces working -> blocked -> waiting -> done and retired distinctly', () => {
  const transitions = (['working', 'blocked', 'waiting', 'done'] as const).map((state) =>
    memberStatusBadge({ state, retired: false })
  )
  assert.deepEqual(transitions, [
    { label: '工作中', tone: 'working' },
    { label: '阻塞', tone: 'blocked' },
    { label: '等待中', tone: 'waiting' },
    { label: '已完成', tone: 'done' }
  ])
  assert.deepEqual(memberStatusBadge({ state: 'unknown', retired: false }), { label: '未知', tone: 'unknown' })
  assert.deepEqual(memberStatusBadge({ state: 'done', retired: true }), { label: '已退出', tone: 'retired' })
})
