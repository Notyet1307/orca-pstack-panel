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
  reduceUiState
} from './graph-state.ts'
import type { TabId, UiAction, UiState } from './graph-state.ts'
import { emptySnapshot } from './protocol.ts'
import type { Snapshot } from './protocol.ts'
import { tokenizeInline, tokenizeMessage } from './safe-text.ts'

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
  const entries = (await readdir(dir)).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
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
      { id: 'p-3', sequence: 3, at: base + 54_000, type: 'message', subject: 'Broadcast', body: 'Status update', from: '@main', to: '@all', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
      { id: 'p-1', sequence: 1, at: base, type: 'dispatch', subject: 'Kickoff', body: 'Start issue-1b', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: null, outcome: null },
      { id: 'p-2', sequence: 2, at: base + 20_000, type: 'worker_done', subject: 'Done', body: 'Ready for review', from: '@implementer', to: '@main', member: 'm-impl', recipient: 'm-main', taskId: 't-1', dispatchId: null, outcome: 'succeeded' }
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
