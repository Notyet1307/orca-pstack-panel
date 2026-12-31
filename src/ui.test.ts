import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { circuitFailures, circuitState, parseMetrics, readEvidence, reviewEvents } from './evidence.ts'
import { applyDeliveryReceptions, parseTargetHistory } from './deliveries.ts'
import { deliveryCatalogFixture, deliveryResumptionFixture } from './fixtures/delivery-catalog.ts'
import { watchPrReadiness } from './orchestration.ts'
import type { MemberObservation, RunObservation } from './orchestration.ts'
import {
  attachedMainMembers,
  chronologicalBoard,
  initialUiState,
  normalizedRoster,
  reduceUiState,
  taskOutcome
} from './graph-state.ts'
import type { TabId, UiAction, UiState } from './graph-state.ts'
import { emptyEvidence, emptySnapshot } from './protocol.ts'
import type { BoardPost, PostDetail, RosterMember, RunScope, Slice, Snapshot, SwarmTask } from './protocol.ts'
import { swarmView } from './swarm.ts'
import { formatCompactActiveStage, formatPendingAuditHint, formatProgressTime } from './views/progress.ts'
import { refreshWhileVisible } from './views/app.ts'
import { tokenizeInline, tokenizeMessage } from './safe-text.ts'
import {
  BLOCKED_THREAD_NODE_CAP,
  buildBoardThreads,
  buildCausalChain,
  buildDispatchGroups,
  buildKeyHandoffPlan,
  buildProgressLedger,
  describeBoardReviewPost,
  describeReviewState,
  disambiguateMemberLabels,
  formatClock,
  formatDispatchHeaderCounter,
  formatEngineModel,
  formatHandleLabel,
  formatOutcome,
  formatSliceStageSummary,
  HEALTHY_THREAD_NODE_CAP,
  hasSliceLiveRunEvidence,
  headerStatus,
  isDirtyWorktreeInProgress,
  isReadOnlyMainSlice,
  isSliceVerifiedPass,
  isUnattachedMainMember,
  memberSortRank,
  memberStatusBadge,
  newestBoard,
  nextStepSuggestion,
  paletteToSemanticTone,
  pickKeyHandoffs,
  pickPrimarySituation,
  postMatchesMemberFilter,
  postReference,
  preferNonMainSlice,
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveMemberStatePalette,
  resolveOutcomePalette,
  resolvePostActionPill,
  resolveReviewBadgePalette,
  resolveReviewDescPalette,
  resolveRoleChipVariant,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  resolveTaskBadgePalette,
  reviewBadgeTone,
  sliceReviewHistory,
  sliceStatus,
  StatusBadgeKind,
  taskStateBadge,
  verifyBadgeTone
} from './swarm-ui.ts'
import { createFeedbackController, createPostDetailOpener } from './views/app.ts'
import { reconcileSelectOptions, renderRuns } from './frame.ts'
import { renderBoard } from './views/board.ts'
import { renderCanvasInspector, renderSituationStrip } from './views/canvas.ts'
import type { SwarmViewContext } from './views/context.ts'
import { buildPendingCandidates, historicalPrMerge, renderSourceNotice, sliceBlockingKind, verificationCheckViews, verificationStatus } from './views/format.ts'
import {
  attachSlidingGlassLens,
  createGlassButtonGroup,
  enhanceGlassSearchField
} from './views/glass.ts'
import { compactKeyThreadStage1, evictKeyThreadStage2 } from './views/key-handoffs.ts'
import {
  deriveIdleWorktreesFold, deriveOtherActiveTasks, deriveRootCauseModel, deriveStageRulerModel,
  deriveInspectorVisibility, initialOnDemandInspectorState, reduceOnDemandInspector
} from './views/lg-fusion-model.ts'
import { renderMemberLists, renderMembers } from './views/members.ts'
import { createNoopPopoverController } from './views/popover.ts'
import { renderProgress } from './views/progress.ts'
import { createRoutesController } from './views/routes.ts'
import {
  analyzeDeliveryRelationships,
  buildDeliveryDetail,
  buildDeliveryEntries,
  buildExecutionTree,
  deliveryStage,
  isExplicitReworkStatement,
  progressScope,
  queryDeliveryEntries,
  resolveDeliverySelection
} from './views/task-detail.ts'
import { routeResponse } from './fixtures/routes.ts'
import { parseRoutes } from './route-query.ts'
import { gotoFixture } from '../.agents/skills/verify/fixtures/fixture-page.mjs'

const postFields = {
  kind: 'inbox' as const, truncated: false, reasonCode: null, round: null, sliceKey: null, head: null, tamperKind: null, unlock: null
}
const sliceFields = {
  ...emptyEvidence(),
  runScope: 'project' as const, failuresLowerBound: null, lastRound: null, receiptHead: null, verifyHead: null, unlocksUsed: null, unlockLimit: 2
}

const mkSlice = (overrides: Partial<Slice> = {}): Slice => ({
  ...sliceFields, key: 's-1', label: 'issue-4b', main: false, head: 'abcdef01', tier: 'L2', stage: 2,
  implementation: 1, review: null, failures: 0, verify: 'unknown', crossReview: 'unknown',
  decisions: 0, report: null, unlockable: false, ...overrides
})

test('AGENTS.md requires the dispatch and verification commands and forbids bare routing', async () => {
  const contract = await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8')
  const required = [
    /\borca-kit dispatch(?= |`|$)/,
    /\borca-kit verify --check-name doctor -- bash scripts\/verify\.sh(?= |`|$)/,
    /\borca-kit verify --check-name drive -- node scripts\/verify-drive\.mjs(?= |`|$)/
  ]
  const assertContract = (text: string) => {
    const commands = text.replace(/\s+/g, ' ')
    for (const command of required) assert.match(commands, command)
    assert.doesNotMatch(text, /\bworker-start\b/)
    assert.doesNotMatch(text, /\b(?:gemini|gpt|claude|deepseek|grok)-[\w.-]+/i)
  }

  assertContract(contract)
  assertContract(contract.replaceAll('，', '，\n  ').replace(' --check-name doctor -- ', '\n  --check-name doctor\n  -- '))
  assertContract(contract.replace(/^# .+$/m, '# 交付约定').replace(/\n\n[^\n]+\n\n/, '\n\n按本仓流程交付。\n\n'))
  const longer = contract + '\n' + '交付约定。'.repeat(200)
  assert.ok(Buffer.byteLength(longer) > 2500)
  assertContract(longer)

  for (const command of required) {
    assert.throws(() => assertContract(contract.replace(command, '')), { name: 'AssertionError' }, command.source)
  }
  for (const forbidden of ['worker-start', 'gpt-6.2-sol', 'gemini-4-neon-xhigh', 'claude-opus-5-5-high', 'deepseek-v3', 'grok-4']) {
    assert.throws(() => assertContract(`${contract}\n- \`${forbidden}\`\n`), { name: 'AssertionError' }, forbidden)
  }
})

test('exhaustive BFS proves tab switching and unlock dialog lock invariants', () => {
  const tabs: TabId[] = ['progress', 'board']
  const start = initialUiState('progress')
  const queue: UiState[] = [start]
  const seen = new Set<string>([JSON.stringify(start)])

  const allActions: UiAction[] = [
    ...tabs.map((tab): UiAction => ({ type: 'switchTab', tab })),
    { type: 'unlockOpen' },
    { type: 'unlockCancel' },
    { type: 'unlockSubmit' },
    { type: 'unlockSettled' }
  ]

  while (queue.length) {
    const state = queue.shift()!
    assert.ok(tabs.includes(state.tab), 'ValidTab')
    for (const action of allActions) {
      if (state.unlockDialog !== 'closed' && action.type === 'switchTab') {
        const locked = reduceUiState(state, action)
        assert.equal(locked.tab, state.tab, 'UnlockDialogBlocksTabSwitch')
      }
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
  assert.equal(seen.size, 6, `Expected all 2 tabs x 3 dialog states reachable, got ${seen.size}`)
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

function endOfPair(code: string, start: number, open: string, close: string): number {
  let depth = 0
  for (let i = start; i < code.length; i += 1) {
    if (code[i] === open) depth += 1
    if (code[i] === close) {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

function badgeOwnerRanges(source: string): Array<{ start: number; end: number }> {
  const nonCode = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g
  const code = source.replace(nonCode, (text) => text.replace(/[^\n]/g, ' '))
  const ranges: Array<{ start: number; end: number }> = []
  const kinds = /\bexport\s+const\s+StatusBadgeKind\s*=\s*\{/.exec(code)
  if (kinds) {
    const end = endOfPair(code, kinds.index + kinds[0].length - 1, '{', '}')
    const values = source.slice(kinds.index + kinds[0].length, end - 1)
    if (end >= 0 && /^\s*(?:\w+\s*:\s*(?:'[\w-]+'|"[\w-]+")\s*(?:,\s*|$))*$/.test(values)) {
      ranges.push({ start: kinds.index, end })
    }
  }

  const renderer = /\bexport\s+function\s+renderStatusBadge\s*\(/.exec(code)
  if (renderer) {
    const paramsEnd = endOfPair(code, renderer.index + renderer[0].length - 1, '(', ')')
    const signatureEnd = /^\s*(?::\s*(?:HTMLSpanElement|\(\s*HTMLSpanElement\s*\))\s*)?\{/.exec(code.slice(paramsEnd))
    if (paramsEnd >= 0 && signatureEnd) {
      const start = paramsEnd + signatureEnd[0].length - 1
      const end = endOfPair(code, start, '{', '}')
      if (end >= 0) ranges.push({ start, end })
    }
  }
  return ranges
}

function findBypassedBadgeConstructions(filePath: string, sourceText: string) {
  const legacy = /^(?:createStatusPill|setStatusPillContent)$/
  const tokens = /\b(?:sb-badge|outcome-pill|proof-chip|member-state|live-pulse-dot|pill-label|createStatusPill|setStatusPillContent)\b/g
  const allowed = filePath === 'src/views/format.ts' ? badgeOwnerRanges(sourceText) : []
  return [...sourceText.matchAll(tokens)]
    .filter((match) => legacy.test(match[0]) || !allowed.some(({ start, end }) =>
      match.index >= start && match.index < end
    ))
    .map((match) => ({ line: sourceText.slice(0, match.index).split('\n').length, token: match[0] }))
}

test('runtime badges and pulse dots are owned by renderStatusBadge', async () => {
  const dir = new URL('.', import.meta.url)
  const entries = (await readdir(dir, { recursive: true })).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  const violations = (await Promise.all(entries.map(async (name) => {
    const filePath = `src/${name}`
    const source = await readFile(new URL(name, dir), 'utf8')
    return findBypassedBadgeConstructions(filePath, source)
      .map(({ line, token }) => `${filePath}:${line} uses ${token}`)
  }))).flat()
  assert.deepEqual(violations, [], 'Use renderStatusBadge for each row badge and its pulse dot')

  const planner = await readFile(new URL('views/key-handoffs.ts', dir), 'utf8')
  assert.doesNotMatch(planner, /\b(?:document|HTMLElement\w*|frame\.ts|renderStatusBadge)\b/,
    'Keep DOM rendering out of src/views/key-handoffs.ts')
})

test('badge ownership survives renderer signature and body formatting', () => {
  const body = "{\n  const brace = '}'\n  if (!brace) { throw new Error('missing brace') }\n  return element('span', brace, 'pill-label')\n}"
  for (const signature of [
    '(props: StatusBadgeOptions):\n  HTMLSpanElement',
    '(\n  { label, palette }: { label: string; palette: BadgePalette },\n): (\n  HTMLSpanElement\n)'
  ]) {
    const source = `export function renderStatusBadge${signature} ${body}`
    assert.deepEqual(findBypassedBadgeConstructions('src/views/format.ts', source), [])
    assert.deepEqual(findBypassedBadgeConstructions('src/views/nested/other.ts', source).map(({ token }) => token), ['pill-label'])
  }
})

test('badge source guard catches bypasses after the renderer and in other runtime files', () => {
  const snippets = [
    "element('span', label, `sb-badge is-${vTone}`)",
    "element('span', label, 'outcome-pill')",
    "element('span', label, 'proof-chip is-pass mono')",
    "element('span', label, 'member-state')",
    "element('span', label, 'live-pulse-dot')",
    "element('span', label, 'pill-label')",
    'createStatusPill(text, className, palette)',
    'setStatusPillContent(pill, text, palette)'
  ]
  const renderer = "export function renderStatusBadge(\n  props: StatusBadgeOptions\n): HTMLSpanElement { return element('span', props.label, 'pill-label') }"
  for (const snippet of snippets) {
    for (const bypass of [snippet, `function bypass() { ${snippet} }`]) {
      assert.equal(findBypassedBadgeConstructions('src/views/nested/other.ts', bypass).length, 1, bypass)
      const violations = findBypassedBadgeConstructions('src/views/format.ts', `${renderer}\n${bypass}`)
      assert.equal(violations.length, 1, bypass)
      assert.equal(violations[0]?.line, 4, bypass)
    }
  }
})

test('badge source guard catches all 43 historical lines from bf5686d', async () => {
  const fixtures: Record<string, Record<number, string>> = JSON.parse(
    await readFile(new URL('fixtures/badges-bf5686d.json', import.meta.url), 'utf8')
  )
  const counts: Record<string, number> = {}
  for (const [filePath, excerpts] of Object.entries(fixtures)) {
    const originalLines = Object.keys(excerpts).map(Number)
    const source = Array.from({ length: Math.max(...originalLines) }, (_, i) => excerpts[i + 1] ?? '').join('\n')
    const lines = new Set(findBypassedBadgeConstructions(filePath, source).map(({ line }) => line))
    assert.deepEqual([...lines], originalLines, filePath)
    counts[filePath] = lines.size
  }
  assert.deepEqual(counts, {
    'src/views/format.ts': 5,
    'src/views/board.ts': 4,
    'src/views/canvas.ts': 16,
    'src/views/members.ts': 12,
    'src/views/progress.ts': 6
  })
})

test('browser fixture navigation rejects stale nonces and unexpected origins', async () => {
  const origin = 'http://127.0.0.1:43210'
  const nonce = 'current'
  const observed = { origin, nonce }
  const page = {
    goto: async (url: string) => assert.equal(url, origin + '/canvas'),
    evaluate: async () => ({ ...observed })
  }
  await gotoFixture(page, origin + '/canvas', origin, nonce)
  observed.nonce = 'previous'
  await assert.rejects(gotoFixture(page, origin + '/canvas', origin, nonce), /fixture nonce/i)
  observed.nonce = nonce
  observed.origin = 'http://127.0.0.1:43211'
  await assert.rejects(gotoFixture(page, origin + '/canvas', origin, nonce), /fixture origin/i)
})

test('CSS font tokens use 5 discrete sizes >= 11px and never style done/neutral states green', async () => {
  const dir = new URL('.', import.meta.url).pathname
  const css = await readFile(join(dir, 'panel.css'), 'utf8')

  const tokenSizes = new Set<number>()
  for (const m of css.matchAll(/--fs-(?:meta|sub|body|h|title):\s*([0-9.]+)px/g)) {
    const size = Number(m[1])
    assert.ok(Number.isInteger(size) && size >= 11, `Expected integer font token >= 11px, got ${m[0]}`)
    tokenSizes.add(size)
  }
  assert.deepEqual([...tokenSizes].sort((a, b) => a - b), [11, 12, 13, 14, 16])

  const rawFontSizes = [...css.matchAll(/font-size:\s*([0-9.]+)px/g)]
  assert.equal(rawFontSizes.length, 0, `Found raw pixel font-size instead of --fs-* token: ${rawFontSizes.map((m) => m[0]).join(', ')}`)

  const doneBlock = css.match(/\.task-icon\.is-done\s*\{[^}]+\}/)?.[0] ?? ''
  assert.ok(doneBlock && !doneBlock.includes('--sw-green'), '.task-icon.is-done must not use green')

  const memberDoneBlock = css.match(/\.member-state\.is-done[\s\S]*?\{[^}]+\}/)?.[0] ?? ''
  assert.ok(memberDoneBlock && !memberDoneBlock.includes('--sw-green'), '.member-state.is-done must not use green')

  const memberWorkingBlock = css.match(/\.member-state\.is-working\s*\{[^}]+\}/)?.[0] ?? ''
  assert.ok(memberWorkingBlock && memberWorkingBlock.includes('--sw-blue') && !memberWorkingBlock.includes('--sw-green'), '.member-state.is-working must use blue')
})

test('CSS theme tokens bind to Orca host variables across light/dark modes using oklab mixes', async () => {
  const dir = new URL('.', import.meta.url).pathname
  const css = await readFile(join(dir, 'panel.css'), 'utf8')

  const parseCustomProps = (block: string): Map<string, string> => {
    const props = new Map<string, string>()
    for (const m of block.matchAll(/(--[a-z-]+)\s*:\s*([^;]+);/g)) {
      props.set(m[1]!, m[2]!.trim())
    }
    return props
  }

  const rootMatch = css.match(/:root\s*\{([^}]+)\}/)?.[1]
  const mediaDarkMatch = css.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\.light\)\s*\{([^}]+)\}\s*\}/)?.[1]
  const classDarkMatch = css.match(/:root\.dark\s*\{([^}]+)\}/)?.[1]
  assert.ok(rootMatch && mediaDarkMatch && classDarkMatch, 'panel.css must define :root, prefers-color-scheme dark, and :root.dark blocks')

  const light = parseCustomProps(rootMatch)
  const mediaDark = parseCustomProps(mediaDarkMatch)
  const classDark = parseCustomProps(classDarkMatch)
  assert.deepEqual([...mediaDark.entries()], [...classDark.entries()], 'dark media query and :root.dark custom properties must stay identical')

  assert.doesNotMatch(css, /\bin\s+oklch\b/i, 'panel.css must never use color-mix(in oklch, ...)')
  assert.doesNotMatch(css, /--sw-(?:bg|surface)\s*:\s*#fff(?:fff)?\b/i, 'panel.css must not hardcode white --sw-bg or --sw-surface')
  assert.ok(!css.includes('--orca-primary'), 'panel.css must not bind --sw-accent to --orca-primary')

  for (const [label, props] of [['light', light], ['media-dark', mediaDark], ['class-dark', classDark]] as const) {
    assert.match(props.get('--sw-bg') ?? '', /^var\(--orca-background,/, `${label} --sw-bg must bind --orca-background`)
    assert.match(props.get('--sw-surface') ?? '', /^var\(--orca-card,/, `${label} --sw-surface must bind --orca-card`)
    assert.match(props.get('--sw-fg') ?? '', /^var\(--orca-foreground,/, `${label} --sw-fg must bind --orca-foreground`)
    assert.match(props.get('--sw-fg-muted') ?? '', /color-mix\(in oklab,\s*var\(--orca-muted-foreground,/, `${label} --sw-fg-muted must derive from --orca-muted-foreground via oklab`)
    assert.match(props.get('--sw-fg-soft') ?? '', /^var\(--orca-muted-foreground,/, `${label} --sw-fg-soft must bind --orca-muted-foreground`)
    assert.match(props.get('--sw-border') ?? '', /^var\(--orca-border,/, `${label} --sw-border must bind --orca-border`)
    assert.match(props.get('--sw-ring') ?? '', /^var\(--orca-ring,/, `${label} --sw-ring must bind --orca-ring`)
    assert.match(props.get('--sw-code-bg') ?? '', /^color-mix\(in oklab,/, `${label} --sw-code-bg must use color-mix(in oklab, ...)`)

    for (const tone of ['green', 'red', 'amber', 'blue'] as const) {
      assert.match(props.get(`--sw-${tone}-bg`) ?? '', /^color-mix\(in oklab,/, `${label} --sw-${tone}-bg must use color-mix(in oklab, ...)`)
      assert.match(props.get(`--sw-${tone}-border`) ?? '', /^color-mix\(in oklab,/, `${label} --sw-${tone}-border must use color-mix(in oklab, ...)`)
    }
  }

  assert.equal(light.get('--sw-surface'), 'var(--orca-card, #ffffff)')
  assert.equal(light.get('--sw-bg'), 'var(--orca-background, #eaf0f7)')
  assert.equal(classDark.get('--sw-bg'), 'var(--orca-background, #0e1622)')
  assert.match(light.get('--sw-card-shadow') ?? '', /0 5px 18px rgb\(0 0 0 \/ 0\.045\)/)
  assert.doesNotMatch(css, /#070918|#4338ca|min\(70vh, 740px\)/i)
  assert.match(css, /@media \(prefers-reduced-transparency: reduce\)\s*\{\s*\.canvas-header,\s*\.canvas-header\.is-scrolled\s*\{[^}]*background: var\(--sw-surface\);[^}]*backdrop-filter: none;/)
  assert.match(light.get('--sw-subtle') ?? '', /^color-mix\(in oklab,/)
  assert.match(light.get('--sw-subtle-hover') ?? '', /^color-mix\(in oklab,/)
  assert.ok(!light.get('--sw-subtle')?.includes('--orca-muted'), '--sw-subtle must not map directly to --orca-muted')
  assert.equal(light.get('--sw-accent'), 'var(--sw-fg)')
  assert.equal(light.get('--sw-accent-fg'), 'var(--sw-bg)')
  assert.equal(light.get('--sw-code-fg'), 'var(--sw-fg)')

  for (const [label, props] of [['media-dark', mediaDark], ['class-dark', classDark]] as const) {
    for (const inherited of ['--sw-subtle', '--sw-subtle-hover', '--sw-accent', '--sw-accent-fg', '--sw-code-fg'] as const) {
      const value = props.get(inherited)
      if (value === undefined) continue
      if (inherited === '--sw-accent') assert.equal(value, 'var(--sw-fg)', `${label} ${inherited} must stay var(--sw-fg)`)
      else if (inherited === '--sw-accent-fg') assert.equal(value, 'var(--sw-bg)', `${label} ${inherited} must stay var(--sw-bg)`)
      else if (inherited === '--sw-code-fg') assert.equal(value, 'var(--sw-fg)', `${label} ${inherited} must stay var(--sw-fg)`)
      else assert.match(value, /^color-mix\(in oklab,/, `${label} ${inherited} must use color-mix(in oklab, ...)`)
    }
  }

  const placeholderBlock = css.match(/\.search-input::placeholder\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(placeholderBlock, /color:\s*var\(--sw-fg-muted\)/, '.search-input::placeholder must use --sw-fg-muted for >= 4.5:1 contrast on --sw-subtle')
})

test('HTML shell templates contain no unwhitelisted English labels', async () => {
  const dir = new URL('.', import.meta.url).pathname
  const allowed = new Set(['Gate', 'HEAD', 'PR', 'CI', 'L1', 'L2', 'L3', 'SVG', 'pstack', 'Pstack', 'Swarm'])
  for (const file of ['panel.html', 'swarm-canvas.html'] as const) {
    const html = await readFile(join(dir, file), 'utf8')
    const stripped = html
      .replace(/<head[\s\S]*?<\/head>/i, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
    const englishWords = [...stripped.matchAll(/\b[A-Za-z]{3,}\b/g)].map((m) => m[0]).filter((w) => !allowed.has(w))
    assert.deepEqual(englishWords, [], `Unexpected English shell words in ${file}: ${englishWords.join(', ')}`)
  }
})

test('safe-text keeps hostile HTML/script payloads inert while highlighting code paths', () => {
  const hostile = [
    '<img src=x onerror=alert(1)>',
    'Check `src/panel.ts` and src/swarm-ui.ts with <script>window.__xss=1</script>',
    '- <svg onload=alert(2)> updated src/views/progress.ts --strict'
  ].join('\n')
  const blocks = tokenizeMessage(hostile)
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].kind, 'line')
  assert.equal(blocks[0].spans.map((s) => s.value).join(''), '<img src=x onerror=alert(1)>')
  assert.equal(blocks[1].spans.some((s) => s.kind === 'code' && s.value === 'src/panel.ts'), true)
  assert.equal(blocks[1].spans.some((s) => s.kind === 'code' && s.value === 'src/swarm-ui.ts'), true)
  assert.equal(blocks[2].kind, 'bullet')
  assert.equal(blocks[2].spans.some((s) => s.kind === 'code' && s.value === 'src/views/progress.ts'), true)
  assert.equal(blocks[2].spans.some((s) => s.kind === 'code' && s.value === '--strict'), true)
  assert.deepEqual(tokenizeInline('plain text only'), [{ kind: 'text', value: 'plain text only' }])
})

test('formatClock uses 24-hour HH:mm on same day and M月D日 HH:mm across days', () => {
  const sameDayNow = new Date(2026, 11, 14, 15, 30, 0).getTime()
  const morning = new Date(2026, 11, 14, 9, 5, 0).getTime()
  const afternoon = new Date(2026, 11, 14, 14, 33, 0).getTime()
  const prevDay = new Date(2026, 11, 13, 21, 7, 0).getTime()

  assert.equal(formatClock(morning, sameDayNow), '09:05')
  assert.equal(formatClock(afternoon, sameDayNow), '14:33')
  assert.equal(formatClock(prevDay, sameDayNow), '12月13日 21:07')
  assert.ok(!/[AP]M/i.test(formatClock(afternoon, sameDayNow)))
})

test('describeReviewState maps all 12 review states plus CIRCUIT_ACK with exact breaker and color semantics', () => {
  const cases = [
    { input: { status: 'STARTED', verdict: 'PENDING' }, tone: 'active', breaker: false, isVoid: false },
    { input: { status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL' }, tone: 'danger', breaker: true, isVoid: false },
    { input: { status: 'REJECTED', verdict: 'MISSING_REPORT', reasonCode: 'MISSING_REPORT' }, tone: 'danger', breaker: true, isVoid: false },
    { input: { status: 'INCOMPLETE', verdict: 'MISSING_REPORT', reasonCode: 'MISSING_REPORT' }, tone: 'warn', breaker: false, isVoid: true },
    { input: { status: 'FORMAT_ERROR', verdict: 'MISSING_VERDICT', reasonCode: 'MISSING_VERDICT' }, tone: 'warn', breaker: false, isVoid: true },
    { input: { status: 'FORMAT_ERROR', verdict: 'MISSING_L3_AUDIT_LINES', reasonCode: 'MISSING_L3_AUDIT_LINES' }, tone: 'warn', breaker: false, isVoid: true },
    { input: { status: 'TAMPERED', tamperKind: 'tree_changed' }, tone: 'warn', breaker: false, isVoid: true },
    { input: { status: 'HEAD_MISMATCH' }, tone: 'warn', breaker: false, isVoid: true },
    { input: { status: 'SAME_FAMILY' }, tone: 'warn', breaker: false, isVoid: true },
    { input: { status: 'UNVERIFIED_PASS' }, tone: 'warn', breaker: false, isVoid: true },
    { input: { status: 'VERIFIED', verdict: 'PASS' }, tone: 'pass', breaker: false, isVoid: false },
    {
      input: { status: 'CIRCUIT_UNLOCK', unlock: { reason: '已拆分任务范围', action: null, unlockNumber: 1, forceHuman: false }, unlockLimit: 2 },
      tone: 'neutral', breaker: false, isVoid: false
    },
    {
      input: { status: 'CIRCUIT_ACK', unlock: { reason: '主管已确认', action: 'ack', unlockNumber: 1, forceHuman: false }, unlockLimit: 2 },
      tone: 'neutral', breaker: false, isVoid: false
    }
  ] as const

  for (const c of cases) {
    const res = describeReviewState(c.input)
    assert.equal(res.tone, c.tone, `Tone mismatch for ${c.input.status}`)
    assert.equal(res.countsForBreaker, c.breaker, `Breaker flag mismatch for ${c.input.status}`)
    assert.equal(res.isVoid, c.isVoid, `Void flag mismatch for ${c.input.status}`)
    if (c.isVoid) {
      assert.ok(res.detail.includes('不计入熔断'), `Void state ${c.input.status} must declare 不计入熔断`)
    }
  }

  const tampered = describeReviewState({ status: 'TAMPERED', tamperKind: 'tree_changed' })
  assert.ok(tampered.detail.includes('工作树文件变动'))

  const unlocked = describeReviewState({
    status: 'CIRCUIT_UNLOCK',
    unlock: { reason: '已调整边界并补齐测试', action: null, unlockNumber: 1, forceHuman: false },
    unlockLimit: 2
  })
  assert.ok(unlocked.detail.includes('1 / 2') && unlocked.detail.includes('已调整边界并补齐测试'))
  assert.notEqual(unlocked.tone, 'pass')

  const historicalPass = describeReviewState({ status: 'VERIFIED', verdict: 'PASS', head: 'aaaaaaaa' })
  assert.ok(historicalPass.detail.includes('aaaaaaaa') && !historicalPass.detail.includes('当前 HEAD'))

  const stalePass = describeReviewState({ status: 'VERIFIED', verdict: 'PASS', head: 'aaaaaaaa', currentHead: 'bbbbbbbb', currentAssessment: 'stale' })
  assert.equal(stalePass.tone, 'warn')
  assert.ok(stalePass.detail.includes('版本 aaaaaaaa') && !stalePass.detail.includes('当前 HEAD 已通过'))

  const invalidPass = describeReviewState({ status: 'VERIFIED', verdict: 'PASS', head: 'bbbbbbbb', currentHead: 'bbbbbbbb', currentAssessment: 'invalid' })
  assert.equal(invalidPass.tone, 'danger')
  assert.ok(!invalidPass.detail.includes('当前 HEAD 已通过') && invalidPass.detail.includes('记录无法用于本版'))

  const currentPass = describeReviewState({ status: 'VERIFIED', verdict: 'PASS', head: 'bbbbbbbb', currentHead: 'bbbbbbbb', currentAssessment: 'pass' })
  assert.equal(currentPass.tone, 'pass')
  assert.ok(currentPass.detail.includes('覆盖当前版本'))
})

test('taskStateBadge and formatOutcome enforce neutral submitted semantics (never green)', () => {
  assert.deepEqual(taskStateBadge({ state: 'pending', completedAt: null }), { label: '待开始', tone: 'neutral', kind: 'pending' })
  assert.deepEqual(taskStateBadge({ state: 'queued', completedAt: null }), { label: '待开始', tone: 'neutral', kind: 'pending' })
  assert.deepEqual(taskStateBadge({ state: 'running', completedAt: null }), { label: '进行中', tone: 'active', kind: 'active' })
  assert.deepEqual(taskStateBadge({ state: 'in_progress', completedAt: null }), { label: '进行中', tone: 'active', kind: 'active' })
  assert.deepEqual(taskStateBadge({ state: 'done', completedAt: 1 }), { label: '执行者已回报', tone: 'neutral', kind: 'reported' })
  assert.deepEqual(taskStateBadge({ state: 'completed', completedAt: 1 }), { label: '执行者已回报', tone: 'neutral', kind: 'reported' })
  assert.deepEqual(taskStateBadge({ state: 'succeeded', completedAt: 1 }), { label: '执行者已回报', tone: 'neutral', kind: 'reported' })
  assert.deepEqual(taskStateBadge({ state: 'failed', completedAt: 1 }), { label: '受阻', tone: 'danger', kind: 'blocked' })
  assert.deepEqual(taskStateBadge({ state: 'blocked', completedAt: null }), { label: '受阻', tone: 'danger', kind: 'blocked' })
  assert.deepEqual(taskStateBadge({ state: 'cancelled', completedAt: 1 }), { label: '已放弃', tone: 'neutral', kind: 'cancelled' })
  assert.deepEqual(taskStateBadge({ state: 'abandoned', completedAt: 1 }), { label: '已放弃', tone: 'neutral', kind: 'cancelled' })
  assert.deepEqual(taskStateBadge({ state: 'mystery', completedAt: null }), { label: '状态未知', tone: 'neutral', kind: 'unknown' })

  assert.deepEqual(formatOutcome('succeeded'), { label: '执行者已回报', tone: 'neutral' })
  assert.deepEqual(formatOutcome('failed'), { label: '失败', tone: 'danger' })
  assert.deepEqual(formatOutcome('blocked'), { label: '受阻', tone: 'danger' })
  assert.deepEqual(formatOutcome('PASS', { kind: 'review', type: 'VERIFIED' }), { label: '已通过', tone: 'pass' })
  assert.deepEqual(formatOutcome('PASS', { kind: 'review', type: 'UNVERIFIED_PASS' }), { label: '待核验', tone: 'warn' })
  assert.equal(formatHandleLabel('@main', null, []), '主管')
  assert.equal(formatHandleLabel('@implementer', null, []), '执行方')
})

test('pickPrimarySituation follows pending priority and counts secondary items', () => {
  const now = new Date(2026, 11, 14, 15, 0, 0).getTime()
  const base: Snapshot = { ...emptySnapshot(), availability: 'ready', at: now, alerts: [{ slice: 's-g2', kind: 'gate2' }] }

  const circuit = mkSlice({ key: 's-circuit', label: 'wt-circuit', failures: 3, circuitOpen: true, crossReview: 'fail', verify: 'pass' })
  const reviewFail = mkSlice({ key: 's-rev', label: 'wt-rev', failures: 1, crossReview: 'fail', verify: 'pass' })
  const verifyFail = mkSlice({ key: 's-ver', label: 'wt-ver', verify: 'fail' })
  const stale = mkSlice({ key: 's-stale', label: 'wt-stale', head: '2222bbbb', verify: 'stale', verifyHead: '1111aaaa' })
  const gate1 = mkSlice({ key: 's-g1', label: 'wt-g1', tier: 'L3', stage: 0 })
  const gate2 = mkSlice({ key: 's-g2', label: 'wt-g2', stage: 5, verify: 'pass', crossReview: 'pass' })

  const all = pickPrimarySituation({
    ...base,
    slices: [gate2, gate1, stale, verifyFail, reviewFail, circuit],
    externalAlerts: [{ slice: 'ext', kind: 'gate2', label: 'other-wt', reason: 'other-run' }]
  }, now)
  assert.equal(all.kind, 'circuit')
  assert.equal(all.tone, 'danger')
  assert.equal(all.otherPending.length, 5)
  assert.equal(all.externalAlertCount, 1)

  assert.equal(pickPrimarySituation({ ...base, slices: [gate2, gate1, stale, verifyFail, reviewFail] }, now).kind, 'review-fail')
  assert.equal(pickPrimarySituation({ ...base, slices: [gate2, gate1, stale, verifyFail] }, now).kind, 'verify-fail')

  const staleRes = pickPrimarySituation({ ...base, slices: [gate2, gate1, stale] }, now)
  assert.equal(staleRes.kind, 'stale-head')
  assert.equal(staleRes.tone, 'warn')
  assert.ok(staleRes.body.includes('2222bbbb') && staleRes.body.includes('1111aaaa'))

  assert.equal(pickPrimarySituation({ ...base, slices: [gate2, gate1] }, now).kind, 'gate1')
  assert.equal(pickPrimarySituation({ ...base, slices: [gate2] }, now).kind, 'gate2')

  const idleMain = mkSlice({ key: 's-main', label: 'main', main: true, stage: null })
  const orderedPending = pickPrimarySituation({
    ...base,
    slices: [idleMain, circuit, verifyFail]
  }, now)
  assert.equal(orderedPending.kind, 'circuit')
  assert.equal(orderedPending.otherPending.length, 1)
  assert.deepEqual(orderedPending.otherPending[0], { kind: 'slice', key: 's-ver' })

  const blockedRun = pickPrimarySituation({
    ...base,
    runs: [{ id: 'r-live', label: '活跃运行', at: now, retired: false }],
    selectedRun: 'r-live',
    slices: [idleMain],
    roster: [{ key: 'm-blk', slice: 's-main', label: 'issue-4b', role: 'implementer', engine: 'antigravity', model: null, state: 'blocked', since: now, retired: false, jump: null }],
    tasks: [{ id: 't-blk', title: '受阻派工', summary: '缺少凭证', state: 'blocked', members: ['m-blk'], dependsOn: [], at: now, completedAt: null }]
  }, now)
  assert.equal(blockedRun.kind, 'blocked')
  assert.equal(blockedRun.tone, 'danger')
  assert.deepEqual(headerStatus({
    ...base,
    runs: [{ id: 'r-live', label: '活跃运行', at: now, retired: false }],
    selectedRun: 'r-live',
    slices: [idleMain],
    roster: [{ key: 'm-blk', slice: 's-main', label: 'issue-4b', role: 'implementer', engine: 'antigravity', model: null, state: 'blocked', since: now, retired: false, jump: null }],
    tasks: [{ id: 't-blk', title: '受阻派工', summary: '缺少凭证', state: 'blocked', members: ['m-blk'], dependsOn: [], at: now, completedAt: null }]
  }), { text: '受阻', tone: 'danger' })

  const invalidSameHead = pickPrimarySituation({
    ...base,
    slices: [mkSlice({
      key: 's-inv', label: 'wt-inv', head: 'bbbbbbbb', verify: 'pass', verifyHead: 'bbbbbbbb',
      crossReview: 'invalid', receiptHead: 'bbbbbbbb',
      lastRound: { round: 1, head: 'bbbbbbbb', status: 'VERIFIED', verdict: 'PASS', reasonCode: null, at: now }
    })]
  }, now)
  assert.equal(invalidSameHead.kind, 'review-fail')
  assert.equal(invalidSameHead.title, '审查记录异常 · wt-inv')
  assert.ok(!invalidSameHead.body.includes('已通过') && invalidSameHead.body.includes('记录无法用于本版'))

  const apiSlice = mkSlice({ key: 's-api', label: 'api', stage: 1, runScope: 'current' })
  const webSlice = mkSlice({ key: 's-web', label: 'web', stage: 1, runScope: 'current' })
  const webFailedSnapshot: Snapshot = {
    ...base,
    runs: [{ id: 'r-live', label: '并发运行', at: now, retired: false }],
    selectedRun: 'r-live',
    slices: [apiSlice, webSlice],
    roster: [
      { key: 'm-api', slice: 's-api', label: 'api', role: 'implementer', engine: 'codex', model: null, state: 'working', since: now, retired: false, jump: null },
      { key: 'm-web', slice: 's-web', label: 'web', role: 'implementer', engine: 'antigravity', model: null, state: 'done', since: now, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-api', title: '构建 API', summary: '', state: 'running', members: ['m-api'], dependsOn: [], at: now, completedAt: null },
      { id: 't-web', title: '编译 Web', summary: '类型报错', state: 'failed', members: ['m-web'], dependsOn: [], at: now, completedAt: now }
    ]
  }
  const webBlocked = pickPrimarySituation(webFailedSnapshot, now)
  assert.equal(webBlocked.kind, 'blocked')
  assert.equal(webBlocked.title, '运行受阻 · web')
  assert.equal(webBlocked.slice?.key, 's-web')

  const unknownOwnerBlocked = pickPrimarySituation({
    ...webFailedSnapshot,
    tasks: [{ id: 't-orphan', title: '无归属失败任务', summary: '', state: 'failed', members: [], dependsOn: [], at: now, completedAt: now }]
  }, now)
  assert.equal(unknownOwnerBlocked.kind, 'blocked')
  assert.equal(unknownOwnerBlocked.slice, null)
  assert.ok(!unknownOwnerBlocked.title.includes('api'))

  const active = pickPrimarySituation({
    ...base,
    roster: [{ key: 'm1', slice: 's1', label: 'issue-4b', role: 'implementer', engine: 'antigravity', model: null, state: 'working', since: now, retired: false, jump: null }]
  }, now)
  assert.equal(active.kind, 'active')
  assert.equal(active.tone, 'active')
  assert.ok(active.title.includes('1 人工作中'))

  const idleAllClosed = pickPrimarySituation({
    ...base,
    tasks: [{ id: 't1', title: '任务 1', summary: '', state: 'done', members: [], dependsOn: [], at: now, completedAt: now }]
  }, now)
  assert.equal(idleAllClosed.kind, 'idle')
  assert.equal(idleAllClosed.tone, 'neutral')
  assert.equal(idleAllClosed.title, '全部完成')

  const idlePendingVerify = pickPrimarySituation({
    ...base,
    slices: [mkSlice({ key: 's-gov', label: 'wt-gov', tier: 'L2', stage: null, verify: 'unknown', crossReview: 'unknown' })],
    roster: [{ key: 'm-gov', slice: 's-gov', label: 'wt-gov', role: 'implementer', engine: 'codex', model: null, state: 'done', since: now, retired: false, jump: null }],
    tasks: [{ id: 't-gov', title: '待验审任务', summary: '', state: 'done', members: ['m-gov'], dependsOn: [], at: now, completedAt: now }]
  }, now)
  assert.equal(idlePendingVerify.kind, 'idle')
  assert.equal(idlePendingVerify.tone, 'neutral')
  assert.equal(idlePendingVerify.title, '执行者已回报 · 1 项待验审')

  const retired = pickPrimarySituation({
    ...base,
    runs: [{ id: 'r1', label: '旧运行', at: now - 60_000, retired: true }],
    selectedRun: 'r1'
  }, now)
  assert.equal(retired.kind, 'retired')
  assert.equal(retired.tone, 'neutral')
})

test('pickKeyHandoffs deterministically selects the 4 key sets in reverse chronological order capped at limit', () => {
  const base = Date.UTC(2026, 11, 14, 8, 0, 0)
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 100_000,
    slices: [mkSlice({ key: 's-1', label: 'wt-1', failures: 3, circuitOpen: true, crossReview: 'fail', verify: 'pass' })],
    tasks: [
      { id: 't-ok', title: '正常任务', summary: '', state: 'done', members: [], dependsOn: [], at: base, completedAt: base + 30_000 },
      { id: 't-fail', title: '受阻任务', summary: '', state: 'failed', members: [], dependsOn: [], at: base + 10_000, completedAt: base + 50_000 }
    ],
    board: [
      { ...postFields, id: 'p-chatter', sequence: 1, at: base + 5_000, type: 'message', subject: '闲聊', body: '无关同步', from: '@main', to: '@all', member: null, recipient: null, taskId: null, dispatchId: null, outcome: null },
      { ...postFields, id: 'p-ok-dispatch', sequence: 2, at: base + 10_000, type: 'dispatch', subject: '派发正常任务', body: '开始', from: '@main', to: '@implementer', member: null, recipient: null, taskId: 't-ok', dispatchId: 'd-ok', outcome: null },
      { ...postFields, id: 'p-ok-done-old', sequence: 3, at: base + 20_000, type: 'worker_done', subject: '旧回报', body: '第一版', from: '@implementer', to: '@main', member: null, recipient: null, taskId: 't-ok', dispatchId: 'd-ok', outcome: 'succeeded' },
      { ...postFields, id: 'p-ok-done-new', sequence: 4, at: base + 30_000, type: 'worker_done', subject: '最新回报', body: '最终版', from: '@implementer', to: '@main', member: null, recipient: null, taskId: 't-ok', dispatchId: 'd-ok', outcome: 'succeeded' },
      { ...postFields, id: 'p-fail-dispatch', sequence: 5, at: base + 35_000, type: 'dispatch', subject: '派发受阻任务', body: '原始派工', from: '@main', to: '@implementer', member: null, recipient: null, taskId: 't-fail', dispatchId: 'd-fail', outcome: null },
      { ...postFields, id: 'p-fail-esc', sequence: 6, at: base + 50_000, type: 'escalation', subject: '受阻上报', body: '缺依赖', from: '@implementer', to: '@main', member: null, recipient: null, taskId: 't-fail', dispatchId: 'd-fail', outcome: 'blocked' },
      { ...postFields, id: 'p-rev-r1', kind: 'review', sequence: null, round: 1, sliceKey: 's-1', at: base + 60_000, type: 'REJECTED', subject: '终审 R1', body: 'fail', from: '@reviewer', to: '@project', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL' },
      { ...postFields, id: 'p-rev-r3', kind: 'review', sequence: null, round: 3, sliceKey: 's-1', at: base + 70_000, type: 'REJECTED', subject: '终审 R3 熔断', body: 'fail', from: '@reviewer', to: '@project', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL' },
      { ...postFields, id: 'p-rev-unlock', kind: 'unlock', sequence: null, round: null, sliceKey: 's-1', at: base + 80_000, type: 'CIRCUIT_UNLOCK', subject: '解锁', body: '拆范围', from: '@main', to: '@project', member: null, recipient: null, taskId: null, dispatchId: null, outcome: null }
    ]
  }

  const picked = pickKeyHandoffs(snapshot)
  assert.deepEqual(
    picked.map((p) => p.id),
    ['p-rev-unlock', 'p-rev-r3', 'p-rev-r1', 'p-fail-esc', 'p-fail-dispatch', 'p-ok-done-new', 'p-ok-dispatch']
  )
  assert.equal(pickKeyHandoffs(snapshot, 2).length, 2)
})

test('chronologicalBoard sorts posts by timestamp and sequence', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 54_000,
    board: [
      { ...postFields, id: 'p-3', sequence: 3, at: base + 54_000, type: 'message', subject: 'Broadcast', body: 'Status update', from: '@main', to: '@all', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
      { ...postFields, id: 'p-1', sequence: 1, at: base, type: 'dispatch', subject: 'Kickoff', body: 'Start issue-1b', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: null, outcome: null },
      { ...postFields, id: 'p-2', sequence: 2, at: base + 20_000, type: 'worker_done', subject: 'Done', body: 'Ready for review', from: '@implementer', to: '@main', member: 'm-impl', recipient: 'm-main', taskId: 't-1', dispatchId: null, outcome: 'succeeded' }
    ]
  }
  const ordered = chronologicalBoard(snapshot)
  assert.deepEqual(ordered.map((p) => p.sequence), [1, 2, 3])
})

test('normalizedRoster preserves live terminal focus in project view and avoids active coordinator on retired runs', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const projectWide: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base,
    selectedRun: null,
    runs: [{ id: 'r-old', label: 'Old Run', at: base, retired: true }],
    slices: [mkSlice({ key: 's-1', label: 'main', main: true, head: '12345678', tier: 'L3', stage: 1 })],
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

test('sliceStatus and headerStatus emit Chinese semantic states without premature 6/6 Done', () => {
  const stage2Commit = sliceStatus(mkSlice({ stage: 2, verify: 'unknown', crossReview: 'unknown' }))
  assert.equal(stage2Commit.label, '检查未齐')
  assert.equal(stage2Commit.tone, 'idle')
  assert.equal(stage2Commit.done, 2)

  const stage3VerifiedOnly = sliceStatus(mkSlice({ stage: 3, verify: 'pass', crossReview: 'unknown' }))
  assert.equal(stage3VerifiedOnly.label, '新版待审查')
  assert.equal(stage3VerifiedOnly.tone, 'idle')
  assert.equal(stage3VerifiedOnly.done, 3)

  const stage3ReviewPending = sliceStatus(mkSlice({ stage: 3, verify: 'pass', crossReview: 'pending' }))
  assert.equal(stage3ReviewPending.label, '独立审查中')
  assert.equal(stage3ReviewPending.tone, 'active')
  assert.equal(stage3ReviewPending.done, 3)

  const stage3Pass = sliceStatus(mkSlice({ stage: 3, verify: 'pass', crossReview: 'pass' }))
  assert.equal(stage3Pass.label, '独立审查通过')
  assert.equal(stage3Pass.tone, 'pass')
  assert.equal(stage3Pass.done, 4)

  const awaitingGate2 = sliceStatus(mkSlice({ stage: 5, verify: 'pass', crossReview: 'pass' }))
  assert.equal(awaitingGate2.label, '等你确认合并')
  assert.equal(awaitingGate2.tone, 'warn')
  assert.equal(awaitingGate2.done, 5)

  const blocked = sliceStatus(mkSlice({ stage: 3, crossReview: 'fail', failures: 3, circuitOpen: true }))
  assert.equal(blocked.label, '自动重试已暂停')
  assert.equal(blocked.tone, 'blocked')
  assert.equal(blocked.done, 3)

  const idle = { ...emptySnapshot(), availability: 'ready' as const, slices: [mkSlice({ main: true, stage: null })] }
  assert.deepEqual(headerStatus(idle), { text: '空闲', tone: 'neutral' })
  assert.deepEqual(headerStatus({ ...idle, alerts: [{ slice: 's-1', kind: 'gate1' }] }), { text: '待确认', tone: 'warn' })
  assert.deepEqual(headerStatus({ ...idle, availability: 'non-pstack' }), { text: '非工作流项目', tone: 'neutral' })
  assert.equal(postReference({ kind: 'inbox', sequence: 8, round: null }), '#8')
  assert.equal(postReference({ kind: 'review', sequence: null, round: 2 }), '终审 R2')
  assert.equal(postReference({ kind: 'unlock', sequence: null, round: null }), '熔断解锁')
  assert.equal(postReference({ kind: 'inbox', sequence: null, round: null }), null)
})

test('same-worktree sibling sessions filter strictly by opaque member key, not display name', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const posts: BoardPost[] = [
    { ...postFields, id: 'p-0', sequence: 1, at: base, type: 'message', subject: 'Progress 0', body: 'Progress 0', from: '@implementer', to: '@main', member: 'roster-a', recipient: 'main-key', taskId: null, dispatchId: null, outcome: null },
    { ...postFields, id: 'p-1', sequence: 2, at: base + 1000, type: 'message', subject: 'Progress 1', body: 'Progress 1', from: '@implementer', to: '@main', member: 'roster-b', recipient: 'main-key', taskId: null, dispatchId: null, outcome: null }
  ]
  const onlyA = posts.filter((p) => postMatchesMemberFilter(p, { key: 'roster-a', label: 'issue-1b', isMain: false }))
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
  assert.equal(taskStateBadge(task).kind, 'blocked')
})

test('normalizedRoster preserves verified reviewer role and terminal jump when merging with generic roster rows', () => {
  const base = Date.UTC(2026, 11, 13, 8, 0, 0)
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base,
    selectedRun: null,
    slices: [mkSlice({ key: 's-1', label: 'issue-1b', head: '12345678', tier: 'L3', stage: 3, verify: 'pass', crossReview: 'pending' })],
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
    { label: '执行者已回报', tone: 'done' }
  ])
  assert.deepEqual(memberStatusBadge({ state: 'unknown', retired: false }), { label: '未知', tone: 'unknown' })
  assert.deepEqual(memberStatusBadge({ state: 'done', retired: true }), { label: '已退出', tone: 'retired' })
})

class StubDomNode {
  tagName: string
  className = ''
  type = ''
  value = ''
  placeholder = ''
  title = ''
  disabled = false
  hidden = false
  open = false
  tabIndex = 0
  focused = false
  scrollTop = 0
  scrollHeight = 0
  clientHeight = 0
  dataset: Record<string, string> = {}
  attributes: Record<string, string> = {}
  childNodes: StubDomNode[] = []
  parentNode: StubDomNode | null = null
  listeners = new Map<string, Array<(event?: unknown) => void>>()
  private ownText = ''

  constructor(tagName: string, text = '') {
    this.tagName = tagName
    this.ownText = text
  }

  get classList() {
    return {
      toggle: (name: string, force?: boolean) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        if (force === undefined ? set.has(name) : !force) set.delete(name)
        else set.add(name)
        this.className = [...set].join(' ')
      },
      remove: (name: string) => {
        this.className = this.className.split(/\s+/).filter((n) => n && n !== name).join(' ')
      },
      add: (name: string) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        set.add(name)
        this.className = [...set].join(' ')
      }
    }
  }

  set textContent(value: string) {
    this.ownText = value
    this.childNodes = []
  }

  get textContent(): string {
    return this.ownText + this.childNodes.map((child) => child.textContent).join('')
  }

  get firstChild(): StubDomNode | null {
    return this.childNodes[0] ?? null
  }

  get nextSibling(): StubDomNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null
  }

  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }

  insertBefore(node: StubDomNode, ref: StubDomNode | null) {
    node.remove()
    node.parentNode = this
    if (!ref) {
      this.childNodes.push(node)
      return node
    }
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) this.childNodes.push(node)
    else this.childNodes.splice(idx, 0, node)
    return node
  }

  append(...children: StubDomNode[]) {
    for (const child of children) {
      child.remove()
      child.parentNode = this
      this.childNodes.push(child)
    }
  }

  appendChild(child: StubDomNode) {
    child.remove()
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  replaceChildren(...children: StubDomNode[]) {
    for (const existing of this.childNodes) existing.parentNode = null
    this.childNodes = []
    this.ownText = ''
    this.append(...children)
  }

  addEventListener(type: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener() {}
  dispatch(type: string, event?: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }
  focus() {
    this.focused = true
  }
  click() {
    for (const fn of this.listeners.get('click') ?? []) fn()
  }

  contains(other: StubDomNode): boolean {
    if (other === this) return true
    return this.childNodes.some((child) => child.contains(other))
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value
  }

  removeAttribute(name: string) {
    delete this.attributes[name]
  }

  showModal() {
    this.open = true
  }

  close() {
    this.open = false
  }

  get lastElementChild(): StubDomNode | undefined {
    return this.childNodes.at(-1)
  }
}

function withStubDocument<T>(run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const stubDoc = {
    body: new StubDomNode('body'),
    createElement: (tag: string) => new StubDomNode(tag),
    createElementNS: (_ns: string, tag: string) => new StubDomNode(tag),
    createTextNode: (text: string) => new StubDomNode('#text', text),
    querySelector: () => null
  }
  Object.defineProperty(globalThis, 'document', { value: stubDoc, configurable: true, writable: true })
  try {
    return run()
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
    else Reflect.deleteProperty(globalThis, 'document')
  }
}

async function withStubDocumentAsync<T>(run: (body: StubDomNode) => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const body = new StubDomNode('body')
  const stubDoc = {
    body,
    createElement: (tag: string) => new StubDomNode(tag),
    createElementNS: (_ns: string, tag: string) => new StubDomNode(tag),
    createTextNode: (text: string) => new StubDomNode('#text', text),
    querySelector: () => null
  }
  Object.defineProperty(globalThis, 'document', { value: stubDoc, configurable: true, writable: true })
  try {
    return await run(body)
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
    else Reflect.deleteProperty(globalThis, 'document')
  }
}

test('renderStatusBadge updates the same badge and ties the pulse to its palette', () => withStubDocument(() => {
  const badge = renderStatusBadge({
    kind: StatusBadgeKind.member, label: '执行中', palette: 'active', tone: 'active', memberState: 'working'
  })
  const node = badge as unknown as StubDomNode
  assert.equal(badge.className, 'member-state is-working is-active')
  assert.deepEqual({ ...badge.dataset }, { palette: 'active', tone: 'active', memberState: 'working' })
  assert.deepEqual(node.childNodes.map((child) => child.className), ['live-pulse-dot', 'pill-label'])
  assert.equal(node.childNodes[0]?.attributes['aria-hidden'], 'true')
  assert.equal(node.childNodes[1]?.textContent, '执行中')

  assert.equal(renderStatusBadge({
    kind: StatusBadgeKind.proof, label: '已验审', palette: 'pass', mono: true, target: badge
  }), badge)
  assert.equal(badge.className, 'proof-chip is-pass mono')
  assert.deepEqual({ ...badge.dataset }, { palette: 'pass' })
  assert.equal(node.childNodes.length, 0)
  assert.equal(badge.textContent, '已验审')

  renderStatusBadge({ label: '复核中', palette: 'active', tone: 'warn', target: badge })
  assert.equal(badge.className, 'sb-badge is-active')
  assert.deepEqual(node.childNodes.map((child) => child.className), ['live-pulse-dot', 'pill-label'])
  renderStatusBadge({ label: '待回复', palette: 'warn', tone: 'active', target: badge })
  assert.equal(node.childNodes.length, 0)
}))

type StubViewContext = Omit<SwarmViewContext, 'inspectorState'> & {
  inspectorState: SwarmViewContext['inspectorState']
}

function openedInspector(kind: 'default' | 'evidence' | 'routes') {
  return reduceOnDemandInspector(initialOnDemandInspectorState(), kind === 'default'
    ? { type: 'open-default', drawerViewport: false }
    : { type: `open-${kind}` })
}

function makeStubCtx(snapshot: Snapshot, overrides: Partial<StubViewContext> = {}): StubViewContext {
  const content = new StubDomNode('main')
  return {
    surface: 'panel',
    canOpenCanvas: true,
    snapshot,
    ui: initialUiState('progress'),
    contentEl: content as unknown as HTMLElement,
    unlock: {
      offer: () => new StubDomNode('button', '申请解锁') as unknown as HTMLButtonElement
    } as unknown as SwarmViewContext['unlock'],
    popover: createNoopPopoverController(),
    retiredExpanded: false,
    externalAlertsExpanded: false,
    archivedProgressExpanded: false,
    worktreesFoldOpen: null,
    queueCollapsed: false,
    progressFilter: 'all',
    deliverySwitcherOpen: false,
    taskSelection: { scope: '', choice: 'auto' },
    inspectedStage: null,
    stageToggleOverrides: new Map(),
    boardFiltersOpen: false,
    boardHandoffMode: 'all',
    boardQuery: '',
    memberQuery: '',
    boardMemberFilter: null,
    boardTaskFilter: null,
    boardKindFilter: 'all',
    inspectorState: initialOnDemandInspectorState(),
    get inspectorDrawerOpen() {
      return deriveInspectorVisibility(this.inspectorState, this.ui.tab, this.isDrawerViewport()).drawerOpen
    },
    inspectorSliceKey: null,
    sourcePost: null,
    sourcePostDetail: null,
    sourcePostLoading: false,
    expandedSlices: new Set(),
    expandedPosts: new Set(),
    expandedProgressChains: new Set(),
    expandedActiveSlices: new Set(),
    expandedPassedSlices: new Set(),
    progressMount: null,
    boardMount: null,
    membersMount: null,
    isDrawerViewport: () => false,
    beginFocus: () => () => {},
    dispatch() {},
    renderActiveTab() {
      if (this.ui.tab === 'progress') renderProgress(this)
      this.renderInspector()
    },
    renderInspector() {},
    inspectSliceEvidence() {},
    openInspectorDefault() {
      this.inspectorState = reduceOnDemandInspector(this.inspectorState, {
        type: 'open-default', drawerViewport: this.isDrawerViewport()
      })
      this.renderInspector()
    },
    closeInspector() {},
    openWorktreesFold() {},
    syncSourceNotice() {},
    async openCanvas() {},
    async openReport() {},
    openRoutes() {},
    closeRoutes() {},
    async openPostDetail() {},
    ...overrides
  }
}

function renderSidebarViews(snapshot: Snapshot, evidenceSliceKey: string) {
  return withStubDocument(() => {
    const boardCtx = makeStubCtx(snapshot, { ui: initialUiState('board'), boardHandoffMode: 'all' })
    renderBoard(boardCtx)
    const defaultInspector = new StubDomNode('aside')
    renderCanvasInspector(boardCtx, defaultInspector as unknown as HTMLElement, null, null)

    const evidenceCtx = makeStubCtx(snapshot, {
      inspectorState: openedInspector('evidence'),
      inspectorSliceKey: evidenceSliceKey
    })
    const evidenceInspector = new StubDomNode('aside')
    renderCanvasInspector(evidenceCtx, evidenceInspector as unknown as HTMLElement, null, null)

    return {
      homeText: `${boardCtx.contentEl.textContent ?? ''}\n${defaultInspector.textContent}`,
      evidenceText: evidenceInspector.textContent,
      handoffText: boardCtx.contentEl.textContent ?? ''
    }
  })
}

async function withAuditFixture(run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'swarm-ui-lifecycle-')))
  try {
    await mkdir(join(root, '.audit'))
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('sidebar evidence shows the first available bound failure detail and structured L3 checks', () => {
  const at = Date.now()
  const slice = mkSlice({
    tier: 'L3', verify: 'pass', crossReview: 'pass', reportRef: { head: 'a'.repeat(40), reviewId: 'a1b2c3d4e5f6' },
    verifySummary: { name: '面板测试', exitCode: 0, durationMs: 12, head: 'abcdef01' },
    implicitDecisions: ['保留换行'], notCovered: ['桌面通道'],
    independentVerification: { kind: 'env-blocked', summary: '无桌面' }, diffScope: { added: 10, files: 2 }
  })
  const reviewPost: BoardPost = {
    ...postFields, id: 'review-post', sequence: 5, at, type: 'worker_done', subject: '审查回报',
    body: '首句是阻塞原因。第二句不显示。', from: '@reviewer', to: '@main',
    member: null, recipient: null, taskId: null, dispatchId: null, outcome: null
  }
  const base = {
    ...emptySnapshot(), availability: 'ready' as const, board: [reviewPost],
    decisions: [{ slice: slice.key, at, phase: 'design', decision: '保留记录', why: '追溯', result: '通过' }]
  }
  const evidence = (overrides: Partial<Slice> = {}) =>
    renderSidebarViews({ ...base, slices: [{ ...slice, ...overrides }] }, slice.key).evidenceText
  assert.match(evidence(), /面板测试 · 退出码 0 · 耗时 12 ms · 匹配 HEAD abcdef01/)
  assert.match(evidence(), /隐含决策保留换行.*未覆盖项桌面通道.*独立验证 · 环境受阻 · 无桌面/)
  assert.match(evidence(), /新增 10 行 · 2 个文件.*设计 · 保留记录 · 追溯 · 通过.*打开终审报告/)
  const failed = {
    crossReview: 'fail', report: { verdict: 'fail', independent: false, decisions: false, gaps: false },
    reviewMessageId: reviewPost.id, reportRef: null
  } as const
  assert.match(evidence({ ...failed, blockingFindings: ['<script>惰性文本</script>'] }), /阻塞项<script>惰性文本<\/script>/)
  assert.doesNotMatch(evidence({ ...failed, blockingFindings: ['阻塞证据'] }), /#5|打开终审报告/)
  assert.match(evidence(failed), /#5 · 首句是阻塞原因。/)
  assert.doesNotMatch(evidence(failed), /第二句不显示/)
  assert.match(evidence({ ...failed, reviewMessageId: 'other' }), /已知：报告结论为 FAIL；缺：阻塞项摘要/)
})

test('three-step review lifecycle keeps primary card, sidebar home, evidence view, and handoff history consistent', () => withAuditFixture(async (root) => {
  const head = 'e5fbf75b51af18d978107b34adaed977437ddcc1'
  const short12 = head.slice(0, 12)
  const short8 = head.slice(0, 8)
  const reviewId = 'c90b9bb5d18c'
  const audit = join(root, '.audit')
  const createdAt = Date.now() - 120_000
  const settledAt = createdAt + 60_000
  const prePath = join(audit, `cross-review-pre-${short12}-${reviewId}.json`)
  const reportPath = join(audit, `cross-review-report-${short12}-${reviewId}.md`)
  const verifyReceipt = JSON.stringify({
    product_head: head,
    generator: 'orca-kit verify',
    verified_at: createdAt - 5_000,
    status: 'PASS',
    checks: [{ exit_code: 0, status: 'PASS' }]
  })

  await writeFile(join(audit, 'verify-receipt.json'), verifyReceipt)
  await writeFile(prePath, JSON.stringify({
    repo: root,
    head,
    tier: 'L2',
    created_at: new Date(createdAt).toISOString(),
    review_id: reviewId,
    author_agent: 'antigravity',
    reviewer_agent: 'codex',
    report_path: reportPath
  }))

  const startedMetric = {
    repo: root,
    head,
    tier: 'L2',
    review_id: reviewId,
    verified_at: createdAt,
    status: 'STARTED',
    verdict: 'PENDING'
  }
  const startedPost: BoardPost = {
    ...postFields,
    id: 'post-started',
    kind: 'review',
    sequence: null,
    round: 1,
    sliceKey: 'child',
    head: short8,
    at: createdAt,
    type: 'STARTED',
    subject: '终审发起',
    body: 'codex · gpt-6.3-astra',
    from: '@reviewer',
    to: '@project',
    member: null,
    recipient: null,
    taskId: null,
    dispatchId: null,
    outcome: 'PENDING'
  }

  const buildStageSnapshot = async (metricRows: Record<string, unknown>[], board: BoardPost[], now: number) => {
    const ev = await readEvidence(
      root,
      'child',
      head,
      parseMetrics({ text: metricRows.map((row) => JSON.stringify(row)).join('\n'), partial: false })
    )
    const slice: Slice = {
      ...ev,
      reviewMessageId: null,
      key: 'child',
      label: 'issue-4b',
      head: short8,
      stage: ev.crossReview === 'fail' ? 1 : 3,
      implementation: 1,
      decisions: ev.decisions.length,
      main: false,
      runScope: 'project',
      unlockLimit: 2,
      unlockable: false
    }
    const snapshot: Snapshot = {
      ...emptySnapshot(),
      availability: 'ready',
      metrics: 'available',
      orchestration: 'available',
      at: now,
      slices: [slice],
      board
    }
    return { ev, slice, snapshot }
  }

  const writeActivity = (state: string) => writeFile(join(audit, 'cross-review-active.json'), JSON.stringify({
    review_id: reviewId, head, state, report_path: reportPath, started_at: createdAt
  }))
  await writeActivity('RUNNING')
  const step1 = await buildStageSnapshot([startedMetric], [startedPost], createdAt + 1_000)
  assert.equal(step1.ev.crossReview, 'pending')
  assert.equal(step1.ev.lastRound?.status, 'STARTED')
  assert.equal(step1.ev.failures, 0)
  assert.equal(resolveSliceReviewJudgment(step1.slice, step1.snapshot).kind, 'in-progress')
  const card1 = pickPrimarySituation(step1.snapshot, createdAt + 1_000)
  assert.equal(card1.kind, 'active')
  const views1 = renderSidebarViews(step1.snapshot, 'child')
  assert.match(views1.evidenceText, /独立终审独立审查中/)
  assert.match(views1.evidenceText, /等待终审结论/)
  assert.match(views1.handoffText, /独立审查中/)

  await writeFile(
    reportPath,
    '# L2 Cross Review\n\nINDEPENDENT_VERIFICATION: EXECUTED (node --test)\n\nCROSS_REVIEW_VERDICT: FAIL\n'
  )
  const step2 = await buildStageSnapshot([startedMetric], [startedPost], createdAt + 30_000)
  assert.equal(step2.ev.crossReview, 'fail')
  assert.equal(step2.ev.report?.verdict, 'fail')
  assert.equal(step2.ev.lastRound?.status, 'STARTED')
  assert.equal(step2.ev.failures, 0)
  assert.equal(resolveSliceReviewJudgment(step2.slice, step2.snapshot).kind, 'unsettled-fail')

  const card2 = pickPrimarySituation(step2.snapshot, createdAt + 30_000)
  assert.equal(card2.kind, 'review-fail')
  assert.equal(card2.title, '审查未通过 · issue-4b')
  assert.match(card2.body, /报告判定未通过，待核验入账/)
  assert.match(card2.body, /已对账连续 0 \/ 3 轮/)
  assert.doesNotMatch(card2.body, /等待终审结论|终审进行中/)

  const views2 = renderSidebarViews(step2.snapshot, 'child')
  assert.match(views2.evidenceText, /独立终审审查未通过/)
  assert.match(views2.evidenceText, /报告判定未通过，待核验入账/)
  assert.match(views2.evidenceText, /连续失败 0 \/ 3 轮/)
  assert.match(nextStepSuggestion(step2.slice), /先核验入账或根据终审意见修复代码/)
  assert.doesNotMatch(views2.homeText, /等待终审结论|终审进行中/)
  assert.doesNotMatch(views2.evidenceText, /等待终审结论|终审进行中/)
  assert.doesNotMatch(views2.handoffText, /等待终审结论|终审进行中/)
  assert.match(views2.handoffText, /终审派发/)

  await writeActivity('FINISHED')
  const finished = await buildStageSnapshot([startedMetric], [startedPost], createdAt + 30_000)
  assert.equal(resolveSliceReviewJudgment(finished.slice, finished.snapshot).kind, 'unsettled-fail')
  assert.equal(finished.ev.failures, 0)

  await writeActivity('REJECTED')
  const rejectedMetric = { ...startedMetric, verified_at: settledAt, status: 'REJECTED', verdict: 'FAIL' }
  const rejectedPost: BoardPost = {
    ...startedPost,
    id: 'post-rejected',
    at: settledAt,
    type: 'REJECTED',
    subject: '审查未通过',
    outcome: 'FAIL',
    reasonCode: 'FAIL'
  }
  const step3 = await buildStageSnapshot([startedMetric, rejectedMetric], [startedPost, rejectedPost], settledAt)
  assert.equal(step3.ev.crossReview, 'fail')
  assert.equal(step3.ev.lastRound?.status, 'REJECTED')
  assert.equal(step3.ev.failures, 1)
  assert.equal(resolveSliceReviewJudgment(step3.slice, step3.snapshot).kind, 'settled-fail')

  const card3 = pickPrimarySituation(step3.snapshot, settledAt)
  assert.equal(card3.kind, 'review-fail')
  assert.equal(card3.title, '审查未通过 · issue-4b')
  assert.match(card3.body, /审查未通过，需核对退回原因.*连续 1 \/ 3 轮/)
  assert.doesNotMatch(card3.body, /等待终审结论|终审进行中|待核验入账/)

  const views3 = renderSidebarViews(step3.snapshot, 'child')
  assert.match(views3.evidenceText, /独立终审审查未通过/)
  assert.match(views3.evidenceText, /审查未通过，需核对退回原因/)
  assert.match(views3.evidenceText, /连续失败 1 \/ 3 轮/)
  assert.equal(nextStepSuggestion(step3.slice), '审查未通过，需核对退回原因。 处理后重新检查和送审。')
  assert.doesNotMatch(views3.evidenceText, /等待终审结论|终审进行中|待核验入账/)
  assert.match(views3.handoffText, /终审派发/)
  assert.match(views3.handoffText, /审查未通过/)
}))

test('re-signing verify receipt on same HEAD invalidates prior PASS receipt without misleading user to edit code', () => withAuditFixture(async (root) => {
  const head = 'a'.repeat(40)
  const short12 = head.slice(0, 12)
  const short8 = head.slice(0, 8)
  const reviewId = '0123456789ab'
  const audit = join(root, '.audit')
  const now = Date.now() - 10_000
  const initialVerify = JSON.stringify({
    product_head: head,
    generator: 'orca-kit verify',
    status: 'PASS',
    verified_at: now - 5_000,
    checks: [{ exit_code: 0, status: 'PASS' }]
  })
  const reportPath = join(audit, `cross-review-report-${short12}-${reviewId}.md`)
  const pre = {
    repo: root,
    head,
    review_id: reviewId,
    tier: 'L2',
    author_agent: 'antigravity',
    reviewer_agent: 'codex',
    created_at: now - 4_000,
    report_path: reportPath,
    tree_sha256: 'c'.repeat(64),
    verify_receipt_sha256: createHash('sha256').update(initialVerify).digest('hex')
  }
  const receipt = { ...pre, verdict: 'PASS', tree_unchanged: true, verified_at: now - 3_000 }
  const metrics = parseMetrics({ text: JSON.stringify({ ...receipt, status: 'VERIFIED' }), partial: false })

  await writeFile(join(audit, `cross-review-pre-${short12}-${reviewId}.json`), JSON.stringify(pre))
  await writeFile(reportPath, 'INDEPENDENT_VERIFICATION: EXECUTED (node --test)\nCROSS_REVIEW_VERDICT: PASS\n')
  await writeFile(join(audit, 'cross-review-receipt.json'), JSON.stringify(receipt))
  await writeFile(join(audit, 'verify-receipt.json'), JSON.stringify({
    product_head: head,
    generator: 'orca-kit verify',
    status: 'PASS',
    verified_at: now - 1_000,
    checks: [{ exit_code: 0, status: 'PASS' }]
  }))

  const ev = await readEvidence(root, 'child', head, metrics)
  assert.equal(ev.verify, 'pass')
  assert.equal(ev.crossReview, 'invalid')
  assert.equal(ev.report?.verdict, 'pass')

  const slice: Slice = {
    ...ev,
    reviewMessageId: null,
    key: 'child',
    label: 'issue-4b',
    head: short8,
    stage: 3,
    implementation: 1,
    decisions: 0,
    main: false,
    runScope: 'project',
    unlockLimit: 2,
    unlockable: false
  }
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    metrics: 'available',
    orchestration: 'available',
    at: now,
    slices: [slice]
  }

  const judgment = resolveSliceReviewJudgment(slice, snapshot)
  assert.equal(judgment.kind, 'invalid-receipt')
  const card = pickPrimarySituation(snapshot, now)
  assert.equal(card.title, '审查记录异常 · issue-4b')
  assert.doesNotMatch(card.body, /当前 HEAD 已通过/)

  const suggestion = nextStepSuggestion(slice)
  assert.equal(suggestion, '原审查意见通过，记录无法用于本版。请核对记录后重新送审。')
  assert.doesNotMatch(suggestion, /修复代码|提交新 HEAD/)

  const views = renderSidebarViews(snapshot, 'child')
  assert.match(views.evidenceText, /独立终审审查记录异常/)
  assert.match(views.evidenceText, /审查记录异常/)
  assert.match(views.evidenceText, /重新送审/)
  assert.doesNotMatch(views.evidenceText, /当前 HEAD 已通过|修复代码|提交新 HEAD/)
}))

test('resolveSliceReviewJudgment reconciles pass-report arrival, void metrics, stale rounds, and foreign-HEAD history', () => {
  const now = Date.now() - 10_000
  const baseSnap: Snapshot = { ...emptySnapshot(), availability: 'ready', metrics: 'available', orchestration: 'available', at: now }

  const passReportArrived = mkSlice({
    head: '11112222',
    stage: 3,
    verify: 'pass',
    crossReview: 'pending',
    report: { verdict: 'pass', independent: true, decisions: false, gaps: false },
    lastRound: { round: 1, head: '11112222', status: 'STARTED', verdict: 'PENDING', reasonCode: null, at: now }
  })
  assert.equal(resolveSliceReviewJudgment(passReportArrived, baseSnap).kind, 'unverified-pass')
  assert.equal(sliceStatus(passReportArrived).label, '审查结果待确认')
  const passArrivedCard = pickPrimarySituation({ ...baseSnap, slices: [passReportArrived] }, now)
  assert.equal(passArrivedCard.kind, 'stale-head')
  assert.match(passArrivedCard.title, /审查结果待确认/)
  assert.doesNotMatch(passArrivedCard.body, /等待终审结论|终审进行中/)
  assert.equal(nextStepSuggestion(passReportArrived), '运行终审核验命令签发当前 HEAD 的独立终审回执。')

  const invalidReportArrived = mkSlice({
    head: '11112222',
    stage: 3,
    verify: 'pass',
    crossReview: 'invalid',
    receiptHead: null,
    report: { verdict: 'invalid', independent: false, decisions: false, gaps: false },
    lastRound: { round: 1, head: '11112222', status: 'STARTED', verdict: 'PENDING', reasonCode: null, at: now }
  })
  assert.equal(resolveSliceReviewJudgment(invalidReportArrived, baseSnap).kind, 'invalid-report')
  assert.doesNotMatch(nextStepSuggestion(invalidReportArrived), /修复代码|提交新 HEAD/)

  const tamperedPending = mkSlice({
    head: '11112222',
    stage: 3,
    verify: 'pass',
    crossReview: 'pending',
    lastRound: { round: 1, head: '11112222', status: 'TAMPERED', verdict: null, reasonCode: 'TAMPERED', at: now }
  })
  assert.equal(resolveSliceReviewJudgment(tamperedPending, baseSnap).kind, 'settled-void')
  assert.equal(sliceStatus(tamperedPending).label, '审查期间有改动')
  const tamperedViews = renderSidebarViews({ ...baseSnap, slices: [tamperedPending] }, 's-1')
  assert.doesNotMatch(tamperedViews.evidenceText, /等待终审结论|终审进行中/)

  const missingReportRejected = mkSlice({
    head: '11112222',
    stage: 3,
    verify: 'pass',
    crossReview: 'pending',
    failures: 1,
    lastRound: { round: 1, head: '11112222', status: 'REJECTED', verdict: 'MISSING_REPORT', reasonCode: 'MISSING_REPORT', at: now }
  })
  assert.equal(resolveSliceReviewJudgment(missingReportRejected, baseSnap).kind, 'settled-fail')
  assert.equal(sliceStatus(missingReportRejected).label, '终审缺少报告')
  assert.equal(pickPrimarySituation({ ...baseSnap, slices: [missingReportRejected] }, now).kind, 'review-fail')

  const staleOverStarted = mkSlice({
    head: '22223333',
    stage: 3,
    verify: 'pass',
    crossReview: 'stale',
    receiptHead: null,
    lastRound: { round: 1, head: '11112222', status: 'STARTED', verdict: 'PENDING', reasonCode: null, at: now - 10_000 }
  })
  assert.equal(resolveSliceReviewJudgment(staleOverStarted, baseSnap).kind, 'stale')
  const staleViews = renderSidebarViews({ ...baseSnap, slices: [staleOverStarted] }, 's-1')
  assert.match(staleViews.evidenceText, /本版尚未送审/)
  assert.match(staleViews.evidenceText, /11112222/)
  assert.doesNotMatch(staleViews.evidenceText, /等待终审结论|终审进行中/)

  const passWithForeignHistory = mkSlice({
    head: '90a43bc1',
    stage: 5,
    review: 1,
    verify: 'pass',
    crossReview: 'pass',
    lastRound: { round: 3, head: '1e2f3a4b', status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL', at: now - 20_000 }
  })
  const passJudgment = resolveSliceReviewJudgment(passWithForeignHistory, baseSnap)
  assert.equal(passJudgment.kind, 'pass')
  assert.equal(passJudgment.round, 1)
  const passViews = renderSidebarViews({ ...baseSnap, slices: [passWithForeignHistory] }, 's-1')
  assert.match(passViews.evidenceText, /覆盖当前版本/)
  assert.doesNotMatch(passViews.evidenceText, /审查未通过/)
})

test('canvas format helpers hide Gate 1/2 for L1/L2, fallback unknown engines, sort members, and disambiguate duplicate dispatches', () => {
  assert.equal(formatSliceStageSummary(mkSlice({ tier: 'L2', stage: 0 })), '准备开始')
  assert.equal(formatSliceStageSummary(mkSlice({ tier: 'L2', stage: 5, verify: 'pass', crossReview: 'pass' })), '等你确认合并')
  assert.equal(formatSliceStageSummary(mkSlice({ tier: 'L2', stage: 3, verify: 'pass', crossReview: 'pass' })), '验审已通过')
  assert.equal(formatSliceStageSummary(mkSlice({ tier: 'L3', stage: 0 })), 'Gate 1 / 规划')
  assert.equal(formatSliceStageSummary(mkSlice({ tier: 'L3', stage: 5, verify: 'pass', crossReview: 'pass' })), '等你确认合并')

  assert.equal(formatEngineModel({ engine: null, model: null }), '引擎未知')
  assert.equal(formatEngineModel({ engine: 'local', model: null }), '引擎未知')
  assert.equal(formatEngineModel({ engine: 'codex', model: 'gpt-6.3-astra' }), 'codex / gpt-6.3-astra')

  const ranks = [
    memberSortRank({ state: 'working', retired: false }),
    memberSortRank({ state: 'blocked', retired: false }),
    memberSortRank({ state: 'waiting', retired: false }),
    memberSortRank({ state: 'done', retired: false }),
    memberSortRank({ state: 'unknown', retired: false }),
    memberSortRank({ state: 'working', retired: true })
  ]
  assert.deepEqual(ranks, [0, 1, 2, 3, 4, 5])

  const labels = disambiguateMemberLabels([
    { key: 'k-2', slice: 's-1', label: 'issue-1b', role: 'implementer', engine: 'codex', model: null, state: 'working', since: 200, retired: false, jump: null },
    { key: 'k-1', slice: 's-1', label: 'issue-1b', role: 'implementer', engine: 'codex', model: null, state: 'done', since: 100, retired: true, jump: null },
    { key: 'k-3', slice: 's-2', label: 'issue-1b', role: 'implementer', engine: 'codex', model: null, state: 'working', since: 300, retired: false, jump: null }
  ])
  assert.equal(labels.get('k-1'), 'issue-1b #1')
  assert.equal(labels.get('k-2'), 'issue-1b #2')
  assert.equal(labels.get('k-3'), 'issue-1b')

  const slice = mkSlice({
    key: 's-hist',
    head: '2222bbbb',
    crossReview: 'fail',
    lastRound: { round: 2, head: '2222bbbb', status: 'TAMPERED', verdict: null, reasonCode: 'TAMPERED', at: 1000 }
  })
  const fallbackHistory = sliceReviewHistory({ ...emptySnapshot(), slices: [slice] }, slice)
  assert.equal(fallbackHistory.length, 1)
  assert.equal(fallbackHistory[0].desc.isVoid, true)
  assert.ok(fallbackHistory[0].desc.detail.includes('不计入熔断'))

  const passWithForeignLastRound = mkSlice({
    key: 's-pass',
    head: '90a43bc1',
    review: 1,
    verify: 'pass',
    crossReview: 'pass',
    lastRound: { round: 3, head: '1e2f3a4b', status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL', at: 1000 }
  })
  const passHistory = sliceReviewHistory({ ...emptySnapshot(), slices: [passWithForeignLastRound] }, passWithForeignLastRound)
  assert.equal(passHistory.length, 1)
  assert.equal(passHistory[0].desc.tone, 'pass')
  assert.equal(passHistory[0].head, '90a43bc1')
})

test('panel.html, swarm-canvas.html, and panel.css enforce unified 2-tab workbench and responsive @container tiers', async () => {
  const dir = new URL('.', import.meta.url).pathname
  const panelHtml = await readFile(join(dir, 'panel.html'), 'utf8')
  const canvasHtml = await readFile(join(dir, 'swarm-canvas.html'), 'utf8')
  const css = await readFile(join(dir, 'panel.css'), 'utf8')

  for (const [name, html] of [['panel.html', panelHtml], ['swarm-canvas.html', canvasHtml]] as const) {
    const tabs = [...html.matchAll(/role="tab"[^>]*data-tab="([^"]+)"/g)].map((m) => m[1])
    assert.deepEqual(tabs, ['progress', 'board'], `${name} must declare 2 primary tabs`)
    assert.ok(html.includes('id="tab-progress" data-tab="progress" aria-selected="true"'), `${name} default tab must be progress`)
    assert.ok(html.includes('id="count-progress"'), `${name} must declare #count-progress`)
    assert.ok(html.includes('id="source-pill"'), `${name} must declare compact #source-pill`)
    assert.ok(html.includes('id="lg-popover"'), `${name} must declare #lg-popover floating shell`)
    assert.ok(!html.includes('id="tab-members"') && !html.includes('id="run-coverage"'), `${name} must not declare removed #tab-members or #run-coverage`)
    assert.ok(!html.includes('id="tab-overview"') && !html.includes('id="tab-graph"'), `${name} must not declare removed overview/graph tabs`)
    assert.ok(!html.includes('id="brand-bee"'), `${name} must not declare removed pixel bee brand`)
    assert.ok(
      html.includes('class="brand-mark"') && html.includes('id="source-notice"') &&
        html.includes('id="situation-strip"') && html.includes('id="inspector"'),
      `${name} missing unified workbench anchors`
    )
  }
  assert.ok(panelHtml.includes('id="open-canvas"'), 'panel.html must retain compact #open-canvas button')
  assert.ok(!canvasHtml.includes('id="open-canvas"'), 'swarm-canvas.html must not duplicate #open-canvas button')

  assert.ok(!css.includes('.bee-avatar') && !css.includes('.graph-svg'), 'removed bee and graph-svg styles must not remain in panel.css')
  assert.ok(!css.includes('max-width: 980px'), '980px cap must be removed from canvas shell')
  assert.ok(css.includes('max-width: 1440px'))
  assert.ok(css.includes('container-type: inline-size'))
  assert.ok(css.includes('minmax(640px, 1fr) 360px'))
  assert.ok(css.includes('@container canvas-shell (min-width: 960px) and (max-width: 1179px)'))
  assert.ok(css.includes('@container canvas-shell (max-width: 959px)'))
  assert.ok(css.includes('@container canvas-shell (max-width: 719px)'))
  assert.ok(css.includes('@container canvas-shell (max-width: 520px)'))
})

test('renderSourceNotice suppresses incomplete-source warning on non-pstack, loading, and no-project states', () => {
  withStubDocument(() => {
    for (const availability of ['non-pstack', 'loading', 'no-project'] as const) {
      const snap: Snapshot = {
        ...emptySnapshot(),
        availability,
        orchestration: 'unknown',
        metrics: 'unknown'
      }
      assert.equal(renderSourceNotice(snap, true), null, `expected no notice for ${availability}`)
      assert.equal(renderSourceNotice(snap, false), null, `expected no full notice for ${availability}`)
    }
    const partialReady: Snapshot = {
      ...emptySnapshot(),
      availability: 'ready',
      orchestration: 'partial',
      metrics: 'unknown'
    }
    const notice = renderSourceNotice(partialReady, true)
    assert.ok(notice && notice.textContent?.includes('数据不完整'))
  })
})

test('canvas inspector restricts focus and evidence strictly to visibleSlices of the selected run', () => {
  withStubDocument(() => {
    const inspector = new StubDomNode('aside')
    const foreignSlice = mkSlice({
      key: 's-other',
      label: 'foreign-wt',
      runScope: 'other',
      failures: 3, circuitOpen: true,
      crossReview: 'fail',
      unlockable: true
    })
    const snapshot: Snapshot = {
      ...emptySnapshot(),
      availability: 'ready',
      selectedRun: 'run-retired',
      runs: [{ id: 'run-retired', label: '历史运行', at: 1000, retired: true }],
      slices: [foreignSlice],
      externalAlerts: [{ slice: 's-other', kind: 'circuit', label: 'foreign-wt', reason: 'other-run' }]
    }
    const ctx = makeStubCtx(snapshot, {
      surface: 'canvas',
      canOpenCanvas: false,
      boardHandoffMode: 'key',
      inspectorState: openedInspector('evidence'),
      inspectorSliceKey: 's-other'
    })

    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    assert.equal(ctx.inspectorState.kind, 'evidence')
    assert.match(inspector.textContent, /当前运行暂无可核对工作树/)
    assert.doesNotMatch(inspector.textContent, /申请解锁|先核对未通过原因/)

    const strip = new StubDomNode('div')
    const stripWithTasks: Snapshot = {
      ...snapshot,
      tasks: [{ id: 't-1', title: '历史派工', summary: '', state: 'done', members: [], dependsOn: [], at: 1000, completedAt: 2000 }]
    }
    ctx.snapshot = stripWithTasks
    renderSituationStrip(ctx, strip as unknown as HTMLElement)
    const stripBtn = strip.childNodes.at(-1)
    assert.equal(stripBtn?.textContent, '查看派工')
    assert.equal(stripBtn?.disabled, false)
  })
})

test('worktree folded commit summary shows newest commit hash when timeline is descending', () => {
  withStubDocument(() => {
    const host = new StubDomNode('div')
    const slice = mkSlice({ key: 's-1', label: 'issue-4c', runScope: 'current' })
    const snapshot: Snapshot = {
      ...emptySnapshot(),
      availability: 'ready',
      selectedRun: 'run-1',
      slices: [slice],
      timeline: [
        { slice: 's-1', at: 2000, kind: 'commit', head: '2222bbbb', round: null },
        { slice: 's-1', at: 1000, kind: 'commit', head: '1111aaaa', round: null }
      ]
    }
    const ctx = makeStubCtx(snapshot, {
      surface: 'canvas',
      canOpenCanvas: false,
      ui: initialUiState('progress'),
      contentEl: host as unknown as HTMLElement,
      boardHandoffMode: 'key',
      expandedSlices: new Set(['s-1'])
    })

    renderMemberLists(ctx, host as unknown as HTMLElement, [], [])
    assert.match(host.textContent, /2 次提交（已折叠）/)
    assert.match(host.textContent, /最新 2222bbbb/)
    assert.doesNotMatch(host.textContent, /1111aaaa/)
  })
})

test('resolveEffectiveTaskState supersedes rescued failures, downgrades archived failures, and marks concluded main-only runs retired', () => {
  const now = Date.UTC(2026, 11, 14, 10, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, stage: null, runScope: 'current' })

  const rescuedSnapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now + 60_000,
    runs: [{ id: 'run-1', label: 'Issue 4b 交付与救援', at: now, retired: false }],
    selectedRun: 'run-1',
    slices: [mainSlice],
    roster: [
      { key: 'm-main-review', slice: 's-main', label: 'main', role: 'member', engine: 'codex', model: 'gpt-6', state: 'done', since: now, retired: false, jump: null },
      { key: 'm-4b-1', slice: 's-4b', label: 'issue-4b', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'done', since: now + 5_000, retired: true, jump: null },
      { key: 'm-4b-2', slice: 's-4b', label: 'issue-4b', role: 'implementer', engine: 'codex', model: 'gpt-6', state: 'done', since: now + 30_000, retired: true, jump: null }
    ],
    tasks: [
      { id: 't-main', title: '只读复核', summary: '完成复核', state: 'completed', members: ['m-main-review'], dependsOn: [], at: now, completedAt: now + 4_000 },
      { id: 't-4b-fail', title: '首次派工熔断', summary: '3 轮终审熔断退出', state: 'failed', members: ['m-4b-1'], dependsOn: [], at: now + 5_000, completedAt: now + 20_000 },
      { id: 't-4b-rescue', priorTaskIds: ['t-4b-fail'], title: '救援完成交付', summary: 'PR 合入并删树', state: 'completed', members: ['m-4b-2'], dependsOn: [], at: now + 30_000, completedAt: now + 50_000 }
    ]
  }

  assert.deepEqual(
    resolveEffectiveTaskState(rescuedSnapshot.tasks[1], rescuedSnapshot.tasks, rescuedSnapshot.roster),
    { label: '前序失败', tone: 'neutral', kind: 'superseded' }
  )
  const rescuedSit = pickPrimarySituation(rescuedSnapshot, now + 60_000)
  assert.equal(rescuedSit.kind, 'retired')
  assert.equal(rescuedSit.tone, 'neutral')
  assert.equal(rescuedSit.title, '已结束')
  assert.deepEqual(headerStatus(rescuedSnapshot), { text: '已结束', tone: 'neutral' })

  const activeRescueSnapshot: Snapshot = {
    ...rescuedSnapshot,
    roster: [
      rescuedSnapshot.roster[0],
      { ...rescuedSnapshot.roster[1], retired: false },
      { ...rescuedSnapshot.roster[2], state: 'working', retired: false }
    ],
    tasks: [
      rescuedSnapshot.tasks[0],
      rescuedSnapshot.tasks[1],
      { id: 't-4b-rescue', priorTaskIds: ['t-4b-fail'], title: '救援进行中', summary: '', state: 'running', members: ['m-4b-2'], dependsOn: [], at: now + 30_000, completedAt: null }
    ]
  }
  assert.deepEqual(
    resolveEffectiveTaskState(activeRescueSnapshot.tasks[1], activeRescueSnapshot.tasks, activeRescueSnapshot.roster),
    { label: '前序失败', tone: 'neutral', kind: 'superseded' }
  )
  assert.equal(pickPrimarySituation(activeRescueSnapshot, now + 60_000).kind, 'active')
  assert.deepEqual(headerStatus(activeRescueSnapshot), { text: '进行中', tone: 'active' })

  const completedRescueActiveTree: Snapshot = {
    ...activeRescueSnapshot,
    roster: [
      activeRescueSnapshot.roster[0],
      activeRescueSnapshot.roster[1],
      { ...activeRescueSnapshot.roster[2], state: 'done', retired: false }
    ],
    tasks: [
      activeRescueSnapshot.tasks[0],
      activeRescueSnapshot.tasks[1],
      { id: 't-4b-rescue', priorTaskIds: ['t-4b-fail'], title: '救援完成交付', summary: '已修复', state: 'completed', members: ['m-4b-2'], dependsOn: [], at: now + 30_000, completedAt: now + 50_000 }
    ]
  }
  assert.deepEqual(
    resolveEffectiveTaskState(completedRescueActiveTree.tasks[1], completedRescueActiveTree.tasks, completedRescueActiveTree.roster),
    { label: '前序失败', tone: 'neutral', kind: 'superseded' }
  )
  assert.equal(pickPrimarySituation(completedRescueActiveTree, now + 60_000).kind, 'retired')
  assert.deepEqual(headerStatus(completedRescueActiveTree), { text: '已结束', tone: 'neutral' })

  const archivedOnlySnapshot: Snapshot = {
    ...rescuedSnapshot,
    roster: [rescuedSnapshot.roster[0], rescuedSnapshot.roster[1]],
    tasks: [rescuedSnapshot.tasks[0], rescuedSnapshot.tasks[1]]
  }
  assert.deepEqual(
    resolveEffectiveTaskState(archivedOnlySnapshot.tasks[1], archivedOnlySnapshot.tasks, archivedOnlySnapshot.roster),
    { label: '已归档·未完成', tone: 'neutral', kind: 'archived-failed' }
  )
  assert.equal(pickPrimarySituation(archivedOnlySnapshot, now + 60_000).kind, 'retired')
  assert.deepEqual(headerStatus(archivedOnlySnapshot), { text: '已结束', tone: 'neutral' })

  withStubDocument(() => {
    const inspector = new StubDomNode('aside')
    const ctx = makeStubCtx(rescuedSnapshot, { ui: initialUiState('board') })
    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    assert.match(inspector.textContent, /前序失败/)
    const settledBadge = redlineNodes(inspector).find((node) => node.textContent === '已收尾' && redlineHasClass(node, 'sb-badge'))
    assert.equal(settledBadge?.dataset.icon, 'check_solid')
    assert.doesNotMatch(inspector.textContent, /受阻/)

    const evInspector = new StubDomNode('aside')
    const evCtx = makeStubCtx({
      ...rescuedSnapshot,
      slices: [mkSlice({ key: 's-clean', label: 'issue-10', runScope: 'current', reportRef: null, unlockable: false })]
    }, {
      canOpenCanvas: true,
      unlock: { offer: () => null } as unknown as SwarmViewContext['unlock'],
      inspectorState: openedInspector('evidence'),
      inspectorSliceKey: 's-clean'
    })
    renderCanvasInspector(evCtx, evInspector as unknown as HTMLElement, null, null)
    assert.match(evInspector.textContent, /在全宽画布中核对 →/)
  })
})

test('situation strip never attributes an unowned failed task to another visible worktree and routes click to task list', () => {
  const now = Date.UTC(2026, 11, 14, 11, 0, 0)
  const apiSlice = mkSlice({ key: 's-api', label: 'api', stage: 1, runScope: 'current' })
  const webSlice = mkSlice({ key: 's-web', label: 'web', stage: 1, runScope: 'current' })
  const orphanBlockedSnapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now,
    runs: [{ id: 'r-live', label: '并发运行', at: now, retired: false }],
    selectedRun: 'r-live',
    slices: [apiSlice, webSlice],
    roster: [
      { key: 'm-api', slice: 's-api', label: 'api', role: 'implementer', engine: 'codex', model: null, state: 'working', since: now, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-api', title: '构建 API', summary: '', state: 'running', members: ['m-api'], dependsOn: [], at: now, completedAt: null },
      { id: 't-web', title: '编译 Web', summary: '类型报错', state: 'failed', members: [], dependsOn: [], at: now, completedAt: now }
    ]
  }

  withStubDocument(() => {
    const strip = new StubDomNode('div')
    const inspectedSlices: Array<string | null> = []
    let defaultOpened = 0
    const ctx = makeStubCtx(orphanBlockedSnapshot, {
      ui: initialUiState('board'),
      inspectSliceEvidence(sliceKey) { inspectedSlices.push(sliceKey) },
      openInspectorDefault() { defaultOpened += 1 }
    })

    renderSituationStrip(ctx, strip as unknown as HTMLElement)
    assert.match(strip.textContent, /受阻/)
    assert.match(strip.textContent, /并发运行/)
    assert.match(strip.textContent, /派工受阻：编译 Web/)
    assert.doesNotMatch(strip.textContent, /api/)
    const stripBtn = strip.childNodes.at(-1)!
    assert.equal(stripBtn.textContent, '查看派工')
    stripBtn.click()
    assert.equal(defaultOpened, 1)
    assert.deepEqual(inspectedSlices, [])

    const ownedBlockedSnapshot: Snapshot = {
      ...orphanBlockedSnapshot,
      roster: [
        ...orphanBlockedSnapshot.roster,
        { key: 'm-web', slice: 's-web', label: 'web', role: 'implementer', engine: 'antigravity', model: null, state: 'done', since: now, retired: false, jump: null }
      ],
      tasks: [
        orphanBlockedSnapshot.tasks[0],
        { ...orphanBlockedSnapshot.tasks[1], members: ['m-web'] }
      ]
    }
    ctx.snapshot = ownedBlockedSnapshot
    renderSituationStrip(ctx, strip as unknown as HTMLElement)
    assert.match(strip.textContent, /web/)
    assert.equal(stripBtn.textContent, '查看派工')
    stripBtn.click()
    assert.equal(defaultOpened, 2)
    const evidence = redlineNodes(strip).find((node) => node.dataset.action === 'strip-source-evidence')!
    assert.equal(evidence.hidden, false)
    evidence.click()
    assert.deepEqual(inspectedSlices, ['s-web'])
  })
})

test('read-only main coordinator eliminates false unknown labels and merges live main across selected runs', () => {
  const now = Date.UTC(2026, 11, 15, 9, 0, 0)
  const mainSlice = mkSlice({
    key: 's-main', label: 'main', main: true, head: 'ea9317a0', tier: null, stage: null,
    verify: 'unknown', crossReview: 'unknown', runScope: 'project'
  })
  const childSlice = mkSlice({
    key: 's-child', label: 'issue-12', main: false, head: '1234abcd', tier: 'L2', stage: 2,
    verify: 'unknown', crossReview: 'unknown', runScope: 'current'
  })

  assert.equal(isReadOnlyMainSlice(mainSlice), true)
  assert.equal(isReadOnlyMainSlice(childSlice), false)
  assert.equal(formatSliceStageSummary(mainSlice), '只读协调')
  assert.equal(sliceStatus(mainSlice).label, '只读协调')
  assert.match(nextStepSuggestion(mainSlice), /只读协调/)
  assert.doesNotMatch(nextStepSuggestion(mainSlice), /提交后依次完成本地验证/)
  assert.equal(preferNonMainSlice([mainSlice, childSlice])?.key, 's-child')

  assert.equal(formatEngineModel({ role: 'main', engine: null, model: null }), '主控会话未附着')
  assert.deepEqual(
    memberStatusBadge({ key: 'synthetic:coordinator', role: 'main', engine: null, model: null, state: 'unknown', retired: false, jump: null }),
    { label: '主控会话未附着', tone: 'unknown' }
  )
  assert.equal(
    isUnattachedMainMember({ key: 'synthetic:coordinator', role: 'main', engine: null, model: null, state: 'unknown', retired: false, jump: null }),
    true
  )

  const snapWithLiveMain: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now,
    runs: [{ id: 'r-1', label: 'Issue 12', at: now, retired: false }],
    selectedRun: 'r-1',
    slices: [mainSlice, childSlice],
    members: [
      { key: 'live-main', slice: 's-main', role: 'main', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: now, jump: 'terminal' }
    ],
    roster: [
      { key: 'm-child', slice: 's-child', label: 'issue-12', role: 'implementer', engine: 'codex', model: 'gpt-6.3-astra', state: 'working', since: now, retired: false, jump: 'terminal' }
    ],
    board: [
      { ...postFields, id: 'p-1', sequence: 1, at: now, type: 'dispatch', subject: 'Start', body: 'Go', from: '@main', to: '@implementer', member: null, recipient: 'm-child', taskId: null, dispatchId: null, outcome: null }
    ]
  }

  const merged = normalizedRoster(snapWithLiveMain)
  const mainMember = merged.find((m) => m.role === 'main')
  assert.ok(mainMember)
  assert.equal(mainMember.key, 'live-main')
  assert.equal(mainMember.engine, 'antigravity')
  assert.equal(mainMember.state, 'working')
  assert.equal(mainMember.jump, 'terminal')
  assert.equal(merged.some((m) => m.key === 'synthetic:coordinator'), false)

  withStubDocument(() => {
    const host = new StubDomNode('div')
    const ctx = makeStubCtx(snapWithLiveMain)
    renderMemberLists(ctx, host as unknown as HTMLElement, merged, snapWithLiveMain.board)
    const treeNode = host.childNodes[0]!
    const mainRootNode = treeNode.childNodes[0]!
    assert.match(mainRootNode.textContent, /main 主控/)
    assert.match(mainRootNode.textContent, /只读协调/)
    assert.match(mainRootNode.textContent, /antigravity/)
    assert.doesNotMatch(mainRootNode.textContent, /验证 未知|终审 未知|阶段未知|引擎未知/)
    assert.equal(treeNode.childNodes[1]?.className, 'tree-children')

    const unattachedSnap: Snapshot = { ...snapWithLiveMain, members: [] }
    const unattachedRoster = normalizedRoster(unattachedSnap)
    const unattachedHost = new StubDomNode('div')
    renderMemberLists(makeStubCtx(unattachedSnap), unattachedHost as unknown as HTMLElement, unattachedRoster, unattachedSnap.board)
    const unattachedMainRoot = unattachedHost.childNodes[0]!.childNodes[0]!
    assert.match(unattachedMainRoot.textContent, /主控会话未附着/)
    assert.doesNotMatch(unattachedMainRoot.textContent, /阶段未知|引擎未知|验证 未知/)
  })
})

test('Progress Ledger groups pending/passed/archived work, requires verified proof and folds adjacent commits', () => {
  const now = Date.UTC(2026, 11, 15, 9, 30, 0)
  const mainSlice = mkSlice({
    key: 's-main', label: 'main', main: true, head: 'ea9317a0', tier: null, stage: null,
    verify: 'unknown', crossReview: 'unknown', runScope: 'project'
  })
  const blockedSlice = mkSlice({
    key: 's-blocked', label: 'issue-12-fail', head: 'aaaa1111', tier: 'L3', stage: 3,
    verify: 'pass', crossReview: 'fail', failures: 3, circuitOpen: true, unlockable: true, runScope: 'current',
    verifySummary: { name: 'verify.sh', exitCode: 0, durationMs: 42, head: 'aaaa1111' },
    blockingFindings: ['缺少工作树归属边界校验。'],
    reportRef: { reviewId: 'rev-1', head: 'aaaa1111'.repeat(5) }
  })
  const verifiedPassSlice = mkSlice({
    key: 's-pass', label: 'issue-12-pass', head: 'bbbb2222', tier: 'L2', stage: 5,
    verify: 'pass', crossReview: 'pass', failures: 0, runScope: 'current'
  })
  const reportedOnlySlice = mkSlice({
    key: 's-reported', label: 'issue-12-reported', head: 'cccc3333', tier: 'L2', stage: 2,
    verify: 'unknown', crossReview: 'unknown', failures: 0, runScope: 'current'
  })
  const archivedSlice = mkSlice({
    key: 's-arch', label: 'issue-12-old', head: 'dddd4444', tier: 'L1', stage: null,
    verify: 'unknown', crossReview: 'unknown', failures: 0, runScope: 'current'
  })

  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now,
    runs: [{ id: 'r-1', label: 'Progress Run', at: now - 60_000, retired: false }],
    selectedRun: 'r-1',
    slices: [mainSlice, blockedSlice, verifiedPassSlice, reportedOnlySlice, archivedSlice],
    alerts: [{ slice: 's-blocked', kind: 'circuit' }],
    roster: [
      { key: 'm-fail', slice: 's-blocked', label: 'issue-12-fail', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: now - 50_000, retired: false, jump: 'terminal' },
      { key: 'm-rep', slice: 's-reported', label: 'issue-12-reported', role: 'implementer', engine: 'codex', model: 'gpt-6.3-astra', state: 'done', since: now - 40_000, retired: false, jump: null },
      { key: 'm-old', slice: 's-arch', label: 'issue-12-old', role: 'implementer', engine: 'codex', model: null, state: 'done', since: now - 90_000, retired: true, jump: null }
    ],
    tasks: [
      { id: 't-rep', title: 'Reported task', summary: 'Reported summary', state: 'done', members: ['m-rep'], dependsOn: [], at: now - 40_000, completedAt: now - 10_000 }
    ],
    board: [
      { ...postFields, id: 'p-rev', kind: 'review', round: 3, sliceKey: 's-blocked', head: 'aaaa1111', at: now - 2_000, type: 'REJECTED', subject: '审查未通过', body: 'FAIL', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' }
    ],
    timeline: [
      { slice: 's-blocked', at: now - 30_000, kind: 'commit', head: '11110001', round: null },
      { slice: 's-blocked', at: now - 25_000, kind: 'commit', head: '11110002', round: null },
      { slice: 's-blocked', at: now - 20_000, kind: 'commit', head: 'aaaa1111', round: null },
      { slice: 's-blocked', at: now - 15_000, kind: 'verify-pass', head: 'aaaa1111', round: null }
    ],
    decisions: [
      { slice: 's-blocked', at: now - 35_000, phase: 'architecture', decision: '保留确认式解锁', why: '防误触', result: '通过' }
    ]
  }

  const ledger = buildProgressLedger(snapshot)
  assert.deepEqual(ledger.pending.map((i) => i.slice?.key), ['s-blocked'])
  assert.deepEqual(ledger.passed.map((i) => i.slice.key), ['s-pass', 's-reported'])
  assert.deepEqual(ledger.archived.map((i) => i.slice.key), ['s-arch'])

  const passItem = ledger.passed.find((i) => i.slice.key === 's-pass')!
  assert.equal(passItem.verifiedPass, true)
  assert.equal(passItem.tone, 'pass')
  const repItem = ledger.passed.find((i) => i.slice.key === 's-reported')!
  assert.equal(repItem.verifiedPass, false)
  assert.equal(repItem.reportedOnly, true)
  assert.equal(repItem.tone, 'neutral')

  const chain = buildCausalChain(snapshot, blockedSlice, normalizedRoster(snapshot))
  const foldedCommit = chain.find((c) => c.kind === 'commit')
  assert.ok(foldedCommit && foldedCommit.commitCount === 3, 'adjacent raw commits must be folded into one node')
  assert.match(foldedCommit.title, /3 次提交/)
  const failReview = chain.find((c) => c.kind === 'review')
  assert.ok(failReview?.blockingExcerpt?.includes('缺少工作树归属边界校验'))

  withStubDocument(() => {
    const ctx = makeStubCtx(snapshot)
    ctx.expandedProgressChains.add('s-blocked')
    renderProgress(ctx)
    const text = ctx.contentEl.textContent ?? ''
    assert.match(text, /待处理/)
    assert.match(text, /已通过 \/ 执行者已回报/)
    assert.match(text, /已归档 \/ 历史/)
    assert.match(text, /issue-12-pass.*已验审.*bbbb2222/)
    const row = redlineNodes(ctx.contentEl).find((node) => node.dataset.sliceKey === 's-pass' &&
      redlineHasClass(node, 'delivery-queue-row'))!
    const badges = redlineNodes(row).filter((node) => redlineHasClass(node, 'sb-badge'))
    assert.equal(badges.length, 1)
    assert.equal(badges[0]?.dataset.icon, 'review_passed')
    assert.match(text, /Reported task执行者已回报（待确认交付）issue-12-reported|issue-12-reported.*执行者已回报（待确认交付）/)
    assert.match(text, /BLOCKING · 缺少工作树归属边界校验/)
    assert.match(text, /3 次提交（已折叠）/)
    assert.match(text, /打开报告/)
    assert.doesNotMatch(text, /issue-12-old/, 'archived tier must stay collapsed by default')
  })
})

test('read-only main never steals focus, historical fail rounds omit bogus excerpts, verify chip requires dual-pass for green, and archived slices avoid fake reported label', () => {
  const now = Date.UTC(2026, 11, 15, 9, 45, 0)
  const mainSlice = mkSlice({
    key: 's-main', label: 'main', main: true, head: 'ea9317a0', tier: null, stage: null,
    verify: 'unknown', crossReview: 'unknown', runScope: 'project'
  })
  const childSlice = mkSlice({
    key: 's-child', label: 'issue-12-child', main: false, head: '2222bbbb', tier: 'L2', stage: 2,
    verify: 'pass', crossReview: 'fail', failures: 2, runScope: 'current',
    lastRound: { round: 2, head: '2222bbbb', status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL', at: now - 1000 },
    verifySummary: { name: 'verify.sh', exitCode: 0, durationMs: 30, head: '2222bbbb' },
    blockingFindings: ['真实阻塞：缺少边界断言']
  })
  const emptyArchivedSlice = mkSlice({
    key: 's-empty-arch', label: 'issue-old-empty', main: false, head: '3333cccc', tier: null, stage: null,
    verify: 'unknown', crossReview: 'unknown', failures: 0, runScope: 'current'
  })

  const activeMainSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now,
    runs: [{ id: 'r-1', label: 'Active Main Run', at: now - 30_000, retired: false }],
    selectedRun: 'r-1',
    slices: [
      mainSlice,
      { ...childSlice, verify: 'unknown', crossReview: 'unknown', failures: 0, lastRound: null, blockingFindings: [] }
    ],
    members: [
      { key: 'live-main', slice: 's-main', role: 'main', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: now - 10_000, jump: 'terminal' }
    ],
    roster: [
      { key: 'm-child', slice: 's-child', label: 'issue-12-child', role: 'implementer', engine: 'codex', model: 'gpt-6', state: 'done', since: now - 20_000, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-1', title: 'Child work', summary: 'Done', state: 'done', members: ['m-child'], dependsOn: [], at: now - 20_000, completedAt: now - 5_000 }
    ]
  }

  for (const snap of [activeMainSnap, { ...activeMainSnap, selectedRun: null }]) {
    const sit = pickPrimarySituation(snap, now)
    assert.equal(sit.slice?.key, 's-child', 'child worktree must take focus over working read-only main')
    assert.doesNotMatch(sit.body, /main 当前处于活跃阶段/)
    withStubDocument(() => {
      const insp = new StubDomNode('aside')
      renderCanvasInspector(makeStubCtx(snap, { inspectorState: openedInspector('default') }), insp as unknown as HTMLElement, null, null)
      assert.match(insp.textContent, /issue-12-child/)
      if (snap.selectedRun === null) {
        const manualInsp = new StubDomNode('aside')
        renderCanvasInspector(makeStubCtx(snap, { inspectorState: openedInspector('default'), inspectorSliceKey: 's-main' }), manualInsp as unknown as HTMLElement, null, null)
        assert.match(manualInsp.textContent, /只读协调/)
      }
    })
  }

  const reviewSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now,
    slices: [mainSlice, childSlice, emptyArchivedSlice],
    board: [
      { ...postFields, id: 'p-r1', kind: 'review', round: 1, sliceKey: 's-child', head: '1111aaaa', at: now - 20_000, type: 'REJECTED', subject: '审查未通过', body: 'codex · gpt-6', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
      { ...postFields, id: 'p-r2', kind: 'review', round: 2, sliceKey: 's-child', head: '2222bbbb', at: now - 1_000, type: 'REJECTED', subject: '审查未通过', body: 'codex · gpt-6', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
      { ...postFields, id: 'p-inbox', kind: 'inbox', sequence: 1, sliceKey: 's-child', head: null, at: now - 10_000, type: 'worker_done', subject: 'Done', body: 'Finished', from: '@implementer', to: '@main', member: 'm-child', recipient: null, taskId: null, dispatchId: null, outcome: 'succeeded' }
    ],
    roster: [
      { key: 'm-child', slice: 's-child', label: 'issue-12-child', role: 'implementer', engine: 'codex', model: 'gpt-6', state: 'working', since: now - 30_000, retired: false, jump: null }
    ],
    timeline: [
      { slice: 's-child', at: now - 15_000, kind: 'verify-pass', head: '2222bbbb', round: null },
      { slice: 's-child', at: now - 25_000, kind: 'review-fail', head: '00009999', round: 0 }
    ]
  }

  const chain = buildCausalChain(reviewSnap, childSlice, normalizedRoster(reviewSnap))
  const r2Node = chain.find((c) => c.id === 'post:p-r2')
  const r1Node = chain.find((c) => c.id === 'post:p-r1')
  const r0Node = chain.find((c) => c.kind === 'review' && c.head === '00009999')
  const verifyNode = chain.find((c) => c.kind === 'verify')
  assert.equal(r2Node?.blockingExcerpt, '真实阻塞：缺少边界断言')
  assert.equal(r1Node?.blockingExcerpt, null, 'R1 review post must not treat engine/model body as BLOCKING excerpt')
  assert.equal(r0Node?.blockingExcerpt, null, 'historical timeline review-fail must not reuse latest blockingFindings')
  assert.equal(verifyNode?.tone, 'neutral', 'verify-pass causal dot must not be green while cross-review failed')

  withStubDocument(() => {
    const ctx = makeStubCtx(reviewSnap, {
      archivedProgressExpanded: true,
      boardQuery: 'stale-query',
      boardKindFilter: 'verify'
    })
    ctx.expandedProgressChains.add('s-child')
    renderProgress(ctx)
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const allNodes = walk(ctx.contentEl as unknown as StubDomNode)
    const greenProofChips = allNodes.filter((n) => n.className.includes('proof-chip') && n.className.includes('is-pass'))
    assert.equal(greenProofChips.length, 0, 'verify chip must not be green while cross-review failed')

    const archivedRow = allNodes.find((n) => n.dataset.sliceKey === 's-empty-arch' && n.className.includes('progress-row-passed'))
    assert.ok(archivedRow, 'expanded archived slice row must exist')
    assert.match(archivedRow.textContent, /已归档/)
    assert.doesNotMatch(archivedRow.textContent, /执行者已回报|已回报/)

    const jumpBoardBtn = allNodes.find((n) => n.tagName.toLowerCase() === 'button' && n.textContent === '转到交接记录')
    assert.ok(jumpBoardBtn, 'jump to board button must exist')
    jumpBoardBtn.click()
    assert.equal(ctx.boardQuery, '')
    assert.equal(ctx.boardKindFilter, 'all')
  })
})

test('shared attachment and dual-pass truth: offline coordinator shows unattached everywhere and board review posts invalidate stale HEAD green', () => {
  const now = Date.UTC(2026, 11, 15, 10, 0, 0)
  const mainSlice = mkSlice({
    key: 's-main', label: 'main', main: true, head: 'ea9317a0', tier: null, stage: null,
    verify: 'unknown', crossReview: 'unknown', runScope: 'project'
  })

  const offlineMainSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now,
    runs: [{ id: 'r-1', label: 'Offline Main Run', at: now - 10_000, retired: false }],
    selectedRun: 'r-1',
    slices: [mainSlice],
    members: [],
    roster: [
      { key: 'old-main-codex', slice: 's-main', label: 'main', role: 'main', engine: 'codex', model: 'gpt-6', state: 'done', since: now - 10_000, retired: false, jump: 'workspace' }
    ]
  }
  assert.deepEqual(attachedMainMembers(offlineMainSnap), [])
  const offlineRoster = normalizedRoster(offlineMainSnap)
  assert.equal(offlineRoster.find((m) => m.key === 'old-main-codex')?.retired, true)

  withStubDocument(() => {
    const progressCtx = makeStubCtx(offlineMainSnap)
    renderProgress(progressCtx)
    assert.match(progressCtx.contentEl.textContent ?? '', /主控会话未附着/)
    assert.doesNotMatch(progressCtx.contentEl.textContent ?? '', /主管 · codex/)

    const membersHost = new StubDomNode('div')
    renderMemberLists(makeStubCtx(offlineMainSnap), membersHost as unknown as HTMLElement, offlineRoster, [])
    const mainRootText = membersHost.childNodes[0]!.childNodes[0]!.textContent
    assert.match(mainRootText, /主控会话未附着/)
    assert.doesNotMatch(mainRootText, /codex/)
  })

  const dualPassSlice = mkSlice({
    key: 's-1', label: 'issue-12', head: '00000001', tier: 'L2', stage: 3,
    verify: 'pass', crossReview: 'pass', receiptHead: '00000001', verifyHead: '00000001', runScope: 'current'
  })
  const staleSlice = mkSlice({
    key: 's-1', label: 'issue-12', head: 'abcdef01', tier: 'L2', stage: 3,
    verify: 'stale', crossReview: 'stale', receiptHead: '00000001', verifyHead: '00000001', runScope: 'current'
  })
  const reviewPost: BoardPost = {
    ...postFields, id: 'p-pass', kind: 'review', round: 1, sliceKey: 's-1', head: '00000001',
    at: now - 5_000, type: 'VERIFIED', subject: '独立审查通过', body: 'codex · gpt-6',
    from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'PASS'
  }
  const passSnap: Snapshot = {
    ...emptySnapshot(), availability: 'ready', at: now, slices: [dualPassSlice], board: [reviewPost]
  }
  const staleSnap: Snapshot = {
    ...emptySnapshot(), availability: 'ready', at: now + 5_000, slices: [staleSlice], board: [reviewPost]
  }

  assert.equal(isSliceVerifiedPass(dualPassSlice), true)
  assert.equal(verifyBadgeTone(dualPassSlice), 'pass')
  assert.equal(reviewBadgeTone(dualPassSlice), 'pass')
  assert.equal(describeBoardReviewPost(passSnap, reviewPost)?.tone, 'pass')

  assert.equal(isSliceVerifiedPass(staleSlice), false)
  assert.equal(describeBoardReviewPost(staleSnap, reviewPost)?.tone, 'warn')
  assert.equal(describeBoardReviewPost(staleSnap, reviewPost)?.label, '历史 · 审查通过')

  const singlePassSlice = mkSlice({
    key: 's-2', label: 'issue-single', head: 'abcdef01', verify: 'pass', crossReview: 'fail', failures: 1
  })
  assert.equal(verifyBadgeTone(singlePassSlice), 'neutral')
  assert.equal(reviewBadgeTone(singlePassSlice), 'danger')

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(passSnap, { boardHandoffMode: 'all' })
    renderBoard(ctx)
    let nodes = walk(ctx.contentEl as unknown as StubDomNode)
    assert.ok(nodes.some((n) => n.className.includes('post-status-glyph') && n.className.includes('is-pass')))

    ctx.snapshot = staleSnap
    renderBoard(ctx)
    nodes = walk(ctx.contentEl as unknown as StubDomNode)
    assert.equal(
      nodes.some((n) => n.className.includes('is-pass')),
      false,
      'stale HEAD review post on board must invalidate cached green glyph and pill'
    )
    assert.ok(nodes.some((n) => n.className.includes('post-status-glyph') && n.className.includes('is-warn')))
    assert.match(ctx.contentEl.textContent ?? '', /历史 · 审查通过/)
  })
})

test('searching main coordinator keywords preserves online antigravity attachment truth and root jump entry without false unattached fallback', async () => {
  const now = Date.UTC(2026, 11, 15, 10, 15, 0)
  const mainSlice = mkSlice({
    key: 'slice-main', label: 'main', main: true, head: 'ea9317a0', tier: null, stage: null,
    verify: 'unknown', crossReview: 'unknown', runScope: 'project'
  })
  const childSlice = mkSlice({
    key: 'slice-a', label: 'issue-1a', main: false, head: '90a43bc1', tier: 'L3', stage: 5,
    verify: 'pass', crossReview: 'pass', runScope: 'current'
  })
  const onlineSnap: Snapshot = {
    ...emptySnapshot(),
    revision: 7,
    availability: 'ready',
    at: now,
    runs: [{ id: 'active', label: 'Active Run', at: now, retired: false }],
    selectedRun: 'active',
    slices: [mainSlice, childSlice],
    members: [
      { key: 'm-main', slice: 'slice-main', role: 'main', engine: 'antigravity', model: 'gemini-4-neon', state: 'waiting', since: now, jump: 'terminal' }
    ],
    roster: [
      { key: 'm-child', slice: 'slice-a', label: 'issue-1a', role: 'implementer', engine: 'codex', model: 'gpt-6.3-astra', state: 'working', since: now, retired: false, jump: 'terminal' }
    ]
  }

  const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
  const focusedCalls: Array<{ revision: number; key: string }> = []
  const orcaDesc = Object.getOwnPropertyDescriptor(globalThis, 'orca')
  Object.defineProperty(globalThis, 'orca', {
    configurable: true,
    writable: true,
    value: {
      plugin: {
        async request(name: string, payload: { revision: number; key: string }) {
          if (name === 'swarm.focus') {
            focusedCalls.push(payload)
            return { result: 'terminal' }
          }
          throw new Error(`Unexpected request ${name}`)
        }
      }
    }
  })

  try {
    await withStubDocumentAsync(async () => {
      const ctx = makeStubCtx(onlineSnap, { ui: initialUiState('progress') })
      renderMembers(ctx)

      for (const query of ['主控', '只读协调', 'ea9317a0']) {
        ctx.memberQuery = query
        renderMembers(ctx)
        const nodes = walk(ctx.contentEl as unknown as StubDomNode)
        const mainRoot = nodes.find((n) => n.dataset.treeRole === 'main-root')
        assert.ok(mainRoot, `main root card must remain visible when searching "${query}"`)
        assert.match(mainRoot.textContent, /主管 · antigravity/, `query "${query}" must keep antigravity role/engine chip`)
        assert.match(mainRoot.textContent, /等待中/, `query "${query}" must keep waiting status`)
        assert.doesNotMatch(mainRoot.textContent, /主控会话未附着/, `query "${query}" must NEVER render false unattached fallback`)

        const rootNodes = walk(mainRoot)
        const filteredRows = rootNodes.filter((n) => n.className.includes('member-row'))
        assert.equal(filteredRows.length, 0, `member rows must be hidden when member fields do not match "${query}"`)

        const jumpBtns = rootNodes.filter((n) => n.tagName === 'button' && n.textContent === '定位终端')
        assert.equal(jumpBtns.length, 1, `query "${query}" must preserve a single live 定位终端 button on root card`)
        jumpBtns[0]!.click()
        await Promise.resolve()
      }

      assert.deepEqual(focusedCalls, [
        { revision: 7, key: 'm-main' },
        { revision: 7, key: 'm-main' },
        { revision: 7, key: 'm-main' }
      ])

      ctx.memberQuery = ''
      renderMembers(ctx)
      const clearedNodes = walk(ctx.contentEl as unknown as StubDomNode)
      const clearedRoot = clearedNodes.find((n) => n.dataset.treeRole === 'main-root')!
      const clearedRootNodes = walk(clearedRoot)
      const mainRows = clearedRootNodes.filter((n) => n.dataset.memberKey === 'm-main')
      assert.equal(mainRows.length, 1, 'clearing search must restore the full coordinator member row')
      const jumpBtnsAfterClear = clearedRootNodes.filter((n) => n.tagName === 'button' && n.textContent === '定位终端')
      assert.equal(jumpBtnsAfterClear.length, 1, 'restored row must not duplicate root jump button')
      assert.doesNotMatch(clearedRoot.textContent, /主控会话未附着/)

      const unattachedSnap: Snapshot = { ...onlineSnap, members: [] }
      for (const query of ['', '主控']) {
        const unattachedCtx = makeStubCtx(unattachedSnap, { ui: initialUiState('progress'), memberQuery: query })
        renderMembers(unattachedCtx)
        const unattachedRoot = walk(unattachedCtx.contentEl as unknown as StubDomNode)
          .find((n) => n.dataset.treeRole === 'main-root')
        assert.ok(unattachedRoot)
        assert.match(unattachedRoot.textContent, /主控会话未附着/)
        const unattachedJump = walk(unattachedRoot).filter((n) => n.tagName === 'button' && n.textContent === '定位终端')
        assert.equal(unattachedJump.length, 0)
      }
    })
  } finally {
    if (orcaDesc) Object.defineProperty(globalThis, 'orca', orcaDesc)
    else Reflect.deleteProperty(globalThis, 'orca')
  }
})

test('incremental Board update re-renders .role-chip in place when a member engine changes without remounting', () => {
  const now = Date.UTC(2026, 11, 15, 10, 20, 0)
  const post: BoardPost = {
    ...postFields,
    id: 'p-engine-switch',
    sequence: 4,
    at: now,
    type: 'worker_done',
    subject: '交付完成',
    body: '已完成第一阶段验证。',
    from: '@implementer',
    to: '@main',
    member: 'm-impl',
    recipient: null,
    taskId: null,
    dispatchId: null,
    outcome: 'succeeded'
  }
  const snapAntigravity: Snapshot = {
    ...emptySnapshot(),
    revision: 1,
    availability: 'ready',
    at: now,
    roster: [
      { key: 'm-impl', slice: 's-1', label: 'issue-12', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: now, retired: false, jump: 'terminal' }
    ],
    board: [post]
  }
  const snapCodex: Snapshot = {
    ...snapAntigravity,
    revision: 2,
    roster: [
      { ...snapAntigravity.roster[0]!, engine: 'codex', model: 'gpt-6.3-astra' }
    ]
  }

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(snapAntigravity, { boardHandoffMode: 'all' })
    renderBoard(ctx)

    const mountBefore = ctx.boardMount
    assert.ok(mountBefore)
    const articleBefore = walk(ctx.contentEl as unknown as StubDomNode)
      .find((n) => n.dataset.postId === 'p-engine-switch')
    assert.ok(articleBefore)
    const chipBefore = walk(articleBefore).find((n) => n.className.includes('role-chip'))
    assert.equal(chipBefore?.textContent, '执行 · antigravity')

    ctx.snapshot = snapCodex
    renderBoard(ctx)

    assert.equal(ctx.boardMount, mountBefore, 'Board mount must be preserved across incremental snapshot update')
    const articleAfter = walk(ctx.contentEl as unknown as StubDomNode)
      .find((n) => n.dataset.postId === 'p-engine-switch')
    assert.equal(articleAfter, articleBefore, 'Cached post <article> element must be updated in place without remounting')
    const chipAfter = walk(articleAfter!).find((n) => n.className.includes('role-chip'))
    assert.equal(chipAfter?.textContent, '执行 · codex')
    assert.doesNotMatch(articleAfter!.textContent, /antigravity/)
  })
})

test('opening post detail from Progress skips swarm.post.detail and fallback notice for non-truncated posts while fetching truncated posts', async () => {
  const now = Date.UTC(2026, 11, 15, 10, 25, 0)
  const slice = mkSlice({
    key: 's-12', label: 'issue-12', head: 'e2df34bd', tier: 'L2', stage: 2,
    verify: 'unknown', crossReview: 'unknown', runScope: 'current'
  })
  const fullBody = '完整脱敏交接正文：主控附着真相已与搜索过滤解耦，非长文消息无需请求远端详情接口即可直接在模态框内展示全部内容，避免多余提示。'
  const nonTruncatedPost: BoardPost = {
    ...postFields,
    id: 'p-full',
    kind: 'inbox',
    truncated: false,
    sequence: 11,
    sliceKey: 's-12',
    at: now - 5_000,
    type: 'worker_done',
    subject: '完整交接',
    body: fullBody,
    from: '@implementer',
    to: '@main',
    member: 'm-12',
    recipient: null,
    taskId: null,
    dispatchId: null,
    outcome: 'succeeded'
  }
  const truncatedPost: BoardPost = {
    ...postFields,
    id: 'p-trunc',
    kind: 'inbox',
    truncated: true,
    sequence: 12,
    sliceKey: 's-12',
    at: now - 1_000,
    type: 'worker_done',
    subject: '截断交接',
    body: '已截断的缓存片段…',
    from: '@implementer',
    to: '@main',
    member: 'm-12',
    recipient: null,
    taskId: null,
    dispatchId: null,
    outcome: 'succeeded'
  }
  const snapshot: Snapshot = {
    ...emptySnapshot(),
    revision: 9,
    availability: 'ready',
    at: now,
    runs: [{ id: 'r-12', label: 'Issue 12', at: now - 20_000, retired: false }],
    selectedRun: 'r-12',
    slices: [slice],
    roster: [
      { key: 'm-12', slice: 's-12', label: 'issue-12', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: now - 20_000, retired: false, jump: 'terminal' }
    ],
    board: [nonTruncatedPost, truncatedPost]
  }

  await withStubDocumentAsync(async (body) => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const detailCalls: Array<{ revision: number; postId: string }> = []
    let detailResponse: PostDetail = { available: true, body: '远端拉取的完整八千字节正文', truncated: false }

    let ctx!: SwarmViewContext
    const opener = createPostDetailOpener({
      getRevision: () => ctx.snapshot.revision,
      requestDetail: async (revision, postId) => {
        detailCalls.push({ revision, postId })
        return detailResponse
      }
    })
    ctx = makeStubCtx(snapshot, {
      expandedActiveSlices: new Set(['s-12']),
      expandedProgressChains: new Set(['s-12']),
      openPostDetail: opener.openPostDetail
    })

    renderProgress(ctx)
    const detailBtns = walk(ctx.contentEl as unknown as StubDomNode)
      .filter((n) => n.tagName === 'button' && n.textContent === '查看完整交接')
    assert.equal(detailBtns.length, 2, 'expected detail buttons for both truncated and non-truncated inbox posts in causal chain')

    detailBtns[1]!.click()
    await Promise.resolve()

    assert.equal(detailCalls.length, 0, 'non-truncated post must NOT request swarm.post.detail')
    const dialog = body.childNodes.find((n) => n.className.includes('post-detail-dialog'))
    assert.ok(dialog && dialog.open, 'post detail dialog must open for non-truncated post')
    assert.match(dialog.textContent, /交接消息 #11/)
    assert.ok(dialog.textContent.includes(fullBody), 'dialog must display complete redacted body directly')
    assert.equal(walk(dialog).filter((n) => n.className.includes('evidence-note')).length, 0)
    assert.doesNotMatch(dialog.textContent, /仅载入已缓存片段|消息超过 8 KB/, 'non-truncated post must never show cached-excerpt fallback notice')

    detailBtns[0]!.click()
    await Promise.resolve()
    await Promise.resolve()

    assert.deepEqual(detailCalls, [{ revision: 9, postId: 'p-trunc' }], 'truncated post must fetch via swarm.post.detail')
    assert.match(dialog.textContent, /交接消息 #12/)
    assert.match(dialog.textContent, /远端拉取的完整八千字节正文/)
    assert.doesNotMatch(dialog.textContent, /仅载入已缓存片段/)

    detailResponse = { available: false, body: null, truncated: false }
    await opener.openPostDetail(truncatedPost)
    assert.equal(detailCalls.length, 2)
    assert.match(dialog.textContent, /仅载入已缓存片段/)
    assert.match(dialog.textContent, /已截断的缓存片段…/)
  })
})

test('Liquid Glass primitives support roving toolbar navigation, reveal items, StubDomNode-safe sliding lens, and search clear control', () => {
  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const clicks: string[] = []
    const group = createGlassButtonGroup({
      ariaLabel: '工具栏测试',
      className: 'custom-toolbar',
      items: [
        { label: '刷新', iconPath: 'M3 8 H13', reveal: true, onClick: () => clicks.push('refresh') },
        { label: '禁用项', disabled: true, onClick: () => clicks.push('disabled') },
        { label: '展开全宽', iconPath: 'M2 2 L14 14', reveal: true, onClick: () => clicks.push('expand') }
      ]
    }) as unknown as StubDomNode

    assert.equal(group.attributes.role, 'toolbar')
    assert.equal(group.attributes['aria-label'], '工具栏测试')
    assert.equal(group.attributes.focusgroup, 'toolbar wrap')
    assert.ok(group.className.includes('glass-btn-group') && group.className.includes('custom-toolbar'))

    const seps = group.childNodes.filter((n) => n.className.includes('glass-group-sep'))
    assert.equal(seps.length, 2)
    assert.equal(seps[0]!.attributes.role, 'separator')
    assert.equal(seps[0]!.attributes['aria-orientation'], 'vertical')

    const btns = group.childNodes.filter((n) => n.tagName === 'button')
    assert.equal(btns.length, 3)
    assert.ok(btns[0]!.className.includes('glass-group-item') && btns[0]!.className.includes('has-reveal'))
    const revealNodes = walk(btns[0]!)
    assert.ok(revealNodes.some((n) => n.tagName === 'svg' && n.attributes['aria-hidden'] === 'true'))
    assert.ok(revealNodes.some((n) => n.className.includes('glass-reveal-label') && n.textContent === '刷新'))
    assert.equal(btns[0]!.textContent, '刷新')
    assert.equal(btns[2]!.textContent, '展开全宽')

    assert.equal(btns[0]!.tabIndex, 0)
    assert.equal(btns[1]!.tabIndex, -1)
    assert.equal(btns[2]!.tabIndex, -1)

    let prevented = 0
    group.dispatch('keydown', { key: 'ArrowRight', target: btns[0], preventDefault: () => { prevented += 1 } })
    assert.equal(prevented, 1)
    assert.equal(btns[0]!.tabIndex, -1)
    assert.equal(btns[2]!.tabIndex, 0, 'ArrowRight must skip disabled item')
    assert.equal(btns[2]!.focused, true)

    group.dispatch('keydown', { key: 'ArrowRight', target: btns[2], preventDefault: () => { prevented += 1 } })
    assert.equal(btns[0]!.tabIndex, 0, 'ArrowRight must wrap back to first enabled item')

    group.dispatch('keydown', { key: 'End', target: btns[0], preventDefault: () => { prevented += 1 } })
    assert.equal(btns[2]!.tabIndex, 0)

    group.dispatch('keydown', { key: 'Home', target: btns[2], preventDefault: () => { prevented += 1 } })
    assert.equal(btns[0]!.tabIndex, 0)

    group.dispatch('keydown', { key: 'Tab', target: btns[0], preventDefault: () => { prevented += 1 } })
    assert.equal(prevented, 4, 'Tab must not be intercepted')

    const nested = createGlassButtonGroup({
      ariaLabel: '子分组',
      nested: true,
      separators: false,
      items: [{ label: '查看交接' }]
    }) as unknown as StubDomNode
    assert.equal(nested.attributes.role, 'group')
    assert.equal(nested.attributes.focusgroup, undefined)

    const stubTrack = new StubDomNode('nav')
    const stubTab = new StubDomNode('button', '交付进展')
    stubTrack.append(stubTab)
    const stubHandle = attachSlidingGlassLens(stubTrack as unknown as HTMLElement, '[role="tab"]')
    assert.equal(stubTrack.firstChild?.className, 'glass-sliding-lens')
    assert.equal(stubTrack.firstChild?.attributes['aria-hidden'], 'true')
    assert.doesNotThrow(() => stubHandle.sync())
    assert.doesNotThrow(() => stubHandle.disconnect())

    const styles = new Map<string, string>()
    const measuredTabs = [
      {
        selected: true,
        left: 104,
        width: 82,
        getAttribute(name: string) { return name === 'aria-selected' ? String(this.selected) : null },
        getBoundingClientRect() { return { left: this.left, width: this.width } },
        offsetLeft: 4,
        offsetWidth: 82
      },
      {
        selected: false,
        left: 190,
        width: 96,
        getAttribute(name: string) { return name === 'aria-selected' ? String(this.selected) : null },
        getBoundingClientRect() { return { left: this.left, width: this.width } },
        offsetLeft: 90,
        offsetWidth: 96
      }
    ]
    const measuredTrack = new StubDomNode('nav') as StubDomNode & {
      style: { setProperty: (k: string, v: string) => void }
      clientLeft: number
      scrollLeft: number
      getBoundingClientRect: () => { left: number; width: number }
      querySelectorAll: () => typeof measuredTabs
    }
    measuredTrack.style = { setProperty: (k, v) => { styles.set(k, v) } }
    measuredTrack.clientLeft = 1
    measuredTrack.scrollLeft = 0
    measuredTrack.getBoundingClientRect = () => ({ left: 100, width: 320 })
    measuredTrack.querySelectorAll = () => measuredTabs

    const measuredHandle = attachSlidingGlassLens(measuredTrack as unknown as HTMLElement, '[role="tab"]')
    assert.equal(styles.get('--lens-x'), '3.00px')
    assert.equal(styles.get('--lens-w'), '82.00px')
    assert.equal(measuredTrack.dataset.lensReady, 'true')

    measuredTabs[0]!.selected = false
    measuredTabs[1]!.selected = true
    measuredHandle.sync()
    assert.equal(styles.get('--lens-x'), '89.00px')
    assert.equal(styles.get('--lens-w'), '96.00px')
    measuredHandle.disconnect()

    const searchWrap = new StubDomNode('div')
    const searchInput = new StubDomNode('input')
    searchWrap.append(searchInput)
    let clearedCount = 0
    const searchHandle = enhanceGlassSearchField(
      searchWrap as unknown as HTMLElement,
      searchInput as unknown as HTMLInputElement,
      () => { clearedCount += 1 }
    )
    const clearBtn = searchHandle.clearBtn as unknown as StubDomNode
    assert.equal(clearBtn.className, 'search-clear-btn')
    assert.equal(clearBtn.attributes['aria-label'], '清空搜索')
    assert.equal(clearBtn.hidden, true)

    searchInput.value = '工作树'
    searchInput.dispatch('input')
    assert.equal(clearBtn.hidden, false)

    clearBtn.click()
    assert.equal(searchInput.value, '')
    assert.equal(clearedCount, 1)
    assert.equal(clearBtn.hidden, true)
    assert.equal(searchInput.focused, true)
  })
})

test('panel.css defines Liquid Glass tokens with light/dark parity, reduced-motion guards, and forced-colors fallback', async () => {
  const dir = new URL('.', import.meta.url).pathname
  const css = await readFile(join(dir, 'panel.css'), 'utf8')

  const parseCustomProps = (block: string): Map<string, string> => {
    const props = new Map<string, string>()
    for (const m of block.matchAll(/(--[a-z-]+)\s*:\s*([^;]+);/g)) {
      props.set(m[1]!, m[2]!.trim())
    }
    return props
  }

  const light = parseCustomProps(css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '')
  const mediaDark = parseCustomProps(
    css.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\.light\)\s*\{([^}]+)\}\s*\}/)?.[1] ?? ''
  )
  const classDark = parseCustomProps(css.match(/:root\.dark\s*\{([^}]+)\}/)?.[1] ?? '')

  for (const radiusToken of ['--sw-radius-card', '--sw-radius-inner', '--sw-radius-pill'] as const) {
    assert.ok(light.has(radiusToken), `light :root must define ${radiusToken}`)
  }

  const glassTokens = [
    '--sw-glass-track',
    '--sw-glass-pill',
    '--sw-glass-pill-hover',
    '--sw-glass-pill-active',
    '--sw-glass-frost',
    '--sw-glass-rim',
    '--sw-glass-rim-bottom',
    '--sw-glass-border',
    '--sw-glass-shadow',
    '--sw-glass-shadow-hover',
    '--sw-card-shadow'
  ] as const

  for (const token of glassTokens) {
    assert.ok(light.has(token), `light :root must define ${token}`)
    assert.ok(mediaDark.has(token), `dark media block must define ${token}`)
    assert.ok(classDark.has(token), `:root.dark must define ${token}`)
    assert.equal(mediaDark.get(token), classDark.get(token), `${token} must match across dark media and :root.dark`)
  }

  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*no-preference\)/)
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  assert.match(css, /@media\s*\(forced-colors:\s*active\)/)
  assert.match(css, /@starting-style/)
  assert.match(css, /\.search-clear-btn:active:not\(:disabled\)\s*\{[^}]*transform:\s*scale\(/)
  const tabCountBlock = css.match(/\.tab-count\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(tabCountBlock, /color:\s*var\(--sw-fg-muted\)/, '.tab-count must use --sw-fg-muted for >= 4.5:1 contrast on --sw-glass-track')
  assert.doesNotMatch(css, /transition:\s*all\b/i, 'panel.css must name explicit transition properties, never transition: all')
})

test('BadgePalette, RoleChipVariant, and CSS contracts enforce 4-color + dashed semantics and compositor-only T3 live pulse', async () => {
  assert.equal(paletteToSemanticTone('pass'), 'pass')
  assert.equal(paletteToSemanticTone('active'), 'active')
  assert.equal(paletteToSemanticTone('warn'), 'warn')
  assert.equal(paletteToSemanticTone('danger'), 'danger')
  assert.equal(paletteToSemanticTone('circuit'), 'danger')
  assert.equal(paletteToSemanticTone('submitted'), 'neutral')
  assert.equal(paletteToSemanticTone('neutral'), 'neutral')

  assert.equal(resolveTaskBadgePalette({ label: '执行者已回报', tone: 'neutral', kind: 'reported' }), 'submitted')
  assert.equal(resolveTaskBadgePalette({ label: '进行中', tone: 'active', kind: 'active' }), 'active')
  assert.equal(resolveTaskBadgePalette({ label: '受阻', tone: 'danger', kind: 'blocked' }), 'danger')
  for (const kind of ['pending', 'superseded', 'archived-failed', 'cancelled', 'unknown'] as const) {
    assert.equal(resolveTaskBadgePalette({ label: '中性', tone: 'neutral', kind }), 'neutral')
  }

  assert.deepEqual(resolveOutcomePalette('succeeded'), { label: '◎ 执行者已回报', tone: 'neutral', palette: 'submitted' })
  assert.deepEqual(resolveOutcomePalette('PASS', { kind: 'review', type: 'VERIFIED' }), { label: '已通过', tone: 'pass', palette: 'pass' })
  assert.deepEqual(resolveOutcomePalette('PASS', { kind: 'review', type: 'UNVERIFIED_PASS' }), { label: '待核验', tone: 'warn', palette: 'warn' })
  assert.deepEqual(resolveOutcomePalette('failed'), { label: '失败', tone: 'danger', palette: 'danger' })
  assert.deepEqual(resolveOutcomePalette('fail'), { label: '未通过', tone: 'danger', palette: 'danger' })
  assert.deepEqual(resolveOutcomePalette('blocked'), { label: '受阻', tone: 'danger', palette: 'danger' })
  assert.deepEqual(resolveOutcomePalette('pending'), { label: '待核验', tone: 'warn', palette: 'warn' })
  assert.deepEqual(resolveOutcomePalette('abandoned'), { label: '已放弃', tone: 'neutral', palette: 'neutral' })
  assert.equal(resolveOutcomePalette(null), null)

  const basePost: BoardPost = {
    ...postFields, id: 'p-a', sequence: 1, at: 1000, type: 'message', subject: 's', body: 'b',
    from: '@main', to: '@implementer', member: null, recipient: null, taskId: null, dispatchId: null, outcome: null
  }
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'dispatch' }), { label: '派发', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'assignment' }), { label: '派发', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'worker_start' }), { label: '派发', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'reply' }), { label: '回复', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'handoff', body: '交接给终审' }), { label: '交棒', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'handoff', body: '[ready] CI 全绿' }), { label: 'CI 就绪', palette: 'pass' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'handoff', body: '[ci-blocked] 单测失败' }), { label: 'CI 受阻', palette: 'danger' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'question' }, { openQuestionIds: new Set(['p-a']) }), { label: '待回复', palette: 'warn' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'ask' }, { openQuestionIds: new Set() }), { label: '提问·已答', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'escalation', taskId: 't-blk' }, { activeBlockedTaskIds: new Set(['t-blk']), knownTaskIds: new Set(['t-blk']) }), { label: '受阻上报', palette: 'danger' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'escalation', taskId: 't-old' }, { activeBlockedTaskIds: new Set(), knownTaskIds: new Set(['t-old']) }), { label: '受阻上报·已处理', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'message', to: '@all' }), { label: '同步', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'message', to: '@project' }), { label: '同步', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'message', to: '@broadcast' }), { label: '同步', palette: 'neutral' })
  assert.deepEqual(resolvePostActionPill({ ...basePost, type: 'message', to: '@main' }), { label: '消息', palette: 'neutral' })
  assert.equal(resolvePostActionPill({ ...basePost, kind: 'review' }), null)

  const liveStarted = describeReviewState({ status: 'STARTED', verdict: 'PENDING', isLiveOpenRound: true })
  const settledStarted = describeReviewState({ status: 'STARTED', verdict: 'PENDING', isLiveOpenRound: false })
  assert.equal(liveStarted.label, '独立审查中')
  assert.equal(settledStarted.label, '终审派发')
  assert.equal(resolveReviewDescPalette(liveStarted), 'active')
  assert.equal(resolveReviewDescPalette(settledStarted), 'neutral')
  const unlockDesc = describeReviewState({ status: 'CIRCUIT_UNLOCK' })
  const ackDesc = describeReviewState({ status: 'CIRCUIT_ACK' })
  assert.equal(unlockDesc.label, '可重新送审')
  assert.equal(ackDesc.label, '可重新送审')
  assert.equal(resolveReviewDescPalette(unlockDesc), 'neutral')
  assert.equal(resolveReviewDescPalette(ackDesc), 'neutral')
  assert.equal(resolveReviewDescPalette(describeReviewState({ status: 'REJECTED', verdict: 'FAIL' }), false), 'danger')
  assert.equal(resolveReviewDescPalette(describeReviewState({ status: 'REJECTED', verdict: 'FAIL' }), true), 'circuit')
  assert.equal(resolveReviewDescPalette(describeReviewState({ status: 'VERIFIED', verdict: 'PASS' })), 'pass')
  assert.equal(resolveReviewDescPalette(describeReviewState({ status: 'TAMPERED' })), 'warn')

  assert.equal(resolveSliceStagePalette(mkSlice({ failures: 3, circuitOpen: true, crossReview: 'fail', stage: 3 })), 'circuit')
  assert.equal(resolveSliceStagePalette(mkSlice({ failures: null, failuresLowerBound: 3, circuitOpen: true, crossReview: 'fail', stage: 3 })), 'circuit')
  assert.equal(resolveSliceStagePalette(mkSlice({ stage: 3, verify: 'pass', crossReview: 'pending' })), 'active')
  assert.equal(resolveReviewBadgePalette(mkSlice({ stage: 3, verify: 'pass', crossReview: 'pending' })), 'active')
  assert.equal(resolveSliceStagePalette(mkSlice({ stage: 3, verify: 'pass', crossReview: 'pass' })), 'pass')
  assert.equal(resolveSliceStagePalette(mkSlice({ stage: 1, verify: 'unknown', crossReview: 'unknown' })), 'active')
  assert.equal(resolveSliceStagePalette(mkSlice({ stage: 2, verify: 'fail' })), 'danger')
  assert.equal(resolveSliceStagePalette(mkSlice({ stage: 2, verify: 'stale' })), 'warn')
  assert.equal(resolveSliceStagePalette(mkSlice({ main: true, tier: null, stage: null })), 'neutral')

  assert.equal(resolveMemberStatePalette('working'), 'active')
  assert.equal(resolveMemberStatePalette('waiting'), 'warn')
  assert.equal(resolveMemberStatePalette('blocked'), 'danger')
  assert.equal(resolveMemberStatePalette('done'), 'submitted')
  assert.equal(resolveMemberStatePalette('retired'), 'neutral')
  assert.equal(resolveMemberStatePalette('unknown'), 'neutral')

  assert.equal(resolveRoleChipVariant('@main'), 'main')
  assert.equal(resolveRoleChipVariant('@coordinator'), 'main')
  assert.equal(resolveRoleChipVariant('@reviewer'), 'reviewer')
  assert.equal(resolveRoleChipVariant('watch-pr'), 'watch')
  assert.equal(resolveRoleChipVariant('@implementer'), 'implementer')
  assert.equal(resolveRoleChipVariant('unknown'), 'neutral')
  assert.equal(resolveRoleChipVariant('@implementer', { role: 'reviewer' }), 'reviewer')

  const dir = new URL('.', import.meta.url).pathname
  const css = await readFile(join(dir, 'panel.css'), 'utf8')
  assert.ok(!css.includes('--sw-cyan'), 'panel.css must completely remove --sw-cyan* tokens')
  assert.ok(!css.includes('--sw-violet'), 'panel.css must completely remove --sw-violet* tokens')
  assert.ok(!css.includes('.is-reported'), 'panel.css must completely remove .is-reported rules')
  assert.ok(!css.includes('.is-review'), 'panel.css must completely remove .is-review rules')
  assert.ok(!css.includes('.role-chip.is-active') && !css.includes('.role-chip.is-danger'), 'panel.css must remove .role-chip status color overrides')

  assert.match(css, /\.sb-badge\.is-submitted,\s*\.outcome-pill\.is-submitted\s*\{[^}]*border:\s*1px dashed var\(--sw-border-strong\)/)
  assert.match(css, /\.member-state\.is-done,\s*\.member-state\.is-submitted\s*\{[^}]*border:\s*1px dashed var\(--sw-border-strong\)/)
  assert.match(css, /\.proof-chip\.is-submitted\s*\{[^}]*border:\s*1px dashed var\(--sw-border-strong\)/)
  assert.match(css, /\.sb-badge\.is-circuit,\s*\.outcome-pill\.is-circuit,\s*\.proof-chip\.is-circuit/)

  const roleUnifiedBlock = css.match(/\.role-chip,\s*\.role-chip\.role-implementer,\s*\.role-chip\.role-reviewer,\s*\.role-chip\.role-watch\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(roleUnifiedBlock, /background:\s*var\(--sw-subtle\)/)
  assert.match(roleUnifiedBlock, /border:\s*1px solid var\(--sw-border\)/)
  const roleMainBlock = css.match(/\.role-chip\.role-main\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(roleMainBlock, /background:\s*var\(--sw-subtle\)/)
  assert.match(roleMainBlock, /color:\s*var\(--sw-fg\)/)
  assert.match(roleMainBlock, /font-weight:\s*600/)

  const motionIdx = css.indexOf('@media (prefers-reduced-motion: no-preference) {\n  @keyframes sw-live-dot')
  assert.ok(motionIdx > 0, 'T3 pulse @keyframes must reside inside @media (prefers-reduced-motion: no-preference)')
  const liveKeyframes = [...css.matchAll(/@keyframes\s+(sw-live-[a-z-]+)\s*\{([\s\S]*?\n  \})/g)]
  assert.equal(liveKeyframes.length, 3, 'expected 3 T3 live pulse keyframes (dot, ripple, surface)')
  for (const [, name, body] of liveKeyframes) {
    const props = [...body.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]!)
    assert.ok(props.length > 0, `${name} must declare animated properties`)
    for (const prop of props) {
      assert.ok(prop === 'transform' || prop === 'opacity', `${name} must animate only transform/opacity, found ${prop}`)
    }
  }
})

test('working and blocked members keep role-specific .role-chip classes while .member-state carries status', () => {
  const now = Date.UTC(2026, 11, 16, 11, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null, runScope: 'project' })
  const childSlice = mkSlice({ key: 's-1', label: 'issue-18', head: 'aaaa1111', tier: 'L2', stage: 1, runScope: 'current' })
  const snap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: now,
    slices: [mainSlice, childSlice],
    members: [
      { key: 'm-main', slice: 's-main', role: 'main', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: now, jump: 'terminal' }
    ],
    roster: [
      { key: 'm-impl', slice: 's-1', label: 'issue-18', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'working', since: now, retired: false, jump: 'terminal' },
      { key: 'm-rev', slice: 's-1', label: 'codex-rev', role: 'reviewer', engine: 'codex', model: 'gpt-6.3-astra', state: 'blocked', since: now + 1_000, retired: false, jump: 'terminal' },
      { key: 'm-watch', slice: 's-1', label: 'pr-watch', role: 'watch-pr', engine: 'codex', model: 'gpt-6.3-astra', state: 'working', since: now + 2_000, retired: false, jump: null }
    ]
  }
  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const hasClass = (node: StubDomNode, cls: string) => node.className.split(/\s+/).includes(cls)
    const membersCtx = makeStubCtx(snap, { ui: initialUiState('progress') })
    renderMembers(membersCtx)
    const memberRoleChips = walk(membersCtx.contentEl as unknown as StubDomNode).filter((n) => hasClass(n, 'role-chip'))
    assert.ok(memberRoleChips.length >= 4)
    for (const chip of memberRoleChips) {
      assert.ok(!hasClass(chip, 'is-active') && !hasClass(chip, 'is-danger'),
        `members .role-chip must not carry status override classes: ${chip.className}`)
    }
    const variants = new Set(memberRoleChips.map((c) => c.dataset.roleVariant))
    assert.deepEqual([...variants].sort(), ['implementer', 'main', 'reviewer', 'watch'])

    const progressCtx = makeStubCtx(snap, { ui: initialUiState('progress') })
    renderProgress(progressCtx)
    const progressRoleChips = walk(progressCtx.contentEl as unknown as StubDomNode).filter((n) => hasClass(n, 'role-chip'))
    assert.equal(progressRoleChips.length, 3)
    for (const chip of progressRoleChips) {
      assert.ok(!hasClass(chip, 'is-active') && !hasClass(chip, 'is-danger'),
        `progress .role-chip must not carry status override classes: ${chip.className}`)
    }
  })
})

test('buildBoardThreads attaches interleaved Q&A replies to their matching parent questions via snapshot.threads and recipient fallback', () => {
  const base = Date.UTC(2026, 11, 16, 12, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null })
  const workSlice = mkSlice({ key: 's-work', label: 'issue-18', head: '12345678', tier: 'L2', stage: 2 })
  const roster = [
    { key: 'm-main', slice: 's-main', label: 'main', role: 'main' as const, engine: 'antigravity', model: null, state: 'waiting' as const, since: base, retired: false, jump: null },
    { key: 'm-impl', slice: 's-work', label: 'issue-18', role: 'implementer' as const, engine: 'antigravity', model: null, state: 'working' as const, since: base, retired: false, jump: null },
    { key: 'm-rev', slice: 's-work', label: 'codex-rev', role: 'reviewer' as const, engine: 'codex', model: null, state: 'working' as const, since: base, retired: false, jump: null }
  ]
  const board: BoardPost[] = [
    { ...postFields, id: 'p-disp', sequence: 1, at: base + 1_000, type: 'dispatch', subject: '派发', body: '启动', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: 'd-1', outcome: null },
    { ...postFields, id: 'p-q1', sequence: 2, at: base + 2_000, type: 'question', subject: '执行者提问', body: '底色怎么混？', from: '@implementer', to: '@main', member: 'm-impl', recipient: 'm-main', taskId: 't-1', dispatchId: 'd-1', outcome: null },
    { ...postFields, id: 'p-q2', sequence: 3, at: base + 3_000, type: 'question', subject: '终审者提问', body: '边界范围？', from: '@reviewer', to: '@main', member: 'm-rev', recipient: 'm-main', taskId: 't-1', dispatchId: 'd-2', outcome: null },
    { ...postFields, id: 'p-r1', sequence: 4, at: base + 4_000, type: 'reply', subject: '回复执行者', body: '保证 B >= G', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: 'd-1', outcome: null },
    { ...postFields, id: 'p-r1b', sequence: 5, at: base + 4_500, type: 'reply', subject: '补充回复执行者', body: '同时覆盖暖色主题', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: 'd-1', outcome: null },
    { ...postFields, id: 'p-r2', sequence: 6, at: base + 5_000, type: 'reply', subject: '回复终审者', body: '仅改视图层', from: '@main', to: '@reviewer', member: 'm-main', recipient: 'm-rev', taskId: 't-1', dispatchId: 'd-2', outcome: null }
  ]
  const withThreadsSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 6_000,
    slices: [mainSlice, workSlice],
    roster,
    threads: [
      { id: 'th-q1', subject: '执行者提问', posts: ['p-q1', 'p-r1', 'p-r1b'] },
      { id: 'th-q2', subject: '终审者提问', posts: ['p-q2', 'p-r2'] }
    ],
    board
  }
  const threaded = buildBoardThreads(withThreadsSnap, board, roster)
  assert.equal(threaded.length, 1)
  assert.deepEqual(
    threaded[0]!.nodes.map((n) => [n.post.id, n.depth]),
    [['p-disp', 0], ['p-q1', 1], ['p-r1', 2], ['p-r1b', 2], ['p-q2', 1], ['p-r2', 2]]
  )

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(withThreadsSnap, { boardHandoffMode: 'all' })
    renderBoard(ctx)
    const items = walk(ctx.contentEl as unknown as StubDomNode).filter((n) => n.className === 'board-tree-item')
    assert.equal(items.length, 2)
    assert.deepEqual(
      walk(items[0]!).filter((n) => n.className.includes('board-post')).map((n) => [n.dataset.postId, n.dataset.depth]),
      [['p-q1', '1'], ['p-r1', '2'], ['p-r1b', '2']]
    )
    assert.deepEqual(
      walk(items[1]!).filter((n) => n.className.includes('board-post')).map((n) => [n.dataset.postId, n.dataset.depth]),
      [['p-q2', '1'], ['p-r2', '2']]
    )
  })

  const noThreadsBoard = board.filter((p) => p.id !== 'p-r1b')
  const noThreadsSnap: Snapshot = { ...withThreadsSnap, threads: [], board: noThreadsBoard }
  const fallbackThreads = buildBoardThreads(noThreadsSnap, noThreadsBoard, roster)
  assert.deepEqual(
    fallbackThreads[0]!.nodes.map((n) => [n.post.id, n.depth]),
    [['p-disp', 0], ['p-q1', 1], ['p-r1', 2], ['p-q2', 1], ['p-r2', 2]]
  )
})

test('filtering hidden parent questions and independent coordinator messages never misattach replies in board tree', () => {
  const base = Date.UTC(2026, 11, 16, 13, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null })
  const workSlice = mkSlice({ key: 's-work', label: 'issue-18', head: '12345678', tier: 'L2', stage: 2 })
  const roster = [
    { key: 'm-main', slice: 's-main', label: 'main', role: 'main' as const, engine: 'antigravity', model: null, state: 'waiting' as const, since: base, retired: false, jump: null },
    { key: 'm-impl', slice: 's-work', label: 'issue-18', role: 'implementer' as const, engine: 'antigravity', model: null, state: 'working' as const, since: base, retired: false, jump: null },
    { key: 'm-rev', slice: 's-work', label: 'codex-rev', role: 'reviewer' as const, engine: 'codex', model: null, state: 'working' as const, since: base, retired: false, jump: null }
  ]

  const searchBoard: BoardPost[] = [
    { ...postFields, id: 's-q1', sequence: 1, at: base + 1_000, type: 'question', subject: '验证提问', body: '是否需要补验证？', from: '@implementer', to: '@main', member: 'm-impl', recipient: 'm-main', taskId: 't-1', dispatchId: 'd-1', outcome: null },
    { ...postFields, id: 's-q2', sequence: 2, at: base + 2_000, type: 'question', subject: '审查范围', body: '审查范围？', from: '@reviewer', to: '@main', member: 'm-rev', recipient: 'm-main', taskId: 't-1', dispatchId: 'd-2', outcome: null },
    { ...postFields, id: 's-r2', sequence: 3, at: base + 3_000, type: 'reply', subject: '回复审查', body: '请审查验证脚本', from: '@main', to: '@reviewer', member: 'm-main', recipient: 'm-rev', taskId: 't-1', dispatchId: 'd-2', outcome: null },
    { ...postFields, id: 's-r1', sequence: 4, at: base + 4_000, type: 'reply', subject: '回复执行', body: '需要', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: 'd-1', outcome: null }
  ]
  const searchSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 5_000,
    slices: [mainSlice, workSlice],
    roster,
    threads: [
      { id: 'th-1', subject: '验证提问', posts: ['s-q1', 's-r1'] },
      { id: 'th-2', subject: '审查范围', posts: ['s-q2', 's-r2'] }
    ],
    board: searchBoard
  }

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(searchSnap, { boardHandoffMode: 'all', boardQuery: '验证' })
    renderBoard(ctx)
    const nodes = walk(ctx.contentEl as unknown as StubDomNode)
    const items = nodes.filter((n) => n.className === 'board-tree-item')
    const sublists = nodes.filter((n) => n.className === 'board-tree-sublist')
    assert.equal(items.length, 2, 'filtered reply whose parent question is hidden must promote to its own level-1 item')
    assert.equal(sublists.length, 0, 'filtered reply must NOT be nested under an unrelated question')
    assert.deepEqual(
      items.map((item) => walk(item).filter((n) => n.className.includes('board-post')).map((n) => [n.dataset.postId, n.dataset.depth])),
      [[['s-q1', '1']], [['s-r2', '1']]]
    )
  })

  const indepBoard: BoardPost[] = [
    { ...postFields, id: 'i-q1', sequence: 1, at: base + 1_000, type: 'question', subject: '执行提问', body: '边界怎么定？', from: '@implementer', to: '@main', member: 'm-impl', recipient: 'm-main', taskId: 't-1', dispatchId: 'd-1', outcome: null },
    { ...postFields, id: 'i-msg-rev', sequence: 2, at: base + 2_000, type: 'message', subject: '同步终审', body: '请先阅读规范', from: '@main', to: '@reviewer', member: 'm-main', recipient: 'm-rev', taskId: 't-1', dispatchId: 'd-2', outcome: null },
    { ...postFields, id: 'i-msg-impl', sequence: 3, at: base + 2_500, type: 'message', subject: '常规同步', body: '已同步上游分支', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: 'd-1', outcome: null },
    { ...postFields, id: 'i-r1', sequence: 4, at: base + 3_000, type: 'reply', subject: '回答执行', body: '只改视图层', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-impl', taskId: 't-1', dispatchId: 'd-1', outcome: null }
  ]
  for (const threads of [
    [{ id: 'th-q1', subject: '执行提问', posts: ['i-q1', 'i-r1'] }],
    []
  ]) {
    const indepSnap: Snapshot = {
      ...searchSnap,
      threads,
      board: indepBoard
    }
    const built = buildBoardThreads(indepSnap, indepBoard, roster)
    assert.equal(built.length, 1)
    assert.deepEqual(
      built[0]!.nodes.map((n) => [n.post.id, n.depth]),
      [['i-q1', 1], ['i-r1', 2], ['i-msg-rev', 1], ['i-msg-impl', 1]],
      'independent coordinator messages must stay level-1 while explicit reply nests under its parent question'
    )
  }

  const reworkBoard: BoardPost[] = [
    { ...postFields, id: 'f-r1', kind: 'review', sequence: null, round: 1, sliceKey: 's-work', head: '1111aaaa', at: base + 1_000, type: 'REJECTED', subject: '终审 R1', body: 'FAIL', from: '@reviewer', to: '@main', member: 'm-rev', recipient: 'm-main', taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
    { ...postFields, id: 'f-fix', sequence: 5, at: base + 2_000, type: 'worker_done', subject: '修复提交', body: '已完成验证修复', from: '@implementer', to: '@main', member: 'm-impl', recipient: 'm-main', taskId: 't-1', dispatchId: 'd-1', outcome: 'succeeded' }
  ]
  const reworkSnap: Snapshot = { ...searchSnap, threads: [], board: reworkBoard }
  const filteredRework = buildBoardThreads(reworkSnap, [reworkBoard[1]!], roster)
  assert.deepEqual(
    filteredRework[0]!.nodes.map((n) => [n.post.id, n.depth]),
    [['f-fix', 1]],
    'rework post whose failed review parent is hidden must promote to level 1'
  )
})

test('buildBoardThreads constructs 3-level causal handoff trees, synthetic trunks, and chronological ordering', () => {
  const base = Date.UTC(2026, 11, 16, 10, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null })
  const reviewSlice = mkSlice({ key: 's-rev', label: 'issue-18-rev', head: '2222bbbb', tier: 'L2', stage: 3, verify: 'pass', crossReview: 'pass' })
  const qaSlice = mkSlice({ key: 's-qa', label: 'issue-18-qa', head: '3333cccc', tier: 'L2', stage: 1 })
  const orphanSlice = mkSlice({ key: 's-orphan', label: 'issue-18-orphan', head: '4444dddd', tier: 'L3', stage: 3, failures: 3, circuitOpen: true, crossReview: 'fail', verify: 'pass' })

  const roster = [
    { key: 'm-main', slice: 's-main', label: 'main', role: 'main' as const, engine: 'antigravity', model: 'gemini-4-neon', state: 'waiting' as const, since: base, retired: false, jump: 'terminal' as const },
    { key: 'm-rev-impl', slice: 's-rev', label: 'issue-18-rev', role: 'implementer' as const, engine: 'antigravity', model: 'gemini-4-neon', state: 'done' as const, since: base, retired: false, jump: 'terminal' as const },
    { key: 'm-rev-aud', slice: 's-rev', label: 'codex-review', role: 'reviewer' as const, engine: 'codex', model: 'gpt-6.3-astra', state: 'done' as const, since: base, retired: true, jump: null },
    { key: 'm-qa-impl', slice: 's-qa', label: 'issue-18-qa', role: 'implementer' as const, engine: 'codex', model: 'gpt-6.3-astra', state: 'working' as const, since: base, retired: false, jump: 'terminal' as const },
    { key: 'm-orphan', slice: 's-orphan', label: 'issue-18-orphan', role: 'implementer' as const, engine: 'antigravity', model: 'gemini-4-neon', state: 'working' as const, since: base, retired: false, jump: 'terminal' as const }
  ]

  const posts: BoardPost[] = [
    { ...postFields, id: 'r-dispatch', sequence: 1, at: base + 1_000, type: 'dispatch', subject: '派发', body: '开始实现', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-rev-impl', taskId: 't-rev', dispatchId: 'd-rev', outcome: null },
    { ...postFields, id: 'r-done-1', sequence: 2, at: base + 2_000, type: 'worker_done', subject: '首版完成', body: '已提交', from: '@implementer', to: '@main', member: 'm-rev-impl', recipient: 'm-main', taskId: 't-rev', dispatchId: 'd-rev', outcome: 'succeeded' },
    { ...postFields, id: 'r-fail-1', kind: 'review', sequence: null, round: 1, sliceKey: 's-rev', head: '1111aaaa', at: base + 3_000, type: 'REJECTED', subject: '终审 R1', body: 'FAIL', from: '@reviewer', to: '@main', member: 'm-rev-aud', recipient: 'm-main', taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
    { ...postFields, id: 'r-unlock', kind: 'unlock', sequence: null, round: null, sliceKey: 's-rev', head: '1111aaaa', at: base + 4_000, type: 'CIRCUIT_UNLOCK', subject: '解锁', body: '调整边界', from: '@main', to: '@project', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
    { ...postFields, id: 'r-rework', sequence: 3, at: base + 5_000, type: 'worker_done', subject: '修复提交', body: '已按阻塞项修复', from: '@implementer', to: '@main', member: 'm-rev-impl', recipient: 'm-main', taskId: 't-rev', dispatchId: 'd-rev', outcome: 'succeeded' },
    { ...postFields, id: 'r-pass-2', kind: 'review', sequence: null, round: 2, sliceKey: 's-rev', head: '2222bbbb', at: base + 6_000, type: 'VERIFIED', subject: '终审 R2', body: 'PASS', from: '@reviewer', to: '@main', member: 'm-rev-aud', recipient: 'm-main', taskId: null, dispatchId: null, outcome: 'PASS' },

    { ...postFields, id: 'q-dispatch', sequence: 4, at: base + 10_000, type: 'dispatch', subject: '派发问答', body: '开始', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa-impl', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'q-ask', sequence: 5, at: base + 11_000, type: 'question', subject: '边界确认', body: '是否保留旧字段？', from: '@implementer', to: '@main', member: 'm-qa-impl', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'q-reply', sequence: 6, at: base + 12_000, type: 'reply', subject: '回复', body: '保持 SemanticTone 不变', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa-impl', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'q-done', sequence: 7, at: base + 13_000, type: 'worker_done', subject: '回报', body: '已完成', from: '@implementer', to: '@main', member: 'm-qa-impl', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: 'succeeded' },

    { ...postFields, id: 'b-sync', sequence: 8, at: base + 15_000, type: 'message', subject: '全员同步', body: '注意规范', from: '@main', to: '@all', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },

    { ...postFields, id: 'o-done', sequence: 9, at: base + 20_000, type: 'worker_done', subject: '交付', body: '首版完成', from: '@implementer', to: '@main', member: 'm-orphan', recipient: 'm-main', taskId: 't-orphan', dispatchId: 'd-orphan', outcome: 'succeeded' },
    { ...postFields, id: 'o-fail', kind: 'review', sequence: null, round: 3, sliceKey: 's-orphan', head: '4444dddd', at: base + 21_000, type: 'REJECTED', subject: '终审 R3', body: '触发熔断', from: '@reviewer', to: '@main', member: null, recipient: 'm-main', taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' }
  ]

  const snapshot: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 25_000,
    slices: [mainSlice, reviewSlice, qaSlice, orphanSlice],
    roster,
    tasks: [
      { id: 't-rev', title: '复审链路', summary: '', state: 'done', members: ['m-rev-impl'], dependsOn: [], at: base, completedAt: base + 6_000 },
      { id: 't-qa', title: '问答链路', summary: '', state: 'done', members: ['m-qa-impl'], dependsOn: [], at: base + 10_000, completedAt: base + 13_000 },
      { id: 't-orphan', title: '无首条派发的切片', summary: '', state: 'running', members: ['m-orphan'], dependsOn: [], at: base + 20_000, completedAt: null }
    ],
    board: [...posts].reverse()
  }

  const threads = buildBoardThreads(snapshot, snapshot.board, roster)
  assert.deepEqual(
    threads.map((t) => t.key),
    ['slice:s-orphan', 'singleton:b-sync', 'slice:s-qa', 'slice:s-rev'],
    'threads must be ordered by latestAt descending'
  )

  const orphanThread = threads[0]!
  assert.equal(orphanThread.hasSyntheticTrunk, true)
  assert.deepEqual(orphanThread.nodes.map((n) => [n.post.id, n.depth]), [['o-done', 1], ['o-fail', 1]])

  const broadcastThread = threads[1]!
  assert.equal(broadcastThread.hasSyntheticTrunk, false)
  assert.deepEqual(broadcastThread.nodes.map((n) => [n.post.id, n.depth]), [['b-sync', 0]])

  const qaThread = threads[2]!
  assert.equal(qaThread.hasSyntheticTrunk, false)
  assert.deepEqual(
    qaThread.nodes.map((n) => [n.post.id, n.depth]),
    [['q-dispatch', 0], ['q-ask', 1], ['q-reply', 2], ['q-done', 1]]
  )

  const revThread = threads[3]!
  assert.equal(revThread.hasSyntheticTrunk, false)
  assert.deepEqual(
    revThread.nodes.map((n) => [n.post.id, n.depth]),
    [['r-dispatch', 0], ['r-done-1', 1], ['r-fail-1', 1], ['r-unlock', 2], ['r-rework', 2], ['r-pass-2', 1]]
  )

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(snapshot, { boardHandoffMode: 'all' })
    renderBoard(ctx)
    const allNodes = walk(ctx.contentEl as unknown as StubDomNode)
    const threadEls = allNodes.filter((n) => n.className.includes('board-thread') && n.tagName === 'section')
    assert.equal(threadEls.length, 4)
    assert.equal(allNodes.filter((n) => n.className.includes('board-thread-trunk')).length, 1)
    const sublists = allNodes.filter((n) => n.className.includes('board-tree-sublist') && n.dataset.treeLevel === '2')
    assert.equal(sublists.length, 2, 'qa reply and failed-review rework must each render a level-2 sublist')

    const rUnlockEl = allNodes.find((n) => n.dataset.postId === 'r-unlock')
    const rReworkEl = allNodes.find((n) => n.dataset.postId === 'r-rework')
    const oFailPill = walk(allNodes.find((n) => n.dataset.postId === 'o-fail')!)
      .find((n) => n.className.includes('outcome-pill'))
    const qAskPill = walk(allNodes.find((n) => n.dataset.postId === 'q-ask')!)
      .find((n) => n.className.includes('outcome-pill'))
    const rDonePill = walk(allNodes.find((n) => n.dataset.postId === 'r-done-1')!)
      .find((n) => n.className.includes('outcome-pill'))
    assert.equal(rUnlockEl?.dataset.depth, '2')
    assert.equal(rReworkEl?.dataset.depth, '2')
    assert.equal(oFailPill?.dataset.palette, 'circuit')
    assert.equal(qAskPill?.textContent, '提问·已答')
    assert.equal(qAskPill?.dataset.palette, 'neutral')
    assert.equal(rDonePill?.dataset.palette, 'submitted')

    const revSectionBefore = threadEls[3]
    ctx.snapshot = { ...snapshot, revision: snapshot.revision + 1 }
    renderBoard(ctx)
    const revSectionAfter = walk(ctx.contentEl as unknown as StubDomNode)
      .filter((n) => n.className.includes('board-thread') && n.tagName === 'section')[3]
    assert.equal(revSectionAfter, revSectionBefore, 'unchanged board-thread section must be reused in place')
  })
})

test('shared-worktree board synthetic trunk and review post descriptions isolate live slice state to visibleSlices(snapshot)', () => {
  const ws = 'project::/repo/issue-18'
  const runs: RunObservation[] = ['A', 'B'].map((id, i) => ({
    id,
    goal: `Run ${id}`,
    at: Date.parse('2026-12-16T10:00:00Z') + i * 3_600_000,
    coordinator: `boss${id}`,
    exclusive: true,
    foreignHandles: new Set<string>(),
    waitingGate1: [],
    taskWorkspaces: new Set([ws]),
    tasks: [{ id: `task${id}`, title: i ? '修订功能' : '交付初版', status: i ? 'running' : 'succeeded' }],
    members: [{
      handles: [`worker${id}`],
      workspace: ws,
      run: id,
      role: 'implementer',
      dispatch: `dispatch${id}`,
      task: `task${id}`,
      session: null,
      terminal: null,
      since: Date.parse('2026-12-16T10:00:00Z') + i * 3_600_000,
      modelEvidence: { observed: { engine: 'antigravity', model: 'gemini-4-neon', effort: null } },
      endpoint: null,
      owner: null,
      settled: !i,
      state: i ? 'working' : 'done'
    }]
  }))
  const rows = [1, 2, 3].map((i) => ({
    repo: '/repo/issue-18',
    review_id: `aa11bb22cc3${i}`,
    dispatch_id: `revB${i}`,
    head: 'b'.repeat(40),
    status: 'REJECTED',
    verdict: 'FAIL',
    tree_unchanged: true,
    verified_at: Date.parse('2026-12-16T11:00:00Z') + 60_000 * i
  }))
  const metrics = parseMetrics({ text: rows.map((x) => JSON.stringify(x)).join('\n'), partial: false })
  const failures = circuitFailures(metrics, '/repo/issue-18')
  assert.equal(failures, 3)
  const events = reviewEvents(metrics, '/repo/issue-18')
  for (const row of rows) {
    runs[1]!.members.push({
      handles: [row.dispatch_id],
      workspace: ws,
      run: 'B',
      role: 'reviewer',
      dispatch: row.dispatch_id,
      task: 'taskB',
      session: null,
      terminal: null,
      since: row.verified_at,
      modelEvidence: { observed: { engine: 'codex', model: 'gpt-6.3-astra', effort: null } },
      endpoint: null,
      owner: null,
      settled: true,
      state: 'done'
    })
  }
  const members: MemberObservation[] = runs.flatMap((r) => r.members)
  const inbox = new Map([
    ['A', [{
      sequence: 1,
      created_at: '2026-12-16T10:00:00Z',
      from_handle: 'workerA',
      to_handle: 'bossA',
      type: 'worker_done',
      subject: '初版已完成',
      payload: { taskId: 'taskA', dispatchId: 'dispatchA', outcome: 'succeeded' }
    }]]
  ])

  const makeSnap = (selectedId: 'A' | null): Snapshot => {
    const runScope: RunScope = selectedId ? 'shared' : 'project'
    const view = swarmView(
      { state: 'available', members, runs, runCount: 2 },
      selectedId,
      new Map([[ws, { label: 'issue-18', path: '/repo/issue-18', runScope, events, jump: null }]]),
      metrics,
      inbox,
      (x) => x,
      true
    )
    const slice = mkSlice({
      key: ws,
      label: 'issue-18',
      runScope,
      failures,
      circuitOpen: true,
      lastRound: events.at(-1)!.details,
      head: 'bbbbbbbb',
      verify: 'pass',
      crossReview: 'fail',
      stage: 3
    })
    return {
      ...emptySnapshot(),
      ...view,
      availability: 'ready',
      slices: [slice],
      alerts: selectedId ? [] : [{ slice: ws, kind: 'circuit' }],
      externalAlerts: selectedId ? [{ slice: ws, kind: 'circuit', label: slice.label, reason: 'shared-worktree' }] : []
    }
  }

  const runASnap = makeSnap('A')
  const allRunsSnap = makeSnap(null)

  const runAThreads = buildBoardThreads(runASnap, runASnap.board, normalizedRoster(runASnap))
  assert.equal(runAThreads.length, 1)
  assert.equal(runAThreads[0]!.sliceKey, ws)
  assert.equal(runAThreads[0]!.sliceLabel, 'issue-18')
  assert.equal(runAThreads[0]!.slice, null)
  assert.equal(runAThreads[0]!.taskTitle, '交付初版')

  const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
  const hasClass = (node: StubDomNode, cls: string) => node.className.split(/\s+/).includes(cls)

  for (const mode of ['key', 'all'] as const) {
    withStubDocument(() => {
      const ctx = makeStubCtx(runASnap, { boardHandoffMode: mode })
      renderBoard(ctx)
      const feed = walk(ctx.contentEl as unknown as StubDomNode).find((n) => hasClass(n, 'board-feed'))!
      const trunk = walk(feed).find((n) => hasClass(n, 'board-thread-trunk'))!
      assert.match(feed.textContent, /初版已完成/)
      assert.equal(walk(trunk).find((n) => hasClass(n, 'board-trunk-title'))?.textContent, 'issue-18')
      assert.equal(walk(trunk).find((n) => hasClass(n, 'board-trunk-task'))?.textContent, '交付初版')
      assert.ok(walk(trunk).some((n) => hasClass(n, 'status-glyph') && hasClass(n, 'is-neutral')))
      assert.equal(walk(feed).filter((n) => hasClass(n, 'sb-badge')).length, 0)
      assert.equal(walk(feed).filter((n) => n.dataset.palette === 'circuit').length, 0)
      assert.doesNotMatch(feed.textContent, /自动重试已暂停/)

      ctx.snapshot = allRunsSnap
      renderBoard(ctx)
      const allFeedNodes = walk(feed)
      const trunkBadges = allFeedNodes.filter((n) => hasClass(n, 'sb-badge'))
      assert.equal(trunkBadges.length, 1)
      assert.equal(trunkBadges[0]!.textContent, '自动重试已暂停')
      assert.equal(trunkBadges[0]!.dataset.palette, 'circuit')
      assert.ok(allFeedNodes.filter((n) => n.dataset.palette === 'circuit').length >= 1)

      ctx.snapshot = { ...runASnap, revision: runASnap.revision + 2 }
      renderBoard(ctx)
      assert.equal(walk(feed).filter((n) => hasClass(n, 'sb-badge')).length, 0)
      assert.equal(walk(feed).filter((n) => n.dataset.palette === 'circuit').length, 0)
    })
  }

  const foreignPassPost: BoardPost = {
    ...postFields,
    id: 'p-rev-shared',
    kind: 'review',
    round: 1,
    sliceKey: ws,
    head: 'aaaaaaaa',
    at: Date.parse('2026-12-16T09:50:00Z'),
    type: 'VERIFIED',
    subject: '独立审查通过',
    body: 'PASS',
    from: '@reviewer',
    to: '@main',
    member: null,
    recipient: null,
    taskId: null,
    dispatchId: null,
    outcome: 'PASS'
  }
  const sharedDualPassSlice = mkSlice({
    key: ws,
    label: 'issue-18',
    runScope: 'shared',
    head: 'aaaaaaaa',
    verify: 'pass',
    crossReview: 'pass',
    stage: 5
  })
  const foreignLiveSnap: Snapshot = {
    ...runASnap,
    slices: [sharedDualPassSlice],
    board: [foreignPassPost]
  }
  const isolatedDesc = describeBoardReviewPost(foreignLiveSnap, foreignPassPost)
  assert.equal(isolatedDesc?.tone, 'neutral', 'shared/non-owned slice live dual-pass must not turn selected-run review post green')
})

test('buildDispatchGroups groups 2-attempt rescue chains, separates authoritative/execution tracks, and isolates worktree-removed closeout from shared slices', () => {
  const base = Date.UTC(2026, 11, 17, 9, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null, runScope: 'project' })
  const activeSlice = mkSlice({
    key: 's-20', label: 'issue-20', main: false, head: '1111aaaa', tier: 'L2', stage: 1,
    verify: 'unknown', crossReview: 'unknown', failures: 0, runScope: 'current'
  })
  const roster = [
    { key: 'm-1', slice: 's-20', label: 'issue-20', role: 'implementer' as const, engine: 'antigravity', model: 'gemini-4-neon', state: 'done' as const, since: base, retired: true, jump: null },
    { key: 'm-2', slice: 's-20', label: 'issue-20', role: 'implementer' as const, engine: 'codex', model: 'gpt-6.3-astra', state: 'working' as const, since: base + 20_000, retired: false, jump: 'terminal' as const }
  ]
  const attempt1 = { id: 't-1', title: '首次尝试', summary: '3 轮终审熔断', state: 'failed', members: ['m-1'], dependsOn: [], at: base, completedAt: base + 15_000 }
  const attempt2Running = { id: 't-2', priorTaskIds: ['t-1'], title: '救援尝试', summary: '重新收敛边界', state: 'running', members: ['m-2'], dependsOn: [], at: base + 20_000, completedAt: null }

  const rescueRunningSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 25_000,
    runs: [{ id: 'r-20', label: 'Issue 20', at: base, retired: false }],
    selectedRun: 'r-20',
    slices: [mainSlice, activeSlice],
    roster,
    tasks: [attempt1, attempt2Running]
  }

  assert.deepEqual(
    resolveEffectiveTaskState(attempt1, rescueRunningSnap.tasks, roster),
    { label: '前序失败', tone: 'neutral', kind: 'superseded' }
  )
  const runningGroups = buildDispatchGroups(rescueRunningSnap)
  assert.equal(runningGroups.length, 1)
  assert.equal(runningGroups[0]!.latest.id, 't-2')
  assert.deepEqual(runningGroups[0]!.taskIds, ['t-1', 't-2'])
  assert.equal(runningGroups[0]!.priorAttempts.length, 1)
  assert.equal(runningGroups[0]!.priorAttempts[0]!.badge.label, '前序失败')
  assert.equal(runningGroups[0]!.priorAttempts[0]!.palette, 'neutral')
  assert.equal(runningGroups[0]!.badge.label, '执行中')
  assert.equal(runningGroups[0]!.badge.palette, 'active')
  assert.equal(formatDispatchHeaderCounter(runningGroups), '0 / 1 完成 · 含 1 次接替')

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const inspector = new StubDomNode('aside')
    const ctx = makeStubCtx(rescueRunningSnap, { ui: initialUiState('board') })
    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    const nodes = walk(inspector)
    assert.match(inspector.textContent, /0 \/ 1 完成 · 含 1 次接替/)
    assert.match(inspector.textContent, /第 2 次尝试 · 接替第 1 次（前序失败）/)
    assert.match(inspector.textContent, /▸ 1 次前序尝试/)
    const mainRow = nodes.find((n) => n.className.includes('inspector-task-row') && n.dataset.taskId === 't-2')!
    assert.ok(mainRow, 'main group row must expose latest task id')
    const runningIcon = walk(mainRow).find((n) => n.attributes['data-icon'] === 'running')
    assert.ok(runningIcon && runningIcon.attributes['aria-hidden'] === 'true', 'active badge must carry the running SVG')
    assert.equal(walk(mainRow).find((n) => n.className.includes('sb-badge'))?.textContent, '执行中')
    mainRow.click()
    assert.deepEqual(ctx.boardTaskFilter, { ids: ['t-1', 't-2'], label: '救援尝试' })

    const priorRow = nodes.find((n) => n.className.includes('inspector-prior-row') && n.dataset.taskId === 't-1')!
    assert.ok(priorRow, 'prior attempt row must be clickable')
    assert.equal(walk(priorRow).find((n) => n.className === 'sb-badge is-neutral')?.textContent, '前序失败')
    priorRow.click()
    assert.deepEqual(ctx.boardTaskFilter, { ids: ['t-1'], label: '首次尝试' })
  })

  const attempt2Done = { ...attempt2Running, state: 'done', completedAt: base + 40_000 }
  const verifiedSnap: Snapshot = {
    ...rescueRunningSnap,
    at: base + 50_000,
    slices: [
      mainSlice,
      { ...activeSlice, stage: 3, verify: 'pass', crossReview: 'pass', receiptHead: '1111aaaa', verifyHead: '1111aaaa' }
    ],
    roster: [roster[0]!, { ...roster[1]!, state: 'done' }],
    tasks: [attempt1, attempt2Done]
  }
  const verifiedGroups = buildDispatchGroups(verifiedSnap)
  assert.equal(verifiedGroups.length, 1)
  assert.equal(verifiedGroups[0]!.badge.label, '✓ 已验审')
  assert.equal(verifiedGroups[0]!.badge.palette, 'pass')
  assert.equal(verifiedGroups[0]!.executionBadge.palette, 'submitted')
  assert.equal(verifiedGroups[0]!.closed, true)
  assert.equal(formatDispatchHeaderCounter(verifiedGroups), '1 / 1 完成 · 含 1 次接替')

  const removedTreeSnap: Snapshot = {
    ...verifiedSnap,
    slices: [mainSlice]
  }
  const removedGroups = buildDispatchGroups(removedTreeSnap)
  assert.equal(removedGroups[0]!.worktreeRemoved, true)
  assert.equal(removedGroups[0]!.badge.label, '✓ 已收尾')
  assert.equal(removedGroups[0]!.badge.palette, 'neutral')
  assert.equal(removedGroups[0]!.closed, true)
  assert.equal(formatDispatchHeaderCounter(removedGroups), '1 / 1 完成 · 含 1 次接替')

  const sharedTreeSnap: Snapshot = {
    ...verifiedSnap,
    slices: [
      mainSlice,
      { ...activeSlice, runScope: 'shared', verify: 'pass', crossReview: 'pass' }
    ]
  }
  const sharedGroups = buildDispatchGroups(sharedTreeSnap)
  assert.equal(sharedGroups[0]!.worktreeRemoved, false)
  assert.equal(sharedGroups[0]!.ownedSlice, null)
  assert.equal(sharedGroups[0]!.badge.label, '◎ 执行者已回报')
  assert.equal(sharedGroups[0]!.badge.palette, 'submitted')

  const pendingVerifySnap: Snapshot = {
    ...verifiedSnap,
    slices: [mainSlice, { ...activeSlice, verify: 'unknown', crossReview: 'unknown' }]
  }
  const pendingGroups = buildDispatchGroups(pendingVerifySnap)
  assert.equal(pendingGroups[0]!.pendingVerify, true)
  assert.equal(pendingGroups[0]!.closed, false)
  assert.equal(pendingGroups[0]!.badge.label, '◎ 执行者已回报')
  assert.equal(formatDispatchHeaderCounter(pendingGroups), '0 / 1 完成 · 1 待验审 · 含 1 次接替')

  const openQuestionSnap: Snapshot = {
    ...rescueRunningSnap,
    tasks: [{ ...attempt2Running, state: 'waiting' }],
    board: [{
      ...postFields, id: 'p-open-q', sequence: 1, at: base + 22_000, type: 'question',
      subject: '等待确认', body: '是否拆分？', from: '@implementer', to: '@main',
      member: 'm-2', recipient: null, taskId: 't-2', dispatchId: 'd-2', outcome: null
    }]
  }
  const questionGroups = buildDispatchGroups(openQuestionSnap)
  assert.equal(questionGroups[0]!.executionBadge.label, '待回复')
  assert.equal(questionGroups[0]!.executionBadge.palette, 'warn')
})

test('buildDispatchGroups preserves planned sequential dependsOn DAG tasks and parallel active tasks as independent groups', () => {
  const base = Date.UTC(2026, 11, 17, 10, 0, 0)
  const sliceA = mkSlice({ key: 's-a', label: 'issue-20a', stage: 2, runScope: 'current' })
  const roster = [
    { key: 'm-1', slice: 's-a', label: 'stage-1', role: 'implementer' as const, engine: 'antigravity', model: null, state: 'done' as const, since: base, retired: true, jump: null },
    { key: 'm-2', slice: 's-a', label: 'stage-2', role: 'implementer' as const, engine: 'codex', model: null, state: 'done' as const, since: base + 20_000, retired: true, jump: null },
    { key: 'm-3', slice: 's-a', label: 'stage-3', role: 'implementer' as const, engine: 'antigravity', model: null, state: 'working' as const, since: base + 40_000, retired: false, jump: null },
    { key: 'm-4', slice: 's-a', label: 'stage-3-par', role: 'implementer' as const, engine: 'codex', model: null, state: 'working' as const, since: base + 45_000, retired: false, jump: null }
  ]
  const snap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 50_000,
    slices: [sliceA],
    roster,
    tasks: [
      { id: 't-1', title: '阶段 1', summary: '', state: 'done', members: ['m-1'], dependsOn: [], at: base, completedAt: base + 10_000 },
      { id: 't-2', title: '阶段 2', summary: '', state: 'done', members: ['m-2'], dependsOn: ['t-1'], at: base + 15_000, completedAt: base + 30_000 },
      { id: 't-3', title: '阶段 3', summary: '', state: 'running', members: ['m-3'], dependsOn: ['t-2'], at: base + 40_000, completedAt: null },
      { id: 't-4', title: '并行检查', summary: '', state: 'running', members: ['m-4'], dependsOn: ['t-2'], at: base + 45_000, completedAt: null }
    ]
  }
  const groups = buildDispatchGroups(snap)
  assert.deepEqual(groups.map((g) => g.latest.id), ['t-1', 't-2', 't-3', 't-4'])
  assert.ok(groups.every((g) => g.priorAttempts.length === 0))
})

test('pickKeyHandoffs prunes healthy prior attempts, retains circuit triad + Q&A + ready handoff with real depth-0 roots, and enforces priority + 6-thread cap', () => {
  const base = Date.UTC(2026, 11, 17, 11, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null })
  const triadSlice = mkSlice({ key: 's-triad', label: 'issue-triad', head: 'aaaa4444', tier: 'L2', stage: 5, verify: 'pass', crossReview: 'pass', failures: 0 })
  const qaSlice = mkSlice({ key: 's-qa', label: 'issue-qa', head: 'bbbb2222', tier: 'L2', stage: 5, verify: 'pass', crossReview: 'pass', failures: 0 })
  const roster = [
    { key: 'm-main', slice: 's-main', label: 'main', role: 'main' as const, engine: 'antigravity', model: null, state: 'waiting' as const, since: base, retired: false, jump: null },
    { key: 'm-t1', slice: 's-triad', label: 'issue-triad', role: 'implementer' as const, engine: 'antigravity', model: null, state: 'done' as const, since: base, retired: true, jump: null },
    { key: 'm-t2', slice: 's-triad', label: 'issue-triad', role: 'implementer' as const, engine: 'codex', model: null, state: 'done' as const, since: base + 30_000, retired: false, jump: null },
    { key: 'm-qa', slice: 's-qa', label: 'issue-qa', role: 'implementer' as const, engine: 'antigravity', model: null, state: 'done' as const, since: base + 10_000, retired: false, jump: null }
  ]
  const tasks = [
    { id: 't-triad-1', title: '首次尝试失败', summary: '', state: 'failed', members: ['m-t1'], dependsOn: [], at: base, completedAt: base + 20_000 },
    { id: 't-triad-2', priorTaskIds: ['t-triad-1'], title: '解锁后重做通过', summary: '', state: 'done', members: ['m-t2'], dependsOn: [], at: base + 30_000, completedAt: base + 60_000 },
    { id: 't-qa', title: '问答任务', summary: '', state: 'done', members: ['m-qa'], dependsOn: [], at: base + 10_000, completedAt: base + 45_000 }
  ]
  const board: BoardPost[] = [
    { ...postFields, id: 'p-all-chat', sequence: 1, at: base + 500, type: 'message', subject: '广播', body: '同步一下', from: '@main', to: '@all', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
    { ...postFields, id: 'p-t1-disp', sequence: 2, at: base + 1_000, type: 'dispatch', subject: '派发尝试 1', body: '初版', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-t1', taskId: 't-triad-1', dispatchId: 'd-t1', outcome: null },
    { ...postFields, id: 'p-t1-esc', sequence: 3, at: base + 15_000, type: 'escalation', subject: '尝试 1 受阻', body: '缺边界', from: '@implementer', to: '@main', member: 'm-t1', recipient: 'm-main', taskId: 't-triad-1', dispatchId: 'd-t1', outcome: 'blocked' },
    { ...postFields, id: 'p-t1-fail', sequence: 4, at: base + 20_000, type: 'worker_done', subject: '尝试 1 失败', body: '退出', from: '@implementer', to: '@main', member: 'm-t1', recipient: 'm-main', taskId: 't-triad-1', dispatchId: 'd-t1', outcome: 'failed' },
    { ...postFields, id: 'p-t2-disp', sequence: 5, at: base + 30_000, type: 'dispatch', subject: '派发尝试 2', body: '重做', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-t2', taskId: 't-triad-2', dispatchId: 'd-t2', outcome: null },
    { ...postFields, id: 'p-t2-done', sequence: 6, at: base + 35_000, type: 'worker_done', subject: '尝试 2 交卷', body: '已完成', from: '@implementer', to: '@main', member: 'm-t2', recipient: 'm-main', taskId: 't-triad-2', dispatchId: 'd-t2', outcome: 'succeeded' },
    { ...postFields, id: 'p-r3-start', kind: 'review', sequence: null, round: 3, sliceKey: 's-triad', head: 'aaaa3333', at: base + 40_000, type: 'STARTED', subject: '终审发起', body: 'codex', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'PENDING' },
    { ...postFields, id: 'p-r3-fail', kind: 'review', sequence: null, round: 3, sliceKey: 's-triad', head: 'aaaa3333', at: base + 45_000, type: 'REJECTED', subject: 'R3 熔断', body: 'FAIL', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
    { ...postFields, id: 'p-unlock', kind: 'unlock', sequence: null, round: null, sliceKey: 's-triad', head: 'aaaa3333', at: base + 50_000, type: 'CIRCUIT_UNLOCK', subject: '解锁', body: '拆分边界', from: '@main', to: '@project', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
    { ...postFields, id: 'p-r4-start', kind: 'review', sequence: null, round: 4, sliceKey: 's-triad', head: 'aaaa4444', at: base + 52_000, type: 'STARTED', subject: '终审发起 R4', body: 'codex', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'PENDING' },
    { ...postFields, id: 'p-r4-pass', kind: 'review', sequence: null, round: 4, sliceKey: 's-triad', head: 'aaaa4444', at: base + 55_000, type: 'VERIFIED', subject: 'R4 通过', body: 'PASS', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'PASS' },
    { ...postFields, id: 'p-ready', sequence: 7, at: base + 60_000, type: 'handoff', subject: 'PR 就绪', body: '[ready] CI 已全绿', from: '@watch-pr', to: '@main', member: null, recipient: 'm-main', taskId: 't-triad-2', dispatchId: 'd-t2', outcome: null },

    { ...postFields, id: 'p-qa-disp', sequence: 8, at: base + 10_000, type: 'dispatch', subject: '派发问答', body: '开始', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'p-qa-q', sequence: 9, at: base + 12_000, type: 'question', subject: '确认方案', body: '保留虚线吗？', from: '@implementer', to: '@main', member: 'm-qa', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'p-qa-r', sequence: 10, at: base + 14_000, type: 'reply', subject: '回复方案', body: '保留虚线', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'p-qa-done', sequence: 11, at: base + 45_000, type: 'worker_done', subject: '问答完成', body: '交卷', from: '@implementer', to: '@main', member: 'm-qa', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: 'succeeded' }
  ]

  const snap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 65_000,
    slices: [mainSlice, triadSlice, qaSlice],
    roster,
    tasks,
    board
  }

  const plan = buildKeyHandoffPlan(snap)
  const keptIds = new Set(pickKeyHandoffs(snap).map((p) => p.id))
  for (const id of ['p-t2-disp', 'p-t2-done', 'p-r3-fail', 'p-unlock', 'p-r4-pass', 'p-ready', 'p-qa-disp', 'p-qa-q', 'p-qa-r', 'p-qa-done']) {
    assert.ok(keptIds.has(id), `expected key handoff ${id} to be retained`)
  }
  for (const pruned of ['p-all-chat', 'p-t1-disp', 'p-t1-esc', 'p-t1-fail', 'p-r3-start', 'p-r4-start']) {
    assert.ok(!keptIds.has(pruned), `expected noise/prior post ${pruned} to be pruned`)
  }
  const triadThread = plan.threads.find((t) => t.key === 'slice:s-triad')!
  assert.equal(triadThread.hasSyntheticTrunk, false, 'promoted Attempt 2 root must prevent synthetic trunk')
  assert.equal(triadThread.foldedPriorAttempts, 1)
  assert.equal(triadThread.nodes.length, 5, `healthy triad thread must merge companion event to stay at <= 5 nodes, got ${triadThread.nodes.length}`)
  assert.equal(triadThread.nodes[0]!.post.id, 'p-t2-disp')
  assert.equal(triadThread.nodes[0]!.depth, 0)
  assert.ok(triadThread.nodes.some((n) => n.post.id === 'p-t2-done'), 'worker_done must remain visible in healthy triad thread')
  assert.ok(
    triadThread.nodes.find((n) => n.post.id === 'p-r3-fail')?.attachedPosts?.some((p) => p.id === 'p-unlock'),
    'CIRCUIT_UNLOCK must attach onto R3 FAIL node to keep node count <= 5 without dropping details'
  )
  const qaThread = plan.threads.find((t) => t.key === 'slice:s-qa')!
  assert.equal(qaThread.hasSyntheticTrunk, false)
  assert.ok(qaThread.nodes.length <= 5)
  assert.deepEqual(qaThread.openQuestionIds, [])
  assert.equal(qaThread.nodes.find((n) => n.post.id === 'p-qa-r')?.parentId, 'p-qa-q')

  const triadWithoutReadyPlan = buildKeyHandoffPlan({
    ...snap,
    board: board.filter((p) => p.id !== 'p-ready')
  })
  const triadNoReady = triadWithoutReadyPlan.threads.find((t) => t.key === 'slice:s-triad')!
  assert.equal(triadNoReady.nodes.length, 5)
  assert.ok(triadNoReady.nodes.some((n) => n.post.id === 'p-t2-done'))
  assert.ok(triadNoReady.nodes.some((n) => n.post.id === 'p-unlock'))

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const keyCtx = makeStubCtx(snap, { boardHandoffMode: 'key' })
    renderBoard(keyCtx)
    const keyNodes = walk(keyCtx.contentEl as unknown as StubDomNode)
    const triadSection = keyNodes.find((n) => n.dataset.threadKey === 'slice:s-triad')!
    const triadPosts = walk(triadSection).filter((n) => n.className.includes('board-post'))
    assert.equal(triadPosts.length, 5, 'rendered healthy triad thread must have strictly <= 5 board-post nodes')
    const keyText = keyCtx.contentEl.textContent ?? ''
    assert.match(keyText, /已折叠 1 次前序尝试/)
    assert.match(keyText, /已完成/)
    assert.match(keyText, /历史 · 已解除暂停/)
    assert.match(keyText, /拆分边界/)
    assert.match(keyText, /CI 就绪/)
    assert.match(keyText, /提问·已答/)

    const allCtx = makeStubCtx(snap, { boardHandoffMode: 'all' })
    renderBoard(allCtx)
    const allNodes = walk(allCtx.contentEl as unknown as StubDomNode)
    const escPill = walk(allNodes.find((n) => n.dataset.postId === 'p-t1-esc')!).find((n) => n.className.includes('outcome-pill'))
    const failPill = walk(allNodes.find((n) => n.dataset.postId === 'p-t1-fail')!).find((n) => n.className.includes('outcome-pill'))
    assert.equal(escPill?.textContent, '受阻上报·已处理')
    assert.equal(escPill?.dataset.palette, 'neutral')
    assert.equal(failPill?.textContent, '前序失败')
    assert.equal(failPill?.dataset.palette, 'neutral')
  })

  const manySlices: Slice[] = [mainSlice]
  const manyTasks = []
  const manyBoard: BoardPost[] = []
  const manyRoster = [roster[0]!]
  for (let i = 1; i <= 8; i += 1) {
    const sk = `s-m-${i}`
    const mk = `m-m-${i}`
    const tk = `t-m-${i}`
    const isBlockedItem = i === 1
    const isActiveItem = i === 2
    manySlices.push(mkSlice({
      key: sk, label: `wt-${i}`, head: `0000000${i}`, tier: 'L2',
      stage: isBlockedItem ? 3 : isActiveItem ? 1 : 5,
      verify: isBlockedItem || isActiveItem ? 'unknown' : 'pass',
      crossReview: isBlockedItem ? 'fail' : isActiveItem ? 'unknown' : 'pass',
      failures: isBlockedItem ? 3 : 0
    }))
    manyRoster.push({
      key: mk, slice: sk, label: `wt-${i}`, role: 'implementer', engine: 'codex', model: null,
      state: isActiveItem ? 'working' : 'done', since: base + i * 1000, retired: false, jump: null
    })
    manyTasks.push({
      id: tk, title: `任务 ${i}`, summary: '',
      state: isBlockedItem ? 'failed' : isActiveItem ? 'running' : 'done',
      members: [mk], dependsOn: [], at: base + i * 1000, completedAt: isActiveItem ? null : base + i * 1000 + 500
    })
    manyBoard.push(
      { ...postFields, id: `pm-d-${i}`, sequence: i * 2 - 1, at: base + i * 1000, type: 'dispatch', subject: `派发 ${i}`, body: '开始', from: '@main', to: '@implementer', member: 'm-main', recipient: mk, taskId: tk, dispatchId: `dm-${i}`, outcome: null },
      { ...postFields, id: `pm-e-${i}`, sequence: i * 2, at: base + i * 1000 + 500, type: isBlockedItem ? 'escalation' : 'worker_done', subject: `结束 ${i}`, body: '正文', from: '@implementer', to: '@main', member: mk, recipient: 'm-main', taskId: tk, dispatchId: `dm-${i}`, outcome: isBlockedItem ? 'blocked' : 'succeeded' }
    )
  }
  const manySnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 20_000,
    slices: manySlices,
    roster: manyRoster,
    tasks: manyTasks,
    board: manyBoard
  }
  const manyPlan = buildKeyHandoffPlan(manySnap)
  assert.equal(manyPlan.threads.length, 6, 'key mode must cap at 6 threads')
  assert.equal(manyPlan.hiddenThreadCount, 2)
  assert.equal(manyPlan.threads[0]!.key, 'slice:s-m-1', 'blocked thread must sort first')
  assert.equal(manyPlan.threads[1]!.key, 'slice:s-m-2', 'active thread must sort second')

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(manySnap, { boardHandoffMode: 'key' })
    renderBoard(ctx)
    const moreBtn = walk(ctx.contentEl as unknown as StubDomNode).find((n) => n.dataset.action === 'board-show-all-threads')
    assert.ok(moreBtn && moreBtn.textContent === '另有 2 个已完成线程 · 查看全部')
    moreBtn.click()
    assert.equal(ctx.boardHandoffMode, 'all')
    const allThreadSections = walk(ctx.contentEl as unknown as StubDomNode).filter((n) => n.className.includes('board-thread'))
    assert.equal(allThreadSections.length, 8)
  })

  const overflowHealthyBoard: BoardPost[] = [
    { ...postFields, id: 'oh-root', sequence: 1, at: base, type: 'dispatch', subject: '根派发', body: '启动', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'oh-q1', sequence: 2, at: base + 1_000, type: 'question', subject: 'Q1', body: '问题 1', from: '@implementer', to: '@main', member: 'm-qa', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'oh-r1', sequence: 3, at: base + 2_000, type: 'reply', subject: 'A1', body: '回复 1', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'oh-q2', sequence: 4, at: base + 3_000, type: 'question', subject: 'Q2', body: '问题 2', from: '@implementer', to: '@main', member: 'm-qa', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'oh-r2', sequence: 5, at: base + 4_000, type: 'reply', subject: 'A2', body: '回复 2', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'oh-q3', sequence: 6, at: base + 5_000, type: 'question', subject: 'Q3', body: '问题 3', from: '@implementer', to: '@main', member: 'm-qa', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'oh-r3', sequence: 7, at: base + 6_000, type: 'reply', subject: 'A3', body: '回复 3', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-qa', taskId: 't-qa', dispatchId: 'd-qa', outcome: null },
    { ...postFields, id: 'oh-done', sequence: 8, at: base + 7_000, type: 'worker_done', subject: '完成', body: '交卷', from: '@implementer', to: '@main', member: 'm-qa', recipient: 'm-main', taskId: 't-qa', dispatchId: 'd-qa', outcome: 'succeeded' }
  ]
  const overflowHealthyPlan = buildKeyHandoffPlan({
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 8_000,
    slices: [mainSlice, qaSlice],
    roster,
    tasks: [tasks[2]!],
    board: overflowHealthyBoard
  })
  assert.equal(overflowHealthyPlan.threads.length, 1)
  assert.ok(overflowHealthyPlan.threads[0]!.nodes.length <= 5, `healthy thread must cap at <= 5 nodes, got ${overflowHealthyPlan.threads[0]!.nodes.length}`)
  assert.ok(overflowHealthyPlan.threads[0]!.nodes.some((n) => n.post.id === 'oh-root' && n.depth === 0))
  assert.ok(overflowHealthyPlan.threads[0]!.nodes.some((n) => n.post.id === 'oh-done'))
})

test('review regressions: overlapping tasks stay unmerged, non-readonly main never merges, unanswered question/escalation stay open, blocked keeps R1-R4, single colored pill per row, and static stage-3 never pulses active', () => {
  const base = Date.UTC(2026, 11, 17, 12, 0, 0)
  const activeMainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: 'L2', stage: 1, verify: 'unknown', crossReview: 'unknown' })
  const childSlice = mkSlice({ key: 's-child', label: 'issue-par', head: '1234abcd', tier: 'L2', stage: 1, verify: 'unknown', crossReview: 'unknown' })

  const overlapSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 12_000,
    slices: [activeMainSlice, childSlice],
    roster: [
      { key: 'm-a', slice: 's-child', label: 'issue-par', role: 'implementer', engine: 'antigravity', model: null, state: 'done', since: base + 1_000, retired: false, jump: null },
      { key: 'm-b', slice: 's-child', label: 'issue-par', role: 'implementer', engine: 'codex', model: null, state: 'working', since: base + 2_000, retired: false, jump: null },
      { key: 'm-main-1', slice: 's-main', label: 'main', role: 'member', engine: 'codex', model: null, state: 'done', since: base + 1_000, retired: false, jump: null },
      { key: 'm-main-2', slice: 's-main', label: 'main', role: 'member', engine: 'codex', model: null, state: 'done', since: base + 5_000, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-a', title: '并行任务 A', summary: '超时失败', state: 'failed', members: ['m-a'], dependsOn: [], at: base + 1_000, completedAt: base + 10_000 },
      { id: 't-b', title: '并行任务 B', summary: '', state: 'running', members: ['m-b'], dependsOn: [], at: base + 2_000, completedAt: null },
      { id: 't-m1', title: '主树派工 1', summary: '', state: 'failed', members: ['m-main-1'], dependsOn: [], at: base + 1_000, completedAt: base + 3_000 },
      { id: 't-m2', title: '主树派工 2', summary: '', state: 'done', members: ['m-main-2'], dependsOn: [], at: base + 5_000, completedAt: base + 6_000 }
    ]
  }
  const overlapGroups = buildDispatchGroups(overlapSnap)
  assert.deepEqual(overlapGroups.map((g) => g.latest.id), ['t-a', 't-b', 't-m1', 't-m2'])
  assert.ok(overlapGroups.every((g) => g.priorAttempts.length === 0))
  assert.equal(
    resolveEffectiveTaskState(overlapSnap.tasks[0]!, overlapSnap.tasks, overlapSnap.roster, overlapSnap.slices).kind,
    'blocked'
  )
  assert.equal(
    resolveEffectiveTaskState(overlapSnap.tasks[2]!, overlapSnap.tasks, overlapSnap.roster, overlapSnap.slices).kind,
    'blocked'
  )
  const childOnlyOverlap: Snapshot = {
    ...overlapSnap,
    slices: [mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null }), childSlice],
    roster: overlapSnap.roster.slice(0, 2),
    tasks: overlapSnap.tasks.slice(0, 2)
  }
  assert.equal(formatDispatchHeaderCounter(buildDispatchGroups(childOnlyOverlap)), '0 / 2 完成 · 1 需处理')
  assert.equal(pickPrimarySituation(childOnlyOverlap, base + 12_000).kind, 'blocked')

  const qStatusSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 20_000,
    slices: [mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null }), childSlice],
    roster: [
      { key: 'm-main', slice: 's-main', label: 'main', role: 'main', engine: 'antigravity', model: null, state: 'waiting', since: base, retired: false, jump: null },
      { key: 'm-q', slice: 's-child', label: 'issue-par', role: 'implementer', engine: 'codex', model: null, state: 'working', since: base, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-q', title: '提问任务', summary: '', state: 'running', members: ['m-q'], dependsOn: [], at: base, completedAt: null }
    ],
    board: [
      { ...postFields, id: 'pq-disp', sequence: 1, at: base, type: 'dispatch', subject: '派发', body: '启动', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-q', taskId: 't-q', dispatchId: 'dq', outcome: null },
      { ...postFields, id: 'pq-ask', sequence: 2, at: base + 2_000, type: 'question', subject: '请确认', body: '边界要保留吗？', from: '@implementer', to: '@main', member: 'm-q', recipient: 'm-main', taskId: 't-q', dispatchId: 'dq', outcome: null },
      { ...postFields, id: 'pq-status', sequence: 3, at: base + 4_000, type: 'status', subject: '状态', body: '仍在等待回复', from: '@implementer', to: '@main', member: 'm-q', recipient: 'm-main', taskId: 't-q', dispatchId: 'dq', outcome: null }
    ]
  }
  const qThreads = buildBoardThreads(qStatusSnap, qStatusSnap.board, normalizedRoster(qStatusSnap))
  assert.deepEqual(qThreads[0]!.openQuestionIds, ['pq-ask'])
  assert.ok(pickKeyHandoffs(qStatusSnap).some((p) => p.id === 'pq-ask'), 'unanswered question must stay in key handoffs after status update')

  const escRunningSnap: Snapshot = {
    ...qStatusSnap,
    board: [
      qStatusSnap.board[0]!,
      { ...postFields, id: 'pe-esc', sequence: 2, at: base + 2_000, type: 'escalation', subject: '权限受阻', body: '缺少 API 令牌', from: '@implementer', to: '@main', member: 'm-q', recipient: 'm-main', taskId: 't-q', dispatchId: 'dq', outcome: 'blocked' }
    ]
  }
  const escThreads = buildBoardThreads(escRunningSnap, escRunningSnap.board, normalizedRoster(escRunningSnap))
  assert.deepEqual(escThreads[0]!.openQuestionIds, ['pe-esc'])
  assert.equal(buildDispatchGroups(escRunningSnap)[0]!.badge.palette, 'danger')
  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(escRunningSnap, { boardHandoffMode: 'all' })
    renderBoard(ctx)
    const escPost = walk(ctx.contentEl as unknown as StubDomNode).find((n) => n.dataset.postId === 'pe-esc')!
    const escPill = walk(escPost).find((n) => n.className.includes('outcome-pill'))!
    assert.equal(escPill.textContent, '受阻上报')
    assert.equal(escPill.dataset.palette, 'danger')
  })

  const blockedHistorySlice = mkSlice({
    key: 's-blk', label: 'issue-blk', head: 'dddd4444', tier: 'L2', stage: 3, verify: 'pass', crossReview: 'fail', failures: 1
  })
  const blockedHistorySnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 50_000,
    slices: [mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null }), blockedHistorySlice],
    roster: [
      { key: 'm-main', slice: 's-main', label: 'main', role: 'main', engine: 'antigravity', model: null, state: 'waiting', since: base, retired: false, jump: null },
      { key: 'm-blk', slice: 's-blk', label: 'issue-blk', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-blk', title: '连续打回', summary: '', state: 'done', members: ['m-blk'], dependsOn: [], at: base, completedAt: base + 5_000 }
    ],
    board: [
      { ...postFields, id: 'bh-disp', sequence: 1, at: base, type: 'dispatch', subject: '派发', body: '启动', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-blk', taskId: 't-blk', dispatchId: 'db', outcome: null },
      { ...postFields, id: 'bh-r1', kind: 'review', sequence: null, round: 1, sliceKey: 's-blk', head: 'dddd1111', at: base + 10_000, type: 'REJECTED', subject: 'R1 FAIL', body: 'FAIL', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
      { ...postFields, id: 'bh-r2', kind: 'review', sequence: null, round: 2, sliceKey: 's-blk', head: 'dddd2222', at: base + 20_000, type: 'REJECTED', subject: 'R2 FAIL', body: 'FAIL', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
      { ...postFields, id: 'bh-r3', kind: 'review', sequence: null, round: 3, sliceKey: 's-blk', head: 'dddd3333', at: base + 30_000, type: 'REJECTED', subject: 'R3 FAIL', body: 'FAIL', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
      { ...postFields, id: 'bh-unlock', kind: 'unlock', sequence: null, round: null, sliceKey: 's-blk', head: 'dddd3333', at: base + 35_000, type: 'CIRCUIT_UNLOCK', subject: '解锁', body: '修复方向', from: '@main', to: '@project', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
      { ...postFields, id: 'bh-r4', kind: 'review', sequence: null, round: 4, sliceKey: 's-blk', head: 'dddd4444', at: base + 40_000, type: 'REJECTED', subject: 'R4 FAIL', body: 'FAIL', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' }
    ]
  }
  const blockedPlan = buildKeyHandoffPlan(blockedHistorySnap)
  const blockedIds = new Set(blockedPlan.posts.map((p) => p.id))
  for (const id of ['bh-disp', 'bh-r1', 'bh-r2', 'bh-r3', 'bh-unlock', 'bh-r4']) {
    assert.ok(blockedIds.has(id), `blocked thread must keep full failure history including ${id}`)
  }
  assert.ok(blockedPlan.threads[0]!.nodes.length <= 12)

  const passedSlice = mkSlice({
    key: 's-pass', label: 'issue-1a', head: '90a43bc1', tier: 'L3', stage: 3, verify: 'pass', crossReview: 'pass', failures: 0
  })
  const circuitSlice = mkSlice({
    key: 's-circ', label: 'issue-1b', head: '6f8d38d8', tier: 'L3', stage: 3, verify: 'pass', crossReview: 'fail', failures: 3, circuitOpen: true
  })
  const verifiedOnlySlice = mkSlice({
    key: 's-vonly', label: 'issue-vonly', head: '22223333', tier: 'L2', stage: 3, verify: 'pass', crossReview: 'unknown', failures: 0
  })
  const staticStage3Snap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 60_000,
    slices: [mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null }), passedSlice],
    roster: [
      { key: 'm-p', slice: 's-pass', label: 'issue-1a', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-p', title: '双验通过无 PR', summary: '', state: 'done', members: ['m-p'], dependsOn: [], at: base, completedAt: base + 10_000 }
    ],
    timeline: [
      { slice: 's-pass', at: base + 15_000, kind: 'ci-ready', head: '90a43bc1', round: null }
    ]
  }
  assert.equal(hasSliceLiveRunEvidence(staticStage3Snap, passedSlice), false)
  assert.equal(pickPrimarySituation(staticStage3Snap, base + 60_000).kind, 'idle')
  assert.equal(pickPrimarySituation(staticStage3Snap, base + 60_000).title, '全部完成')
  assert.deepEqual(headerStatus(staticStage3Snap), { text: '空闲', tone: 'neutral' })
  assert.equal(resolveSliceStagePalette(verifiedOnlySlice, { ...staticStage3Snap, slices: [verifiedOnlySlice], roster: [], tasks: [] }), 'neutral')
  assert.equal(resolveSliceStagePalette(mkSlice({ key: 's-idle1', label: 'wt-1', stage: 1 }), { ...staticStage3Snap, slices: [], roster: [], tasks: [] }), 'neutral')

  const multiRowSnap: Snapshot = {
    ...staticStage3Snap,
    slices: [mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null }), passedSlice, circuitSlice, verifiedOnlySlice],
    timeline: [
      { slice: 's-pass', at: base + 15_000, kind: 'ci-ready', head: '90a43bc1', round: null }
    ]
  }
  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const isColoredPill = (node: StubDomNode): boolean => {
      const cls = node.className.split(/\s+/)
      const isPill = cls.includes('sb-badge') || cls.includes('proof-chip') || cls.includes('outcome-pill') || cls.includes('member-state')
      const isColored = cls.includes('is-circuit') || cls.includes('is-danger') || cls.includes('is-warn') ||
        cls.includes('is-active') || cls.includes('is-pass') || cls.includes('is-working') || cls.includes('is-blocked')
      return isPill && isColored
    }
    const assertMaxOneColoredPerRow = (root: StubDomNode, label: string) => {
      const rowClasses = ['progress-summary-bar', 'progress-title-row', 'tree-rail-bar', 'progress-row-active', 'progress-row-passed', 'worktree-title-row', 'worktree-meta-row', 'member-top']
      for (const node of walk(root)) {
        const cls = node.className.split(/\s+/)
        if (!rowClasses.some((r) => cls.includes(r))) continue
        const colored = walk(node).filter(isColoredPill)
        assert.ok(colored.length <= 1, `${label}: row .${cls.join('.')} had ${colored.length} colored pills (${colored.map((c) => c.textContent).join(', ')})`)
      }
    }

    const pCtx = makeStubCtx(multiRowSnap)
    pCtx.expandedPassedSlices.add('s-pass')
    renderProgress(pCtx)
    assertMaxOneColoredPerRow(pCtx.contentEl as unknown as StubDomNode, 'progress')
    const pNodes = walk(pCtx.contentEl as unknown as StubDomNode)
    assert.equal(pNodes.filter((n) => n.className.includes('is-active')).length, 0, 'static slices must have zero .is-active elements in Progress')

    const mHost = new StubDomNode('div')
    renderMemberLists(makeStubCtx(multiRowSnap), mHost as unknown as HTMLElement, normalizedRoster(multiRowSnap), [])
    assertMaxOneColoredPerRow(mHost, 'members')
    assert.equal(walk(mHost).filter((n) => n.className.includes('is-active')).length, 0, 'static slices must have zero .is-active elements in Members')

    const nonReadOnlyMainSnap: Snapshot = {
      ...multiRowSnap,
      slices: [mkSlice({ key: 's-main', label: 'main', main: true, head: '11112222', tier: 'L2', stage: 3, verify: 'pass', crossReview: 'pass' })]
    }
    const mMainHost = new StubDomNode('div')
    renderMemberLists(makeStubCtx(nonReadOnlyMainSnap), mMainHost as unknown as HTMLElement, normalizedRoster(nonReadOnlyMainSnap), [])
    assertMaxOneColoredPerRow(mMainHost, 'non-readonly-main-members')
  })
})

test('round-2 review regressions: single rescue only supersedes its own chain, healthy thread keeps worker_done body+detail within <=5 nodes, and waiting tasks stay motionless in inspector and board filter card', () => {
  const base = Date.UTC(2026, 11, 17, 13, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null })
  const childSlice = mkSlice({ key: 's-child', label: 'issue-r2', head: 'abcd1234', tier: 'L2', stage: 1, verify: 'unknown', crossReview: 'unknown' })

  const twoFailOneRescueSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 15_000,
    slices: [mainSlice, childSlice],
    roster: [
      { key: 'm-main', slice: 's-main', label: 'main', role: 'main', engine: 'antigravity', model: null, state: 'waiting', since: base, retired: false, jump: null },
      { key: 'm-a', slice: 's-child', label: 'issue-r2', role: 'implementer', engine: 'antigravity', model: null, state: 'done', since: base + 1_000, retired: false, jump: null },
      { key: 'm-b', slice: 's-child', label: 'issue-r2', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base + 2_000, retired: false, jump: null },
      { key: 'm-c', slice: 's-child', label: 'issue-r2', role: 'implementer', engine: 'codex', model: null, state: 'working', since: base + 12_000, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-a', title: '并行失败 A', summary: 'A 失败', state: 'failed', members: ['m-a'], dependsOn: [], at: base + 1_000, completedAt: base + 10_000 },
      { id: 't-b', title: '并行失败 B', summary: 'B 失败', state: 'failed', members: ['m-b'], dependsOn: [], at: base + 2_000, completedAt: base + 11_000 },
      { id: 't-c', priorTaskIds: ['t-b'], title: '接替 C', summary: '接替 B', state: 'running', members: ['m-c'], dependsOn: [], at: base + 12_000, completedAt: null }
    ],
    board: [
      { ...postFields, id: 'p-a-disp', sequence: 1, at: base + 1_000, type: 'dispatch', subject: '派发 A', body: '启动 A', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-a', taskId: 't-a', dispatchId: 'da', outcome: null },
      { ...postFields, id: 'p-a-fail', sequence: 2, at: base + 10_000, type: 'worker_done', subject: 'A 失败', body: 'A 报错退出', from: '@implementer', to: '@main', member: 'm-a', recipient: 'm-main', taskId: 't-a', dispatchId: 'da', outcome: 'failed' },
      { ...postFields, id: 'p-b-disp', sequence: 3, at: base + 2_000, type: 'dispatch', subject: '派发 B', body: '启动 B', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-b', taskId: 't-b', dispatchId: 'db', outcome: null },
      { ...postFields, id: 'p-b-fail', sequence: 4, at: base + 11_000, type: 'worker_done', subject: 'B 失败', body: 'B 报错退出', from: '@implementer', to: '@main', member: 'm-b', recipient: 'm-main', taskId: 't-b', dispatchId: 'db', outcome: 'failed' },
      { ...postFields, id: 'p-c-disp', sequence: 5, at: base + 12_000, type: 'dispatch', subject: '派发 C', body: '接替 B', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-c', taskId: 't-c', dispatchId: 'dc', outcome: null }
    ]
  }

  const r2Groups = buildDispatchGroups(twoFailOneRescueSnap)
  assert.equal(r2Groups.length, 2)
  assert.deepEqual(r2Groups[0]!.taskIds, ['t-a'])
  assert.equal(r2Groups[0]!.badge.label, '受阻')
  assert.equal(r2Groups[0]!.badge.palette, 'danger')
  assert.equal(r2Groups[0]!.needsAttention, true)
  assert.deepEqual(r2Groups[1]!.taskIds, ['t-b', 't-c'])
  assert.equal(r2Groups[1]!.priorAttempts.length, 1)
  assert.equal(r2Groups[1]!.priorAttempts[0]!.task.id, 't-b')
  assert.equal(r2Groups[1]!.badge.palette, 'active')
  assert.equal(
    resolveEffectiveTaskState(twoFailOneRescueSnap.tasks[0]!, twoFailOneRescueSnap.tasks, twoFailOneRescueSnap.roster, twoFailOneRescueSnap.slices).kind,
    'blocked'
  )
  assert.equal(
    resolveEffectiveTaskState(twoFailOneRescueSnap.tasks[1]!, twoFailOneRescueSnap.tasks, twoFailOneRescueSnap.roster, twoFailOneRescueSnap.slices).kind,
    'superseded'
  )
  assert.equal(formatDispatchHeaderCounter(r2Groups), '0 / 2 完成 · 1 需处理 · 含 1 次接替')
  assert.equal(pickPrimarySituation(twoFailOneRescueSnap, base + 15_000).kind, 'blocked')
  const r2KeyIds = new Set(pickKeyHandoffs(twoFailOneRescueSnap).map((p) => p.id))
  assert.ok(r2KeyIds.has('p-a-fail'), 'unrescued failure A must stay visible in key handoffs')
  assert.ok(r2KeyIds.has('p-c-disp'))

  const healthyOrderSlice = mkSlice({ key: 's-ho', label: 'issue-ho', head: 'face4444', tier: 'L2', stage: 5, verify: 'pass', crossReview: 'pass', failures: 0 })
  const healthyOrderSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 70_000,
    slices: [mainSlice, healthyOrderSlice],
    roster: [
      { key: 'm-main', slice: 's-main', label: 'main', role: 'main', engine: 'antigravity', model: null, state: 'waiting', since: base, retired: false, jump: null },
      { key: 'm-ho', slice: 's-ho', label: 'issue-ho', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-ho', title: '健康全链路', summary: '', state: 'done', members: ['m-ho'], dependsOn: [], at: base, completedAt: base + 50_000 }
    ],
    board: [
      { ...postFields, id: 'ho-disp', sequence: 1, at: base, type: 'dispatch', subject: '派发', body: '启动实现', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-ho', taskId: 't-ho', dispatchId: 'dho', outcome: null },
      { ...postFields, id: 'ho-r3', kind: 'review', sequence: null, round: 3, sliceKey: 's-ho', head: 'face3333', at: base + 20_000, type: 'REJECTED', subject: 'R3 熔断', body: 'FAIL', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL' },
      { ...postFields, id: 'ho-unlock', kind: 'unlock', sequence: null, round: null, sliceKey: 's-ho', head: 'face3333', at: base + 30_000, type: 'CIRCUIT_UNLOCK', subject: '解锁', body: '重构状态划分', from: '@main', to: '@project', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null },
      { ...postFields, id: 'ho-r4', kind: 'review', sequence: null, round: 4, sliceKey: 's-ho', head: 'face4444', at: base + 40_000, type: 'VERIFIED', subject: 'R4 通过', body: 'PASS', from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'PASS' },
      { ...postFields, id: 'ho-done', sequence: 2, at: base + 50_000, truncated: true, type: 'worker_done', subject: '最终交卷', body: '完整交卷摘要：已完成全部测试与验单', from: '@implementer', to: '@main', member: 'm-ho', recipient: 'm-main', taskId: 't-ho', dispatchId: 'dho', outcome: 'succeeded' },
      { ...postFields, id: 'ho-ready', sequence: 3, at: base + 60_000, type: 'handoff', subject: 'PR 就绪', body: '[ready] CI 全绿待合并', from: '@watch-pr', to: '@main', member: null, recipient: 'm-main', taskId: 't-ho', dispatchId: 'dho', outcome: null }
    ]
  }
  const hoPlan = buildKeyHandoffPlan(healthyOrderSnap)
  assert.equal(hoPlan.threads.length, 1)
  assert.ok(hoPlan.threads[0]!.nodes.length <= 5, `healthy thread must stay <= 5 nodes, got ${hoPlan.threads[0]!.nodes.length}`)
  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    let openedDetailId: string | null = null
    const ctx = makeStubCtx(healthyOrderSnap, {
      boardHandoffMode: 'key',
      openPostDetail: (post) => { openedDetailId = post.id }
    })
    renderBoard(ctx)
    const nodes = walk(ctx.contentEl as unknown as StubDomNode)
    const postArticles = nodes.filter((n) => n.className.includes('board-post'))
    assert.equal(postArticles.length, 5)
    const text = ctx.contentEl.textContent ?? ''
    assert.match(text, /完整交卷摘要：已完成全部测试与验单/, 'key mode must retain current worker_done body')
    assert.match(text, /历史 · 已解除暂停/, 'key mode must retain merged unlock summary')
    assert.match(text, /重构状态划分/, 'key mode must retain merged unlock body')
    const detailBtn = nodes.find((n) => n.tagName.toLowerCase() === 'button' && n.textContent === '已截断 · 查看完整内容')
    assert.ok(detailBtn, 'truncated worker_done must retain detail entry in key mode')
    detailBtn.click()
    assert.equal(openedDetailId, 'ho-done')
  })

  const waitingBaseSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 20_000,
    slices: [mainSlice, mkSlice({ key: 's-wait', label: 'issue-wait', head: '55556666', tier: 'L2', stage: 1, verify: 'unknown', crossReview: 'unknown' })],
    roster: [
      { key: 'm-main', slice: 's-main', label: 'main', role: 'main', engine: 'antigravity', model: null, state: 'waiting', since: base, retired: false, jump: null },
      { key: 'm-wait', slice: 's-wait', label: 'issue-wait', role: 'implementer', engine: 'codex', model: null, state: 'waiting', since: base, retired: false, jump: null }
    ],
    tasks: [
      { id: 't-wait', title: '等待确认边界', summary: '等待答复', state: 'waiting', members: ['m-wait'], dependsOn: [], at: base, completedAt: null }
    ],
    board: [
      { ...postFields, id: 'w-disp', sequence: 1, at: base, type: 'dispatch', subject: '派发等待任务', body: '先确认', from: '@main', to: '@implementer', member: 'm-main', recipient: 'm-wait', taskId: 't-wait', dispatchId: 'dw', outcome: null }
    ]
  }
  assert.deepEqual(taskStateBadge(waitingBaseSnap.tasks[0]!), { label: '等待中', tone: 'neutral', kind: 'waiting' })
  assert.deepEqual(headerStatus(waitingBaseSnap), { text: '等待中', tone: 'neutral' })
  const waitNoQGroups = buildDispatchGroups(waitingBaseSnap)
  assert.equal(waitNoQGroups[0]!.badge.label, '等待中')
  assert.equal(waitNoQGroups[0]!.badge.palette, 'neutral')

  const waitingWithQSnap: Snapshot = {
    ...waitingBaseSnap,
    board: [
      ...waitingBaseSnap.board,
      { ...postFields, id: 'w-q', sequence: 2, at: base + 5_000, type: 'question', subject: '边界确认', body: '是否拆表？', from: '@implementer', to: '@main', member: 'm-wait', recipient: 'm-main', taskId: 't-wait', dispatchId: 'dw', outcome: null }
    ]
  }
  const waitQGroups = buildDispatchGroups(waitingWithQSnap)
  assert.equal(waitQGroups[0]!.badge.label, '待回复')
  assert.equal(waitQGroups[0]!.badge.palette, 'warn')
  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const inspectorNoQ = new StubDomNode('aside')
    renderCanvasInspector(makeStubCtx(waitingBaseSnap, { ui: initialUiState('board') }), inspectorNoQ as unknown as HTMLElement, null, null)
    assert.equal(walk(inspectorNoQ).filter((n) => n.className.includes('live-pulse-dot')).length, 0, 'waiting task without question must not pulse')

    const boardCtx = makeStubCtx(waitingWithQSnap, {
      boardTaskFilter: { ids: ['t-wait'], label: '等待确认边界' }
    })
    renderBoard(boardCtx)
    const boardNodes = walk(boardCtx.contentEl as unknown as StubDomNode)
    const filterCard = boardNodes.find((n) => n.dataset.situationKind === 'task-filter')!
    const filterBadge = walk(filterCard).find((n) => n.className.includes('sb-badge'))!
    assert.equal(filterBadge.textContent, '待回复')
    assert.equal(filterBadge.dataset.palette, 'warn')
    assert.equal(walk(filterCard).filter((n) => n.className.includes('live-pulse-dot')).length, 0, 'filtered waiting task banner must not pulse active')
  })
})

test('round-3 review regressions: lossless companion compaction preserves answered Q&A across 5-event, 6-event, and 8-event rescued lifecycles within <=5 nodes without eviction overshoot', async (t) => {
  const base = Date.UTC(2026, 11, 17, 15, 0, 0)
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null })
  const qaSlicePreReady = mkSlice({
    key: 's-qa6', label: 'issue-20', head: 'abcd1234', verifyHead: 'abcd1234', receiptHead: 'abcd1234',
    tier: 'L2', stage: 3, verify: 'pass', crossReview: 'pass', review: 1, failures: 0, unlocksUsed: 0
  })
  const roster = [
    { key: 'm-main', slice: 's-main', label: 'main', role: 'main' as const, engine: 'antigravity', model: null, state: 'waiting' as const, since: base, retired: false, jump: null },
    { key: 'm-impl', slice: 's-qa6', label: 'issue-20', role: 'implementer' as const, engine: 'codex', model: null, state: 'done' as const, since: base, retired: false, jump: null }
  ]
  const tasks = [
    { id: 't-qa6', title: '常规问答交付', summary: '', state: 'succeeded', members: ['m-impl'], dependsOn: [], at: base + 1_000, completedAt: base + 20_000 }
  ]
  const pDispatch: BoardPost = {
    ...postFields, id: 'qa6-disp', sequence: 1, at: base + 1_000, type: 'dispatch',
    subject: '派发任务', body: '启动实现', from: '@main', to: '@implementer',
    member: 'm-main', recipient: 'm-impl', taskId: 't-qa6', dispatchId: 'd-qa6', outcome: null
  }
  const pQuestion: BoardPost = {
    ...postFields, id: 'qa6-q', sequence: 2, at: base + 2_000, type: 'question',
    subject: '样式确认', body: '保留虚线边框吗？', from: '@implementer', to: '@main',
    member: 'm-impl', recipient: 'm-main', taskId: 't-qa6', dispatchId: 'd-qa6', outcome: null
  }
  const pReply: BoardPost = {
    ...postFields, id: 'qa6-r', sequence: 3, at: base + 3_000, type: 'reply',
    subject: '回复样式', body: '请保留虚线边框', from: '@main', to: '@implementer',
    member: 'm-main', recipient: 'm-impl', taskId: 't-qa6', dispatchId: 'd-qa6', outcome: null
  }
  const pR1Pass: BoardPost = {
    ...postFields, id: 'qa6-r1', kind: 'review', sequence: null, round: 1, sliceKey: 's-qa6', head: 'abcd1234',
    at: base + 17_000, type: 'VERIFIED', subject: '终审 R1', body: 'PASS',
    from: '@reviewer', to: '@project', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'PASS'
  }
  const pDone: BoardPost = {
    ...postFields, id: 'qa6-done', sequence: 20, at: base + 20_000, truncated: true, type: 'worker_done',
    subject: '完成交付', body: '交卷摘要：单测与验单全部通过', from: '@implementer', to: '@main',
    member: 'm-impl', recipient: 'm-main', taskId: 't-qa6', dispatchId: 'd-qa6', outcome: 'succeeded'
  }
  const pReady: BoardPost = {
    ...postFields, id: 'qa6-ready', sequence: 23, at: base + 23_000, type: 'handoff',
    subject: 'CI 状态', body: '[ready] CI 全绿可合并', from: '@watch-pr', to: '@main',
    member: null, recipient: 'm-main', taskId: 't-qa6', dispatchId: 'd-qa6', outcome: null
  }

  const snap5: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 21_000,
    slices: [mainSlice, qaSlicePreReady],
    roster,
    tasks,
    threads: [{ id: 'th-qa6', subject: pQuestion.body, posts: [pQuestion.id, pReply.id] }],
    board: [pDispatch, pQuestion, pReply, pR1Pass, pDone]
  }
  const snap6: Snapshot = {
    ...snap5,
    at: base + 25_000,
    slices: [mainSlice, { ...qaSlicePreReady, stage: 5 }],
    board: [pDispatch, pQuestion, pReply, pR1Pass, pDone, pReady]
  }

  const plan5 = buildKeyHandoffPlan(snap5)
  assert.equal(plan5.threads.length, 1)
  assert.equal(plan5.threads[0]!.hasSyntheticTrunk, false)
  assert.equal(plan5.threads[0]!.nodes.length, 5)
  assert.equal(plan5.attachedByPostId.size, 0)

  const plan6 = buildKeyHandoffPlan(snap6)
  assert.equal(plan6.threads.length, 1)
  assert.equal(plan6.threads[0]!.hasSyntheticTrunk, false)
  assert.equal(plan6.threads[0]!.nodes.length, 5)
  assert.deepEqual(
    plan6.threads[0]!.nodes.map((n) => n.post.id),
    ['qa6-disp', 'qa6-q', 'qa6-r1', 'qa6-done', 'qa6-ready']
  )
  assert.deepEqual(
    plan6.attachedByPostId.get('qa6-q')?.map((p) => p.id),
    ['qa6-r'],
    '6-event lifecycle must attach reply onto question rather than evicting Q&A'
  )
  assert.equal(plan6.posts.length, 6)

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const ctx = makeStubCtx(snap5, { boardHandoffMode: 'key' })
    renderBoard(ctx)
    const nodes5 = walk(ctx.contentEl as unknown as StubDomNode)
    assert.equal(nodes5.filter((n) => n.className.includes('board-thread-trunk')).length, 0)
    assert.deepEqual(
      nodes5.filter((n) => n.className.includes('board-post')).map((n) => n.dataset.postId),
      ['qa6-disp', 'qa6-q', 'qa6-r', 'qa6-r1', 'qa6-done']
    )
    const text5 = ctx.contentEl.textContent ?? ''
    assert.match(text5, /保留虚线边框吗？/)
    assert.match(text5, /请保留虚线边框/)
    assert.match(text5, /提问·已答/)
    assert.match(text5, /回复/)
    assert.match(text5, /交卷摘要：单测与验单全部通过/)

    ctx.snapshot = { ...snap6, revision: snap5.revision + 1 }
    renderBoard(ctx)
    const nodes6 = walk(ctx.contentEl as unknown as StubDomNode)
    assert.equal(nodes6.filter((n) => n.className.includes('board-thread-trunk')).length, 0)
    const posts6 = nodes6.filter((n) => n.className.includes('board-post'))
    assert.equal(posts6.length, 5)
    assert.deepEqual(
      posts6.map((n) => n.dataset.postId),
      ['qa6-disp', 'qa6-q', 'qa6-r1', 'qa6-done', 'qa6-ready']
    )
    const qArticle6 = posts6.find((n) => n.dataset.postId === 'qa6-q')!
    const qPill6 = walk(qArticle6).find((n) => n.className.includes('outcome-pill'))!
    assert.equal(qPill6.textContent, '提问·已答')
    const attachedReply6 = walk(qArticle6).find((n) => n.dataset.attachedPostId === 'qa6-r')!
    assert.ok(attachedReply6, 'reply must render inside .post-attached-list on question post')
    const replyTag6 = walk(attachedReply6).find((n) => n.className.includes('post-attached-tag'))!
    assert.equal(replyTag6.textContent, '回复')
    const text6 = ctx.contentEl.textContent ?? ''
    assert.match(text6, /保留虚线边框吗？/)
    assert.match(text6, /请保留虚线边框/)
    assert.match(text6, /交卷摘要：单测与验单全部通过/)
    assert.match(text6, /\[ready\] CI 全绿可合并/)
    assert.match(text6, /CI 就绪/)
  })

  const pR3Fail: BoardPost = {
    ...postFields, id: 'qa8-r3', kind: 'review', sequence: null, round: 3, sliceKey: 's-qa6', head: 'abcd0003',
    at: base + 8_000, type: 'REJECTED', subject: 'R3 熔断', body: 'FAIL',
    from: '@reviewer', to: '@project', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL'
  }
  const pUnlock: BoardPost = {
    ...postFields, id: 'qa8-unlock', kind: 'unlock', sequence: null, round: null, sliceKey: 's-qa6', head: 'abcd0003',
    at: base + 10_000, type: 'CIRCUIT_UNLOCK', subject: '解除熔断', body: '先无损合并再裁剪',
    from: '@main', to: '@project', member: 'm-main', recipient: null, taskId: null, dispatchId: null, outcome: null
  }
  const pR4Pass: BoardPost = {
    ...postFields, id: 'qa8-r4', kind: 'review', sequence: null, round: 4, sliceKey: 's-qa6', head: 'abcd1234',
    at: base + 17_000, type: 'VERIFIED', subject: 'R4 通过', body: 'PASS',
    from: '@reviewer', to: '@project', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'PASS'
  }
  const snap8: Snapshot = {
    ...snap6,
    slices: [mainSlice, { ...qaSlicePreReady, stage: 5, review: 4, unlocksUsed: 1 }],
    board: [pDispatch, pQuestion, pReply, pR3Fail, pUnlock, pR4Pass, pDone, pReady]
  }

  function compactFixture(snapshot: Snapshot) {
    const thread = buildBoardThreads(snapshot, newestBoard(snapshot), roster)[0]
    assert.ok(thread)
    return compactKeyThreadStage1(thread, {
      snapshot,
      roster,
      dispatchGroups: buildDispatchGroups(snapshot),
      effectiveTaskKind: new Map(snapshot.tasks.map((task) =>
        [task.id, resolveEffectiveTaskState(task, snapshot.tasks, roster, snapshot.slices).kind]
      )),
      priorTaskIds: new Set(),
      situationPostId: pickPrimarySituation(snapshot, snapshot.at ?? 0).postId
    })
  }

  for (const snapshot of [snap6, snap8]) {
    await t.test(`Stage 1 keeps every candidate in the ${snapshot.board.length}-event lifecycle`, () => {
      const stage = compactFixture(snapshot)
      const attached = [...stage.attachedByHostId.values()].flat()
      assert.equal(stage.initialCandidateCount, snapshot.board.length)
      assert.equal(stage.cap, HEALTHY_THREAD_NODE_CAP)
      assert.ok(stage.keptIds.size <= HEALTHY_THREAD_NODE_CAP)
      assert.equal(stage.keptIds.size + attached.length, stage.initialCandidateCount)
      assert.deepEqual(
        [...stage.keptIds, ...attached.map((post) => post.id)].sort(),
        snapshot.board.map((post) => post.id).sort()
      )
      for (const hostId of stage.attachedByHostId.keys()) assert.ok(stage.keptIds.has(hostId))
      const evicted = evictKeyThreadStage2(stage)
      assert.deepEqual(evicted.keptIds, stage.keptIds)
      assert.deepEqual(evicted.attachedByHostId, stage.attachedByHostId)
    })
  }

  const plan8 = buildKeyHandoffPlan(snap8)
  assert.equal(plan8.threads.length, 1)
  assert.equal(plan8.threads[0]!.hasSyntheticTrunk, false)
  assert.equal(plan8.threads[0]!.nodes.length, 5)
  assert.equal(plan8.posts.length, 8, 'all 8 causal lifecycle posts must be preserved losslessly in plan.posts')

  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    let openedId: string | null = null
    const ctx8 = makeStubCtx(snap8, {
      boardHandoffMode: 'key',
      openPostDetail: (p) => { openedId = p.id }
    })
    renderBoard(ctx8)
    const nodes8 = walk(ctx8.contentEl as unknown as StubDomNode)
    assert.equal(nodes8.filter((n) => n.className.includes('board-thread-trunk')).length, 0)
    const posts8 = nodes8.filter((n) => n.className.includes('board-post'))
    assert.equal(posts8.length, 5, '8-event rescued Q&A lifecycle must compact to <= 5 board-post nodes')
    const text8 = ctx8.contentEl.textContent ?? ''
    assert.match(text8, /保留虚线边框吗？/)
    assert.match(text8, /请保留虚线边框/)
    assert.match(text8, /提问·已答/)
    assert.match(text8, /回复/)
    assert.match(text8, /历史 · 已解除暂停/)
    assert.match(text8, /先无损合并再裁剪/)
    assert.match(text8, /R4/)
    assert.match(text8, /独立审查通过/)
    assert.match(text8, /执行者已回报/)
    assert.ok(nodes8.some((node) => node.attributes['data-icon'] === 'reported' &&
      node.parentNode?.textContent === '执行者已回报'))
    assert.match(text8, /交卷摘要：单测与验单全部通过/)
    assert.match(text8, /\[ready\] CI 全绿可合并/)
    assert.match(text8, /CI 就绪/)
    const detailBtn8 = nodes8.find((n) => n.tagName.toLowerCase() === 'button' && n.textContent === '已截断 · 查看完整内容')
    assert.ok(detailBtn8, 'attached truncated worker_done must retain its detail button in 8-event compacted view')
    detailBtn8.click()
    assert.equal(openedId, 'qa6-done')
  })

  const openOverflowBoard: BoardPost[] = [
    pDispatch,
    ...Array.from({ length: 13 }, (_, idx) => ({
      ...postFields,
      id: `open-q-${idx + 1}`,
      sequence: idx + 2,
      at: base + (idx + 2) * 1_000,
      type: 'question',
      subject: `未答问题 ${idx + 1}`,
      body: `待答正文 ${idx + 1}`,
      from: '@implementer',
      to: '@main',
      member: 'm-impl',
      recipient: 'm-main',
      taskId: 't-qa6',
      dispatchId: 'd-qa6',
      outcome: null
    }))
  ]
  const openOverflowSnapshot = {
    ...snap5,
    tasks: [{ ...tasks[0]!, state: 'waiting', completedAt: null }],
    board: openOverflowBoard
  }
  await t.test('Stage 2 evicts only enough unmergeable leaves to reach the blocked cap', () => {
    const stage = compactFixture(openOverflowSnapshot)
    assert.equal(stage.cap, BLOCKED_THREAD_NODE_CAP)
    assert.equal(stage.keptIds.size, openOverflowBoard.length)
    assert.equal(stage.initialCandidateCount, openOverflowBoard.length)
    assert.equal(stage.attachedByHostId.size, 0)
    const evicted = evictKeyThreadStage2(stage)
    assert.equal(evicted.keptIds.size, BLOCKED_THREAD_NODE_CAP)
    assert.deepEqual(
      [...evicted.keptIds].sort(),
      [pDispatch.id, ...openOverflowBoard.slice(3).map((post) => post.id)].sort()
    )
    assert.equal(stage.keptIds.size, openOverflowBoard.length)
  })
  const openOverflowPlan = buildKeyHandoffPlan(openOverflowSnapshot)
  assert.equal(openOverflowPlan.threads[0]!.nodes.length, 12, 'single-victim trimUpToTier must stop at exact cap without overshooting')

  const stage1Slice = mkSlice({
    key: 's-ev-live', label: 'issue-20', head: 'abcd1234', verifyHead: null, receiptHead: null,
    tier: 'L2', stage: 1, verify: 'unknown', crossReview: 'unknown', review: null, implementation: 1, failures: 0, unlocksUsed: 0
  })
  const workingWorker = {
    key: 'm-ev', slice: 's-ev-live', role: 'implementer' as const, engine: 'codex', model: null,
    label: 'issue-20', state: 'working' as const, retired: false, since: base, jump: null
  }
  const runningTask = {
    id: 't-ev', state: 'running', members: ['m-ev'], at: base, completedAt: null, title: '实现', summary: '', dependsOn: []
  }
  const evWorkingSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    revision: 1,
    at: base,
    slices: [stage1Slice],
    roster: [workingWorker],
    tasks: [runningTask]
  }
  const evWaitingSnap: Snapshot = {
    ...evWorkingSnap,
    revision: 2,
    at: base + 10_000,
    roster: [{ ...workingWorker, state: 'waiting' }]
  }
  const evDoneSnap: Snapshot = {
    ...evWorkingSnap,
    revision: 3,
    at: base + 20_000,
    roster: [{ ...workingWorker, state: 'done' }],
    tasks: [{ ...runningTask, state: 'succeeded', completedAt: base + 20_000 }]
  }
  withStubDocument(() => {
    const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
    const mountedInspector = new StubDomNode('aside')
    const evCtx = makeStubCtx(evWorkingSnap, { inspectorState: openedInspector('evidence'), inspectorSliceKey: 's-ev-live' })
    const readStagePill = (el: StubDomNode): [string | undefined, boolean, boolean] => {
      const titleRow = walk(el).find((n) => n.className.includes('inspector-slice-title-row'))!
      const dot = walk(titleRow).find((n) => n.className.includes('thread-dot'))!
      const badge = walk(titleRow).find((n) => n.className.includes('sb-badge'))!
      return [
        badge.dataset.palette,
        walk(badge).some((n) => n.className === 'live-pulse-dot'),
        dot.className.includes('is-active')
      ]
    }
    renderCanvasInspector(evCtx, mountedInspector as unknown as HTMLElement, null, null)
    assert.deepEqual(readStagePill(mountedInspector), ['active', true, true])

    evCtx.snapshot = evWaitingSnap
    renderCanvasInspector(evCtx, mountedInspector as unknown as HTMLElement, null, null)
    assert.deepEqual(readStagePill(mountedInspector), ['neutral', false, false], 'mounted evidence inspector must stop pulsing on working -> waiting')

    evCtx.snapshot = evDoneSnap
    renderCanvasInspector(evCtx, mountedInspector as unknown as HTMLElement, null, null)
    assert.deepEqual(readStagePill(mountedInspector), ['neutral', false, false], 'mounted evidence inspector must stay motionless on waiting -> done')

    evCtx.snapshot = { ...evWorkingSnap, revision: 4 }
    renderCanvasInspector(evCtx, mountedInspector as unknown as HTMLElement, null, null)
    assert.deepEqual(readStagePill(mountedInspector), ['active', true, true], 'mounted evidence inspector must resume live pulse when work resumes')
  })
})

test('round-5 review regressions: full-DAG analysis preserves fan-in [B,C]->D, sequential fan-out A->[B,C], and co-prerequisite failures on the same child worktree', () => {
  const base = Date.UTC(2026, 11, 16, 10, 0, 0)
  const workspace = 'repo::/tmp/issue-20'
  const rawTasks = ([
    ['B', '单元测试', [] as string[]],
    ['C', '界面检查', [] as string[]],
    ['D', '汇总结果', ['B', 'C']]
  ] as const).map(([id, title, deps], idx) => ({
    id,
    title,
    deps: [...deps],
    status: idx === 2 ? 'running' : 'succeeded',
    created_at: base + idx * 120_000,
    completed_at: idx === 2 ? null : base + idx * 120_000 + 90_000
  }))
  const members: MemberObservation[] = rawTasks.map(({ id, status }) => ({
    workspace,
    dispatch: `d-${id}`,
    run: 'run1',
    task: id,
    handles: [id],
    session: null,
    terminal: null,
    role: 'implementer',
    state: status === 'running' ? 'working' : 'done',
    since: base,
    modelEvidence: { observed: { engine: 'codex', model: null, effort: null } },
    endpoint: null,
    owner: null,
    settled: status !== 'running'
  }))
  const run: RunObservation = {
    id: 'run1',
    goal: '交付',
    at: base,
    coordinator: 'coord',
    exclusive: true,
    foreignHandles: new Set<string>(),
    waitingGate1: [],
    taskWorkspaces: new Set([workspace]),
    tasks: rawTasks,
    members
  }
  const rows = rawTasks.flatMap(({ id, title, completed_at, created_at }, idx) => {
    const payload = { taskId: id, dispatchId: `d-${id}` }
    const dispatchRow: Record<string, unknown> = {
      sequence: idx * 2 + 1,
      created_at,
      from_handle: 'coord',
      to_handle: id,
      type: 'dispatch',
      subject: title,
      body: title,
      payload
    }
    return [
      dispatchRow,
      ...(completed_at
        ? [{
            sequence: idx * 2 + 2,
            created_at: completed_at,
            from_handle: id,
            to_handle: 'coord',
            type: 'worker_done',
            subject: title,
            body: `${title}完成`,
            payload: { ...payload, outcome: 'succeeded' }
          }]
        : [])
    ]
  })
  const view = swarmView(
    { state: 'available', runs: [run], runCount: 1, members },
    run.id,
    new Map([[workspace, { label: 'issue-20', path: null, runScope: 'current', jump: null }]]),
    parseMetrics({ text: '', partial: false }),
    new Map([[run.id, rows]]),
    (k) => k,
    true
  )
  const slice = mkSlice({
    key: workspace, label: 'issue-20', main: false, stage: 1, tier: 'L2',
    verify: 'unknown', crossReview: 'unknown', head: 'abcd1234', verifyHead: null, receiptHead: null,
    runScope: 'current', review: null, implementation: 1, failures: 0, unlocksUsed: 0
  })
  const fanInSnap: Snapshot = {
    ...emptySnapshot(),
    ...view,
    availability: 'ready',
    at: base + 300_000,
    slices: [slice]
  }
  const fanInGroups = buildDispatchGroups(fanInSnap)
  assert.deepEqual(
    fanInGroups.map((g) => g.taskIds),
    [['task:run1:B'], ['task:run1:C'], ['task:run1:D']],
    'two succeeded co-prerequisites of summary task D must remain 3 independent dispatch groups'
  )
  assert.ok(fanInGroups.every((g) => g.priorAttempts.length === 0))
  assert.equal(formatDispatchHeaderCounter(fanInGroups), '0 / 3 完成 · 2 待验审')
  const fanInPlan = buildKeyHandoffPlan(fanInSnap)
  assert.equal(fanInPlan.posts.length, 5, 'all 5 posts across B, C, and D must be preserved in key handoffs')
  assert.deepEqual(
    fanInPlan.posts.map((p) => p.body),
    ['汇总结果', '界面检查完成', '界面检查', '单元测试完成', '单元测试']
  )

  const fanOutSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 100_000,
    slices: [slice],
    roster: [
      { key: 'm-fan-a', slice: workspace, label: 'issue-20', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base, retired: false, jump: null },
      { key: 'm-fan-b', slice: workspace, label: 'issue-20', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base + 20_000, retired: false, jump: null },
      { key: 'm-fan-c', slice: workspace, label: 'issue-20', role: 'implementer', engine: 'codex', model: null, state: 'working', since: base + 50_000, retired: false, jump: null }
    ],
    tasks: [
      { id: 'fan-a', title: '底座实现', summary: '', state: 'succeeded', members: ['m-fan-a'], dependsOn: [], at: base, completedAt: base + 15_000 },
      { id: 'fan-b', title: '单元测试', summary: '', state: 'succeeded', members: ['m-fan-b'], dependsOn: ['fan-a'], at: base + 20_000, completedAt: base + 40_000 },
      { id: 'fan-c', title: '界面检查', summary: '', state: 'running', members: ['m-fan-c'], dependsOn: ['fan-a'], at: base + 50_000, completedAt: null }
    ]
  }
  const fanOutGroups = buildDispatchGroups(fanOutSnap)
  assert.deepEqual(fanOutGroups.map((g) => g.taskIds), [['fan-a'], ['fan-b'], ['fan-c']])
  assert.ok(fanOutGroups.every((g) => g.priorAttempts.length === 0))

  const failedCoPrereqSnap: Snapshot = {
    ...emptySnapshot(),
    availability: 'ready',
    at: base + 100_000,
    slices: [slice],
    roster: [
      { key: 'm-cp-b1', slice: workspace, label: 'issue-20', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base, retired: false, jump: null },
      { key: 'm-cp-c', slice: workspace, label: 'issue-20', role: 'implementer', engine: 'codex', model: null, state: 'done', since: base + 20_000, retired: false, jump: null },
      { key: 'm-cp-d', slice: workspace, label: 'issue-20', role: 'implementer', engine: 'codex', model: null, state: 'waiting', since: base + 45_000, retired: false, jump: null }
    ],
    tasks: [
      { id: 'cp-b1', title: '单元测试', summary: '断言失败', state: 'failed', members: ['m-cp-b1'], dependsOn: [], at: base, completedAt: base + 15_000 },
      { id: 'cp-c', title: '界面检查', summary: '', state: 'succeeded', members: ['m-cp-c'], dependsOn: [], at: base + 20_000, completedAt: base + 40_000 },
      { id: 'cp-d', title: '汇总结果', summary: '', state: 'pending', members: ['m-cp-d'], dependsOn: ['cp-b1', 'cp-c'], at: base + 45_000, completedAt: null }
    ]
  }
  const coPrereqGroups = buildDispatchGroups(failedCoPrereqSnap)
  assert.deepEqual(coPrereqGroups.map((g) => g.taskIds), [['cp-b1'], ['cp-c'], ['cp-d']])
  assert.equal(coPrereqGroups[0]!.badge.palette, 'danger', 'sibling prerequisite C must not swallow failed co-prerequisite B1')

  const rescuedCoPrereqGroups = buildDispatchGroups({
    ...failedCoPrereqSnap,
    roster: [
      ...failedCoPrereqSnap.roster,
      { key: 'm-cp-b2', slice: workspace, label: 'issue-20', role: 'implementer', engine: 'codex', model: null, state: 'working', since: base + 55_000, retired: false, jump: null }
    ],
    tasks: [
      ...failedCoPrereqSnap.tasks,
      { id: 'cp-b2', priorTaskIds: ['cp-b1'], title: '重跑单元测试', summary: '', state: 'running', members: ['m-cp-b2'], dependsOn: [], at: base + 55_000, completedAt: null }
    ]
  })
  assert.deepEqual(rescuedCoPrereqGroups.map((g) => g.taskIds), [['cp-b1', 'cp-b2'], ['cp-c'], ['cp-d']])
  assert.equal(rescuedCoPrereqGroups[0]!.priorAttempts.length, 1)
})

const redlineTime = Date.UTC(2026, 0, 15)
const redlineSlice = mkSlice({ key: 'child', label: 'issue-fixture', stage: 1 })
const redlineMain = mkSlice({ key: 'main', label: 'main', main: true, tier: null, stage: null })

function redlineMember(slice: Slice, key: string, state: RosterMember['state'], role: RosterMember['role'] = 'implementer'): RosterMember {
  return { key, slice: slice.key, label: slice.label, role, state, engine: 'codex', model: null, since: redlineTime, retired: false, jump: null }
}

function redlineTask(id: string, state: string, overrides: Partial<SwarmTask> = {}): SwarmTask {
  return { id, state, title: `派工 ${id}`, summary: '', members: ['worker'], dependsOn: [], at: redlineTime, completedAt: null, ...overrides }
}

function redlinePost(id: string, type: string, body: string, sequence: number, overrides: Partial<BoardPost> = {}): BoardPost {
  return {
    ...postFields, id, type, subject: '', body, sequence, at: redlineTime + sequence * 1_000,
    from: '@implementer', to: '@main', member: 'worker', recipient: 'coord',
    taskId: 'task', dispatchId: 'dispatch-task', outcome: null, ...overrides
  }
}

const redlineToWorker = { from: '@main', to: '@implementer', member: 'coord', recipient: 'worker' }
const redlineDispatch = redlinePost('dispatch', 'dispatch', '开始实现交付', 1, redlineToWorker)

function redlineSnapshot(overrides: Partial<Snapshot>): Snapshot {
  return {
    ...emptySnapshot(), availability: 'ready', at: redlineTime + 100_000,
    slices: [redlineMain, redlineSlice],
    roster: [redlineMember(redlineMain, 'coord', 'waiting', 'main'), redlineMember(redlineSlice, 'worker', 'done')],
    ...overrides
  }
}

function redlineNodes(root: HTMLElement | StubDomNode): StubDomNode[] {
  const node = root as unknown as StubDomNode
  return [node, ...node.childNodes.flatMap(redlineNodes)]
}

function redlineHasClass(node: StubDomNode, name: string): boolean {
  return node.className.split(/\s+/).includes(name)
}

function redlineVisiblePost(root: HTMLElement | StubDomNode, id: string): StubDomNode | undefined {
  const nodes = redlineNodes(root)
  return nodes.find((node) => redlineHasClass(node, 'board-post') && node.dataset.postId === id) ??
    nodes.filter((node) => redlineHasClass(node, 'post-attached-list'))
      .flatMap(redlineNodes).find((node) => node.dataset.attachedPostId === id)
}

test('redline invariant (a) key handoffs cap healthy threads and preserve mandatory content and detail', () => withStubDocument(() => {
  const question = redlinePost('question', 'question', '是否保留虚线边框？', 2)
  const reply = redlinePost('reply', 'reply', '请保留虚线边框', 3, redlineToWorker)
  const reviewFields = {
    kind: 'review' as const, member: null, recipient: null, taskId: null, dispatchId: null,
    sequence: null, from: '@reviewer', sliceKey: redlineSlice.key
  }
  const r1 = redlinePost('r1', 'VERIFIED', 'PASS', 8, {
    ...reviewFields, round: 1, head: redlineSlice.head, outcome: 'PASS'
  })
  const rejected = redlinePost('r3', 'REJECTED', '验单断言失败', 5, {
    ...reviewFields, round: 3, head: 'abcd0003', outcome: 'FAIL', reasonCode: 'FAIL'
  })
  const unlock = redlinePost('unlock', 'CIRCUIT_UNLOCK', '补齐断言后重跑验审', 6, {
    ...reviewFields, kind: 'unlock', from: '@main', member: 'coord', head: rejected.head
  })
  const r4 = { ...r1, id: 'r4', round: 4 }
  const done = redlinePost('done', 'worker_done', '交卷摘要：单测与验单通过', 9, {
    outcome: 'succeeded', truncated: true
  })
  const ready = redlinePost('ready', 'handoff', '[ready] CI 已通过', 10, { from: '@watch-pr', member: null })
  const verified = {
    ...redlineSlice, stage: 3, verify: 'pass', crossReview: 'pass',
    verifyHead: redlineSlice.head, receiptHead: redlineSlice.head, review: 1
  } satisfies Slice

  for (const { board, slice, verdict, hasUnlock } of [
    { board: [redlineDispatch, question, reply, r1, done], slice: verified, verdict: 'r1', hasUnlock: false },
    { board: [redlineDispatch, question, reply, r1, done, ready], slice: { ...verified, stage: 5 }, verdict: 'r1', hasUnlock: false },
    { board: [redlineDispatch, question, reply, rejected, unlock, r4, done, ready], slice: { ...verified, stage: 5, review: 4, unlocksUsed: 1 }, verdict: 'r4', hasUnlock: true }
  ]) {
    const snapshot = redlineSnapshot({
      slices: [redlineMain, slice],
      tasks: [redlineTask('task', 'succeeded', { completedAt: done.at })],
      threads: [{ id: 'qa', subject: question.body, posts: [question.id, reply.id] }],
      board
    })
    const opened: string[] = []
    const ctx = makeStubCtx(snapshot, { boardHandoffMode: 'key', async openPostDetail(post) { opened.push(post.id) } })
    renderBoard(ctx)
    const threads = redlineNodes(ctx.contentEl).filter((node) => redlineHasClass(node, 'board-thread'))
    const label = `${board.length}-event lifecycle`
    assert.equal(threads.length, 1, label)
    const thread = threads[0]!
    const posts = redlineNodes(thread).filter((node) => redlineHasClass(node, 'board-post'))
    assert.ok(posts.length <= 5, `${label} rendered ${posts.length} board posts`)

    const expected: Array<[string, ...string[]]> = [
      ['dispatch', '派发', redlineDispatch.body],
      ['question', '提问·已答', question.body],
      ['reply', '回复', reply.body],
      [verdict, verdict.toUpperCase(), '独立审查通过'],
      ['done', '执行者已回报', done.body]
    ]
    if (board.includes(ready)) expected.push(['ready', 'CI 就绪', ready.body])
    if (hasUnlock) expected.push(['unlock', '历史 · 已解除暂停', unlock.body])
    for (const [id, ...fragments] of expected) {
      const post = redlineVisiblePost(thread, id)
      assert.ok(post, `${label} dropped ${id}`)
      for (const fragment of fragments) {
        assert.ok(post.textContent.includes(fragment), `${label} dropped ${id} content: ${fragment}`)
      }
    }
    const detail = redlineNodes(redlineVisiblePost(thread, done.id)!).find((node) =>
      node.tagName.toLowerCase() === 'button' && node.textContent === '已截断 · 查看完整内容')
    assert.ok(detail, `${label} dropped the submission detail button`)
    detail.click()
    assert.deepEqual(opened, ['done'], label)
  }

  const escalation = redlinePost('escalation', 'escalation', '执行环境不可用', 3, { outcome: 'blocked' })
  const failure = redlinePost('failure', 'worker_done', '构建进程超时退出', 9, { outcome: 'failed' })
  for (const [post, state, label] of [
    [question, 'waiting', '待回复'],
    [escalation, 'running', '受阻上报'],
    [failure, 'failed', '失败'],
    [{ ...rejected, head: redlineSlice.head, at: done.at }, 'done', '未通过']
  ] as const) {
    const isReview = post.kind === 'review'
    const snapshot = redlineSnapshot({
      slices: [redlineMain, isReview ? { ...redlineSlice, stage: 3, crossReview: 'fail', failures: 1, review: 3 } : redlineSlice],
      tasks: [redlineTask('task', state, { completedAt: state === 'failed' || isReview ? post.at : null })],
      board: [redlineDispatch, ...(isReview ? [r1] : []), post]
    })
    const ctx = makeStubCtx(snapshot, { boardHandoffMode: 'key' })
    renderBoard(ctx)
    const visible = redlineVisiblePost(ctx.contentEl, post.id)
    assert.ok(visible, `key handoffs dropped ${post.type}`)
    assert.ok(visible.textContent.includes(post.body), `key handoffs dropped ${post.type} body`)
    assert.ok(visible.textContent.includes(label), `key handoffs dropped ${post.type} verdict or status`)
  }
}))

test('redline invariant (b) each rendered row has at most one colored status badge and role chips stay neutral', () => withStubDocument(() => {
  const passed = mkSlice({ key: 'passed', label: '双验工作树', stage: 5, verify: 'pass', crossReview: 'pass' })
  const circuit = mkSlice({ key: 'circuit', label: '熔断工作树', stage: 3, verify: 'pass', crossReview: 'fail', failures: 3 })
  const verifiedOnly = mkSlice({ key: 'verify', label: '仅验单工作树', stage: 3, verify: 'pass', crossReview: 'unknown' })
  const main = mkSlice({ key: 'main', label: 'main', main: true, stage: 3, verify: 'pass', crossReview: 'pass' })
  const slices = [main, redlineSlice, passed, circuit, verifiedOnly]
  const snapshot = redlineSnapshot({
    slices,
    roster: [
      redlineMember(main, 'coord', 'waiting', 'main'),
      redlineMember(redlineSlice, 'worker', 'working'),
      redlineMember(circuit, 'reviewer', 'blocked', 'reviewer')
    ],
    tasks: [redlineTask('task', 'running')],
    board: [redlineDispatch, redlinePost('question', 'question', '确认交付范围', 2)],
    timeline: [{ slice: passed.key, at: redlineTime + 10_000, kind: 'ci-ready', head: passed.head, round: null }]
  })
  const colorClasses = ['is-circuit', 'is-danger', 'is-warn', 'is-active', 'is-pass', 'is-working', 'is-blocked']
  const badgeClasses = ['sb-badge', 'proof-chip', 'outcome-pill', 'member-state', 'role-chip']
  const isColored = (node: StubDomNode) => colorClasses.some((name) => redlineHasClass(node, name))
  const checkRows = (root: HTMLElement | StubDomNode, view: string, rowClasses: string[]) => {
    const nodes = redlineNodes(root)
    for (const rowClass of rowClasses) {
      const rows = nodes.filter((node) => redlineHasClass(node, rowClass))
      assert.ok(rows.length, `${view} did not render .${rowClass}`)
      for (const row of rows) {
        const colored = redlineNodes(row).filter((node) =>
          isColored(node) && badgeClasses.some((name) => redlineHasClass(node, name)))
        assert.ok(colored.length <= 1, `${view} .${rowClass} has colored badges: ${colored.map((node) => node.textContent).join(', ')}`)
      }
    }
    for (const chip of nodes.filter((node) => redlineHasClass(node, 'role-chip'))) {
      assert.ok(!isColored(chip), `${view} role chip has status colors: ${chip.className}`)
    }
  }

  const progress = makeStubCtx(snapshot)
  renderProgress(progress)
  checkRows(progress.contentEl, 'Progress', ['progress-summary-bar', 'progress-title-row', 'tree-rail-bar', 'progress-row-active', 'progress-row-passed'])

  const members = makeStubCtx(snapshot)
  renderMembers(members)
  checkRows(members.contentEl, 'Members', ['worktree-title-row', 'worktree-meta-row', 'member-row'])
  const lists = new StubDomNode('div')
  renderMemberLists(members, lists as unknown as HTMLElement, normalizedRoster(snapshot), snapshot.board)
  checkRows(lists, 'Member lists', ['worktree-title-row', 'worktree-meta-row', 'member-row'])

  const board = makeStubCtx(snapshot)
  renderBoard(board)
  checkRows(board.contentEl, 'Board', ['post-head'])

  for (const slice of slices) {
    const ctx = makeStubCtx({ ...snapshot, slices: [slice] }, { ui: initialUiState('board'), inspectorState: openedInspector('evidence'), inspectorSliceKey: slice.key })
    const inspector = new StubDomNode('aside')
    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    checkRows(inspector, `Evidence inspector for ${slice.label}`, ['inspector-slice-title-row'])
    const strip = new StubDomNode('div')
    renderSituationStrip(ctx, strip as unknown as HTMLElement)
    checkRows(strip, `Situation strip for ${slice.label}`, ['situation-strip'])
  }
  const dispatchInspector = new StubDomNode('aside')
  renderCanvasInspector(makeStubCtx(snapshot, { ui: initialUiState('board') }), dispatchInspector as unknown as HTMLElement, null, null)
  checkRows(dispatchInspector, 'Dispatch inspector', ['inspector-slice-title-row', 'inspector-task-row'])
}))

test('redline invariant (c) idle, static and waiting views show zero live motion including after a mounted transition', () => withStubDocument(() => {
  const working = redlineSnapshot({
    revision: 1,
    roster: [redlineMember(redlineSlice, 'worker', 'working')],
    tasks: [redlineTask('task', 'running')],
    board: [redlineDispatch]
  })
  const waiting: Snapshot = {
    ...working, revision: 2,
    roster: [redlineMember(redlineSlice, 'worker', 'waiting')],
    tasks: [redlineTask('task', 'waiting')]
  }
  const waitingWithQuestion: Snapshot = {
    ...waiting, revision: 3,
    board: [...waiting.board, redlinePost('question', 'question', '能继续交付吗？', 2)]
  }
  const done: Snapshot = {
    ...working, revision: 4,
    roster: [redlineMember(redlineSlice, 'worker', 'done')],
    tasks: [redlineTask('task', 'succeeded', { completedAt: redlineTime + 10_000 })]
  }
  const assertStill = (root: HTMLElement | StubDomNode, view: string) => {
    const nodes = redlineNodes(root)
    assert.equal(nodes.filter((node) => redlineHasClass(node, 'live-pulse-dot')).length, 0, `${view} has live pulse dots`)
    const active = nodes.filter((node) =>
      (redlineHasClass(node, 'is-active') || redlineHasClass(node, 'is-working')) &&
      !redlineHasClass(node, 'seg-btn') && !redlineHasClass(node, 'icon-btn'))
    assert.deepEqual(active.map((node) => node.className), [], `${view} has active status classes`)
  }

  const idle = redlineSnapshot({ roster: [] })
  const staticReview = redlineSnapshot({ slices: [{ ...redlineSlice, stage: 3, verify: 'pass' }], roster: [] })
  for (const [label, snapshot] of [
    ['idle stage 1', idle], ['static stage 3', staticReview],
    ['waiting', waiting], ['waiting with question', waitingWithQuestion]
  ] as const) {
    const progress = makeStubCtx(snapshot)
    renderProgress(progress)
    assertStill(progress.contentEl, `${label} Progress`)
    const members = makeStubCtx(snapshot)
    renderMembers(members)
    assertStill(members.contentEl, `${label} Members`)
    const inspector = new StubDomNode('aside')
    renderCanvasInspector(makeStubCtx(snapshot, { ui: initialUiState('board') }), inspector as unknown as HTMLElement, null, null)
    assertStill(inspector, `${label} inspector`)
    const strip = new StubDomNode('div')
    renderSituationStrip(makeStubCtx(snapshot), strip as unknown as HTMLElement)
    assertStill(strip, `${label} Situation Strip`)
    const board = makeStubCtx(snapshot, { boardTaskFilter: snapshot.tasks.length ? { ids: ['task'], label: '派工 task' } : null })
    renderBoard(board)
    if (snapshot.tasks.length) {
      const banner = redlineNodes(board.contentEl).find((node) => node.dataset.situationKind === 'task-filter')
      assert.ok(banner, `${label} did not render the task filter banner`)
      assert.match(banner.textContent, snapshot === waiting ? /等待中/ : /待回复/)
    }
    assertStill(board.contentEl, `${label} Board`)
  }

  const mounted = new StubDomNode('aside')
  const ctx = makeStubCtx(working, { inspectorState: openedInspector('evidence'), inspectorSliceKey: redlineSlice.key })
  renderCanvasInspector(ctx, mounted as unknown as HTMLElement, null, null)
  assert.ok(redlineNodes(mounted).some((node) => redlineHasClass(node, 'live-pulse-dot')), 'working evidence must pulse')
  for (const [label, snapshot] of [['waiting', waiting], ['waiting with question', waitingWithQuestion], ['done', done]] as const) {
    ctx.snapshot = snapshot
    renderCanvasInspector(ctx, mounted as unknown as HTMLElement, null, null)
    assertStill(mounted, `mounted evidence inspector after ${label}`)
  }
}))

test('redline invariant (d) one rescue preserves a parallel failure and DAG prerequisites stay independent', () => withStubDocument(() => {
  const snapshot = redlineSnapshot({
    roster: ['A', 'B', 'C'].map((id) => redlineMember(redlineSlice, id, id === 'C' ? 'working' : 'done')),
    tasks: [
      redlineTask('A', 'failed', { members: ['A'], at: redlineTime + 1_000, completedAt: redlineTime + 10_000 }),
      redlineTask('B', 'failed', { members: ['B'], at: redlineTime + 2_000, completedAt: redlineTime + 11_000 }),
      redlineTask('C', 'running', { members: ['C'], at: redlineTime + 12_000, summary: '接替 B', priorTaskIds: ['B'] })
    ],
    board: [
      ...([['A', 1], ['B', 2], ['C', 12]] as const).map(([id, sequence]) => redlinePost(`dispatch-${id}`, 'dispatch', `启动 ${id}`, sequence, {
        ...redlineToWorker, recipient: id, taskId: id, dispatchId: `d-${id}`
      })),
      ...['A', 'B'].map((id, idx) => redlinePost(`failed-${id}`, 'worker_done', `${id} 报错退出`, 10 + idx, {
        member: id, taskId: id, dispatchId: `d-${id}`, outcome: 'failed'
      }))
    ]
  })
  const groups = buildDispatchGroups(snapshot)
  assert.deepEqual(groups.map((group) => group.taskIds), [['A'], ['B', 'C']])
  const failed = groups[0]!
  assert.equal(failed.badge.label, '受阻')
  assert.equal(failed.badge.palette, 'danger')
  assert.equal(failed.needsAttention, true)
  assert.ok(pickKeyHandoffs(snapshot).some((post) => post.id === 'failed-A'))

  const board = makeStubCtx(snapshot, { boardHandoffMode: 'key' })
  renderBoard(board)
  const failedPost = redlineVisiblePost(board.contentEl, 'failed-A')
  assert.ok(failedPost, 'key handoffs must show unrescued A')
  assert.match(failedPost.textContent, /A 报错退出/)
  assert.ok(redlineNodes(failedPost).some((node) => node.dataset.palette === 'danger'), 'unrescued A must keep its failure color')
  const inspector = new StubDomNode('aside')
  renderCanvasInspector(makeStubCtx(snapshot, { ui: initialUiState('board') }), inspector as unknown as HTMLElement, null, null)
  const failedRow = redlineNodes(inspector).find((node) => node.dataset.taskId === 'A')
  assert.ok(failedRow, 'unrescued A must keep its own dispatch row')
  assert.match(failedRow.textContent, /受阻/)

  for (const plan of [
    [{ id: 'B', deps: [] as string[] }, { id: 'C', deps: [] }, { id: 'D', deps: ['B', 'C'] }],
    [{ id: 'A', deps: [] as string[] }, { id: 'B', deps: ['A'] }, { id: 'C', deps: ['A'] }]
  ]) {
    const workspace = 'repo::/tmp/child'
    const tasks = plan.map(({ id, deps }, index) => ({
      id, deps, title: `派工 ${id}`, status: index === 2 ? 'running' : 'succeeded',
      created_at: redlineTime + index * 20_000,
      completed_at: index === 2 ? null : redlineTime + index * 20_000 + 10_000
    }))
    const members: MemberObservation[] = tasks.map(({ id, status }) => ({
      workspace, dispatch: `d-${id}`, run: 'dag', task: id, handles: [id],
      session: null, terminal: null, role: 'implementer', state: status === 'running' ? 'working' : 'done',
      since: redlineTime, endpoint: null, owner: null, settled: status !== 'running',
      modelEvidence: { observed: { engine: 'codex', model: null, effort: null } }
    }))
    const run: RunObservation = {
      id: 'dag', goal: '依赖派工', at: redlineTime, coordinator: 'coord', exclusive: true,
      foreignHandles: new Set(), waitingGate1: [], taskWorkspaces: new Set([workspace]), tasks, members
    }
    const view = swarmView(
      { state: 'available', runs: [run], runCount: 1, members }, run.id,
      new Map([[workspace, { label: redlineSlice.label, path: null, runScope: 'current', jump: null }]]),
      parseMetrics({ text: '', partial: false }), new Map(), (key) => key, true
    )
    assert.deepEqual(view.tasks.map((task) => task.dependsOn), plan.map(({ deps }) => deps.map((id) => `task:dag:${id}`)))
    const dagGroups = buildDispatchGroups(redlineSnapshot({
      ...view, slices: [{ ...redlineSlice, key: workspace, runScope: 'current' }]
    }))
    assert.equal(dagGroups.length, 3, `DAG ${plan.map(({ id, deps }) => `${id} depends on [${deps.join(', ')}]`).join(', ')}`)
    assert.deepEqual(new Set(dagGroups.map((group) => group.latest.id)), new Set(view.tasks.map((task) => task.id)))
    for (const group of dagGroups) {
      assert.deepEqual(group.taskIds, [group.latest.id])
      assert.equal(group.priorAttempts.length, 0)
    }
  }
}))

test('redline invariant (e) ordinary status updates leave unanswered questions, asks and escalations open', () => withStubDocument(() => {
  const cases = [
    { type: 'question', label: '待回复', palette: 'warn' },
    { type: 'ask', label: '待回复', palette: 'warn' },
    { type: 'escalation', label: '受阻上报', palette: 'danger' }
  ]
  for (const state of ['running', 'waiting']) {
    for (const { type, label, palette } of cases) {
      const open = redlinePost(type, type, '仍需主控确认资源', 2, { outcome: type === 'escalation' ? 'blocked' : null })
      const status = redlinePost('status', 'status', '已记录目前进度', 3)
      const snapshot = redlineSnapshot({
        tasks: [redlineTask('task', state)],
        roster: [redlineMember(redlineMain, 'coord', 'waiting', 'main'), redlineMember(redlineSlice, 'worker', state === 'running' ? 'working' : 'waiting')],
        board: [redlineDispatch, open, status]
      })
      const scenario = `${state} ${type} followed by status`
      const threads = buildBoardThreads(snapshot, snapshot.board, normalizedRoster(snapshot))
      assert.deepEqual(threads.flatMap((thread) => thread.openQuestionIds), [open.id], scenario)
      assert.ok(pickKeyHandoffs(snapshot).some((post) => post.id === open.id), scenario)
      for (const boardHandoffMode of ['all', 'key'] as const) {
        const ctx = makeStubCtx(snapshot, { boardHandoffMode })
        renderBoard(ctx)
        const post = redlineVisiblePost(ctx.contentEl, open.id)
        assert.ok(post, `${scenario} in ${boardHandoffMode} mode`)
        const badge = redlineNodes(post).find((node) =>
          redlineHasClass(node, 'outcome-pill') || redlineHasClass(node, 'post-attached-tag'))
        assert.equal(badge?.textContent, label, scenario)
        assert.equal(badge?.dataset.palette, palette, scenario)
        assert.doesNotMatch(post.textContent, /提问·已答|受阻上报·已处理/, scenario)
      }
    }
  }
}))

test('a mounted evidence inspector updates the named checks and withdraws readiness when independent execution is missing', () => withStubDocument(() => {
  const slice: Slice = {
    ...redlineSlice, tier: 'L2', stage: 5, verify: 'pass', crossReview: 'pass', head: 'aaaa2222',
    verifyChecks: [{ name: 'doctor', status: 'PASS', head: 'aaaa2222', exitCode: 0, durationMs: 42 }]
  }
  const ctx = makeStubCtx(redlineSnapshot({ slices: [slice] }), { inspectorState: openedInspector('evidence'), inspectorSliceKey: slice.key })
  const mounted = new StubDomNode('aside')
  const inspector = mounted as unknown as HTMLElement
  renderCanvasInspector(ctx, inspector, null, null)
  assert.match(mounted.textContent, /本版检查、审查和交付条件均已满足/)
  const gap: Slice = { ...slice,
    verifyChecks: [...slice.verifyChecks, { name: 'drive', status: 'PASS', head: 'aaaa2222', exitCode: 0, durationMs: 60 }],
    independentVerification: { kind: 'env-blocked', summary: '', execution: 'ENV_BLOCKED', result: 'NOT_RUN' },
    deliveryGaps: ['独立验证 ENV_BLOCKED / NOT_RUN']
  }
  ctx.snapshot = { ...ctx.snapshot, revision: ctx.snapshot.revision + 1, slices: [gap] }
  renderCanvasInspector(ctx, inspector, null, null)
  assert.match(mounted.textContent, /drive · PASS/)
  assert.match(mounted.textContent, /交付条件未齐.*ENV_BLOCKED/)
  assert.doesNotMatch(mounted.textContent, /本版检查、审查和交付条件均已满足/)
  assert.equal(isSliceVerifiedPass(gap), false)
  renderProgress(ctx)
  assert.match(ctx.contentEl.textContent ?? '', /交付条件未齐/)
  assert.doesNotMatch(ctx.contentEl.textContent ?? '', /✓ 已验审/)
  assert.equal(describeReviewState({
    status: 'VERIFIED', verdict: 'PASS', head: 'bbbb2222', currentHead: slice.head,
    currentAssessment: 'pass', reusedFrom: 'bbbb2222'
  }).tone, 'pass')
  assert.match(describeReviewState({
    status: 'VERIFIED', verdict: 'PASS', head: 'cccc2222', currentHead: slice.head,
    currentAssessment: 'pass', reusedFrom: 'bbbb2222', receiptHead: 'cccc2222'
  }).detail, /内容一致.*沿用版本 bbbb2222/)
  assert.match(describeReviewState({
    status: 'CIRCUIT_UNLOCK', verdict: 'RESET',
    unlock: { action: 'continue', reason: '核对后继续收敛', unlockNumber: 1, forceHuman: false }
  }).detail, /继续当前方案.*已用额度 1 \/ 2.*核对后继续收敛/)
}))

test('a pre-PR slice with a delivery gap appears as pending in both the ledger and dispatch track', () => {
  for (const [tier, gap] of [['L2', '独立验证 ENV_BLOCKED / NOT_RUN'], ['L3', '探索轮次无法交付']] as const) {
    for (const stage of [3, 4]) {
      const slice: Slice = { ...redlineSlice, tier, stage, verify: 'pass', crossReview: 'pass', deliveryGaps: [gap] }
      const snapshot = redlineSnapshot({
        slices: [slice],
        tasks: [redlineTask('task', 'succeeded', { completedAt: redlineTime + 5_000 })],
        board: [redlineDispatch]
      })
      assert.equal(sliceStatus(slice).tone, 'warn')
      assert.equal(resolveSliceStagePalette(slice, snapshot), 'warn')
      assert.match(formatSliceStageSummary(slice), /交付条件未齐/)
      const ledger = buildProgressLedger(snapshot)
      assert.equal(ledger.passed.length, 0)
      assert.equal(ledger.pending[0]?.tone, 'warn')
      assert.equal(buildDispatchGroups(snapshot)[0]?.authoritativeBadge?.palette, 'warn')
    }
  }
})

test('the failed named check appears on the progress card and its causal chain', () => {
  const head = redlineSlice.head
  const doctor = { name: 'doctor', status: 'PASS' as const, exitCode: 0, durationMs: 42, head }
  const drive = { name: 'drive', status: 'FAIL' as const, exitCode: 1, durationMs: 60, head }
  const slice: Slice = { ...redlineSlice, stage: 2, verify: 'fail', verifyChecks: [doctor, drive], verifySummary: doctor }
  const snapshot = redlineSnapshot({
    slices: [slice],
    timeline: [{ slice: slice.key, head, kind: 'verify-fail', at: redlineTime, round: null }]
  })
  const item = buildProgressLedger(snapshot).pending[0]
  assert.ok(item?.slice && 'chain' in item)
  assert.match(item.summaryLine, /drive · 退出码 1/)
  assert.match(item.chain.find(({ kind }) => kind === 'verify')?.detail ?? '', /drive · 退出码 1/)
})

test('verification gaps stay visible while the completed check remains PASS', () => withStubDocument(() => {
  const head = redlineSlice.head
  const doctor = { name: 'doctor', status: 'PASS' as const, exitCode: 0, durationMs: 42, head }
  const slice: Slice = {
    ...redlineSlice, stage: 2, verify: 'fail', crossReview: 'unknown', verifyChecks: [doctor], verifySummary: doctor,
    deliveryGaps: ['缺失检查 · drive', '过期检查 · unit', 'Asset hash mismatch']
  }
  const snapshot = redlineSnapshot({
    slices: [slice], timeline: [{ slice: slice.key, head, kind: 'verify-fail', at: redlineTime, round: null }]
  })
  const ctx = makeStubCtx(snapshot, { inspectorState: openedInspector('evidence'), inspectorSliceKey: slice.key })
  const inspector = new StubDomNode('aside')
  renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
  for (const gap of slice.deliveryGaps) assert.ok(inspector.textContent.includes(gap))
  assert.match(inspector.textContent, /doctor · PASS · 退出码 0/)
  assert.doesNotMatch(inspector.textContent, /本版检查、审查和交付条件均已满足/)

  renderProgress(ctx)
  const tree = redlineNodes(ctx.contentEl).find((node) => redlineHasClass(node, 'delivery-tree'))?.textContent ?? ''
  assert.match(tree, /本地验证 检查未齐/)
  assert.match(tree, /doctor 已通过/)
  for (const gap of slice.deliveryGaps) assert.ok(tree.includes(gap), `tree missing gap ${gap}: ${tree}`)
  assert.doesNotMatch(tree, /已验审/)
  assert.match(pickPrimarySituation(snapshot)?.body, /drive、unit.*本版检查结果/)
  const item = buildProgressLedger(snapshot).pending[0]
  assert.ok(item?.slice && 'chain' in item)
  assert.match(item.chain.find(({ kind }) => kind === 'verify')?.detail ?? '', /缺失检查 · drive/)
  assert.equal(isSliceVerifiedPass(slice), false)
}))

test('active review and pending verification keep their tree stage states', () => withStubDocument(() => {
  for (const [verify, phase, label] of [['pass', 'review', 'R2 复审 第 2 轮复审中'], ['pending', 'verification', '检查未齐']] as const) {
    const slice: Slice = {
      ...redlineSlice, stage: 3, verify, crossReview: 'pending', deliveryGaps: ['缺失检查 · unit'],
      lastRound: { round: 2, head: redlineSlice.head, status: 'STARTED', verdict: 'PENDING', reasonCode: null, at: redlineTime }
    }
    const snapshot = redlineSnapshot({ slices: [slice] })
    const ctx = makeStubCtx(snapshot)
    assert.equal(pickPrimarySituation(snapshot).tone, 'active')
    assert.equal(formatSliceStageSummary(slice), '第 2 轮复审中')
    const ledger = buildProgressLedger(snapshot)
    assert.equal(ledger.pending.length, 0)
    assert.equal(ledger.active[0]?.waitingSince, redlineTime)
    renderProgress(ctx)
    const focusCard = redlineNodes(ctx.contentEl).find((node) => redlineHasClass(node, 'focus-task-card'))
    assert.ok(focusCard, 'single active slice renders directly as focus delivery card without redundant selector')
    assert.match(focusCard.textContent, /第 2 轮复审中/)
    const stageRail = redlineNodes(focusCard).find((node) => redlineHasClass(node, 'tree-rail') && node.dataset.stagePhase === phase)
    assert.ok(stageRail, `expected ${phase} tree rail`)
    assert.match(stageRail.textContent, new RegExp(label))
    if (verify === 'pending') assert.match(stageRail.textContent, /unit 检查未齐/)
  }
}))

test('next steps flag remote baseline review and withhold delivery guidance when applicability is unavailable', () => {
  for (const stage of [3, 4]) {
    const slice = mkSlice({ stage, verify: 'pass', crossReview: 'pass', baselineStatus: 'remote_unverified' })
    assert.match(nextStepSuggestion(slice), /远端基线待联网核验/)
    for (const assessment of ['invalid', 'pending'] as const) {
      const blocked = { ...slice, verify: assessment, crossReview: assessment }
      assert.equal(isSliceVerifiedPass(blocked), false)
      assert.doesNotMatch(nextStepSuggestion(blocked), /可推送并创建 PR/)
    }
  }
})

test('StubDomNode.replaceChildren clears text from construction and from textContent', () => {
  for (const el of [new StubDomNode('p', 'old'), new StubDomNode('p')]) {
    if (!el.textContent) el.textContent = 'old'
    el.replaceChildren(new StubDomNode('span', 'new'))
    assert.equal(el.textContent, 'new')
    el.textContent = 'old'
    el.replaceChildren()
    assert.equal(el.textContent, '')
  }
})

test('exploration, dispatch restart, and blocked CI supply action-specific guidance', () => {
  for (const [verify, crossReview] of [['unknown', 'unknown'], ['pass', 'unknown'], ['pass', 'pass']] as const) {
    const slice = mkSlice({ explore: true, verify, crossReview, stage: 3 })
    assert.match(sliceStatus(slice).label, /探索模式/)
    assert.match(nextStepSuggestion(slice), /不参与正式交付/)
    assert.doesNotMatch(nextStepSuggestion(slice), /独立终审|推送|Gate 2/)
    assert.equal(isSliceVerifiedPass(slice), false)
  }
  const restart = mkSlice({ verify: 'pass', reviewRestartRequired: true })
  assert.match(nextStepSuggestion(restart), /当前授权.*重新发起独立终审/)
  const blocked = mkSlice({ verify: 'pass', crossReview: 'pass', stage: 4, mergeRestriction: 'BLOCKED · 需评审' })
  assert.match(sliceStatus(blocked).label, /暂不能合并/)
  assert.match(nextStepSuggestion(blocked), /CI 检查已通过.*BLOCKED.*需评审/)
  assert.doesNotMatch(nextStepSuggestion(blocked), /可.*合并|推送/)
})

test('review format errors override a PASS report and historical actions retain attribution', () => {
  const slice = mkSlice({
    crossReview: 'pending', verify: 'pass', report: { verdict: 'pass', independent: false, decisions: false, gaps: false },
    lastRound: { round: 1, head: 'abcdef01', at: null, status: 'FORMAT_ERROR', verdict: 'MISSING_EXPLICIT_INDEPENDENT_VERIFICATION', reasonCode: null }
  })
  const judgment = resolveSliceReviewJudgment(slice, emptySnapshot())
  assert.equal(judgment.kind, 'settled-void')
  assert.match(judgment.detail, /显式独立验证/)
  assert.match(nextStepSuggestion(slice), /重新发起独立终审/)
  for (const [action, label] of [['split', '拆分范围'], ['escalate-model', '升级模型'], ['human-override', '人工覆盖']]) {
    const desc = describeReviewState({
      status: 'CIRCUIT_UNLOCK', unlock: { action, reason: null, unlockNumber: 1, forceHuman: false },
      attribution: { newFindingsCount: 0, priorBlockingResolved: false, premiseSuspect: null }
    })
    assert.match(desc.detail, new RegExp(label))
    assert.match(desc.detail, /新增发现 0/)
    assert.match(desc.detail, /此前阻塞项未解决/)
    assert.doesNotMatch(desc.detail, /前提冲突/)
  }
})

test('reported exploration stays visible outside formal delivery in Progress and dispatch status', () => withStubDocument(() => {
  const completedAt = redlineTime + 2000
  for (const [verify, crossReview] of [['unknown', 'unknown'], ['pass', 'unknown'], ['pass', 'pass'], ['stale', 'stale']] as const) {
    const slice: Slice = { ...redlineSlice, explore: true, stage: verify === 'unknown' ? null : 3,
      tier: crossReview === 'pass' ? 'L1' : null,
      verify, crossReview, deliveryGaps: crossReview === 'pass' ? ['探索轮次无法交付'] : [] }
    const snapshot = redlineSnapshot({
      slices: [slice], tasks: [redlineTask('task', 'succeeded', { completedAt })],
      board: [redlineDispatch, redlinePost('reported', 'worker_done', '探索执行者已回报', 2, { outcome: 'succeeded' })]
    })
    const ctx = makeStubCtx(snapshot)
    renderProgress(ctx)
    const row = redlineNodes(ctx.contentEl).find((node) => node.dataset.sliceKey === slice.key)
    assert.match(row?.textContent ?? '', /探索模式 · 不参与正式交付/)
    assert.doesNotMatch(row?.textContent ?? '', /待验审|交付条件未齐/)
    const [group] = buildDispatchGroups(snapshot)
    assert.equal(group.governed, false)
    assert.equal(group.pendingVerify, false)
    assert.equal(group.needsAttention, false)
    assert.match(group.authoritativeBadge?.label ?? '', /探索模式/)
    assert.match(group.badge.label, /探索模式/)
    const situation = pickPrimarySituation(snapshot)
    assert.match(situation.body, /探索模式/)
    assert.doesNotMatch(situation.title + situation.body, /待验审|需重验|终审|放行/)
    ctx.expandedPassedSlices.add(slice.key)
    renderProgress(ctx)
    assert.doesNotMatch(ctx.contentEl.textContent ?? '', /待验审|探索轮次无法交付/)
  }
}))

test('reported PR with passing checks and restricted merge stays visible as a warning', () => withStubDocument(() => {
  const slice: Slice = { ...redlineSlice, stage: 4, verify: 'pass', crossReview: 'pass', mergeRestriction: 'BLOCKED · 需评审' }
  const snapshot = redlineSnapshot({
    slices: [slice], tasks: [redlineTask('task', 'succeeded', { completedAt: redlineTime + 2000 })],
    board: [redlineDispatch, redlinePost('reported', 'worker_done', 'PR 已关联', 2, { outcome: 'succeeded' })],
    timeline: [{ slice: slice.key, kind: 'pr', head: null, at: null, round: null }]
  })
  const ledger = buildProgressLedger(snapshot)
  assert.equal(ledger.pending[0]?.tone, 'warn')
  assert.equal(ledger.passed.length, 0)
  const ctx = makeStubCtx(snapshot, { inspectorState: openedInspector('evidence'), inspectorSliceKey: slice.key })
  renderProgress(ctx)
  const row = redlineNodes(ctx.contentEl).find((node) => node.dataset.sliceKey === slice.key)
  assert.match(row?.textContent ?? '', /暂不能合并.*BLOCKED/)
  assert.doesNotMatch(row?.textContent ?? '', /✓ 已验审/)
  const [group] = buildDispatchGroups(snapshot)
  assert.equal(group.authoritativeBadge?.palette, 'warn')
  assert.match(group.authoritativeBadge?.label ?? '', /暂不能合并/)
  assert.equal(group.closed, false)
  assert.match(pickPrimarySituation(snapshot).body, /CI 检查已通过.*BLOCKED/)
  const inspector = new StubDomNode('aside')
  renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
  assert.match(inspector.textContent, /CI 检查已通过.*BLOCKED/)
}))

test('a historical UNVERIFIED_PASS metric cannot override a required review restart', () => {
  const slice: Slice = {
    ...redlineSlice, verify: 'pass', crossReview: 'unknown', reviewRestartRequired: true,
    lastRound: { round: 1, head: redlineSlice.head, status: 'UNVERIFIED_PASS', verdict: 'PASS', reasonCode: null, at: redlineTime }
  }
  const snapshot = redlineSnapshot({ slices: [slice] })
  assert.equal(resolveSliceReviewJudgment(slice, snapshot).kind, 'not-started')
  assert.match(sliceStatus(slice).label, /重新审查/)
  assert.match(pickPrimarySituation(snapshot).body, /按当前授权重新发起独立终审/)
  assert.doesNotMatch(nextStepSuggestion(slice), /核验命令/)
  assert.match(sliceReviewHistory(snapshot, slice)[0]?.desc.label ?? '', /审查结果待确认/)
})

test('unanswered mail is actionable across dispatch, home, progress and both inspector modes', () => withStubDocument(() => {
  for (const state of ['running', 'waiting']) {
    for (const mapped of [true, false]) {
      for (const [type, body, label, tone] of [
        ['question', '请确认接口范围', '待回复', 'warn'],
        ['ask', '是否继续？', '待回复', 'warn'],
        ['escalation', '执行环境受阻', '受阻', 'danger'],
        ['handoff', '[ci-blocked] 检查失败', 'CI 受阻', 'danger']
      ] as const) {
        const post = redlinePost('open', type, body, 2, mapped ? {} : { member: null })
        const task = redlineTask('task', state, { members: mapped ? ['worker'] : [] })
        const snapshot = redlineSnapshot({
          roster: mapped ? [redlineMember(redlineSlice, 'worker', state === 'running' ? 'working' : 'waiting')] : [],
          tasks: [task], board: [post]
        })
        const [group] = buildDispatchGroups(snapshot)
        assert.equal(group.badge.label, label)
        assert.equal(group.badge.tone, tone)
        assert.equal(group.needsAttention, true)
        const situation = pickPrimarySituation(snapshot)
        assert.equal(situation.postId, post.id)
        assert.equal(situation.tone, tone)
        assert.equal(situation.slice?.key ?? null, mapped ? redlineSlice.key : null)
        assert.deepEqual(headerStatus(snapshot), { text: tone === 'danger' ? '受阻' : '待回复', tone })
        const item = buildProgressLedger(snapshot).pending[0]
        assert.equal(item?.tone, tone)
        assert.equal(item?.latestAt, post.at)
        assert.equal(item?.waitingSince, tone === 'warn' ? post.at : null)
        const ctx = makeStubCtx(snapshot)
        renderProgress(ctx)
        assert.ok(ctx.contentEl.textContent?.includes(body))
        const progressStrip = new StubDomNode('div')
        renderSituationStrip(ctx, progressStrip as unknown as HTMLElement)
        assert.equal(progressStrip.hidden, true, 'progress tab with items must hide duplicate situation strip')
        const strip = new StubDomNode('div')
        renderSituationStrip(makeStubCtx(snapshot, { ui: initialUiState('board') }), strip as unknown as HTMLElement)
        assert.equal(strip.hidden, false)
        assert.ok(strip.textContent.includes(body))
        for (const mode of mapped ? ['default', 'evidence'] as const : ['default'] as const) {
          const inspector = new StubDomNode('aside')
          const evidenceCtx = makeStubCtx(snapshot, {
            ui: initialUiState('board'),
            inspectorState: openedInspector(mode),
            inspectorSliceKey: mapped ? redlineSlice.key : null
          })
          renderCanvasInspector(evidenceCtx, inspector as unknown as HTMLElement, null, null)
          assert.ok(inspector.textContent.includes(body), mode)
        }

        const done = { ...snapshot, tasks: [{ ...task, state: 'succeeded', completedAt: post.at + 1 }] }
        assert.equal(buildProgressLedger(done).pending.length, 0)
        assert.equal(buildDispatchGroups(done)[0]?.needsAttention, false)
      }
    }
  }

  const waiting = redlineSnapshot({ tasks: [redlineTask('task', 'waiting')],
    roster: [redlineMember(redlineSlice, 'worker', 'waiting')] })
  assert.equal(buildDispatchGroups(waiting)[0]?.needsAttention, false)
  assert.equal(buildProgressLedger(waiting).pending.length, 0)
  assert.equal(buildProgressLedger(waiting).active[0]?.slice.key, redlineSlice.key)
  const question = redlinePost('q', 'ask', '可以交卷吗？', 2)
  const escalation = redlinePost('blocked', 'escalation', '资源不可用', 1)
  const reply = redlinePost('reply', 'reply', '可以', 3, redlineToWorker)
  const update = redlinePost('update', 'handoff', '继续核对其他检查', 4)
  assert.equal(pickPrimarySituation({ ...waiting, board: [question, escalation] }).postId, escalation.id)
  assert.equal(pickPrimarySituation({ ...waiting, board: [question, update] }).postId, question.id)
  assert.equal(buildProgressLedger({ ...waiting, board: [question, reply] }).pending.length, 0)
}))

test('a reply leaves CI blockers open, and blocked dispatches take precedence over their earlier questions', () => {
  const task = redlineTask('task', 'running')
  const ci = redlinePost('ci', 'handoff', '[ci-blocked] 检查失败', 1)
  const reply = redlinePost('reply', 'reply', '收到', 2, redlineToWorker)
  const snapshot = redlineSnapshot({
    tasks: [task], board: [ci, reply], threads: [{ id: 'ci-thread', subject: 'CI', posts: [ci.id, reply.id] }]
  })
  assert.equal(pickPrimarySituation(snapshot).postId, ci.id)
  assert.equal(buildDispatchGroups(snapshot)[0]?.badge.label, 'CI 受阻')
  const explore: Slice = { ...redlineSlice, explore: true }
  const question = redlinePost('q', 'ask', '是否继续？', 1)
  const exploration = { ...snapshot, slices: [explore], board: [question] }
  assert.equal(formatSliceStageSummary(explore, exploration), '待回复')
  assert.equal(resolveSliceStagePalette(explore, exploration), 'warn')
  const blocked = { ...exploration, tasks: [{ ...task, state: 'blocked' }] }
  assert.equal(buildDispatchGroups(blocked)[0]?.badge.label, '受阻')
  assert.equal(pickPrimarySituation(blocked).kind, 'blocked')
  assert.equal(buildProgressLedger(blocked).pending[0]?.tone, 'danger')
})

test('primary situation counts questions alongside worktree blockers and independent blocked members', () => {
  const circuit = mkSlice({ key: 'circuit', label: '熔断树', circuitOpen: true, stage: 3 })
  const question = redlinePost('ask-next', 'question', '第二棵树是否继续？', 2)
  const mixed = redlineSnapshot({
    slices: [circuit, redlineSlice], board: [question], tasks: [redlineTask('task', 'waiting')]
  })
  const independentMembers = redlineSnapshot({
    slices: [], roster: ['first', 'second'].map((key) => ({
      ...redlineMember(redlineSlice, key, 'blocked'), label: key, slice: ''
    }))
  })
  assert.deepEqual([mixed, independentMembers].map((snapshot) => {
    const situation = pickPrimarySituation(snapshot)
    return [situation.kind, situation.otherPending.length]
  }), [['circuit', 1], ['blocked', 1]])
  assert.deepEqual(pickPrimarySituation(mixed).otherPending[0], { kind: 'post', key: question.id })
  assert.deepEqual(pickPrimarySituation(independentMembers).otherPending[0], { kind: 'member', key: 'second' })
})

test('same-tree interventions and pending evidence have distinct controls on both surfaces', () => withStubDocument(() => {
  const gate = { ...redlineSlice, verify: 'pass', crossReview: 'pass', stage: 5 } satisfies Slice
  const broken = { ...gate, crossReview: 'invalid', stage: 3 } satisfies Slice
  const other = { ...gate, key: 'other-tree', label: '另一棵待放行树' }
  for (const [slice, type] of [[gate, 'question'], [broken, 'escalation']] as const) {
    const post = redlinePost('source-post', type, '独立消息正文', 2, { sliceKey: slice.key, taskId: null })
    const snapshot = redlineSnapshot({
      slices: [slice, other], board: [post],
      alerts: [{ kind: 'gate2', slice: other.key }, ...(type === 'question' ? [{ kind: 'gate2' as const, slice: slice.key }] : [])]
    })
    const destinations: string[] = []
    const ctx = makeStubCtx(snapshot, {
      ui: initialUiState('board'), inspectorSliceKey: slice.key,
      async openPostDetail(source) { destinations.push(`post:${source.id}`) },
      inspectSliceEvidence(key) { destinations.push(`slice:${key}`) }
    })
    const strip = new StubDomNode('section')
    renderSituationStrip(ctx, strip as unknown as HTMLElement)
    renderBoard(ctx)
    for (const [surface, primary, more] of [
      [strip, 'strip-inspect-evidence', 'strip-next-pending'],
      [ctx.contentEl, 'card-inspect-evidence', 'next-pending']
    ] as const) {
      redlineNodes(surface).find((node) => node.dataset.action === primary)!.click()
      redlineNodes(surface).find((node) => node.dataset.action === more)!.click()
      assert.deepEqual(destinations.splice(0), [`post:${post.id}`, `slice:${slice.key}`], type)
    }
    const inspector = new StubDomNode('aside')
    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    const next = redlineNodes(inspector).find((node) => node.dataset.action === 'next-pending')!
    assert.match(next.textContent, /另有 1 项/)
    next.click()
    assert.deepEqual(destinations, [`slice:${other.key}`])
  }
}))

test('situation deduplicates task and member signals while independent questions keep exact targets', () => {
  const ask = redlinePost('ask-first', 'question', '是否保留？', 1)
  const second = redlinePost('ask-second', 'question', '何时交卷？', 2)
  const worker = redlineMember(redlineSlice, 'worker', 'blocked')
  for (const state of ['running', 'blocked']) {
    const snapshot = redlineSnapshot({ roster: [worker], tasks: [redlineTask('task', state)], board: [ask] })
    assert.deepEqual(pickPrimarySituation(snapshot).target, { kind: 'post', key: ask.id })
    assert.equal(pickPrimarySituation(snapshot).otherPending.length, 0, state)
    const two = pickPrimarySituation({ ...snapshot, board: [ask, second] })
    assert.equal(two.postId, second.id)
    assert.equal(two.otherPending.length, 1)
    assert.deepEqual(two.otherPending[0], { kind: 'post', key: ask.id })
  }

  const circuit = { ...redlineSlice, circuitOpen: true }
  const sameTree = redlineSnapshot({ slices: [circuit], roster: [worker], tasks: [redlineTask('task', 'running')], board: [ask] })
  assert.deepEqual(pickPrimarySituation(sameTree).otherPending[0], { kind: 'post', key: ask.id })
  assert.equal(pickPrimarySituation(sameTree).otherPending.length, 1)
  const parallel = redlineSnapshot({ slices: [circuit], roster: [worker, { ...worker, key: 'worker-2' }],
    tasks: [
      redlineTask('task', 'blocked', { completedAt: redlineTime + 3_000 }),
      redlineTask('task-2', 'blocked', { members: ['worker-2'], at: redlineTime + 1_000, completedAt: redlineTime + 4_000 })
    ] })
  assert.equal(pickPrimarySituation(parallel).otherPending.length, 2)
  assert.deepEqual(pickPrimarySituation(parallel).otherPending[0], { kind: 'task', key: 'task' })

  const unbound = { ...ask, taskId: null, dispatchId: null, member: null }
  const reply = redlinePost('reply-unbound', 'reply', '可以保留', 2, {
    ...redlineToWorker, taskId: null, dispatchId: null, recipient: null
  })
  const noTree = redlineSnapshot({ slices: [circuit], roster: [], board: [unbound] })
  assert.deepEqual(pickPrimarySituation(noTree).otherPending[0], { kind: 'post', key: unbound.id })
  assert.equal(pickPrimarySituation({
    ...noTree, board: [unbound, reply], threads: [{ id: 'answered', subject: '确认', posts: [unbound.id, reply.id] }]
  }).otherPending.length, 0)
})

test('situation keeps live standalone worktrees in the overview and excludes archived attempts', () => {
  const runs = [{ id: 'archive', label: '已结束运行', at: redlineTime, retired: true }]
  const circuit = { ...redlineSlice, runScope: 'project', circuitOpen: true } satisfies Slice
  const gate2 = { ...circuit, circuitOpen: false, stage: 5, verify: 'pass', crossReview: 'pass' } satisfies Slice
  for (const [slice, kind] of [[circuit, 'circuit'], [gate2, 'gate2']] as const) {
    const snapshot = redlineSnapshot({ runs, slices: [slice], roster: [],
      alerts: [{ kind, slice: slice.key }] })
    assert.equal(pickPrimarySituation(snapshot).kind, kind)
    const archived = pickPrimarySituation({ ...snapshot, selectedRun: 'archive',
      slices: [{ ...slice, runScope: 'current' }],
      externalAlerts: [{ kind, slice: 'external', label: '其他运行', reason: 'other-run' }] })
    assert.equal(archived.kind, 'retired')
    assert.equal(archived.otherPending.length, 0)
    assert.equal(archived.externalAlertCount, 1)
  }

  const oldWorker = redlineMember(redlineSlice, 'worker', 'blocked')
  const newWorker = redlineMember(redlineSlice, 'new-worker', 'working')
  const retiredWorker = { ...redlineMember(redlineSlice, 'retired-worker', 'blocked'), retired: true }
  const old = redlinePost('old-ask', 'question', '旧尝试问题', 1)
  const current = redlinePost('new-ask', 'question', '现有任务问题', 3, {
    member: newWorker.key, dispatchId: 'retry'
  })
  const snapshot = redlineSnapshot({
    roster: [oldWorker, newWorker, retiredWorker],
    board: [old, current, redlinePost('archive-ask', 'ask', '已归档问题', 4, {
      member: retiredWorker.key, taskId: 'archived', dispatchId: 'old'
    })],
    tasks: [
      redlineTask('task', 'running', { members: [oldWorker.key, newWorker.key], at: redlineTime + 2_000, detail: {
        sliceKey: redlineSlice.key, attemptMember: newWorker.key, goal: '', report: null,
        gateQuestion: null, canPreviewReview: false, recentPosts: [current.id]
      } }),
      redlineTask('archived', 'failed', { members: [retiredWorker.key] })
    ]
  })
  const situation = pickPrimarySituation(snapshot)
  assert.equal(situation.postId, current.id)
  assert.equal(situation.otherPending.length, 0)
})

test('current blockers outrank newer development while old evidence keeps its applicability', () => {
  const active = mkSlice({ key: 'active', label: '活跃树', stage: 1 })
  const activeMember = redlineMember(active, 'active-worker', 'working')
  const dirty = { verify: 'invalid', verifyHead: redlineSlice.head, deliveryGaps: ['工作树有未提交的产品改动'] } as const
  const invalidReport = { verdict: 'invalid', independent: false, decisions: false, gaps: false } as const
  const variants: Array<{ status: Partial<Slice>; live: boolean; palette: string; kind: string; rank: number }> = [
    { status: { circuitOpen: true }, live: true, palette: 'circuit', kind: 'circuit', rank: 0 },
    { status: { verify: 'fail' }, live: true, palette: 'danger', kind: 'verify-fail', rank: 0 },
    { status: { crossReview: 'fail' }, live: true, palette: 'danger', kind: 'review-fail', rank: 0 },
    { status: { crossReview: 'invalid', receiptHead: redlineSlice.head }, live: true, palette: 'danger', kind: 'review-fail', rank: 0 },
    { status: { ...dirty, deliveryGaps: [...dirty.deliveryGaps], crossReview: 'invalid', receiptHead: null,
      report: invalidReport, reviewRestartRequired: true }, live: true, palette: 'danger', kind: 'review-fail', rank: 0 },
    { status: { verify: 'stale', verifyHead: 'old-head' }, live: true, palette: 'active', kind: 'active', rank: 1 },
    { status: { verify: 'stale', verifyHead: 'old-head' }, live: false, palette: 'warn', kind: 'stale-head', rank: 2 },
    { status: { ...dirty, deliveryGaps: [...dirty.deliveryGaps] }, live: true, palette: 'active', kind: 'active', rank: 1 },
    { status: { verify: 'stale', verifyHead: 'old-head', crossReview: 'stale',
      ci: { status: 'closed', at: redlineTime, merged: true } }, live: false, palette: 'pass', kind: 'active', rank: 2 }
  ]
  for (const { status, live, palette, kind, rank } of variants) {
    const slice = { ...redlineSlice, stage: 3, verify: 'pass', ...status } satisfies Slice
    const snapshot = redlineSnapshot({
      slices: [active, slice],
      roster: [activeMember, redlineMember(slice, 'worker', live ? 'working' : 'done')],
      tasks: [redlineTask('task', live ? 'running' : 'done'), redlineTask('active-task', 'running', { members: [activeMember.key] })],
      board: [
        redlinePost('active-post', 'handoff', '正在实现', 2, {
          taskId: 'active-task', member: activeMember.key, dispatchId: 'active-dispatch'
        }),
        redlinePost('evidence-post', 'handoff', '核对验审证据', 1)
      ]
    })
    const plan = buildKeyHandoffPlan(snapshot)
    assert.deepEqual([
      resolveSliceStagePalette(slice, snapshot),
      pickPrimarySituation(snapshot).kind,
      buildDispatchGroups(snapshot)[0]?.badge.palette,
      plan.priorityByThreadKey.get(`slice:${slice.key}`),
      plan.threads[0]?.sliceKey
    ], [palette, kind, palette, rank, rank === 0 ? slice.key : active.key], JSON.stringify(status))
    if (status.verify === 'stale') assert.equal(verifyBadgeTone(slice, snapshot), 'warn')
    if (slice.crossReview === 'invalid') {
      const withQuestion = { ...snapshot, board: [...snapshot.board, redlinePost('ask', 'ask', '下一步如何处理？', 3)] }
      const entry = buildDeliveryEntries(withQuestion, buildProgressLedger(withQuestion), 'all').all
        .find((entry) => entry.slice?.key === slice.key)!
      assert.deepEqual(deliveryStage(withQuestion, entry), { label: slice.report?.verdict === 'invalid' ? '审查未得出结论' : '审查记录异常', palette: 'danger' })
    }
  }
})

test('CI states populate the four ledger sections with the same labels as home and evidence', () => withStubDocument(() => {
  const base = { ...redlineSlice, verify: 'pass', crossReview: 'pass' } satisfies Slice
  const checked = { ...base, key: 'passed', stage: 5, label: 'issue-1a' }
  const ready: Slice = { ...base, key: 'ready', stage: 5, ci: { status: 'ready', at: redlineTime, armedAt: null } }
  const waiting: Slice = { ...base, key: 'wait', stage: 4, ci: { status: 'waiting', at: null, armedAt: null } }
  const unconfirmed: Slice = { ...base, key: 'unconfirmed', stage: 4, ci: { status: 'unconfirmed', at: null, armedAt: null } }
  const archived = mkSlice({ key: 'archived', stage: null })
  const snapshot = redlineSnapshot({
    slices: [checked, ready, waiting, unconfirmed, archived], roster: [],
    alerts: [{ slice: ready.key, kind: 'gate2' }],
    timeline: [{ slice: ready.key, kind: 'ci-ready', at: redlineTime, head: ready.head, round: null }]
  })
  const ledger = buildProgressLedger(snapshot)
  assert.deepEqual(ledger.pending.map((item) => item.slice?.key), [ready.key, unconfirmed.key])
  assert.deepEqual(ledger.active.map((item) => item.slice.key), [waiting.key])
  assert.deepEqual(ledger.passed.map((item) => item.slice.key), [checked.key])
  assert.deepEqual(ledger.archived.map((item) => item.slice.key), [archived.key])
  assert.equal(isSliceVerifiedPass(unconfirmed), false)
  assert.match(pickPrimarySituation(snapshot).title, /CI 结果待确认/)
  const member = redlineMember(unconfirmed, 'worker', 'done')
  const unconfirmedOnly = { ...snapshot, slices: [unconfirmed], alerts: [], timeline: [], roster: [member],
    tasks: [redlineTask('task', 'succeeded')] }
  assert.deepEqual(headerStatus(unconfirmedOnly), { text: 'CI 结果待确认', tone: 'warn' })
  assert.equal(buildDispatchGroups(unconfirmedOnly)[0]?.badge.label, 'CI 结果待确认')
  const ctx = makeStubCtx(unconfirmedOnly, { inspectorSliceKey: unconfirmed.key, inspectorState: openedInspector('evidence') })
  const inspector = new StubDomNode('aside')
  renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
  assert.match(inspector.textContent, /CI 结果待确认/)
  renderProgress(ctx)
  assert.match(ctx.contentEl.textContent ?? '', /CI 结果待确认/)
  assert.doesNotMatch(ctx.contentEl.textContent ?? '', /✓ 已验审|CI 就绪·待放行/)
}))

test('progress timestamps use task events and bound stage starts across refreshes', () => {
  const start = redlineTime
  const now = start + 18 * 60_000
  const waiting: Slice = { ...redlineSlice, stage: 4, ci: { status: 'waiting', at: start, armedAt: start } }
  const reviewing: Slice = { ...redlineSlice, stage: 3, crossReview: 'pending', verify: 'pass',
    lastRound: { round: 2, status: 'STARTED', verdict: 'PENDING', head: redlineSlice.head, at: start, reasonCode: null } }
  const verifying: Slice = { ...redlineSlice, stage: 2, verify: 'pending',
    verifyChecks: [{ name: 'drive', status: 'RUNNING', startedAt: start, head: redlineSlice.head, exitCode: null, durationMs: null }] }
  const commit = { slice: redlineSlice.key, at: start - 10_000, kind: 'commit', head: redlineSlice.head, round: null } as const
  for (const [slice, latestAt] of [[waiting, start], [reviewing, start], [verifying, commit.at]] as const) {
    for (const at of [now, now + 70_000]) {
      const snapshot = redlineSnapshot({ at, slices: [slice], roster: [], timeline: [commit] })
      const ledger = buildProgressLedger(snapshot)
      assert.equal(ledger.pending.length, 0)
      assert.equal(ledger.active[0]?.latestAt, latestAt)
      assert.equal(ledger.active[0]?.waitingSince, start)
      assert.equal(formatProgressTime(latestAt, ledger.active[0]!.waitingSince, now), '已等待 18 分钟')
    }
  }
  const newCommit = { ...commit, at: now - 3 * 60_000 }
  const progressed = buildProgressLedger(redlineSnapshot({ slices: [waiting], timeline: [newCommit] })).active[0]!
  assert.equal(progressed.waitingSince, null)
  assert.equal(formatProgressTime(progressed.latestAt, progressed.waitingSince, now), '最近进展 3 分钟前')
  const unknown = redlineSnapshot({ at: now, slices: [redlineSlice], roster: [redlineMember(redlineSlice, 'worker', 'working')] })
  assert.equal(buildProgressLedger(unknown).active[0]?.latestAt, null)
  assert.equal(pickPrimarySituation(unknown, now).sourceLine, null)
  assert.equal(formatProgressTime(null, null, now), null)
  assert.equal(formatProgressTime(now - 20_000, null, now), '最近进展 刚刚')
  assert.equal(formatProgressTime(start, null, start + 7_200_000), '最近进展 2 小时前')
  assert.equal(formatProgressTime(start, null, start + 172_800_000), '最近进展 2 天前')
  assert.equal(buildProgressLedger({ ...unknown, at: start + 172_800_000 }).pending.length, 0)
})

test('soft refresh timer pauses while hidden and on pagehide, then resumes on pageshow', (t) => {
  const documentStub = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState })
  const windowStub = new EventTarget()
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 })
  let calls = 0
  let at = Date.now()
  refreshWhileVisible(documentStub, windowStub, () => at, () => {
    calls++
    at = Date.now() + 1000
  })
  assert.equal(calls, 0)
  t.mock.timers.tick(30_000)
  assert.equal(calls, 1)
  t.mock.timers.tick(30_000)
  assert.equal(calls, 2)
  documentStub.visibilityState = 'hidden'
  documentStub.dispatchEvent(new Event('visibilitychange'))
  documentStub.visibilityState = 'visible'
  documentStub.dispatchEvent(new Event('visibilitychange'))
  assert.equal(calls, 2)
  documentStub.visibilityState = 'hidden'
  documentStub.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(60_000)
  assert.equal(calls, 2)
  documentStub.visibilityState = 'visible'
  documentStub.dispatchEvent(new Event('visibilitychange'))
  assert.equal(calls, 3)
  windowStub.dispatchEvent(new Event('pagehide'))
  documentStub.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(60_000)
  assert.equal(calls, 3)
  windowStub.dispatchEvent(new Event('pageshow'))
  assert.equal(calls, 4)
  windowStub.dispatchEvent(new Event('pagehide'))
})

test('unstarted checks use neutral evidence labels across progress, inspectors and members', () => withStubDocument(() => {
  const slice = mkSlice({ stage: 1, implementation: null })
  const snapshot = redlineSnapshot({ slices: [slice], roster: [] })
  const progress = makeStubCtx(snapshot, { expandedActiveSlices: new Set([slice.key]) })
  renderProgress(progress)
  const tree = redlineNodes(progress.contentEl).find((node) => redlineHasClass(node, 'delivery-tree'))
  assert.ok(tree)
  assert.ok(redlineNodes(tree).some((node) => node.dataset.stagePhase === 'implementation' && redlineHasClass(node, 'is-dim')))
  assert.equal(redlineNodes(tree).some((node) => node.dataset.stagePhase === 'verification' || node.dataset.stagePhase === 'review'), false,
    'unstarted stage-1 slice does not stack premature future verification/review stages')
  assert.match(progress.contentEl.textContent ?? '', /提交后运行本地检查/)
  const members = makeStubCtx(snapshot)
  renderMembers(members)
  const meta = redlineNodes(members.contentEl).find((node) => redlineHasClass(node, 'worktree-meta-row') && node.textContent.includes('提交后检查'))
  assert.match(meta?.textContent ?? '', /提交后检查.*本版尚未送审/)

  for (const inspectorMode of ['default', 'evidence'] as const) {
    for (const head of [slice.head, null]) {
      const inspector = new StubDomNode('aside')
      const ctx = makeStubCtx({ ...snapshot, slices: [{ ...slice, head }] }, {
        ui: initialUiState('board'), inspectorState: openedInspector(inspectorMode), inspectorSliceKey: slice.key
      })
      renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
      const labels = redlineNodes(inspector).filter((node) => node.dataset.palette === 'neutral').map((node) => node.textContent)
      if (head !== null) {
        assert.ok(labels.includes('提交后检查') && labels.includes('本版尚未送审'), inspectorMode)
      } else {
        assert.equal(labels.filter((label) => label === '未知').length, 2, inspectorMode)
        assert.ok(!labels.includes('提交后检查') && !labels.includes('本版尚未送审'))
      }
    }
  }
  assert.equal(resolveSliceReviewJudgment(slice, emptySnapshot()).label, '本版尚未送审')
  assert.equal(formatCompactActiveStage(slice), '实现中')
  const initial = { ...slice, stage: null }
  assert.equal(formatSliceStageSummary(initial), '准备开始')
  assert.equal(formatSliceStageSummary({ ...initial, tier: null, decisions: 1 }), '准备开始')
  assert.equal(formatSliceStageSummary({ ...initial, verify: 'invalid' }), '检查记录异常')
  assert.equal(formatSliceStageSummary({ ...initial, head: null }), '阶段未知')
}))

test('progress indicator distinguishes attached main, Bot coordination and read-only main', () => withStubDocument(() => {
  const child = mkSlice({ stage: 1, runScope: 'current' })
  const bot = mkSlice({ key: 'bot-tree', botManaged: true, runScope: 'other' })
  const main = mkSlice({ key: 'main', label: 'main', main: true, tier: null, stage: null })
  const attached = { ...redlineMember(main, 'live-main', 'working', 'main'), jump: 'terminal' as const }
  for (const [slices, members, label, online] of [
    [[main, child], [], 'main 只读', false],
    [[main, child, bot], [], 'Bot 托管', true],
    [[main, child, bot], [attached], 'main 主控执行中', true]
  ] as const) {
    const ctx = makeStubCtx(redlineSnapshot({ slices: [...slices], roster: [], members: [...members], selectedRun: 'selected' }))
    renderProgress(ctx)
    const indicator = redlineNodes(ctx.contentEl).find((node) => redlineHasClass(node, 'progress-main-indicator'))
    assert.ok(indicator)
    assert.equal(indicator.textContent, label)
    assert.equal(redlineHasClass(indicator, 'is-online'), online)
    assert.equal(redlineHasClass(indicator.childNodes[0], 'is-online'), online)
    if (label === 'Bot 托管') assert.match((indicator as unknown as HTMLElement).title, /Orca Bot.*main 保持只读/)
  }
}))

test('progress ledger summary bar, pending triage jumps, proof bar CI slots, and compact active rows preserve Slice 2 invariants', () => withStubDocument(() => {
  const now = Date.now()
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null, runScope: 'project' })
  const emptySnap = redlineSnapshot({ slices: [mainSlice], roster: [], tasks: [], board: [], timeline: [] })
  const emptyCtx = makeStubCtx(emptySnap)
  renderProgress(emptyCtx)
  assert.equal(redlineNodes(emptyCtx.contentEl).some((n) => redlineHasClass(n, 'progress-summary-bar')), false,
    'summary bar must be hidden when totalCount === 0')

  const pendingQuestionSlice = mkSlice({
    key: 's-q', label: 'wt-question', tier: 'L2', stage: 1, head: 'aaaa1111', runScope: 'current'
  })
  const pendingUnconfirmedSlice = mkSlice({
    key: 's-unconfirmed', label: 'wt-ci-old', tier: 'L2', stage: 4, head: 'bbbb2222', runScope: 'current',
    verify: 'pass', crossReview: 'pass', verifyHead: 'bbbb2222', receiptHead: 'bbbb2222',
    ci: { status: 'unconfirmed', at: now - 10 * 60_000, armedAt: null }
  })
  const pendingRestrictedSlice = mkSlice({
    key: 's-restricted', label: 'wt-restricted', tier: 'L2', stage: 4, head: 'cccc3333', runScope: 'current',
    verify: 'pass', crossReview: 'pass', verifyHead: 'cccc3333', receiptHead: 'cccc3333',
    mergeRestriction: 'BLOCKED · 需评审'
  })
  const activeImplSlice = mkSlice({
    key: 's-impl', label: 'wt-impl', tier: 'L2', stage: 1, head: 'dddd4444', runScope: 'current'
  })
  const activeReviewSlice = mkSlice({
    key: 's-rev', label: 'wt-review', tier: 'L2', stage: 3, head: 'eeee5555', runScope: 'current',
    verify: 'pass', crossReview: 'pending',
    lastRound: { round: 1, head: 'eeee5555', status: 'STARTED', verdict: 'PENDING', reasonCode: null, at: now - 18 * 60_000 }
  })
  const activeCiWaitSlice = mkSlice({
    key: 's-ci-wait', label: 'wt-ci-wait', tier: 'L2', stage: 4, head: 'ffff6666', runScope: 'current',
    verify: 'pass', crossReview: 'pass', verifyHead: 'ffff6666', receiptHead: 'ffff6666',
    ci: { status: 'waiting', at: now - 26 * 60_000, armedAt: now - 26 * 60_000 }
  })
  const activeNoTimeSlice = mkSlice({
    key: 's-no-time', label: 'wt-notime', tier: 'L1', stage: 1, head: '12345678', runScope: 'current'
  })
  const passedSlice = mkSlice({
    key: 's-passed', label: 'wt-passed', tier: 'L2', stage: 5, head: '99990000', runScope: 'current',
    verify: 'pass', crossReview: 'pass', verifyHead: '99990000', receiptHead: '99990000'
  })
  const archivedSlice = mkSlice({
    key: 's-arch', label: 'wt-arch', tier: null, stage: null, head: '00001111', runScope: 'current'
  })

  const questionPost: BoardPost = {
    ...postFields, id: 'p-q', sequence: 2, at: now - 5 * 60_000, type: 'question',
    subject: '确认接口兼容', body: '是否保留旧版回调字段？', from: '@implementer', to: '@main',
    member: 'm-q', recipient: 'm-main', taskId: 't-q', dispatchId: 'd-q', outcome: null
  }
  const unmappedEscalation: BoardPost = {
    ...postFields, id: 'p-esc', sequence: 3, at: now - 7 * 60_000, type: 'escalation',
    subject: '依赖环境异常', body: '远端镜像拉取失败，无法继续', from: '@implementer', to: '@main',
    member: null, recipient: 'm-main', taskId: 't-esc', dispatchId: 'd-esc', outcome: 'blocked'
  }

  const snapshot = redlineSnapshot({
    at: now,
    slices: [
      mainSlice, pendingQuestionSlice, pendingUnconfirmedSlice, pendingRestrictedSlice,
      activeImplSlice, activeReviewSlice, activeCiWaitSlice, activeNoTimeSlice, passedSlice, archivedSlice
    ],
    roster: [
      redlineMember(pendingQuestionSlice, 'm-q', 'waiting'),
      redlineMember(activeImplSlice, 'm-impl', 'working'),
      redlineMember(activeNoTimeSlice, 'm-notime', 'working')
    ],
    tasks: [
      redlineTask('t-q', 'waiting', { title: '接口兼容派工', members: ['m-q'], at: now - 10 * 60_000 }),
      redlineTask('t-esc', 'blocked', { title: '未映射受阻派工', members: [], at: now - 12 * 60_000 }),
      redlineTask('t-impl', 'running', { title: '实现派工', members: ['m-impl'], at: now - 20 * 60_000 })
    ],
    board: [questionPost, unmappedEscalation],
    timeline: [
      { slice: pendingUnconfirmedSlice.key, at: now - 20 * 60_000, kind: 'ci-ready', head: 'oldhead0', round: null },
      { slice: activeImplSlice.key, at: now - 3 * 60_000, kind: 'commit', head: 'dddd4444', round: null },
      { slice: activeCiWaitSlice.key, at: now - 30 * 60_000, kind: 'commit', head: 'ffff6666', round: null }
    ]
  })

  assert.equal(formatSliceStageSummary(activeImplSlice, snapshot), '实现 / 修复')
  assert.equal(formatCompactActiveStage(activeImplSlice, snapshot), '实现中')

  let switchedTab: TabId | null = null
  const ctx = makeStubCtx(snapshot, {
    dispatch(action) {
      if (action.type === 'switchTab') switchedTab = action.tab
    }
  })
  renderProgress(ctx)

  const nodes = redlineNodes(ctx.contentEl)
  const summaryBar = nodes.find((n) => redlineHasClass(n, 'progress-summary-bar'))
  assert.ok(summaryBar, 'summary bar must render when totalCount > 0')
  const filterPills = redlineNodes(summaryBar).filter((n) => redlineHasClass(n, 'progress-filter-pill'))
  assert.deepEqual(
    filterPills.map((p) => [p.dataset.progressFilter, p.textContent, p.attributes['aria-pressed']]),
    [
      ['all', '全部10', 'true'],
      ['pending', '待处理4', 'false'],
      ['active', '进行中4', 'false'],
      ['passed', '已通过 / 执行者已回报1', 'false']
    ]
  )
  assert.equal(nodes.some((n) => redlineHasClass(n, 'progress-tier-count')), false,
    'tier headers must not repeat count bubbles')

  assert.equal(nodes.some((n) => redlineHasClass(n, 'unlock-offer')), false, 'home must never render unlock-offer')

  const unconfirmedRow = nodes.find((n) => n.dataset.sliceKey === pendingUnconfirmedSlice.key && redlineHasClass(n, 'delivery-queue-row'))
  assert.ok(unconfirmedRow, 'unconfirmed CI slice must appear in parallel pending queue')
  redlineNodes(unconfirmedRow).find((n) => n.dataset.action === 'select-progress-slice')!.click()
  const unconfirmedFocus = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === pendingUnconfirmedSlice.key && redlineHasClass(n, 'focus-task-card'))
  assert.ok(unconfirmedFocus, 'selecting unconfirmed CI row renders its focus card')
  const unconfirmedTree = redlineNodes(unconfirmedFocus).find((n) => redlineHasClass(n, 'delivery-tree'))
  assert.match(unconfirmedTree?.textContent ?? '', /CI 结果待确认/)
  assert.doesNotMatch(unconfirmedTree?.textContent ?? '', /CI 就绪(?!·未验审)|✓ 已验审/)

  const restrictedRow = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === pendingRestrictedSlice.key && redlineHasClass(n, 'delivery-queue-row'))
  assert.ok(restrictedRow)
  redlineNodes(restrictedRow).find((n) => n.dataset.action === 'select-progress-slice')!.click()
  const restrictedFocus = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === pendingRestrictedSlice.key && redlineHasClass(n, 'focus-task-card'))
  const restrictedTree = restrictedFocus ? redlineNodes(restrictedFocus).find((n) => redlineHasClass(n, 'delivery-tree')) : null
  assert.match(restrictedTree?.textContent ?? '', /暂不能合并/)

  const qRow = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === pendingQuestionSlice.key && redlineHasClass(n, 'delivery-queue-row'))
  assert.ok(qRow)
  redlineNodes(qRow).find((n) => n.dataset.action === 'select-progress-slice')!.click()
  const qCard = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === pendingQuestionSlice.key && redlineHasClass(n, 'focus-task-card'))
  const qJump = qCard ? redlineNodes(qCard).find((n) => n.dataset.action === 'open-intervention-board') : null
  assert.equal(qJump?.textContent, '查看提问')
  qJump!.click()
  assert.equal(switchedTab, 'board')
  assert.deepEqual(ctx.boardTaskFilter?.ids, ['t-q'])
  assert.equal(ctx.boardHandoffMode, 'all')

  switchedTab = null
  const unmappedRow = redlineNodes(ctx.contentEl).find((n) => n.dataset.postId === unmappedEscalation.id && redlineHasClass(n, 'delivery-queue-row'))
  assert.ok(unmappedRow, 'unmapped escalation must appear in parallel pending queue')
  redlineNodes(unmappedRow).find((n) => n.dataset.action === 'select-progress-slice')!.click()
  const unmappedCard = redlineNodes(ctx.contentEl).find((n) => n.dataset.postId === unmappedEscalation.id && redlineHasClass(n, 'focus-task-card'))
  assert.ok(unmappedCard, 'unmapped escalation must render in focus card when selected')
  const escJump = redlineNodes(unmappedCard).find((n) => n.dataset.action === 'open-intervention-board')
  assert.equal(escJump?.textContent, '查看上报')
  escJump!.click()
  assert.equal(switchedTab, 'board')
  assert.deepEqual(ctx.boardTaskFilter?.ids, ['t-esc'])

  const currentNodes = redlineNodes(ctx.contentEl)
  const implRow = currentNodes.find((n) => n.dataset.sliceKey === activeImplSlice.key && redlineHasClass(n, 'progress-row-active'))
  const revRow = currentNodes.find((n) => n.dataset.sliceKey === activeReviewSlice.key && redlineHasClass(n, 'progress-row-active'))
  const ciWaitRow = currentNodes.find((n) => n.dataset.sliceKey === activeCiWaitSlice.key && redlineHasClass(n, 'progress-row-active'))
  const noTimeRow = currentNodes.find((n) => n.dataset.sliceKey === activeNoTimeSlice.key && redlineHasClass(n, 'progress-row-active'))
  assert.match(implRow?.textContent ?? '', /实现派工.*wt-impl.*实现中 \(codex\) · 提交 dddd4444 · 最近进展 3 分钟前/)
  assert.match(revRow?.textContent ?? '', /wt-review.*独立审查中 · 已等待 18 分钟/)
  assert.match(ciWaitRow?.textContent ?? '', /wt-ci-wait.*等待 CI · 提交 ffff6666 · 已等待 26 分钟/)
  assert.match(noTimeRow?.textContent ?? '', /wt-notime.*实现中 \(codex\)/)

  const ciWaitSelect = ciWaitRow ? redlineNodes(ciWaitRow).find((n) => n.dataset.action === 'select-progress-slice') : null
  assert.ok(ciWaitSelect, 'active queue row must be selectable into focus detail')
  ciWaitSelect.click()
  const expandedCiCard = redlineNodes(ctx.contentEl).find(
    (n) => n.dataset.sliceKey === activeCiWaitSlice.key && redlineHasClass(n, 'focus-task-card')
  )
  assert.ok(expandedCiCard, 'selecting compact active row renders it in focus delivery card')
  assert.match(redlineNodes(expandedCiCard).find((n) => redlineHasClass(n, 'delivery-tree'))?.textContent ?? '', /等待 CI/)

  ctx.snapshot = { ...snapshot, revision: snapshot.revision + 1, at: now + 60_000 }
  renderProgress(ctx)
  assert.ok(
    redlineNodes(ctx.contentEl).some((n) => n.dataset.sliceKey === activeCiWaitSlice.key && redlineHasClass(n, 'focus-task-card')),
    'manually selected active item must remain in focus card across same-scope refresh'
  )

  const collapseBtn = redlineNodes(ctx.contentEl).find((n) => n.dataset.action === 'collapse-task-detail')
  assert.equal(collapseBtn?.textContent, '收起详情')
  collapseBtn!.click()
  assert.equal(ctx.taskSelection.choice, 'closed')
  assert.equal(redlineNodes(ctx.contentEl).some((n) => redlineHasClass(n, 'focus-task-card')), false)
  assert.ok(
    redlineNodes(ctx.contentEl).some((n) => redlineHasClass(n, 'focus-collapsed-bar')),
    'collapsing focus detail shows restore bar while keeping compact queue visible'
  )
  ctx.snapshot = { ...snapshot, revision: snapshot.revision + 2, at: now + 120_000 }
  renderProgress(ctx)
  assert.equal(redlineNodes(ctx.contentEl).some((n) => redlineHasClass(n, 'focus-task-card')), false,
    'collapsed focus detail remains collapsed across same-scope refresh')

  const memberOnlyPost: BoardPost = {
    ...postFields, id: 'p-member-ask', sequence: 4, at: now - 4 * 60_000, type: 'ask',
    subject: '确认成员问题', body: '仅绑定成员的提问', from: '@implementer', to: '@main',
    member: 'm-q', recipient: 'm-main', taskId: null, dispatchId: null, outcome: null
  }
  const memberOnlySnap = redlineSnapshot({
    at: now,
    slices: [pendingQuestionSlice],
    roster: [redlineMember(pendingQuestionSlice, 'm-q', 'waiting')],
    tasks: [],
    board: [memberOnlyPost]
  })
  const memberCtx = makeStubCtx(memberOnlySnap, {
    dispatch(action) { if (action.type === 'switchTab') switchedTab = action.tab }
  })
  renderProgress(memberCtx)
  const memberJump = redlineNodes(memberCtx.contentEl).find((n) => n.dataset.action === 'open-intervention-board')
  switchedTab = null
  memberJump!.click()
  assert.equal(switchedTab, 'board')
  assert.equal(memberCtx.boardTaskFilter, null)
  assert.equal(memberCtx.boardMemberFilter?.key, 'm-q')

  const orphanPost: BoardPost = {
    ...postFields, id: 'p-orphan-esc', sequence: 5, at: now - 2 * 60_000, type: 'escalation',
    subject: '孤立环境受阻', body: '无成员无派工上报', from: '@implementer', to: '@main',
    member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'blocked'
  }
  const orphanCtx = makeStubCtx(redlineSnapshot({ at: now, slices: [], roster: [], tasks: [], board: [orphanPost] }), {
    dispatch(action) { if (action.type === 'switchTab') switchedTab = action.tab }
  })
  renderProgress(orphanCtx)
  const orphanJump = redlineNodes(orphanCtx.contentEl).find((n) => n.dataset.action === 'open-intervention-board')
  switchedTab = null
  orphanJump!.click()
  assert.equal(switchedTab, 'board')
  assert.equal(orphanCtx.boardTaskFilter, null)
  assert.equal(orphanCtx.boardMemberFilter, null)
  assert.equal(orphanCtx.boardQuery, '孤立环境受阻')

  const closedCiSlice = mkSlice({
    key: 's-closed-ci', label: 'wt-closed', tier: 'L2', stage: 4, head: 'abab1212', runScope: 'current',
    verify: 'pass', crossReview: 'pass', verifyHead: 'abab1212', receiptHead: 'abab1212',
    ci: { status: 'closed', at: now - 15 * 60_000, armedAt: null }
  })
  const closedCtx = makeStubCtx(redlineSnapshot({
    at: now,
    slices: [closedCiSlice],
    roster: [],
    tasks: [],
    timeline: [
      { slice: closedCiSlice.key, at: now - 20 * 60_000, kind: 'pr', head: 'abab1212', round: null },
      { slice: closedCiSlice.key, at: now - 18 * 60_000, kind: 'ci-ready', head: 'abab1212', round: null }
    ]
  }))
  renderProgress(closedCtx)
  const closedFocusHead = redlineNodes(closedCtx.contentEl).find((n) => redlineHasClass(n, 'focus-hero'))?.textContent ?? ''
  assert.doesNotMatch(closedFocusHead, /CI 就绪/)
  const closedTree = redlineNodes(closedCtx.contentEl).find((n) => redlineHasClass(n, 'delivery-tree'))?.textContent ?? ''
  assert.doesNotMatch(closedTree, /CI 就绪/)
  assert.match(closedTree, /PR 已关联/)
}))

test('issue #38 single-screen control: Master-Detail evidence sync, clickable filters, baseline indicators, PR #N, pending audit hints, and active micro-events + terminal shortcut', () => withStubDocument(() => {
  const now = Date.now()
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null, runScope: 'project' })
  const pendingBlocked = mkSlice({
    key: 's-blocked', label: 'wt-blocked', tier: 'L3', stage: 3, head: 'aaa11111', pr: 38, runScope: 'current',
    verify: 'pass', crossReview: 'fail', failures: 2,
    blockingFindings: ['主从联动缺少选中态同步', '缺少窄栏抽屉焦点恢复'],
    implicitDecisions: ['沿用单选高亮左边框', '复用外部提醒折叠态'],
    notCovered: ['多宿主并发切换']
  })
  const pendingAsk = mkSlice({
    key: 's-ask', label: 'wt-ask', tier: 'L2', stage: 1, head: 'bbb22222', runScope: 'current'
  })
  const activeRescue = mkSlice({
    key: 's-active', label: 'wt-rescue', tier: 'L2', stage: 1, head: 'ccc33333', pr: 41, runScope: 'current',
    verify: 'pending',
    verifyChecks: [{ name: 'drive', status: 'RUNNING', exitCode: null, durationMs: null, head: 'ccc33333', startedAt: now - 4 * 60_000 }]
  })
  const activeImplRescue = mkSlice({
    key: 's-impl-rescue', label: 'wt-impl-2', tier: 'L2', stage: 1, head: 'eee55555', runScope: 'current'
  })
  const passedPr = mkSlice({
    key: 's-done', label: 'wt-done', tier: 'L2', stage: 5, head: 'ddd44444', pr: 39, runScope: 'current',
    verify: 'pass', crossReview: 'pass', verifyHead: 'ddd44444', receiptHead: 'ddd44444',
    ci: { status: 'ready', at: now - 10 * 60_000, armedAt: null }
  })

  const askPost: BoardPost = {
    ...postFields, id: 'p-ask', sequence: 1, at: now - 6 * 60_000, type: 'question',
    subject: '确认窄栏行为', body: '窄栏下点击行主体是否直接展开？', from: '@implementer', to: '@main',
    member: 'm-ask', recipient: 'm-main', taskId: 't-ask', dispatchId: 'd-ask', outcome: null
  }
  const snapshot = redlineSnapshot({
    at: now,
    slices: [mainSlice, pendingBlocked, pendingAsk, activeRescue, activeImplRescue, passedPr],
    members: [
      { key: 'm-main', slice: 's-main', role: 'main', engine: 'antigravity', model: 'gemini-4-neon', state: 'waiting', since: now - 30 * 60_000, jump: 'terminal' }
    ],
    roster: [
      { ...redlineMember(pendingAsk, 'm-ask', 'waiting'), jump: null },
      { ...redlineMember(activeRescue, 'm-try1', 'done'), retired: true, engine: 'antigravity', jump: null },
      { ...redlineMember(activeRescue, 'm-try2', 'working'), engine: 'codex', jump: 'terminal' },
      { ...redlineMember(activeImplRescue, 'm-i1', 'done'), retired: true, engine: 'antigravity', jump: null },
      { ...redlineMember(activeImplRescue, 'm-i2', 'working'), engine: 'codex', jump: 'terminal' }
    ],
    tasks: [
      redlineTask('t-ask', 'waiting', { title: '确认窄栏行为', members: ['m-ask'], at: now - 15 * 60_000 }),
      redlineTask('t-r1', 'failed', { title: '初版实现', members: ['m-try1'], at: now - 25 * 60_000, completedAt: now - 20 * 60_000 }),
      redlineTask('t-r2', 'running', { priorTaskIds: ['t-r1'], title: '接替实现紧凑微动态', members: ['m-try2'], at: now - 12 * 60_000 }),
      redlineTask('t-i1', 'failed', { title: '初版样式', members: ['m-i1'], at: now - 22 * 60_000, completedAt: now - 18 * 60_000 }),
      redlineTask('t-i2', 'running', { priorTaskIds: ['t-i1'], title: '二版样式收口', members: ['m-i2'], at: now - 8 * 60_000 })
    ],
    board: [askPost],
    externalAlerts: [{ slice: 's-ext', kind: 'gate2', label: 'issue-99', reason: 'other-run' }]
  })

  assert.equal(formatPendingAuditHint({ implicitDecisions: ['a', 'b'], notCovered: ['c'] }), '含 2 项隐含决策 · 1 项未覆盖')
  assert.equal(formatPendingAuditHint({ implicitDecisions: ['a'], notCovered: [] }), '含 1 项隐含决策')
  assert.equal(formatPendingAuditHint({ implicitDecisions: [], notCovered: ['c'] }), '含 1 项未覆盖')
  assert.equal(formatPendingAuditHint({ implicitDecisions: [], notCovered: [] }), null)

  const focusCalls: Array<{ revision: number; key: string }> = []
  const prevOrca = (globalThis as Record<string, unknown>).orca
  ;(globalThis as Record<string, unknown>).orca = {
    plugin: {
      async request(name: string, input: { revision: number; key: string }) {
        if (name === 'swarm.focus') {
          focusCalls.push(input)
          return { result: 'terminal' }
        }
        throw new Error(`unexpected request: ${name}`)
      }
    }
  }
  try {
    const inspector = new StubDomNode('aside')
    const strip = new StubDomNode('div')
    const ctx = makeStubCtx(snapshot, {
      renderInspector() {
        renderSituationStrip(this, strip as unknown as HTMLElement)
        renderCanvasInspector(this, inspector as unknown as HTMLElement, null, null)
      },
      renderActiveTab() {
        renderProgress(this)
        this.renderInspector()
      },
      inspectSliceEvidence(sliceKey) {
        if (sliceKey) this.inspectorSliceKey = sliceKey
        this.inspectorState = reduceOnDemandInspector(this.inspectorState, { type: 'open-evidence' })
        this.renderInspector()
      }
    })
    ctx.renderActiveTab()

    assert.equal(strip.hidden, true, 'progress tab with items must hide #situation-strip')
    assert.equal(inspector.hidden, true, 'wide progress tab defaults right inspector closed (2-column layout)')

    ctx.inspectSliceEvidence('s-blocked')
    assert.equal(inspector.hidden, false, 'clicking 核对证据 opens third-column evidence detail')
    assert.match(inspector.textContent, /← 返回派工列表/, 'evidence inspector exposes dispatch list link')
    assert.match(inspector.textContent, /wt-blocked/, 'evidence inspector reflects selected pending slice')
    assert.match(inspector.textContent, /PR #38/, 'evidence inspector displays PR #N')

    const progressNodes = redlineNodes(ctx.contentEl)
    const assertNoNestedButtons = (root: StubDomNode) => {
      const check = (node: StubDomNode, insideButton: boolean) => {
        const isBtn = node.tagName === 'BUTTON'
        assert.equal(insideButton && isBtn, false, `nested <button> forbidden: ${node.className}`)
        for (const child of node.childNodes) check(child, insideButton || isBtn)
      }
      check(root, false)
    }
    assertNoNestedButtons(ctx.contentEl as unknown as StubDomNode)

    const blockedRow = progressNodes.find((n) => n.dataset.sliceKey === 's-blocked' && redlineHasClass(n, 'delivery-queue-row'))!
    assert.ok(redlineHasClass(blockedRow, 'is-selected'), 'primary pending queue row highlighted .is-selected')
    const blockedCard = progressNodes.find((n) => n.dataset.sliceKey === 's-blocked' && redlineHasClass(n, 'focus-task-card'))!
    assert.match(blockedCard.textContent, /PR #38/)
    assert.match(blockedCard.textContent, /（共 2 项阻塞）/)
    assert.match(blockedCard.textContent, /主要取舍/)
    assert.match(blockedCard.textContent, /未查证/)
    const blockedTree = redlineNodes(blockedCard).find((n) => redlineHasClass(n, 'delivery-tree'))!
    assert.match(blockedTree.textContent, /PR #38/)

    const askRow = progressNodes.find((n) => n.dataset.sliceKey === 's-ask' && redlineHasClass(n, 'delivery-queue-row'))!
    assert.doesNotMatch(askRow.textContent, /PR #/, 'slices without PR must not render PR placeholder')
    redlineNodes(askRow).find((n) => n.dataset.action === 'select-progress-slice')!.click()
    const askCard = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === 's-ask' && redlineHasClass(n, 'focus-task-card'))!
    assert.ok(redlineNodes(askCard).some((n) => redlineHasClass(n, 'progress-summary') && redlineHasClass(n, 'is-quote')),
      'unanswered question summary must carry quote left border class')

    const activeRow = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === 's-active' && redlineHasClass(n, 'progress-row-active'))!
    assert.match(activeRow.textContent, /wt-rescue/)
    assert.match(activeRow.textContent, /接替实现紧凑微动态/)
    assert.match(activeRow.textContent, /检查中 \(codex · 第2次\) · PR #41 · 运行中 drive · 已等待 4 分钟/)

    const activeImplRow = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === 's-impl-rescue' && redlineHasClass(n, 'progress-row-active'))!
    assert.match(activeImplRow.textContent, /wt-impl-2/)
    assert.match(activeImplRow.textContent, /二版样式收口/)
    assert.match(activeImplRow.textContent, /实现中 \(codex · 第2次\)/)
    assert.equal(formatSliceStageSummary(activeImplRescue, snapshot), '实现 / 修复')

    const jumpBtn = redlineNodes(activeRow).find((n) => n.dataset.action === 'progress-row-jump')!
    assert.equal(jumpBtn.textContent, '')
    const terminal = redlineNodes(jumpBtn).find((node) => node.attributes['data-icon'] === 'terminal')!
    assert.equal(terminal.attributes['stroke-width'], '1.5')
    assert.equal(terminal.childNodes.find((node) => node.tagName === 'rect')?.attributes.rx, '2')
    assert.equal(terminal.childNodes.find((node) => node.tagName === 'path')?.attributes.d,
      'M5.25 6.5L7.25 8l-2 1.5M8.5 9.75h2.5')
    jumpBtn.click()
    assert.deepEqual(focusCalls, [{ revision: snapshot.revision, key: 'm-try2' }])
    assert.equal(ctx.expandedActiveSlices.has('s-active'), false, 'clicking terminal shortcut must not expand row')

    const activeMain = redlineNodes(activeRow).find((n) => n.dataset.action === 'select-progress-slice')!
    activeMain.click()
    assert.equal(ctx.progressMount?.active?.slice?.key, 's-active')
    ctx.inspectSliceEvidence('s-active')
    assert.match(inspector.textContent, /wt-rescue/)
    assert.match(inspector.textContent, /PR #41/)
    assert.ok(
      redlineHasClass(
        redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === 's-active' && redlineHasClass(n, 'progress-row-active'))!,
        'is-selected'
      ),
      'clicking active row highlights .is-selected and syncs right evidence'
    )

    const passedRow = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === 's-done' && redlineHasClass(n, 'progress-row-passed'))!
    assert.match(passedRow.textContent, /PR #39/)
    redlineNodes(passedRow).find((n) => n.dataset.action === 'select-progress-slice')!.click()
    ctx.inspectSliceEvidence('s-done')
    assert.match(inspector.textContent, /wt-done/)
    assert.match(inspector.textContent, /PR #39/)

    const backBtn = redlineNodes(inspector).find((n) => n.dataset.action === 'inspector-back')!
    backBtn.click()
    assert.equal(ctx.inspectorState.open, true)
    assert.equal(ctx.inspectorState.kind, 'default')
    ctx.inspectorState = reduceOnDemandInspector(ctx.inspectorState, { type: 'open-routes' })
    ctx.inspectorState = reduceOnDemandInspector(ctx.inspectorState, { type: 'close-routes' })
    ctx.renderInspector()
    assert.match(inspector.textContent, /本次派工/)
    assert.doesNotMatch(inspector.textContent, /返回派工列表/)
    assert.match(inspector.textContent, /1 次前序尝试/)

    const summaryBar = redlineNodes(ctx.contentEl).find((n) => redlineHasClass(n, 'progress-summary-bar'))!
    assert.match(summaryBar.textContent, /main 主控会话可识别/)
    const extBtn = redlineNodes(summaryBar).find((n) => n.dataset.action === 'toggle-external-alerts')!
    assert.equal(extBtn.textContent, '! 外部提醒 1')
    extBtn.click()
    assert.match(ctx.contentEl.textContent ?? '', /issue-99 · CI 已通过，交付条件待核对（不属于本运行）/)

    const passedFilter = redlineNodes(ctx.contentEl).find((n) => n.dataset.progressFilter === 'passed')!
    passedFilter.click()
    assert.equal(ctx.progressFilter, 'passed')
    assert.equal(redlineNodes(ctx.contentEl).some((n) => n.dataset.progressTier === 'pending'), false)
    assert.equal(redlineNodes(ctx.contentEl).some((n) => n.dataset.progressTier === 'passed'), true)

    const emptyPassedSnap = { ...snapshot, slices: [mainSlice, pendingBlocked] }
    ctx.snapshot = emptyPassedSnap
    renderProgress(ctx)
    assert.match(ctx.contentEl.textContent ?? '', /当前筛选下暂无已通过 \/ 执行者已回报项/)
    const resetBtn = redlineNodes(ctx.contentEl).find((n) => n.dataset.action === 'reset-progress-filter')!
    resetBtn.click()
    assert.equal(ctx.progressFilter, 'all')

    const emptyStrip = new StubDomNode('div')
    renderSituationStrip(makeStubCtx({ ...snapshot, slices: [mainSlice], board: [], tasks: [] }), emptyStrip as unknown as HTMLElement)
    assert.equal(emptyStrip.hidden, false, 'progress tab with totalCount === 0 keeps #situation-strip visible')

    const narrowInspector = new StubDomNode('aside')
    const narrowCtx = makeStubCtx(snapshot, { isDrawerViewport: () => true })
    renderCanvasInspector(narrowCtx, narrowInspector as unknown as HTMLElement, null, null)
    assert.equal(narrowInspector.hidden, true, 'narrow closed drawer stays hidden without auto-rendering evidence/unlock')
    assert.equal(narrowInspector.textContent, '', 'narrow closed drawer renders zero background evidence/unlock content')

    const dagSlice = mkSlice({
      key: 's-dag', label: 'wt-dag', tier: 'L2', stage: 3, head: '12ab34cd', runScope: 'current',
      verify: 'pass', crossReview: 'pending',
      lastRound: { round: 1, head: '12ab34cd', status: 'STARTED', verdict: 'PENDING', reasonCode: null, at: now - 3 * 60_000 }
    })
    const dagSnap = redlineSnapshot({
      at: now,
      slices: [mainSlice, dagSlice],
      roster: [
        { ...redlineMember(dagSlice, 'm-dag-impl', 'done'), role: 'implementer', engine: 'codex', retired: true, jump: null },
        { ...redlineMember(dagSlice, 'm-dag-rev', 'working'), role: 'reviewer', engine: 'antigravity', retired: false, jump: 'terminal' }
      ],
      tasks: [
        redlineTask('t-dag-impl', 'done', { title: '派工 impl', members: ['m-dag-impl'], at: now - 20 * 60_000, completedAt: now - 10 * 60_000 }),
        redlineTask('t-dag-rev', 'running', { title: '派工 review', members: ['m-dag-rev'], dependsOn: ['t-dag-impl'], at: now - 3 * 60_000, completedAt: null })
      ]
    })
    const dagCtx = makeStubCtx(dagSnap)
    renderProgress(dagCtx)
    const dagCard = redlineNodes(dagCtx.contentEl).find((n) => n.dataset.sliceKey === 's-dag' && redlineHasClass(n, 'focus-task-card'))!
    const dagTitle = redlineNodes(dagCard).find((n) => redlineHasClass(n, 'focus-title'))?.textContent ?? ''
    assert.match(dagTitle, /派工 review/)
    assert.doesNotMatch(dagTitle, /派工 impl/)

    const emptyExtSnap = redlineSnapshot({
      at: now,
      selectedRun: 'retired',
      runs: [{ id: 'retired', label: '已结束运行', at: now - 60_000, retired: true }],
      slices: [mainSlice, { ...pendingBlocked, runScope: 'other' }],
      externalAlerts: [{ slice: 's-blocked', kind: 'circuit', label: 'wt-blocked', reason: 'other-run' }]
    })
    const emptyExtCtx = makeStubCtx(emptyExtSnap)
    renderProgress(emptyExtCtx)
    assert.equal(redlineNodes(emptyExtCtx.contentEl).some((n) => redlineHasClass(n, 'progress-summary-bar')), false)
    const emptyExtBtn = redlineNodes(emptyExtCtx.contentEl).find((n) => n.dataset.action === 'toggle-external-alerts')!
    assert.equal(emptyExtBtn.textContent, '! 外部提醒 1')
    emptyExtBtn.click()
    assert.match(emptyExtCtx.contentEl.textContent ?? '', /wt-blocked · 自动重试已暂停（不属于本运行）/)

    const askBlockedSlice = mkSlice({
      key: 's-ask-blocked', label: 'wt-ask-blocked', tier: 'L2', stage: 3, head: '55aa66bb', runScope: 'current',
      verify: 'pass', crossReview: 'fail', failures: 1,
      blockingFindings: ['阻塞一：旧派工标题', '阻塞二：空账本外部提醒']
    })
    const askBlockedPost: BoardPost = {
      ...postFields, id: 'p-ask-blocked', sequence: 9, at: now - 2 * 60_000, type: 'question',
      subject: '确认修复方案', body: '请确认修复方案', from: '@implementer', to: '@main',
      member: 'm-ab', recipient: 'm-main', taskId: 't-ab', dispatchId: 'd-ab', outcome: null
    }
    const askBlockedSnap = redlineSnapshot({
      at: now,
      slices: [mainSlice, askBlockedSlice],
      roster: [{ ...redlineMember(askBlockedSlice, 'm-ab', 'waiting'), jump: null }],
      tasks: [redlineTask('t-ab', 'waiting', { title: '修复终审问题', members: ['m-ab'], at: now - 5 * 60_000 })],
      board: [askBlockedPost]
    })
    const askBlockedCtx = makeStubCtx(askBlockedSnap)
    renderProgress(askBlockedCtx)
    const askBlockedCard = redlineNodes(askBlockedCtx.contentEl).find((n) => n.dataset.sliceKey === 's-ask-blocked' && redlineHasClass(n, 'focus-task-card'))!
    assert.match(askBlockedCard.textContent, /请确认修复方案/)
    assert.match(askBlockedCard.textContent, /待决定/)
  } finally {
    if (prevOrca === undefined) delete (globalThis as Record<string, unknown>).orca
    else (globalThis as Record<string, unknown>).orca = prevOrca
  }
}))

test('Delivery Progress C: single-item focus card renders stage rail, named check states, provenance diffs, and ended conclusions without duplicate selectors', () => withStubDocument(() => {
  const now = Date.now()
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null, runScope: 'project' })
  const verifySlice = mkSlice({
    key: 's-verify', label: 'wt-verify', tier: 'L2', stage: 2, head: 'ab12cd34', runScope: 'current',
    verify: 'pending', crossReview: 'unknown',
    verifyChecks: [
      { name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 38, head: 'ab12cd34' },
      { name: 'drive', status: 'RUNNING', exitCode: null, durationMs: null, head: 'ab12cd34', startedAt: now - 3 * 60_000 }
    ],
    deliveryGaps: ['缺失检查 · lint']
  })
  const implMember: RosterMember = {
    key: 'm-impl', slice: 's-verify', label: 'wt-verify', role: 'implementer', engine: 'codex', model: 'gpt-6.2-sol',
    modelEvidence: {
      runtime: { engine: 'codex', model: 'gpt-6.2-sol', effort: 'ultra', reported: true },
      configured: { engine: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
    },
    state: 'working', since: now - 10 * 60_000, retired: false, jump: 'terminal'
  }
  const verifySnap = redlineSnapshot({
    at: now,
    slices: [mainSlice, verifySlice],
    roster: [implMember],
    tasks: [{
      id: 't-verify', title: '收敛窄长侧栏交付视图', summary: '单任务直接呈现焦点卡片', state: 'running',
      members: ['m-impl'], dependsOn: [], at: now - 10 * 60_000, completedAt: null,
      detail: {
        sliceKey: 's-verify', attemptMember: 'm-impl', goal: '单任务直接呈现目标、阶段、检查和分工',
        report: null, gateQuestion: null, canPreviewReview: true, recentPosts: []
      }
    }],
    timeline: [
      { slice: 's-verify', at: now - 8 * 60_000, kind: 'commit', head: 'ab12cd34', round: null },
      { slice: 's-verify', at: now - 5 * 60_000, kind: 'verify-pass', head: 'ab12cd34', round: null }
    ]
  })

  const ctx = makeStubCtx(verifySnap)
  renderProgress(ctx)
  const nodes = redlineNodes(ctx.contentEl)
  assert.equal(nodes.some((n) => redlineHasClass(n, 'delivery-queue')), false, 'single item must not render redundant queue')
  assert.equal(nodes.some((n) => n.tagName === 'SELECT'), false, 'single item must not render redundant picker')
  const focus = nodes.find((n) => redlineHasClass(n, 'focus-task-card'))!
  assert.ok(focus)
  assert.match(focus.textContent, /收敛窄长侧栏交付视图/)
  assert.match(focus.textContent, /doctor 已通过/)
  assert.match(focus.textContent, /drive 运行中/)
  assert.match(focus.textContent, /lint 检查未齐/)
  assert.match(focus.textContent, /运行回报/)
  assert.match(focus.textContent, /启动配置有差异/)
  assert.match(focus.textContent, /预览预计终审/)
  assert.ok(nodes.some((n) => redlineHasClass(n, 'delivery-tree')), 'governed slice renders vertical execution tree')
  assert.equal(nodes.some((n) => redlineHasClass(n, 'stage-rail')), false, 'replaces redundant horizontal stage rail')
  assert.equal(nodes.some((n) => n.dataset.stagePhase === 'review' || n.dataset.stagePhase === 'release'), false, 'does not stack unhappened future nodes')
  assert.doesNotMatch(focus.textContent, /\d+%/, 'must not fabricate progress percentage')

  const mergedSlice = mkSlice({
    key: 's-merged', label: 'wt-merged', tier: 'L2', stage: 5, head: 'fe12dc34', pr: 49, runScope: 'current',
    verify: 'pass', crossReview: 'pass', verifyHead: 'fe12dc34', receiptHead: 'fe12dc34',
    ci: { status: 'closed', at: now - 20 * 60_000, armedAt: null, merged: true }
  })
  const retiredSnap = redlineSnapshot({
    at: now,
    runs: [{ id: 'retired', label: '历史运行', at: now - 30 * 60_000, retired: true }],
    selectedRun: 'retired',
    slices: [mainSlice, mergedSlice],
    roster: [{ ...implMember, slice: 's-merged', retired: true, state: 'done', jump: null }],
    tasks: [{
      id: 't-merged', title: '已合并历史任务', summary: '完成合入', state: 'completed',
      members: ['m-impl'], dependsOn: [], at: now - 30 * 60_000, completedAt: now - 20 * 60_000,
      detail: { sliceKey: 's-merged', attemptMember: 'm-impl', goal: '历史合入验证', report: '已交付并合并', gateQuestion: null, canPreviewReview: false, recentPosts: [] }
    }]
  })
  const retiredCtx = makeStubCtx(retiredSnap)
  renderProgress(retiredCtx)
  const retiredFocus = redlineNodes(retiredCtx.contentEl).find((n) => redlineHasClass(n, 'focus-task-card'))!
  assert.match(retiredFocus.textContent, /PR #49 已合并入目标分支/)
  assert.match(retiredFocus.textContent, /当时分工/)
  assert.doesNotMatch(retiredFocus.textContent, /定位终端/)
  const inspector = new StubDomNode('aside')
  retiredCtx.inspectorState = reduceOnDemandInspector(retiredCtx.inspectorState, { type: 'open-evidence' })
  renderCanvasInspector(retiredCtx, inspector as unknown as HTMLElement, null, null)
  assert.match(inspector.textContent, /PR 已合并/)
  assert.doesNotMatch(inspector.textContent, /Gate 2|待合并|关闭或合并/)
}))

test('Delivery Progress C: persistent routes controller preserves select node across same-scope refresh, rejects stale replies, and toggles narrow drawer dialog ARIA', async () => withStubDocumentAsync(async () => {
  const routesData = parseRoutes(routeResponse())!
  let snap = redlineSnapshot({ revision: 1, project: 'demo', selectedRun: 'active' })
  let invalidated = 0
  const pendingLoads: Array<(value: typeof routesData | null) => void> = []
  const ctrl = createRoutesController({
    getSnapshot: () => snap,
    load: () => new Promise((resolve) => { pendingLoads.push(resolve) }),
    refresh: async () => {},
    onScopeInvalidated: () => { invalidated += 1; ctrl.close() }
  })
  const host = new StubDomNode('aside')
  const ctx = makeStubCtx(snap, {
    inspectorState: openedInspector('routes'),
    isDrawerViewport: () => true
  })

  ctrl.open(undefined, 'L3')
  renderCanvasInspector(ctx, host as unknown as HTMLElement, null, null, ctrl)
  assert.equal(host.attributes.role, 'dialog', 'open narrow drawer sets role="dialog"')
  assert.equal(host.attributes['aria-modal'], 'true', 'open narrow drawer sets aria-modal="true"')

  const flush = async () => { await Promise.resolve(); await Promise.resolve() }
  pendingLoads.shift()!(routesData)
  await flush()
  const selectBefore = redlineNodes(host).find((n) => n.tagName.toLowerCase() === 'select')!
  assert.ok(selectBefore, 'kind select mounted')
  assert.match(host.textContent, /按当前规则预计/)
  assert.match(host.textContent, /假设恢复 Pi Gemini/)
  assert.match(host.textContent, /仅预览/)

  // Background refresh in same scope must preserve the exact <select> AND <details><summary> DOM nodes
  const summaryBefore = redlineNodes(host).find((n) => n.tagName.toLowerCase() === 'summary')!
  assert.ok(summaryBefore, 'reference disclosure summary mounted')
  snap = { ...snap, revision: 2 }
  ctx.snapshot = snap
  ctrl.update(snap)
  pendingLoads.shift()!(routesData)
  await flush()
  const selectAfter = redlineNodes(host).find((n) => n.tagName.toLowerCase() === 'select')!
  const summaryAfter = redlineNodes(host).find((n) => n.tagName.toLowerCase() === 'summary')!
  assert.strictEqual(selectAfter, selectBefore, 'same-scope background refresh must keep the exact select DOM node to preserve keyboard focus')
  assert.strictEqual(summaryAfter, summaryBefore, 'same-scope background refresh must keep the exact summary DOM node to preserve disclosure focus')

  // Even when routes payload changes on background refresh, disclosure summary shells remain the same nodes
  const rawChanged = routeResponse()
  rawChanged.scenarios[0]!.other_disabled_pool_count = 1
  const changedRoutes = parseRoutes(rawChanged)!
  snap = { ...snap, revision: 2.5 }
  ctx.snapshot = snap
  ctrl.update(snap)
  pendingLoads.shift()!(changedRoutes)
  await flush()
  assert.strictEqual(
    redlineNodes(host).find((n) => n.tagName.toLowerCase() === 'summary'),
    summaryBefore,
    'changed background refresh must update disclosure body in place without replacing summary node'
  )

  // Simulate Pi Gemini toggle shows real-vs-simulated diff without touching snapshot
  const checkbox = redlineNodes(host).find((n) => n.tagName.toLowerCase() === 'input')!
  ;(checkbox as unknown as { checked: boolean }).checked = true
  checkbox.dispatch('change')
  assert.match(host.textContent, /模拟预览 · 假设恢复 Pi Gemini/)
  assert.match(host.textContent, /与真实规则对照（有变化）/)

  // Switching to wide viewport removes modal dialog role while keeping inspector
  ctx.isDrawerViewport = () => false
  renderCanvasInspector(ctx, host as unknown as HTMLElement, null, null, ctrl)
  assert.equal(host.attributes.role, undefined, 'wide inline inspector removes role="dialog"')
  assert.equal(host.attributes['aria-modal'], undefined, 'wide inline inspector removes aria-modal')

  // Switching project invalidates immediately and discards late replies
  snap = { ...snap, revision: 3 }
  ctx.snapshot = snap
  ctrl.update(snap)
  const lateReply = pendingLoads.shift()!
  snap = { ...snap, revision: 4, project: 'other' }
  ctx.snapshot = snap
  ctrl.update(snap)
  assert.equal(invalidated, 1)
  assert.equal(ctrl.isOpen(), false)
  lateReply(routesData)
  await flush()
  assert.equal(ctrl.isOpen(), false, 'late reply from previous project must never reopen routes')
}))

test('Delivery Progress C: stale, invalid, or unanchored per-check receipts never render green 已通过, while valid same-tree reuse does', () => withStubDocument(() => {
  const now = Date.UTC(2026, 11, 23, 14, 25, 0)
  const mainSlice = mkSlice({
    key: 's-main', label: 'main', main: true, head: 'ea9317a0', tier: null, stage: null,
    verify: 'unknown', crossReview: 'unknown', runScope: 'project'
  })

  const renderChecksFor = (slice: Slice) => {
    const ctx = makeStubCtx(redlineSnapshot({ at: now, slices: [mainSlice, slice] }))
    renderProgress(ctx)
    const nodes = redlineNodes(ctx.contentEl)
    const focus = nodes.find((n) => redlineHasClass(n, 'focus-task-card'))!
    const chips = nodes.filter((n) => redlineHasClass(n, 'tree-twig') && redlineHasClass(n, 'is-check'))
    return { focus, chips }
  }

  // 1. Old HEAD PASS check (exact cross-review repro)
  const staleHead = renderChecksFor(mkSlice({
    key: 's-old-head', label: 'wt-stale', tier: 'L2', stage: 2, head: 'bbbb2222', runScope: 'current',
    verify: 'stale', crossReview: 'unknown',
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 42, head: 'aaaa1111' }]
  }))
  assert.doesNotMatch(staleHead.focus.textContent, /doctor 已通过/, 'old HEAD check must never display green 已通过')
  assert.match(staleHead.focus.textContent, /doctor 旧 HEAD aaaa1111/)
  assert.ok(staleHead.chips.every((c) => !redlineHasClass(c, 'is-pass')), 'stale check twig must not use green pass tone')

  // 2. Same-HEAD baseline-stale receipt
  const staleBaseline = renderChecksFor(mkSlice({
    key: 's-base-stale', label: 'wt-base-stale', tier: 'L2', stage: 2, head: 'bbbb2222', runScope: 'current',
    verify: 'stale', baselineStatus: 'baseline_stale', crossReview: 'unknown',
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 42, head: 'bbbb2222' }]
  }))
  assert.doesNotMatch(staleBaseline.focus.textContent, /doctor 已通过/)
  assert.match(staleBaseline.focus.textContent, /doctor 目标分支有更新/)
  assert.ok(staleBaseline.chips.every((c) => redlineHasClass(c, 'is-wait')))

  // 3. Invalid / dirty-tree receipt
  const invalidReceipt = renderChecksFor(mkSlice({
    key: 's-invalid', label: 'wt-invalid', tier: 'L2', stage: 2, head: 'bbbb2222', runScope: 'current',
    verify: 'invalid', crossReview: 'unknown',
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 42, head: 'bbbb2222' }]
  }))
  assert.doesNotMatch(invalidReceipt.focus.textContent, /doctor 已通过/)
  assert.match(invalidReceipt.focus.textContent, /doctor 检查记录异常/)
  assert.ok(invalidReceipt.chips.every((c) => redlineHasClass(c, 'is-wait')))

  // 4. Missing check.head when slice.head is known
  const missingHead = renderChecksFor(mkSlice({
    key: 's-no-head', label: 'wt-no-head', tier: 'L2', stage: 2, head: 'bbbb2222', runScope: 'current',
    verify: 'pending', crossReview: 'unknown',
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 42, head: null }]
  }))
  assert.doesNotMatch(missingHead.focus.textContent, /doctor 已通过/)
  assert.match(missingHead.focus.textContent, /doctor HEAD 未确认/)
  assert.ok(missingHead.chips.every((c) => redlineHasClass(c, 'is-wait')))

  // 5. Valid same-tree reuse keeps green pass while naming the reuse anchor
  const reused = renderChecksFor(mkSlice({
    key: 's-reused', label: 'wt-reused', tier: 'L2', stage: 3, head: 'bbbb2222', runScope: 'current',
    verify: 'pass', verifyReusedFrom: 'aaaa1111', crossReview: 'pass',
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 42, head: 'aaaa1111' }]
  }))
  assert.match(reused.focus.textContent, /doctor 检查通过（沿用 aaaa1111）/)
  assert.ok(reused.chips.some((c) => redlineHasClass(c, 'is-pass')))
}))

test('A manually collapsed task stays collapsed when the other queue item disappears', () => withStubDocument(() => {
  const task = redlineTask('queued', 'pending', { members: [], detail: {
    sliceKey: null, attemptMember: null, goal: '等派工', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: []
  } })
  const ctx = makeStubCtx(redlineSnapshot({ tasks: [task] }))
  renderProgress(ctx)
  const row = redlineNodes(ctx.contentEl).find((n) => n.dataset.taskId === 'queued')!
  redlineNodes(row).find((n) => n.dataset.action === 'select-progress-slice')!.click()
  redlineNodes(ctx.contentEl).find((n) => n.dataset.action === 'collapse-task-detail')!.click()
  ctx.snapshot = { ...ctx.snapshot, slices: [], roster: [] }
  renderProgress(ctx)
  const expand = redlineNodes(ctx.contentEl).find((n) => n.dataset.action === 'expand-task-detail')
  assert.ok(expand, 'the remaining task must not be forced open')
  expand.click()
  assert.match(ctx.contentEl.textContent ?? '', /等派工/)
}))

test('Distinct unbound escalations on a task remain individually selectable', () => withStubDocument(() => {
  const task = redlineTask('task', 'running', { members: [], detail: {
    sliceKey: null, attemptMember: null, goal: '排查', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: []
  } })
  const board = [1, 2].map((n) => redlinePost(`post-${n}`, 'escalation', `受阻 ${n}`, n, { member: null }))
  const ctx = makeStubCtx(redlineSnapshot({ slices: [], roster: [], tasks: [task], board }))
  renderProgress(ctx)
  const rows = redlineNodes(ctx.contentEl).filter((n) => redlineHasClass(n, 'delivery-queue-row'))
  assert.equal(rows.length, 2)
  for (const row of rows) {
    redlineNodes(row).find((n) => n.dataset.action === 'select-progress-slice')!.click()
    const nodes = redlineNodes(ctx.contentEl)
    assert.equal(nodes.find((n) => redlineHasClass(n, 'focus-task-card'))?.dataset.postId, row.dataset.postId)
    assert.equal(nodes.filter((n) => redlineHasClass(n, 'delivery-queue-row') && redlineHasClass(n, 'is-selected')).length, 1)
  }
}))

test('Closing the selected archive immediately returns both panes to the visible unbound task', () => withStubDocument(() => {
  const archived = mkSlice({ key: 'old', label: '历史树', stage: null })
  const task = redlineTask('queued', 'pending', { members: [], detail: {
    sliceKey: null, attemptMember: null, goal: '排队中', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: []
  } })
  const inspector = new StubDomNode('aside')
  const ctx = makeStubCtx(redlineSnapshot({ slices: [archived], roster: [], tasks: [task] }), {
    renderInspector() { renderCanvasInspector(this, inspector as unknown as HTMLElement, null, null) }
  })
  ctx.renderActiveTab()
  const click = (action: string) => redlineNodes(ctx.contentEl).find((n) => n.dataset.action === action)!.click()
  click('toggle-archived-progress')
  const row = redlineNodes(ctx.contentEl).find((n) => n.dataset.sliceKey === 'old')!
  redlineNodes(row).find((n) => n.dataset.action === 'select-progress-slice')!.click()
  ctx.inspectorState = reduceOnDemandInspector(ctx.inspectorState, { type: 'open-evidence' })
  ctx.renderInspector()
  assert.match(inspector.textContent, /历史树/)
  click('toggle-archived-progress')
  assert.match(ctx.contentEl.textContent ?? '', /排队中/)
  assert.doesNotMatch(inspector.textContent, /当前提交|申请解除熔断|申请解锁|本地验证|独立终审/)
  assert.match(inspector.textContent, /暂无可归属/)
}))

test('Delivery assignments use the current attempt, not the task history or a different role', () => withStubDocument(() => {
  const old = { ...redlineMember(redlineSlice, 'old', 'done'), model: 'previous-model',
    modelEvidence: { runtime: { engine: 'codex', model: 'previous-model', effort: 'high', reported: true } } }
  const current = { ...redlineMember(redlineSlice, 'new', 'working'), model: 'current-model' }
  const detail = { sliceKey: null, attemptMember: null, goal: '重派', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  const assignment = (task: SwarmTask, roster: RosterMember[]) => {
    const ctx = makeStubCtx(redlineSnapshot({ tasks: [task], roster }))
    renderProgress(ctx)
    const row = redlineNodes(ctx.contentEl).find((n) => n.dataset.taskId === task.id && redlineHasClass(n, 'delivery-queue-row'))
    if (row) redlineNodes(row).find((n) => n.dataset.action === 'select-progress-slice')!.click()
    const card = redlineNodes(ctx.contentEl).find((n) => redlineHasClass(n, 'focus-task-card'))!
    assert.equal(card.dataset.taskId, task.id)
    if (task.detail?.sliceKey === null) assert.equal(card.dataset.sliceKey, undefined)
    return redlineNodes(card).filter((n) => redlineHasClass(n, 'assignment-row')).map((n) => n.textContent)
  }
  const retry = redlineTask('retry', 'running', { members: ['old', 'new'], detail })
  assert.deepEqual(assignment(retry, [old, current]), ['执行归属未确认'])
  assert.deepEqual(assignment({ ...retry, detail: { ...detail, attemptMember: 'missing' } }, [old]), ['执行归属未确认'])
  for (const sliceKey of [null, redlineSlice.key]) {
    const rows = assignment({ ...retry, detail: { ...detail, sliceKey, attemptMember: 'new' } }, [old, current])
    assert.match(rows[0]!, /^执行.*current-model/)
    assert.doesNotMatch(rows.join(), /previous-model/)
  }
  const legacy = redlineTask('legacy', 'running', { members: ['new'] })
  assert.match(assignment(legacy, [current])[0]!, /^执行.*current-model/)
}))

test('Delivery assignments never promote review, watch or coordination into execution', () => withStubDocument(() => {
  for (const role of ['reviewer', 'watch-pr', 'main'] as const) {
    const person = { ...redlineMember(redlineSlice, 'worker', 'working', role), model: 'specialist' }
    const task = redlineTask('task', 'running', { detail: {
      sliceKey: redlineSlice.key, attemptMember: person.key, goal: '核对', report: null,
      gateQuestion: null, canPreviewReview: false, recentPosts: []
    } })
    const ctx = makeStubCtx(redlineSnapshot({ tasks: [task], roster: [person] }))
    renderProgress(ctx)
    const rows = redlineNodes(ctx.contentEl).filter((n) => redlineHasClass(n, 'assignment-row'))
    assert.equal(rows[0]?.textContent, '执行归属未确认', role)
    assert.equal(rows.filter((n) => n.textContent.includes('specialist')).length, 1, role)
    assert.match(rows[1]!.textContent, role === 'reviewer' ? /^终审/ : role === 'main' ? /^主控/ : /^PR 监听/)
  }
}))

test('Delivery Progress C: dispatch-mismatched retry task keeps detail.sliceKey=null without inheriting old worktree checks, and wide slice switcher overrides active filter without bounce', () => withStubDocument(() => {
  const now = Date.UTC(2026, 11, 23, 14, 35, 0)
  const prevSlice = mkSlice({
    key: 's-prev', label: '演示工作树', tier: 'L3', stage: 3, head: 'aaaabbbb', runScope: 'current',
    verify: 'pass', verifyHead: 'aaaabbbb',
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 100, head: 'aaaabbbb' }]
  })
  const prevMember: RosterMember = {
    key: 'm-prev', slice: 's-prev', label: '演示工作树', role: 'implementer', engine: 'antigravity',
    model: 'gemini-4-carbon-high', state: 'working', since: now - 20_000, retired: false, jump: 'workspace'
  }
  const retryTask = {
    id: 'task_retry', title: '实现导航', summary: '实现导航', state: 'running' as const,
    members: ['m-prev'], dependsOn: [], at: now - 2_000, completedAt: null,
    detail: {
      sliceKey: null, attemptMember: null, goal: '实现导航', report: null,
      gateQuestion: null, canPreviewReview: false, recentPosts: []
    }
  }
  const retrySnap = redlineSnapshot({
    at: now, slices: [prevSlice], roster: [prevMember], tasks: [retryTask]
  })
  const ledger = buildProgressLedger(retrySnap)
  const entries = buildDeliveryEntries(retrySnap, ledger, 'all').all
  const retryEntry = entries.find((e) => e.task?.id === 'task_retry')
  const sliceEntry = entries.find((e) => e.slice?.key === 's-prev')
  assert.ok(retryEntry, 'retry task must be present as its own delivery entry')
  assert.equal(retryEntry.slice, null, 'retry task with detail.sliceKey=null must never inherit previous worktree')
  assert.equal(retryEntry.progress, null, 'retry task with detail.sliceKey=null must not inherit previous progress ledger item')
  assert.ok(sliceEntry && sliceEntry.task === null, 'previous worktree stays listed separately without stealing retry task')

  // Wide inspector slice switcher selecting an out-of-filter slice clears filter cleanly and stays synced
  const sliceA = mkSlice({ key: 's-a', label: 'issue-1a', tier: 'L3', stage: 1, head: '1111aaaa', runScope: 'current' })
  const sliceB = mkSlice({ key: 's-b', label: '演示工作树', tier: 'L3', stage: 1, head: '2222bbbb', runScope: 'current' })
  const snap = redlineSnapshot({
    at: now,
    slices: [sliceA, sliceB],
    roster: [
      { key: 'm-a', slice: 's-a', label: 'issue-1a', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'waiting', since: now - 5_000, retired: false, jump: null },
      { key: 'm-b', slice: 's-b', label: '演示工作树', role: 'implementer', engine: 'codex', model: 'gpt-6.2-sol', state: 'working', since: now - 5_000, retired: false, jump: null }
    ],
    tasks: [
      {
        id: 't-a', title: '待决定任务', summary: '待决定', state: 'waiting', members: ['m-a'], dependsOn: [], at: now - 5_000, completedAt: null,
        detail: { sliceKey: 's-a', attemptMember: 'm-a', goal: '待决定', report: null, gateQuestion: '是否继续？', canPreviewReview: false, recentPosts: [] }
      },
      {
        id: 't-b', title: '进行中任务', summary: '进行中', state: 'running', members: ['m-b'], dependsOn: [], at: now - 5_000, completedAt: null,
        detail: { sliceKey: 's-b', attemptMember: 'm-b', goal: '进行中', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
      }
    ]
  })
  const inspHost = new StubDomNode('aside')
  const ctx = makeStubCtx(snap, {
    progressFilter: 'active',
    inspectorState: openedInspector('evidence'),
    inspectorSliceKey: 's-b',
    isDrawerViewport: () => false,
    renderInspector: () => renderCanvasInspector(ctx, inspHost as unknown as HTMLElement, null, null),
    inspectSliceEvidence(sliceKey) {
      if (sliceKey) {
        const entry = ctx.progressMount?.entries.find((item) => item.slice?.key === sliceKey)
        if (entry) {
          ctx.progressFilter = 'all'
          ctx.taskSelection = { scope: progressScope(ctx.snapshot), choice: 'manual', target: entry.id }
        }
      }
      ctx.inspectorState = reduceOnDemandInspector(ctx.inspectorState, { type: 'open-evidence' })
      ctx.renderActiveTab()
    }
  })
  ctx.renderActiveTab()
  const select = redlineNodes(inspHost).find((n) => redlineHasClass(n, 'inspector-slice-select'))!
  assert.ok(select, 'wide evidence inspector renders slice switcher')
  ;(select as unknown as { value: string }).value = 's-a'
  select.dispatch('change')
  assert.equal(ctx.progressFilter, 'all', 'selecting out-of-filter slice clears restrictive progress filter')
  assert.equal(ctx.progressMount?.active?.slice?.key, 's-a', 'inspector slice updates without bouncing back')
  const focusedCard = redlineNodes(ctx.contentEl).find((n) => redlineHasClass(n, 'focus-task-card'))!
  assert.equal(focusedCard.dataset.sliceKey, 's-a', 'left focus card switches in lockstep with right slice switcher')
  assert.match(inspHost.textContent, /待决定/)
  assert.match(inspHost.textContent, /原会话/)
}))

function renderDeliveryEvidence(snapshot: Snapshot) {
  return withStubDocument(() => {
    const ctx = makeStubCtx(snapshot, {
      inspectorState: reduceOnDemandInspector(initialOnDemandInspectorState(), { type: 'open-evidence' })
    })
    renderProgress(ctx)
    const inspector = new StubDomNode('aside')
    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    const nodes = redlineNodes(ctx.contentEl)
    const text = (name: string) => nodes.find((node) => redlineHasClass(node, name))?.textContent ?? ''
    const check = (name: string) => nodes.find((node) => redlineHasClass(node, 'is-check') && node.textContent.startsWith(`${name} `))
    const entry = ctx.progressMount!.active!
    return { hero: text('focus-hero'), tree: text('delivery-tree'), recent: text('focus-events'), check,
      inspector: inspector.textContent, entry, stage: deliveryStage(snapshot, entry) }
  })
}

test('PR watch scope stays separate from locally verified commits in progress and evidence', () => {
  const head = 'bbbbbbbb'.repeat(5)
  const previous = 'aaaaaaaa'.repeat(5)
  const at = redlineTime + 10_000
  const render = (watched: string | null, merged = false, commitAt = redlineTime,
    checksAt: string | null = new Date(at).toISOString(), override: Partial<Slice> = {}) => {
    const ci = watchPrReadiness({ pr_ref: 'demo/repo#74', generation: 1, head_sha: watched, armed_at: at,
      ...(merged
        ? { status: 'already_settled', reason: 'pr_merged', checked_at: checksAt }
        : { status: 'armed' }) }, null, 74, 'demo/repo', head)
    const slice = mkSlice({ stage: 4, head: head.slice(0, 8), pr: 74, ci,
      verify: merged && commitAt > at ? 'fail' : 'pass', verifyHead: head.slice(0, 8),
      crossReview: merged && commitAt > at ? 'fail' : 'pass', receiptHead: head.slice(0, 8),
      ...(merged && commitAt > at && { circuitOpen: true, failures: 3 }), ...override })
    return renderDeliveryEvidence(redlineSnapshot({ slices: [slice], roster: [],
      timeline: [{ slice: slice.key, kind: 'commit', at: commitAt, head: slice.head, round: null }] }))
  }
  for (const view of [render(previous), render(null), render(head, false, at + 1)]) {
    assert.match(view.hero, /PR #74.*等待 CI/)
    for (const text of [view.hero, view.entry.guidance.action, view.inspector]) {
      assert.doesNotMatch(text, /等待当前提交的 CI|已推送|正在监听 bbbbbbbb|当前提交已合并/)
      assert.match(text, /核对.*监听回执.*当前提交/)
    }
    assert.equal(view.entry.waitingSince, null)
    assert.match(view.tree, /已验审:bbbbbbbb/)
    assert.doesNotMatch(view.tree, /正在监听 bbbbbbbb/)
  }
  const current = render(head)
  assert.equal(current.entry.waitingSince, at)
  assert.match(current.tree, /正在监听 bbbbbbbb/)
  assert.match(current.inspector, /等待当前提交的 CI/)
  const merged = render(head, true)
  const outOfScope = [
    render(previous, true, at + 1), render(head, true, at + 1), render(head, true, at + 1, 'unknown'),
    render(head, true, at + 1, null), render(null, true, at + 1), render(head.slice(0, 8), true, at + 1),
    render(head, true, at + 1, new Date(Date.now() + 30_000).toISOString())
  ]
  assert.deepEqual([merged.entry.result, merged.entry.lane, merged.entry.ended,
    outOfScope.map(({ entry }) => [entry.result, entry.lane, entry.ended])],
    ['merged', 'passed', true, outOfScope.map(() => [null, 'pending', false])])
  assert.match(merged.hero, /PR #74 已合并/)
  assert.doesNotMatch(merged.hero + merged.tree + merged.inspector, /尚未确认是否包含当前提交|Gate 2/)
  assert.equal(merged.entry.latestAt, redlineTime)
  assert.equal(render(head, true, redlineTime, undefined, { verify: 'unknown', crossReview: 'unknown' }).entry.result, 'merged')
  const verified = render(previous, true)
  assert.deepEqual([verified.entry.result, verified.entry.ended], ['verified', false])
  assert.match(verified.hero, /本地验证与跨家族终审均通过，当前提交的合并范围待确认/)
  assert.match(verified.tree, /合并范围待确认/)
  assert.doesNotMatch(verified.hero, /尚无合并记录/)
  assert.equal(render(head, true, redlineTime, '2026').entry.result, 'verified')
  const dirty = render(head, true, redlineTime, undefined, {
    verify: 'invalid', crossReview: 'unknown', reviewRestartRequired: true,
    deliveryGaps: ['工作树有未提交的产品改动，验审回执待重新核验']
  })
  assert.deepEqual([dirty.entry.result, dirty.entry.lane, dirty.entry.ended], [null, 'active', false])
  assert.equal(dirty.stage.label, '有未提交改动')
  assert.match(dirty.hero, /开发中.*有未提交改动/)
  assert.match(dirty.tree, /合并范围待确认/)
  assert.match(dirty.inspector, /PR 已合并，工作树仍有未提交改动/)
  assert.doesNotMatch(dirty.inspector, /尚未确认是否包含当前提交|已完成/)
  const reviewing = render(previous, true, redlineTime, undefined, {
    crossReview: 'pending', receiptHead: null,
    lastRound: { round: 1, head: head.slice(0, 8), status: 'STARTED', verdict: 'PENDING', reasonCode: null, at }
  })
  assert.equal(reviewing.stage.label, '独立审查中')
  assert.equal(reviewing.entry.lane, 'active')
  assert.equal(reviewing.entry.guidance.owner, '终审成员')
  assert.match(reviewing.tree, /合并范围待确认/)
  for (const view of outOfScope) {
    assert.match(view.hero, /熔断/)
    assert.match(view.inspector, /熔断/)
    assert.match(view.tree, /合并范围待确认.*核对是否包含本版/)
    assert.doesNotMatch(view.hero + view.tree + view.inspector, /已完成|已验审|可合并/)
  }
})

test('PR watch scope keeps a merged dispatch complete after main advances', () => withAuditFixture(async (root) => {
  const head = 'a'.repeat(40)
  const receipt = { pr_ref: 'demo/repo#74', generation: 1, status: 'already_settled', reason: 'pr_merged',
    head_sha: head, checked_at: new Date(redlineTime).toISOString() }
  await writeFile(join(root, '.audit/watch-pr-receipt.json'), JSON.stringify(receipt))
  await writeFile(join(root, '.audit/verify-receipt.json'), JSON.stringify({
    generator: 'orca-kit verify', product_head: head, verified_at: redlineTime - 2000, status: 'PASS',
    checks: [{ name: 'doctor', status: 'PASS', exit_code: 0 }]
  }))
  await writeFile(join(root, '.audit/cross-review-receipt.json'), JSON.stringify({
    review_id: '123456abcdef', head, tier: 'L3', verdict: 'PASS', verified_at: redlineTime - 1000
  }))
  const evidence = await readEvidence(root, 'child', head, parseMetrics({ text: '', partial: false }), {
    mainHead: 'b'.repeat(40), signal: new AbortController().signal,
    readApplicability: async () => ({ schema_version: 1, product_head: head, ancestor_status: 'base_behind',
      verify: 'baseline_stale', cross_review: 'baseline_stale', worktree_dirty: false })
  })
  const watch = (row: typeof evidence.watchPrReceipt) => watchPrReadiness(row, null, 74, 'demo/repo', head)
  const slice = mkSlice({ ...evidence, key: 'child', head: head.slice(0, 8), tier: 'L3', stage: 4, pr: 74,
    ci: watch(evidence.watchPrReceipt), decisions: 0 })
  const snapshot = redlineSnapshot({ slices: [slice], tasks: [redlineTask('task', 'completed')] })
  assert.deepEqual([slice.baselineStatus, slice.verify, slice.crossReview], ['base_behind', 'stale', 'stale'])
  const view = renderDeliveryEvidence(snapshot)
  assert.equal(view.entry.result, 'merged')
  assert.match(view.inspector, /待同步目标分支/)
  assert.doesNotMatch(view.tree + view.inspector, /需(?:更新后|同步后)?重新|待重验|旧 HEAD/)
  const originalPass = redlinePost('original-review', 'VERIFIED', 'PASS', 1, {
    kind: 'review', sliceKey: slice.key, head: slice.head, round: 1, outcome: 'PASS'
  })
  const history = renderDeliveryEvidence({ ...snapshot, board: [originalPass] })
  assert.match(history.inspector, /历史 · 审查通过/)
  assert.doesNotMatch(history.inspector, /需重新审查|需核对本版适用性/)
  const groups = buildDispatchGroups(snapshot)
  assert.equal(formatDispatchHeaderCounter(groups), '1 / 1 完成')
  assert.deepEqual([groups[0]!.badge.label, groups[0]!.badge.palette], ['已合并', 'pass'])
  assert.deepEqual(buildPendingCandidates(snapshot), [])
  assert.equal(pickPrimarySituation(snapshot).title, '全部完成')
  assert.deepEqual(headerStatus(snapshot), { text: '空闲', tone: 'neutral' })

  const controls: Snapshot[] = [
    { ...snapshot, slices: [{ ...slice, ci: watch({ ...receipt, reason: 'pr_closed' }) }] },
    { ...snapshot, slices: [{ ...slice, ci: watch({ ...receipt, head_sha: 'c'.repeat(40) }) }] },
    { ...snapshot, timeline: [{ slice: slice.key, kind: 'commit', at: redlineTime + 1, head: slice.head, round: null }] }
  ]
  for (const uncovered of controls) {
    assert.equal(formatDispatchHeaderCounter(buildDispatchGroups(uncovered)), '0 / 1 完成 · 1 需处理')
    assert.equal(pickPrimarySituation(uncovered).kind, 'stale-head')
    assert.equal(headerStatus(uncovered).text, '待同步目标分支')
    assert.match(renderDeliveryEvidence(uncovered).inspector, /重新验证并发起独立终审/)
  }
  const circuit = { ...snapshot, slices: [{ ...slice, circuitOpen: true, failures: 3 }] }
  assert.equal(pickPrimarySituation(circuit).kind, 'circuit')
  assert.match(renderDeliveryEvidence(circuit).inspector, /自动重试已暂停.*核对原因与解锁额度/)
  const gated: Snapshot = { ...snapshot, alerts: [{ slice: slice.key, kind: 'gate1' }] }
  assert.equal(pickPrimarySituation(gated).kind, 'gate1')
  assert.equal(buildDispatchGroups(gated)[0]!.badge.label, '待 Gate 1')
  const waiting = { ...snapshot, tasks: [redlineTask('task', 'waiting')] }
  assert.equal(buildDispatchGroups(waiting)[0]!.badge.label, '等待中')
  const blocked = { ...snapshot, tasks: [redlineTask('task', 'blocked')] }
  assert.equal(headerStatus(blocked).text, '受阻')
  assert.equal(buildDispatchGroups(blocked)[0]!.badge.palette, 'danger')
}))

test('The existing evidence inspector refreshes historical PR records without a stage change', () => withStubDocument(() => {
  const head = 'bbbbbbbb'.repeat(5)
  const receipt = { pr_ref: 'demo/repo#74', generation: 1, status: 'already_settled', reason: 'pr_merged',
    head_sha: 'a'.repeat(40), checked_at: new Date(redlineTime).toISOString() }
  const historical = watchPrReadiness(receipt, null, 74, 'demo/repo', head)
  const waiting = watchPrReadiness(null, null, 74, 'demo/repo', head)
  const slice = mkSlice({ head: head.slice(0, 8), pr: 74, stage: 4, verify: 'pass', crossReview: 'fail',
    failures: 1, ci: waiting, lastRound: {
      round: 1, head: head.slice(0, 8), status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL', at: redlineTime
    } })
  const ctx = makeStubCtx(redlineSnapshot({ slices: [slice] }), {
    inspectorState: reduceOnDemandInspector(initialOnDemandInspectorState(), { type: 'open-evidence' })
  })
  const inspector = new StubDomNode('aside')
  const refresh = (ci: Slice['ci']) => {
    ctx.snapshot = { ...ctx.snapshot, revision: ctx.snapshot.revision + 1, slices: [{ ...slice, ci }] }
    renderProgress(ctx)
    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    assert.match(inspector.textContent, /审查未通过/)
    return inspector.textContent
  }
  assert.doesNotMatch(refresh(waiting), /PR 记录/)
  assert.match(refresh(historical), /PR 记录合并范围待确认.*核对是否包含本版/)
  assert.doesNotMatch(refresh(waiting), /PR 记录/)
}))

test('Editing during verification changes applicability, never the recorded check outcome', () => withAuditFixture(async (root) => {
  const head = '612da303'.repeat(5)
  const doctor = { name: 'doctor', status: 'PASS', exit_code: 0, duration_ms: 42 }
  const running = { name: 'drive', status: 'RUNNING', exit_code: null, started_at: redlineTime }
  const read = async (dirty: boolean, checks: object[], missing: string[] = []) => {
    await writeFile(join(root, '.audit/verify-receipt.json'), JSON.stringify({
      generator: 'orca-kit verify', product_head: head, verified_at: redlineTime, status: 'FAIL', missing_checks: missing, checks
    }))
    const evidence = await readEvidence(root, 'child', head, parseMetrics({ text: '', partial: false }), {
      mainHead: 'b'.repeat(40), signal: new AbortController().signal,
      readApplicability: async () => ({ schema_version: 1, product_head: head, worktree_dirty: dirty,
        verify: dirty ? 'diagnostic_dirty' : 'exact_head', cross_review: dirty ? 'diagnostic_dirty' : 'unknown' })
    })
    return mkSlice({ ...evidence, key: 'child', head: head.slice(0, 8), tier: 'L2', stage: 2, decisions: 0 })
  }
  const display = (slice: Slice) => renderDeliveryEvidence(redlineSnapshot({
    slices: [slice], roster: [redlineMember(slice, 'worker', 'working')],
    timeline: [{ slice: slice.key, kind: 'verify-pass', head: slice.head, at: redlineTime - 1000, round: null }]
  }))
  const clean = await read(false, [doctor, running])
  const editing = await read(true, [doctor, running])
  assert.deepEqual(editing.verifyChecks, clean.verifyChecks)
  assert.equal(clean.verify, 'pending')
  assert.equal(editing.verify, 'invalid')
  for (const slice of [clean, editing, { ...editing, reviewRestartRequired: true }]) {
    const view = display(slice)
    assert.match(view.check('drive')!.textContent, /运行中/)
    assert.doesNotMatch(view.check('drive')!.textContent, /通过/)
    assert.match(view.inspector, /drive · RUNNING/)
    assert.doesNotMatch(view.inspector, /drive · RUNNING[^\n]*已通过/)
    assert.doesNotMatch(view.hero + view.tree + view.recent, /验证通过|验证 已通过|通过记录|已验审/)
    if (slice === clean) {
      assert.match(view.tree, /doctor 已通过/)
    } else {
      assert.match(view.tree, /有未提交改动.*doctor 上版检查通过/)
      assert.equal(view.check('doctor')!.dataset.checkTone, 'muted')
      assert.match(view.inspector, /有未提交改动.*doctor · PASS.*上版检查通过/)
      assert.equal(view.entry.waitingSince, null)
    }
  }
  const onlyRunning = display(await read(true, [running]))
  assert.doesNotMatch(onlyRunning.tree + onlyRunning.inspector, /已通过|通过记录/)
  const missing = display(await read(false, [doctor, running], ['lint']))
  assert.match(missing.tree, /lint 检查未齐/)
  const failed = display(await read(true, [doctor, { name: 'drive', status: 'FAIL', exit_code: 2 }]))
  assert.equal(failed.entry.attention, 'exception')
  assert.match(failed.tree, /检查报错.*drive 检查报错/)
  assert.match(failed.inspector, /drive · FAIL · 退出码 2/)
  const unrelated = display(await read(true, [
    { ...doctor, product_head: 'a'.repeat(40) }, { ...doctor, name: 'lint', product_head: 'unknown' }, running
  ]))
  assert.match(unrelated.tree, /doctor 旧 HEAD aaaaaaaa/)
  assert.match(unrelated.tree, /lint HEAD 未确认/)
  assert.doesNotMatch(unrelated.tree + unrelated.inspector, /上版检查通过/)
}))

test('Delivery verification keeps a historical pass distinct from the current partial verification', () => {
  const head = '1234abcd'
  const at = redlineTime + 8_000
  const slice = mkSlice({
    head, stage: 2, verify: 'pending', verifyHead: head,
    deliveryGaps: ['缺失检查 · lint'],
    verifyChecks: [
      { name: 'Doctor', head, status: 'PASS', exitCode: 0, durationMs: 42 },
      { name: 'Drive', head, status: 'RUNNING', exitCode: null, durationMs: null, startedAt: at }
    ]
  })
  const timeline: Snapshot['timeline'] = [{ slice: slice.key, at: at - 1_000, head, kind: 'verify-pass', round: null }]
  const snapshot = redlineSnapshot({ slices: [slice], timeline })
  const entry = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all[0]!
  const detail = buildDeliveryDetail(snapshot, entry)
  assert.equal(entry.waitingSince, at)
  assert.equal(entry.guidance.isWaitingOnHuman, false)
  const verification = buildExecutionTree(snapshot, entry, detail)?.find((node) => node.phase === 'verification')
  assert.equal(verification?.mark, 'run')
  assert.equal(verification?.defaultOpen, true)
  assert.deepEqual(detail.verification.map(({ name, tone, applicability }) => [name, tone, applicability]), [
    ['Doctor', 'pass', 'current'], ['Drive', 'running', 'current'], ['lint', 'warn', 'missing']
  ])
  const history = entry.progress!.chain.find((event) => event.kind === 'verify')!
  assert.equal(history.title, '历史验证记录')
  assert.equal(history.head, head)
  assert.ok(!detail.recent.items.some((event) => event.id === history.id))
  assert.equal(detail.review?.kind, 'not-started')

  const pendingReceipt = redlineSnapshot({ slices: [{
    ...slice, verifyChecks: [slice.verifyChecks[0]!]
  }] })
  const pending = buildDeliveryEntries(pendingReceipt, buildProgressLedger(pendingReceipt), 'all').all[0]!
  assert.equal(buildDeliveryDetail(pendingReceipt, pending).verification[0]?.applicability, 'pending')

  const behindSnapshot = redlineSnapshot({ slices: [{ ...slice, baselineStatus: 'base_behind', verify: 'stale' }] })
  const behind = buildDeliveryEntries(behindSnapshot, buildProgressLedger(behindSnapshot), 'all').all[0]!
  assert.equal(buildDeliveryDetail(behindSnapshot, behind).verification[0]?.applicability, 'base-behind')

  const gapSnapshot = redlineSnapshot({ slices: [{
    ...slice, verify: 'fail', verifyChecks: [slice.verifyChecks[0]!], deliveryGaps: ['过期检查 · Doctor、Drive', '缺失检查 · lint、unit']
  }] })
  const gaps = buildDeliveryEntries(gapSnapshot, buildProgressLedger(gapSnapshot), 'all').all[0]!
  assert.deepEqual(buildDeliveryDetail(gapSnapshot, gaps).verification.map(({ name, applicability }) => [name, applicability]), [
    ['Doctor', 'stale'], ['Drive', 'stale'], ['lint', 'missing'], ['unit', 'missing']
  ])
})

test('Only confirmed passes from one previous commit are folded into its history', () => {
  const previous = 'abcd1234'
  const doctor = { name: 'doctor', head: previous, status: 'PASS' as const, exitCode: 0, durationMs: 42 }
  const drive = { ...doctor, name: 'drive' }
  const slice = mkSlice({ head: 'dcba4321', stage: 2, verify: 'stale', verifyHead: previous, verifyChecks: [doctor, drive] })
  const snapshot = redlineSnapshot({
    slices: [slice], roster: [redlineMember(slice, 'worker', 'working')]
  })
  const grouped = renderDeliveryEvidence(snapshot)
  assert.match(grouped.hero, /上轮 2 项检查仅适用于 abcd1234/)
  assert.match(grouped.tree, /doctor 当时已通过.*drive 当时已通过/)
  assert.match(grouped.inspector, /drive.*PASS.*旧 HEAD abcd1234/)

  for (const [check, label] of [
    [{ ...drive, status: 'FAIL', exitCode: 2 }, /drive 旧 HEAD abcd1234 · 失败（退出码 2）/],
    [{ ...drive, status: 'RUNNING', exitCode: null, durationMs: null }, /drive 旧 HEAD abcd1234 · 运行中/],
    [{ ...drive, head: slice.head, status: 'FAIL', exitCode: 7 }, /drive 已过期 · 失败（退出码 7）/],
    [{ ...drive, head: slice.head, status: 'RUNNING', exitCode: null, durationMs: null }, /drive 已过期 · 运行中/],
    [{ ...drive, head: '4567abcd' }, /drive 旧 HEAD 4567abcd/],
    [{ ...drive, head: null }, /drive HEAD 未确认/]
  ] satisfies [Slice['verifyChecks'][number], RegExp][]) {
    const mixed = renderDeliveryEvidence({ ...snapshot, slices: [{ ...snapshot.slices[0]!, verifyChecks: [doctor, check] }] })
    assert.doesNotMatch(mixed.hero, /上轮 2 项检查/)
    assert.match(mixed.hero, /新版待检查/)
    assert.match(mixed.tree, /总验单对应 abcd1234，当前提交待取得适用验单/)
    assert.doesNotMatch(mixed.hero + mixed.tree, /尚未重新验证|上次验证仅适用于/)
    assert.match(mixed.tree, /doctor 旧 HEAD abcd1234/)
    assert.match(mixed.tree, label)
  }
  const incomplete = renderDeliveryEvidence({
    ...snapshot, slices: [{ ...snapshot.slices[0]!, deliveryGaps: ['缺失检查 · lint'] }]
  })
  assert.doesNotMatch(incomplete.hero, /上轮 2 项检查/)
  assert.match(incomplete.tree, /lint 检查未齐/)
})

test('Review summary explains the next action once; recent progress dates the launch', () => {
  const at = redlineTime + 12_000
  const head = 'bbbbbbbb'
  const slice = mkSlice({ stage: 3, head, verify: 'pass', crossReview: 'pending',
    lastRound: { head, round: 2, at, status: 'STARTED', verdict: 'PENDING', reasonCode: null } })
  const reviewer = { ...redlineMember(slice, 'reviewer', 'working', 'reviewer'), since: at }
  const started = redlinePost('r2', 'STARTED', '', 12, { kind: 'review', head, round: 2, at,
    from: '@reviewer', outcome: 'PENDING', sliceKey: slice.key, taskId: null, member: reviewer.key })
  const view = renderDeliveryEvidence(redlineSnapshot({ slices: [slice], roster: [reviewer], board: [started],
    timeline: [{ slice: slice.key, head, at, round: 2, kind: 'review-start' }] }))
  assert.match(view.hero, /codex.*R2.*报告.*核验.*暂不需要你答复/)
  assert.doesNotMatch(view.hero, /独立终审进行中|等待终审报告/)
  assert.equal(view.hero.match(/报告/g)?.length, 1)
  assert.match(view.tree, /R2 复审.*复核中/)
  assert.match(view.recent, new RegExp(`${formatClock(at)}.*发起 R2 复审`))
  assert.doesNotMatch(view.recent, /终审中|已发起独立跨家族终审轮次/)
})

test('Delivery repair requires an acknowledgment from the bound attempt after the rejected round', () => {
  const slice = mkSlice({
    stage: 3, verify: 'pass', crossReview: 'fail', blockingFindings: ['边界校验失败'],
    lastRound: { round: 1, head: 'abcdef01', status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL', at: redlineTime + 4_000 }
  })
  const task = redlineTask('task', 'running', { members: ['old', 'worker'], detail: {
    sliceKey: slice.key, attemptMember: 'worker', goal: '修复边界', report: null, gateQuestion: null,
    recentPosts: ['dispatch'], canPreviewReview: false
  } })
  const old = redlinePost('old-repair', 'message', '已接手本轮返工。', 6, { member: 'old', sliceKey: slice.key })
  const other = redlinePost('other-repair', 'message', '已接手本轮返工。', 7, { taskId: 'other', sliceKey: slice.key })
  const retired = redlinePost('old-decision', 'question', '是否放弃并归档？', 8, { dispatchId: 'old', member: 'old', sliceKey: slice.key })
  const before = redlinePost('before-reject', 'message', '已接手本轮返工。', 3, { sliceKey: slice.key })
  const current = redlinePost('current-repair', 'reply', '已接手本轮返工。', 9, { sliceKey: slice.key })
  const board = [redlineDispatch, old, other, retired, before]
  const snapshot = redlineSnapshot({ slices: [slice], tasks: [{ ...task, detail: { ...task.detail!, recentPosts: ['dispatch', before.id] } }], board })
  const onlyEntry = (snap: Snapshot) => buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all[0]!
  const returned = onlyEntry(snapshot)
  assert.equal(returned.guidance.isWaitingOnHuman, false)
  assert.match(returned.guidance.action, /接手未确认/)
  assert.equal(deliveryStage(snapshot, returned).label, '审查未通过')
  assert.equal(buildDeliveryDetail(snapshot, returned).repair?.acknowledgment, null)
  assert.equal(returned.progress?.chain.some(({ post }) => post?.id === old.id || post?.id === retired.id), false)

  const ackSnapshot = {
    ...snapshot, board: [...board, current], tasks: [{ ...task, detail: { ...task.detail!, recentPosts: [current.id, 'dispatch'] } }]
  }
  const acknowledged = onlyEntry(ackSnapshot)
  assert.equal(deliveryStage(ackSnapshot, acknowledged).label, '正在修改')
  assert.equal(buildDeliveryDetail(ackSnapshot, acknowledged).repair?.acknowledgment?.id, current.id)
  withStubDocument(() => {
    const opened: string[] = []
    const ctx = makeStubCtx({ ...ackSnapshot, board: [redlineDispatch, current] }, {
      openPostDetail: async (post) => { opened.push(post.id) }
    })
    renderProgress(ctx)
    const nodes = redlineNodes(ctx.contentEl)
    const hero = nodes.find((node) => redlineHasClass(node, 'focus-hero'))!
    assert.equal(hero.textContent.match(/接手/g)?.length, 1)
    assert.match(hero.textContent, new RegExp(`${formatClock(current.at)}.*codex 已接手返工`))
    assert.match(hero.textContent, /重新验证.*复审/)
    assert.equal(nodes.find((node) => redlineHasClass(node, 'focus-events'))?.textContent.includes('接手') ?? false, false)
    redlineNodes(hero).find((node) => node.dataset.postId === current.id)!.click()
    assert.deepEqual(opened, [current.id])
  })

  const nextHead = '2345abcd'
  const nextSlice: Slice = { ...slice, stage: 2, head: nextHead, verify: 'stale', crossReview: 'stale',
    blockingFindings: [], lastRound: slice.lastRound }
  const next = { ...ackSnapshot, slices: [nextSlice] }
  const nextEntry = onlyEntry(next)
  const newDetail = buildDeliveryDetail(next, nextEntry)
  assert.equal(nextEntry.id, acknowledged.id)
  assert.equal(newDetail.repair, null)
  assert.equal(newDetail.resolvedPriorBlocking, null)
  const previousTree = buildExecutionTree(ackSnapshot, acknowledged, buildDeliveryDetail(ackSnapshot, acknowledged))!
  const currentTree = buildExecutionTree(next, nextEntry, newDetail)!
  assert.notEqual(currentTree.find((node) => node.phase === 'verification')!.id,
    previousTree.find((node) => node.phase === 'verification')!.id)
  assert.equal(newDetail.rounds[0]?.head, slice.head)
})

test('A refreshed automatically selected entry stays selected when another task becomes urgent', () => {
  const task = (id: string, gateQuestion: string | null) => redlineTask(id, 'running', { members: [], detail: {
    sliceKey: null, attemptMember: null, goal: '核对', report: null, gateQuestion,
    recentPosts: [], canPreviewReview: false
  } })
  const snapshot = redlineSnapshot({ slices: [], tasks: [task('first', null)] })
  const scope = progressScope(snapshot)
  const entries = (snap: Snapshot) => buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all
  const original = resolveDeliverySelection({ scope, choice: 'auto' }, scope, entries(snapshot))
  const refreshed = entries({ ...snapshot, tasks: [...snapshot.tasks, task('urgent', '是否继续？')] })
  assert.equal(refreshed[0]?.task?.id, 'urgent')
  assert.equal(refreshed[0]?.guidance.isWaitingOnHuman, true)
  assert.equal(resolveDeliverySelection(original.selection, scope, refreshed).selected?.task?.id, 'first')
})

test('An open question on an unbound attempt does not acquire the sender’s former worktree', () => {
  const task = redlineTask('task', 'waiting', { detail: {
    sliceKey: null, attemptMember: 'worker', goal: '核对', report: null, gateQuestion: null,
    recentPosts: ['question'], canPreviewReview: false
  } })
  const question = redlinePost('question', 'question', '是否继续核对？', 4)
  const snapshot = redlineSnapshot({
    tasks: [task], board: [question], roster: [redlineMember(redlineSlice, 'worker', 'waiting')]
  })
  const ledger = buildProgressLedger(snapshot)
  const entries = buildDeliveryEntries(snapshot, ledger, 'all').all
  const waiting = entries.find((entry) => entry.task?.id === 'task')
  assert.ok(waiting)
  assert.equal(waiting.slice, null)
  assert.equal(waiting.guidance.isWaitingOnHuman, true)
  assert.equal(buildDeliveryDetail(snapshot, waiting).verification.length, 0)
  assert.ok(entries.some((entry) => entry.slice?.key === redlineSlice.key && entry.lane !== 'pending'))
})

test('A current reviewer is traceable through verified reuse and a round with no ordinal', () => {
  const head = 'abcd1234'
  const sourceHead = 'edba1234'
  const at = redlineTime + 5_000
  const task = redlineTask('task', 'running', { detail: {
    sliceKey: 's-1', attemptMember: 'worker', goal: '核对', report: null, gateQuestion: null,
    recentPosts: [], canPreviewReview: false
  } })
  const current = mkSlice({
    head, stage: 3, verify: 'pass', crossReview: 'pass', reviewReusedFrom: sourceHead, receiptHead: sourceHead,
    lastRound: { round: 1, head, status: 'VERIFIED', verdict: 'PASS', reasonCode: null, at }
  })
  const reviewer = { ...redlineMember(current, 'reviewer', 'done', 'reviewer'), retired: true }
  const reviewPost = redlinePost('review-proof', 'VERIFIED', '', 5, {
    kind: 'review', taskId: null, sliceKey: current.key, head: sourceHead, round: 1,
    outcome: 'PASS', member: reviewer.key, at: at - 1_000
  })
  const snapshot = redlineSnapshot({ slices: [current], roster: [reviewer], tasks: [task], board: [reviewPost] })
  const entryFor = (snap: Snapshot) => buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all[0]!
  assert.equal(entryFor(snapshot).participants.reviewer?.key, reviewer.key)

  const active: Slice = { ...current, crossReview: 'pending', reviewReusedFrom: null, receiptHead: null,
    lastRound: { round: null, head, status: 'STARTED', verdict: 'PENDING', reasonCode: null, at } }
  const live = { ...redlineMember(active, 'new-reviewer', 'working', 'reviewer'), since: at, jump: 'terminal' as const }
  const old = { ...reviewer, since: at, retired: false, state: 'working' as const }
  const started = { ...reviewPost, id: 'review-start', type: 'STARTED', outcome: 'PENDING', head, round: null, at, member: live.key }
  const partial: Snapshot = { ...snapshot, metrics: 'partial', slices: [active], roster: [old, live],
    board: [reviewPost, started] }
  const entry = entryFor(partial)
  assert.equal(entry.participants.reviewer?.key, live.key)
  assert.equal(entry.jumpMember?.key, live.key)
  assert.equal(buildDeliveryDetail(partial, entry).review?.round, null)
  assert.equal(entryFor({ ...partial, board: [reviewPost] }).jumpMember?.key, live.key)
  assert.equal(entryFor({ ...partial, roster: [old], board: [reviewPost] }).participants.reviewer, undefined)
  assert.equal(entryFor({ ...partial, slices: [{ ...active, stage: 2, crossReview: 'stale' }] }).participants.reviewer, undefined)
})

test('A failed worker report keeps its original record and the archive stays incomplete with or without a worktree', () => {
  for (const sliceKey of ['s-1', null]) {
    const slice = mkSlice({ stage: null, runScope: 'current' })
    const task = redlineTask('task', 'failed', { completedAt: redlineTime + 4_000, detail: {
      sliceKey, attemptMember: 'worker', goal: '', report: '交付未完成。', gateQuestion: null,
      recentPosts: ['report'], canPreviewReview: false
    } })
    const report = redlinePost('report', 'worker_done', '交付未完成。', 3, { sliceKey, outcome: 'failed' })
    const snapshot = redlineSnapshot({
      slices: sliceKey ? [slice] : [], tasks: [task], board: [report], selectedRun: 'archived',
      runs: [{ id: 'archived', label: '已结束', retired: true, at: redlineTime }],
      roster: [{ ...redlineMember(slice, 'worker', 'done'), retired: true }]
    })
    const entry = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all[0]!
    const detail = buildDeliveryDetail(snapshot, entry)
    assert.equal(entry.progress?.hasReportedEvidence, sliceKey ? false : undefined)
    assert.match(detail.conclusion ?? '', /已归档，未见交付完成记录/)
    assert.doesNotMatch(detail.guidance.action, /执行者已回报/)
    assert.equal(detail.heroReportPost?.id, report.id)
    assert.ok(!detail.recent.items.some(({ post }) => post?.id === report.id))
  }
})

test('A retired attempt’s unanswered question does not promote the active task on the same worktree', () => {
  const slice = mkSlice({ stage: 1 })
  const detail = { sliceKey: slice.key, goal: '', report: null, canPreviewReview: false, recentPosts: [] }
  const archived = redlineTask('old', 'failed', { members: ['old-worker'], detail: {
    ...detail, attemptMember: 'old-worker', gateQuestion: '旧问题'
  } })
  const active = redlineTask('current', 'running', { members: ['worker'], detail: {
    ...detail, attemptMember: 'worker', gateQuestion: null
  } })
  const snapshot = redlineSnapshot({ slices: [slice], tasks: [archived, active], roster: [
    { ...redlineMember(slice, 'old-worker', 'done'), retired: true }, redlineMember(slice, 'worker', 'working')
  ] })
  const ledger = buildProgressLedger(snapshot)
  assert.deepEqual(buildDeliveryEntries(snapshot, ledger, 'pending').all, [])
  const { primary, archived: history } = buildDeliveryEntries(snapshot, ledger, 'all')
  assert.equal(primary[0]?.task?.id, active.id)
  assert.equal(primary[0]?.lane, 'active')
  assert.equal(history[0]?.task?.id, archived.id)
  assert.equal(history[0]?.result, 'unfinished')
  assert.equal(history[0]?.guidance.isWaitingOnHuman, false)
})

test('Delivery attention agrees across the summary, queue, selected detail and view data', () => withStubDocument(() => {
  const slices = [
    mkSlice({ key: 'verify-fail', verify: 'fail' }),
    mkSlice({ key: 'verify-invalid', verify: 'invalid' }),
    mkSlice({ key: 'review-invalid', stage: 3, verify: 'pass', crossReview: 'invalid' }),
    mkSlice({ key: 'review-void', stage: 3, verify: 'pass', crossReview: 'pending',
      lastRound: { round: 1, head: 'abcdef01', at: redlineTime, status: 'TAMPERED', verdict: 'NONE', reasonCode: 'TAMPERED' } }),
    mkSlice({ key: 'task-blocked', stage: 1 }),
    mkSlice({ key: 'ci-wait', stage: 4, pr: 48, verify: 'pass', crossReview: 'pass',
      ci: { status: 'waiting', at: redlineTime, armedAt: redlineTime } }),
    mkSlice({ key: 'gate', stage: 5, pr: 49, verify: 'pass', crossReview: 'pass',
      ci: { status: 'ready', at: redlineTime, armedAt: redlineTime } }),
    mkSlice({ key: 'merged', stage: 5, pr: 50, verify: 'pass', crossReview: 'pass',
      ci: { status: 'closed', at: redlineTime, armedAt: null, merged: true } })
  ]
  const blocked = redlineTask('blocked', 'blocked', { detail: {
    sliceKey: 'task-blocked', attemptMember: 'worker', goal: '核对', report: null, gateQuestion: null,
    recentPosts: [], canPreviewReview: false
  } })
  const snapshot = redlineSnapshot({ slices, tasks: [blocked], roster: [] })
  const ctx = makeStubCtx(snapshot)
  renderProgress(ctx)

  for (const slice of slices) {
    const attention = slice.key === 'gate' ? 'human' : ['ci-wait', 'merged'].includes(slice.key) ? 'normal' : 'exception'
    const row = redlineNodes(ctx.contentEl).find((node) =>
      redlineHasClass(node, 'delivery-queue-row') && node.dataset.sliceKey === slice.key)!
    assert.equal(row.dataset.attention, attention, slice.key)
    redlineNodes(row).find((node) => node.dataset.action === 'select-progress-slice')!.click()
    const selected = ctx.progressMount?.active
    assert.equal(selected?.slice?.key, slice.key)
    assert.equal(buildDeliveryDetail(snapshot, selected!).attention, attention, slice.key)
    assert.equal(redlineNodes(ctx.contentEl).find((node) => redlineHasClass(node, 'focus-task-card'))?.dataset.attention,
      attention, slice.key)

    const single = makeStubCtx({ ...snapshot, slices: [slice], tasks: slice.key === 'task-blocked' ? [blocked] : [] })
    renderProgress(single)
    const summary = redlineNodes(single.contentEl).find((node) => redlineHasClass(node, 'progress-summary-bar'))
    const label = attention === 'exception' ? /有异常/ : attention === 'human' ? /等你决定/
      : slice.key === 'merged' ? /本次运行 · 已合并/ : /进行中/
    assert.equal(summary?.dataset.attention, attention, slice.key)
    assert.match(summary?.textContent ?? '', label, slice.key)
  }
}))

test('Parallel branches require provable concurrent execution, never created_at overlap or bare running tags', () => {
  const t0 = Date.UTC(2026, 11, 23, 10, 0, 0)
  const root = redlineTask('t-root', 'completed', { title: '方案确认', at: t0 - 600_000, completedAt: t0 - 60_000 })
  const sA = mkSlice({ key: 's-a', label: 'wt-a', stage: 1, head: 'aaaa1111' })
  const sB = mkSlice({ key: 's-b', label: 'wt-b', stage: 1, head: 'bbbb2222' })
  const sC = mkSlice({ key: 's-c', label: 'wt-c', stage: 1, head: 'cccc3333' })
  const mA = { ...redlineMember(sA, 'm-a', 'working'), since: t0 }
  const mB = { ...redlineMember(sB, 'm-b', 'working'), since: t0 }
  const mC = { ...redlineMember(sC, 'm-c', 'working'), since: t0 }

  // 1. Two tasks created at the same created_at (t0) but executed serially: A [t0..t0+10m], B [t0+11m..t0+20m]
  const serialA = redlineTask('t-sa', 'completed', {
    title: '分支 A', members: ['m-a'], dependsOn: ['t-root'], at: t0, completedAt: t0 + 600_000,
    detail: { sliceKey: 's-a', attemptMember: 'm-a', goal: 'A', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: ['p-sa'] }
  })
  const serialB = redlineTask('t-sb', 'completed', {
    title: '分支 B', members: ['m-b'], dependsOn: ['t-root'], at: t0, completedAt: t0 + 1_200_000,
    detail: { sliceKey: 's-b', attemptMember: 'm-b', goal: 'B', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: ['p-sb'] }
  })
  const serialSnap = redlineSnapshot({
    at: t0 + 1_260_000,
    slices: [sA, sB],
    roster: [{ ...mA, state: 'done', retired: true }, { ...mB, state: 'done', retired: true }],
    tasks: [root, serialA, serialB],
    board: [
      redlinePost('p-sa', 'dispatch', '派工 A', 1, { at: t0, taskId: 't-sa', dispatchId: 'd-sa', member: null, recipient: 'm-a' }),
      redlinePost('p-sb', 'dispatch', '派工 B', 2, { at: t0 + 660_000, taskId: 't-sb', dispatchId: 'd-sb', member: null, recipient: 'm-b' })
    ]
  })
  const serialEntries = buildDeliveryEntries(serialSnap, buildProgressLedger(serialSnap), 'all').all
  const serialRel = analyzeDeliveryRelationships(serialSnap, serialEntries, buildDispatchGroups(serialSnap))
  assert.equal(serialRel.parallelGroups.length, 0, 'simultaneous created_at with serial execution must NOT form a parallel fork')

  // 2. Same created_at where A completed and B has NO execution start record -> cannot prove overlap
  const noStartSnap = { ...serialSnap, board: [], timeline: [] }
  const noStartEntries = buildDeliveryEntries(noStartSnap, buildProgressLedger(noStartSnap), 'all').all
  assert.equal(analyzeDeliveryRelationships(noStartSnap, noStartEntries, buildDispatchGroups(noStartSnap)).parallelGroups.length, 0)

  // 3. Simultaneously live working tasks with shared upstream root & distinct worktrees -> proven parallel fork
  const liveA = redlineTask('t-la', 'running', {
    title: '分支 A', members: ['m-a'], dependsOn: ['t-root'], at: t0, completedAt: null,
    detail: { sliceKey: 's-a', attemptMember: 'm-a', goal: 'A', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const liveB = redlineTask('t-lb', 'running', {
    title: '分支 B', members: ['m-b'], dependsOn: ['t-root'], at: t0 + 60_000, completedAt: null,
    detail: { sliceKey: 's-b', attemptMember: 'm-b', goal: 'B', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const seqC = redlineTask('t-lc', 'running', {
    title: '下游 C', members: ['m-c'], dependsOn: ['t-root', 't-la'], at: t0 + 120_000, completedAt: null,
    detail: { sliceKey: 's-c', attemptMember: 'm-c', goal: 'C', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const noDep = redlineTask('t-nodep', 'running', {
    title: '独立任务', members: [], dependsOn: [], at: t0, completedAt: null,
    detail: { sliceKey: null, attemptMember: null, goal: '独立', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const liveSnap = redlineSnapshot({
    at: t0 + 180_000,
    slices: [sA, sB, sC],
    roster: [mA, mB, mC],
    tasks: [root, liveA, liveB, seqC, noDep]
  })
  const liveEntries = buildDeliveryEntries(liveSnap, buildProgressLedger(liveSnap), 'all').all
  const liveRel = analyzeDeliveryRelationships(liveSnap, liveEntries, buildDispatchGroups(liveSnap))
  assert.equal(liveRel.parallelGroups.length, 1)
  assert.deepEqual(liveRel.parallelGroups[0]?.entryIds.sort(), ['t-la', 't-lb'])
  assert.equal(liveRel.byEntryId.get('t-lc')?.kind, 'sequential', 'sibling with serial dep on t-la stays sequential')
  assert.equal(liveRel.byEntryId.get('t-nodep'), null, 'bare running task without shared upstream stays plain list')
})

test('Prior commit history strictly scopes review reason and rework ack, rejecting questions and foreign tasks', () => {
  assert.equal(isExplicitReworkStatement('已接手本轮返工。先看清清空时机。'), true)
  assert.equal(isExplicitReworkStatement('我已开始修复'), true)
  assert.equal(isExplicitReworkStatement('已接手返工了吗'), false)
  assert.equal(isExplicitReworkStatement('已接手返工了吗？'), false)
  assert.equal(isExplicitReworkStatement('已接手返工 了吗？'), false)
  assert.equal(isExplicitReworkStatement('已开始修复？'), false)
  assert.equal(isExplicitReworkStatement('是否已接手返工'), false)
  assert.equal(isExplicitReworkStatement('尚未接手返工'), false)

  const oldHead = '1111aaaa'
  const newHead = '2222bbbb'
  const rejectedAt = redlineTime + 10_000
  const slice = mkSlice({
    key: 's-1', label: 'wt-1', stage: 2, head: newHead, verify: 'stale', verifyHead: oldHead, crossReview: 'stale',
    lastRound: { round: 1, head: oldHead, status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL', at: rejectedAt }
  })
  const task = redlineTask('t-1', 'running', {
    members: ['m-impl'], detail: {
      sliceKey: 's-1', attemptMember: 'm-impl', goal: '修复', report: null, gateQuestion: null,
      canPreviewReview: false, recentPosts: ['p-q', 'p-early']
    }
  })
  const reviewPost = redlinePost('rev-1', 'REJECTED', 'R1 未通过', 1, {
    kind: 'review', sliceKey: 's-1', head: oldHead, round: 1, at: rejectedAt, member: 'm-rev-1', dispatchId: 'd-rev-1', outcome: 'FAIL'
  })
  const foreignReason = redlinePost('p-foreign-reason', 'message', '他人审查意见不应串入', 2, {
    from: '@reviewer', sliceKey: null, head: oldHead, at: rejectedAt + 1_000, member: 'm-other-rev', dispatchId: 'd-other-rev', taskId: 't-other'
  })
  const foreignRework = redlinePost('p-foreign-rework', 'message', '已接手本轮返工。', 3, {
    from: '@implementer', sliceKey: null, head: oldHead, at: rejectedAt + 2_000, member: 'm-other-impl', dispatchId: 'd-other', taskId: 't-other'
  })
  const earlyRework = redlinePost('p-early', 'message', '已接手本轮返工。', 4, {
    from: '@implementer', sliceKey: 's-1', head: oldHead, at: rejectedAt - 1_000, member: 'm-impl', dispatchId: 'd-1', taskId: 't-1'
  })
  const questionRework = redlinePost('p-q', 'message', '已接手返工了吗？', 5, {
    from: '@implementer', sliceKey: 's-1', head: oldHead, at: rejectedAt + 3_000, member: 'm-impl', dispatchId: 'd-1', taskId: 't-1'
  })

  const hostileSnap = redlineSnapshot({
    slices: [slice],
    tasks: [task],
    roster: [redlineMember(slice, 'm-impl', 'working'), redlineMember(slice, 'm-rev-1', 'done', 'reviewer')],
    board: [reviewPost, foreignReason, foreignRework, earlyRework, questionRework]
  })
  const hostileEntry = buildDeliveryEntries(hostileSnap, buildProgressLedger(hostileSnap), 'all').all[0]!
  const hostileTree = buildExecutionTree(hostileSnap, hostileEntry, buildDeliveryDetail(hostileSnap, hostileEntry))!
  const histNode = hostileTree.find((n) => n.phase === 'history')!
  assert.ok(histNode)
  assert.equal(histNode.postAction, null, 'foreign review message with sliceKey=null must not attach to prior history')
  assert.doesNotMatch(histNode.note ?? '', /他人审查意见/)
  assert.equal(histNode.twigs.some((t) => t.status === '已接手返工'), false,
    'foreign, pre-rejection, or interrogative rework posts must never claim 已接手返工')

  // Valid bound reason + valid post-rejection declarative ack ARE attached
  const validReason = redlinePost('p-valid-reason', 'message', '本轮阻塞：旧证据未清空。', 6, {
    from: '@reviewer', sliceKey: 's-1', head: oldHead, at: rejectedAt, member: 'm-rev-1', dispatchId: 'd-rev-1', taskId: null
  })
  const validAck = redlinePost('p-valid-ack', 'message', '已接手本轮返工。先处理清空时机。', 7, {
    from: '@implementer', sliceKey: 's-1', head: oldHead, at: rejectedAt + 4_000, member: 'm-impl', dispatchId: 'd-1', taskId: 't-1'
  })
  const validSnap = {
    ...hostileSnap,
    tasks: [{ ...task, detail: { ...task.detail!, recentPosts: ['p-valid-ack'] } }],
    board: [reviewPost, validReason, validAck]
  }
  const validEntry = buildDeliveryEntries(validSnap, buildProgressLedger(validSnap), 'all').all[0]!
  const validTree = buildExecutionTree(validSnap, validEntry, buildDeliveryDetail(validSnap, validEntry))!
  const validHist = validTree.find((n) => n.phase === 'history')!
  assert.equal(validHist.postAction?.id, validReason.id)
  assert.match(validHist.note ?? '', /旧证据未清空/)
  assert.ok(validHist.twigs.some((t) => t.status === '已接手返工'))
})

test('Dirty worktree during active re-dispatch shows 开发中 rather than 未通过, while genuine invalid receipts stay danger', () => withStubDocument(() => {
  const head = 'c792d4f6'
  const dirtySlice = mkSlice({
    key: 's-dirty', label: 'wt-phase-b', tier: 'L2', stage: 4, head, pr: 51,
    verify: 'invalid', verifyHead: head, crossReview: 'unknown', reviewRestartRequired: true, failures: 0,
    verifyChecks: [
      { name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 10516, head },
      { name: 'drive', status: 'PASS', exitCode: 0, durationMs: 143633, head }
    ],
    deliveryGaps: ['工作树有未提交的产品改动，验审回执待重新核验'],
    ci: { status: 'waiting', at: redlineTime, armedAt: redlineTime }
  })
  const impl = redlineMember(dirtySlice, 'm-phase-b', 'working')
  const task = redlineTask('t-phase-b', 'running', {
    title: '交付进展动态执行树', members: ['m-phase-b'],
    detail: { sliceKey: 's-dirty', attemptMember: 'm-phase-b', goal: 'Kickoff Bar (Orca Delivery Contract)', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const snap = redlineSnapshot({ slices: [dirtySlice], roster: [impl], tasks: [task] })
  assert.equal(isDirtyWorktreeInProgress(dirtySlice, snap), true)
  assert.equal(isSliceVerifiedPass(dirtySlice), false, 'dirty worktree must never claim verified pass')
  assert.equal(headerStatus(snap).text, '进行中')
  assert.notEqual(headerStatus(snap).tone, 'danger')

  const entry = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all[0]!
  assert.equal(entry.lane, 'active')
  assert.equal(entry.attention, 'normal')
  assert.equal(entry.waitingSince, null, 'dirty worktree active dev must not report old CI armedAt as waiting time')
  assert.equal(entry.guidance.owner, '工作树执行者', 'must not misattribute owner to PR 监听')
  assert.doesNotMatch(entry.guidance.action, /修复失败项/)
  assert.match(entry.guidance.action, /未提交改动/)
  assert.equal(deliveryStage(snap, entry).label, '有未提交改动')
  assert.equal(deliveryStage(snap, entry).palette, 'active')

  const dirtyTree = buildExecutionTree(snap, entry, buildDeliveryDetail(snap, entry))!
  assert.equal(dirtyTree.some((n) => n.phase === 'history'), false, 'same-HEAD dirty worktree must not emit a false 上次提交 history node')

  const ctx = makeStubCtx(snap)
  renderProgress(ctx)
  const card = redlineNodes(ctx.contentEl).find((n) => redlineHasClass(n, 'focus-task-card'))!
  assert.match(card.textContent, /开发中/)
  assert.match(card.textContent, /有未提交改动/)
  assert.match(card.textContent, /上版检查通过/)
  assert.match(card.textContent, /提交验证后需重新终审/)
  assert.doesNotMatch(card.textContent, /上次提交|证据不一致|回执无效|修复失败项|Kickoff Bar/)

  const inspector = new StubDomNode('aside')
  ctx.inspectorState = reduceOnDemandInspector(ctx.inspectorState, { type: 'open-evidence' })
  renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
  assert.match(inspector.textContent, /有未提交改动/)
  assert.match(inspector.textContent, /上版检查通过（有未提交改动）/)
  assert.doesNotMatch(inspector.textContent, /证据不一致|修复失败项/)

  // Counter-cases that MUST stay danger / invalid
  const genuineInvalid = mkSlice({ ...dirtySlice, deliveryGaps: [], reviewRestartRequired: false })
  assert.equal(isDirtyWorktreeInProgress(genuineInvalid, snap), false)
  const failedCheckDirty = mkSlice({
    ...dirtySlice, verifyChecks: [{ name: 'doctor', status: 'FAIL', exitCode: 1, durationMs: 40, head }]
  })
  assert.equal(isDirtyWorktreeInProgress(failedCheckDirty, snap), false)
  const failedReviewDirty = mkSlice({ ...dirtySlice, failures: 1 })
  assert.equal(isDirtyWorktreeInProgress(failedReviewDirty, snap), false)
  const extraGapDirty = mkSlice({
    ...dirtySlice, deliveryGaps: ['工作树有未提交的产品改动，验审回执待重新核验', 'Asset hash mismatch']
  })
  assert.equal(isDirtyWorktreeInProgress(extraGapDirty, snap), false)
}))

test('LG-FUSION Slice 2: worktrees fold, 6-segment ruler, single-spin twigs, root cause, and source inspector panel', () => withStubDocument(() => {
  const now = redlineTime + 30 * 60_000
  const mainSlice = mkSlice({ key: 's-main', label: 'main', main: true, tier: null, stage: null, runScope: 'project' })
  const verifySlice = mkSlice({
    key: 's-v', label: 'wt-verify', tier: 'L2', stage: 2, head: 'ab12cd34', runScope: 'current',
    verify: 'pending', crossReview: 'unknown',
    verifyChecks: [
      { name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 30, head: 'ab12cd34' },
      { name: 'drive', status: 'RUNNING', exitCode: null, durationMs: null, head: 'ab12cd34', startedAt: now - 3 * 60_000 }
    ]
  })
  const impl = redlineMember(verifySlice, 'm-impl', 'working')
  const snap = redlineSnapshot({
    at: now,
    slices: [mainSlice, verifySlice],
    roster: [impl],
    tasks: [redlineTask('t-v', 'running', {
      title: '验证单旋子项与工作树折叠', members: ['m-impl'], at: now - 5 * 60_000,
      detail: { sliceKey: 's-v', attemptMember: 'm-impl', goal: '单旋', report: null, gateQuestion: null, canPreviewReview: true, recentPosts: [] }
    })]
  })
  const ctx = makeStubCtx(snap)
  renderProgress(ctx)
  const nodes = redlineNodes(ctx.contentEl)

  // Bottom #overview-worktrees-fold exists and collapses by default when deliveries are present
  const fold = nodes.find((n) => n.id === 'overview-worktrees-fold')!
  assert.ok(fold, 'progress view renders bottom #overview-worktrees-fold')
  assert.equal((fold as unknown as { open: boolean }).open, false, 'worktrees fold stays closed when active deliveries exist')
  assert.match(fold.textContent, /工作树与成员/)

  // 6-segment stage ruler & ownership capsules present
  const segs = nodes.filter((n) => redlineHasClass(n, 'lg-stage-seg'))
  assert.equal(segs.length, 6, 'focus card renders 6 stage ruler segments')
  assert.deepEqual(segs.map((s) => redlineNodes(s).find((n) => redlineHasClass(n, 'lg-stage-label'))?.textContent),
    ['派工', '开发', '检查', '独审', 'PR/CI', '合入'])
  const ruler = nodes.find((node) => redlineHasClass(node, 'lg-stage-ruler'))!
  assert.ok(!redlineNodes(ruler).some((node) => redlineHasClass(node, 'glass-sliding-lens')))
  const active = segs.filter((node) => redlineHasClass(node, 'is-glow'))
  assert.equal(active.length, 1)
  assert.equal(active[0]?.dataset.stageKey, 'verification')
  const circles = redlineNodes(active[0]!).filter((node) => node.tagName === 'circle')
  assert.deepEqual(circles.map((node) => [node.attributes.cx, node.attributes.cy, node.attributes.r]),
    [['18', '18', '8'], ['18', '18', '10.5'], ['18', '18', '4.8']])
  assert.ok(nodes.some((n) => redlineHasClass(n, 'ownership-capsule-bar')), 'focus card renders single-row ownership capsules')

  // Parent stage mark never spins; only running twig carries data-spin="true"
  const stageMarks = nodes.filter((n) => redlineHasClass(n, 'tree-rail-bar'))
    .flatMap((bar) => redlineNodes(bar).filter((n) => redlineHasClass(n, 'tree-mark')))
  assert.ok(stageMarks.length > 0 && stageMarks.every((m) => m.dataset.spin !== 'true'), 'parent stage marks must never spin')
  const twigMarks = nodes.filter((n) => redlineHasClass(n, 'tree-twig'))
    .flatMap((twig) => redlineNodes(twig).filter((n) => redlineHasClass(n, 'tree-mark')))
  assert.equal(twigMarks.filter((m) => m.dataset.spin === 'true').length, 1, 'only the running drive twig mark spins')

  // Source inspector renders structured header, rework head comparison strip, and read-only pre body
  const post = redlinePost('p-src', 'worker_done', '返工说明', 9, {
    member: 'm-impl', taskId: 't-v', at: now - 60_000, body: '已按阻塞项修复并重跑检查。'
  })
  const sourceInspector = new StubDomNode('aside')
  const headCmp = { rejectedHead: '1111aaaa', currentHead: 'ab12cd34', dirtyWorktree: true }
  const srcCtx = makeStubCtx(snap, {
    inspectorState: reduceOnDemandInspector(initialOnDemandInspectorState(), { type: 'open-source', headComparison: headCmp }),
    sourcePost: post
  })
  renderCanvasInspector(srcCtx, sourceInspector as unknown as HTMLElement, null, null)
  assert.equal(sourceInspector.hidden, false)
  assert.match(sourceInspector.textContent, /交接消息 #9/)
  assert.match(sourceInspector.textContent, /退回提交 1111aaaa → 当前 ab12cd34（有未提交改动）/)
  assert.match(sourceInspector.textContent, /已按阻塞项修复并重跑检查。/)
}))

test('Attention distinguishes human decisions from unbound blocked/escalation exceptions, and narrow queue collapse + stage toggle persist across refresh', () => withStubDocument(() => {
  const blockedTask = redlineTask('t-blk', 'blocked', {
    title: '镜像源超时', summary: '镜像源返回 503', members: [],
    detail: { sliceKey: null, attemptMember: null, goal: '排查镜像源', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const escPost = redlinePost('p-esc', 'escalation', '预发环境异常', 1, { member: null, taskId: null })
  const askPost = redlinePost('p-ask', 'question', '是否保留旧接口？', 2, { member: null, taskId: null })
  const snap = redlineSnapshot({ slices: [], roster: [], tasks: [blockedTask], board: [escPost, askPost] })
  const entries = buildDeliveryEntries(snap, buildProgressLedger(snap), 'all').all
  const blockedEntry = entries.find((e) => e.task?.id === 't-blk')!
  const escEntry = entries.find((e) => e.unmapped?.post.id === 'p-esc')!
  const askEntry = entries.find((e) => e.unmapped?.post.id === 'p-ask')!
  assert.equal(blockedEntry.attention, 'exception', 'unbound blocked task without question is exception, not human decision')
  assert.equal(blockedEntry.guidance.isWaitingOnHuman, false)
  assert.equal(escEntry.attention, 'exception', 'plain escalation without question is exception, not human decision')
  assert.equal(escEntry.guidance.isWaitingOnHuman, false)
  assert.equal(askEntry.attention, 'human', 'explicit question stays human decision')
  assert.equal(askEntry.guidance.isWaitingOnHuman, true)

  // Queue collapse and quick switch survive refresh
  const ctx = makeStubCtx(snap)
  renderProgress(ctx)
  redlineNodes(ctx.contentEl).find((n) => n.dataset.action === 'toggle-queue-collapse')!.click()
  assert.equal(ctx.queueCollapsed, true)
  const urgentPill = redlineNodes(ctx.contentEl).find((n) => n.dataset.action === 'queue-jump-urgent')
  assert.ok(urgentPill && /等你决定 1/.test(urgentPill.textContent))
  ctx.snapshot = { ...snap, revision: snap.revision + 1 }
  renderProgress(ctx)
  assert.equal(ctx.queueCollapsed, true, 'queue collapse state persists across refresh')
  redlineNodes(ctx.contentEl).find((n) => n.dataset.action === 'queue-next')!.click()
  assert.equal(ctx.queueCollapsed, true, 'quick next switcher keeps queue collapsed while changing selected task')

  // Manual stage toggle persists across background refresh
  const verifySlice = mkSlice({
    key: 's-v', label: 'wt-v', stage: 2, head: 'abab1111', verify: 'pending',
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 30, head: 'abab1111' }]
  })
  const vSnap = redlineSnapshot({ slices: [verifySlice], roster: [] })
  const vCtx = makeStubCtx(vSnap)
  renderProgress(vCtx)
  const verifyBtn = redlineNodes(vCtx.contentEl).find((n) => n.dataset.action === 'toggle-tree-stage' && n.textContent.includes('本地验证'))!
  assert.equal(verifyBtn.attributes['aria-expanded'], 'true')
  verifyBtn.click()
  assert.equal(verifyBtn.attributes['aria-expanded'], 'false')
  vCtx.snapshot = { ...vSnap, revision: vSnap.revision + 1, at: redlineTime + 60_000 }
  renderProgress(vCtx)
  const afterRefreshBtn = redlineNodes(vCtx.contentEl).find((n) => n.dataset.action === 'toggle-tree-stage' && n.textContent.includes('本地验证'))!
  assert.equal(afterRefreshBtn.attributes['aria-expanded'], 'false', 'manual stage collapse must survive background refresh')
}))

test('Cross-review regression: R1 reviewer worker_done before REJECTED, stale PR watch/merge HEAD, cross-filter urgent jump, pre-review dirty dev, ended citation, visible succession, and reuse non-rework', () => withStubDocument(() => {
  // 1. Real reviewer dispatch: worker_done sent 1s before REJECTED on reviewer's own taskId (sliceKey:null, head:null)
  const oldHead = 'aaaaaaaa'
  const newHead = 'bbbbbbbb'
  const tStart = redlineTime
  const tReport = tStart + 40_000
  const tRejected = tReport + 1_000
  const tCommit = tRejected + 20_000
  const r1Slice = mkSlice({
    key: 's-r1', label: 'wt-r1', tier: 'L2', stage: 2, head: newHead, verify: 'stale', verifyHead: oldHead, crossReview: 'stale'
  })
  const impl = redlineMember(r1Slice, 'm-impl', 'working')
  const rev = { ...redlineMember(r1Slice, 'm-rev-1', 'done'), role: 'reviewer' as const, retired: true }
  const implTask = redlineTask('t-impl', 'running', {
    title: '实现目标任务', members: ['m-impl'], at: tStart,
    detail: { sliceKey: 's-r1', attemptMember: 'm-impl', goal: '实现目标', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const revTask = redlineTask('t-rev-1', 'completed', {
    title: 'Fresh Cross-Family Read-Only Review', members: ['m-rev-1'], at: tStart + 10_000, completedAt: tReport,
    detail: { sliceKey: null, attemptMember: 'm-rev-1', goal: '独审', report: '终审阻塞：队列跨筛选跳转丢失目标。', gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const foreignTask = redlineTask('t-foreign', 'running', {
    title: '无关任务', members: [], at: tStart,
    detail: { sliceKey: 's-other', attemptMember: null, goal: '无关', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const startedPost: BoardPost = {
    ...redlinePost('p-rev-start', 'STARTED', '独立终审', null, { member: 'm-rev-1', dispatchId: 'd-rev-1', sliceKey: 's-r1', head: oldHead, at: tStart + 10_000 }),
    kind: 'review', round: 1, outcome: 'PENDING'
  }
  const rejectedPost: BoardPost = {
    ...redlinePost('p-rev-rej', 'REJECTED', '独立终审', null, { member: 'm-rev-1', dispatchId: 'd-rev-1', sliceKey: 's-r1', head: oldHead, at: tRejected }),
    kind: 'review', round: 1, outcome: 'FAIL', reasonCode: 'FAIL'
  }
  const revDonePost = redlinePost('p-rev-done', 'worker_done', 'L2 独审 FAIL', 1, {
    from: '@reviewer', member: 'm-rev-1', dispatchId: 'd-rev-1', taskId: 't-rev-1', sliceKey: null, head: null,
    at: tReport, body: '终审阻塞：队列跨筛选跳转丢失目标。', outcome: 'succeeded'
  })
  const foreignPost = redlinePost('p-foreign', 'message', '无关讨论', 2, {
    from: '@reviewer', member: null, dispatchId: 'd-foreign', taskId: 't-foreign', sliceKey: null, head: oldHead,
    at: tRejected + 500, body: '无关任务的审查意见'
  })
  const r1Snap = redlineSnapshot({
    slices: [r1Slice], roster: [impl, rev], tasks: [implTask, revTask, foreignTask],
    board: [startedPost, revDonePost, rejectedPost, foreignPost],
    timeline: [{ slice: 's-r1', at: tCommit, kind: 'commit', head: newHead, round: null }]
  })
  const r1Entry = buildDeliveryEntries(r1Snap, buildProgressLedger(r1Snap), 'all').all.find((e) => e.task?.id === 't-impl')!
  const r1Tree = buildExecutionTree(r1Snap, r1Entry, buildDeliveryDetail(r1Snap, r1Entry))!
  const histNode = r1Tree.find((n) => n.phase === 'history')!
  assert.equal(histNode.postAction?.id, 'p-rev-done', 'real reviewer worker_done before REJECTED must attach to history node')
  assert.match(histNode.note ?? '', /队列跨筛选跳转丢失目标/)
  assert.doesNotMatch(histNode.note ?? '', /无关任务的审查意见/)
  const fullChain = buildCausalChain(r1Snap, r1Slice, [impl, rev])
  assert.ok(fullChain.some((c) => c.post?.id === 'p-rev-done'), 'bound reviewer worker_done must also remain in full causal chain')
  assert.equal(fullChain.some((c) => c.post?.id === 'p-foreign'), false, 'foreign task message must stay excluded from causal chain')

  // 2. Stale PR watchPrReadiness (old PR head aaaaaaaa vs new local HEAD bbbbbbbb): never claim bbbbbbbb is watched or merged
  const staleWaiting = watchPrReadiness(
    { generation: 1, pr_ref: 'demo/repo#74', head_sha: oldHead.repeat(5), status: 'armed', armed_at: new Date(tStart).toISOString() },
    null, 74, 'demo/repo', newHead.repeat(5)
  )
  const staleMerged = watchPrReadiness(
    { generation: 1, pr_ref: 'demo/repo#74', head_sha: oldHead.repeat(5), status: 'closed', pr_state: 'merged' },
    null, 74, 'demo/repo', newHead.repeat(5)
  )
  for (const [label, ci] of [['waiting', staleWaiting], ['merged', staleMerged]] as const) {
    const prSlice = mkSlice({ key: 's-pr', label: 'wt-pr', tier: 'L2', stage: 4, head: newHead, pr: 74, ci })
    const prSnap = redlineSnapshot({ slices: [prSlice], roster: [] })
    const prEntry = buildDeliveryEntries(prSnap, buildProgressLedger(prSnap), 'all').all[0]!
    const ciNode = buildExecutionTree(prSnap, prEntry, buildDeliveryDetail(prSnap, prEntry))!.find((n) => n.phase === 'ci')!
    assert.doesNotMatch(ciNode.note ?? '', new RegExp(newHead), `stale ${label} PR must not claim local ${newHead} is watched/merged`)
  }

  // 3. Collapsed queue cross-filter urgent jump selects Gate 2 (not verify-failed exception) in both detail and inspector
  const actA = mkSlice({ key: 's-act-a', label: 'wt-a', stage: 1, head: '1111aaaa' })
  const actB = mkSlice({ key: 's-act-b', label: 'wt-b', stage: 1, head: '2222bbbb' })
  const failSlice = mkSlice({ key: 's-fail', label: 'wt-fail', stage: 2, head: '3333cccc', verify: 'fail' })
  const gateSlice = mkSlice({
    key: 's-gate', label: 'wt-gate', tier: 'L3', stage: 5, head: '4444dddd', pr: 91,
    verify: 'pass', verifyHead: '4444dddd', crossReview: 'pass', receiptHead: '4444dddd',
    ci: { status: 'ready', at: redlineTime, armedAt: null }
  })
  const mA = redlineMember(actA, 'm-a', 'working')
  const mB = redlineMember(actB, 'm-b', 'working')
  const jumpSnap = redlineSnapshot({
    slices: [actA, actB, failSlice, gateSlice], roster: [mA, mB],
    alerts: [{ slice: 's-gate', kind: 'gate2' }]
  })
  const jumpCtx = makeStubCtx(jumpSnap)
  jumpCtx.progressFilter = 'active'
  jumpCtx.queueCollapsed = true
  renderProgress(jumpCtx)
  const urgentJump = redlineNodes(jumpCtx.contentEl).find((n) => n.dataset.action === 'queue-jump-urgent')!
  assert.match(urgentJump.textContent, /等你决定 1/)
  urgentJump.click()
  assert.equal(jumpCtx.progressFilter, 'all')
  assert.equal(jumpCtx.progressMount?.active?.slice?.key, 's-gate', 'urgent jump must land on Gate 2, not s-fail')
  const jumpCard = redlineNodes(jumpCtx.contentEl).find((n) => redlineHasClass(n, 'focus-task-card'))!
  assert.equal(jumpCard.dataset.sliceKey, 's-gate')
  const jumpInsp = new StubDomNode('aside')
  jumpCtx.inspectorState = reduceOnDemandInspector(jumpCtx.inspectorState, { type: 'open-evidence' })
  renderCanvasInspector(jumpCtx, jumpInsp as unknown as HTMLElement, null, null)
  assert.match(jumpInsp.textContent, /wt-gate/, 'synced inspector must also point to Gate 2 slice')

  // 4. First-time development before first review (invalid / unknown / reviewRestartRequired=false, worker live)
  const preRevDirty = mkSlice({
    key: 's-pre-dirty', label: 'wt-pre', tier: 'L2', stage: 2, head: '5555eeee',
    verify: 'invalid', verifyHead: '5555eeee', crossReview: 'unknown', reviewRestartRequired: false, failures: 0,
    verifyChecks: [{ name: 'doctor', status: 'PASS', exitCode: 0, durationMs: 35, head: '5555eeee' }],
    deliveryGaps: ['工作树有未提交的产品改动，验审回执待重新核验']
  })
  const mPre = redlineMember(preRevDirty, 'm-pre', 'working')
  const preSnap = redlineSnapshot({ slices: [preRevDirty], roster: [mPre] })
  const preCtx = makeStubCtx(preSnap)
  renderProgress(preCtx)
  const preCard = redlineNodes(preCtx.contentEl).find((n) => redlineHasClass(n, 'focus-task-card'))!
  assert.match(preCard.textContent, /开发中/)
  assert.match(preCard.textContent, /有未提交改动/)
  assert.match(preCard.textContent, /上版检查通过/)
  assert.doesNotMatch(preCard.textContent, /回执无效|证据不一致|未通过/)
  const preInsp = new StubDomNode('aside')
  preCtx.inspectorState = reduceOnDemandInspector(preCtx.inspectorState, { type: 'open-evidence' })
  renderCanvasInspector(preCtx, preInsp as unknown as HTMLElement, null, null)
  assert.match(preInsp.textContent, /有未提交改动/)
  assert.match(preInsp.textContent, /上版检查通过（有未提交改动）/)
  assert.doesNotMatch(preInsp.textContent, /回执无效|证据不一致/)
  // Retired dirty worktree with reviewRestartRequired=false and no live worker remains invalid/danger
  const deadDirtySnap = redlineSnapshot({ slices: [preRevDirty], roster: [{ ...mPre, state: 'done', retired: true }] })
  assert.equal(isDirtyWorktreeInProgress(preRevDirty, deadDirtySnap), false)

  // 5. Ended merged task keeps worker_done provenance as 执行回报 (never 合并记录)
  const mergedSlice = mkSlice({
    key: 's-mrg', label: 'wt-mrg', tier: 'L2', stage: 5, head: '6666ffff', pr: 47,
    verify: 'pass', verifyHead: '6666ffff', crossReview: 'pass', receiptHead: '6666ffff',
    ci: { status: 'closed', at: redlineTime + 120_000, armedAt: null, merged: true }
  })
  const mMrg = { ...redlineMember(mergedSlice, 'm-mrg', 'done'), retired: true }
  const mrgTask = redlineTask('t-mrg', 'completed', {
    title: '简化时间显示', members: ['m-mrg'], completedAt: redlineTime + 120_000,
    detail: { sliceKey: 's-mrg', attemptMember: 'm-mrg', goal: '简化时间', report: '已完成调整。', gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const mrgPost = redlinePost('p-mrg-done', 'worker_done', '交卷', 1, {
    member: 'm-mrg', taskId: 't-mrg', at: redlineTime, body: '已完成调整。', outcome: 'succeeded'
  })
  const mrgSnap = redlineSnapshot({
    runs: [{ id: 'r-ended', label: '已结束运行', at: redlineTime - 60_000, retired: true }],
    selectedRun: 'r-ended', slices: [mergedSlice], roster: [mMrg], tasks: [mrgTask], board: [mrgPost]
  })
  const mrgCtx = makeStubCtx(mrgSnap)
  renderProgress(mrgCtx)
  const citation = redlineNodes(mrgCtx.contentEl).find((n) => redlineHasClass(n, 'focus-callout-inline'))!
  assert.match(citation.textContent, /执行回报/)
  assert.doesNotMatch(citation.textContent, /合并记录/)

  // 6. Succession attempt number visibly appears in queue row even with task.detail and ordinary title
  const succSlice = mkSlice({ key: 's-succ', label: 'wt-foo', stage: 1, head: '7777aaaa' })
  const otherSlice = mkSlice({ key: 's-other', label: 'wt-bar', stage: 1, head: '8888bbbb' })
  const mS1 = { ...redlineMember(succSlice, 'm-s1', 'done'), retired: true }
  const mS2 = redlineMember(succSlice, 'm-s2', 'working')
  const mO = redlineMember(otherSlice, 'm-o', 'working')
  const succSnap = redlineSnapshot({
    slices: [succSlice, otherSlice], roster: [mS1, mS2, mO],
    tasks: [
      redlineTask('t-s1', 'failed', {
        title: '初版测试', members: ['m-s1'], at: redlineTime - 20_000, completedAt: redlineTime - 10_000,
        detail: { sliceKey: 's-succ', attemptMember: 'm-s1', goal: '初版', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
      }),
      redlineTask('t-s2', 'running', { priorTaskIds: ['t-s1'],
        title: '补齐测试', members: ['m-s2'], at: redlineTime,
        detail: { sliceKey: 's-succ', attemptMember: 'm-s2', goal: '补齐测试', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
      }),
      redlineTask('t-o', 'running', {
        title: '其他任务', members: ['m-o'], at: redlineTime,
        detail: { sliceKey: 's-other', attemptMember: 'm-o', goal: '其他', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
      })
    ]
  })
  const succCtx = makeStubCtx(succSnap)
  renderProgress(succCtx)
  const succRow = redlineNodes(succCtx.contentEl).find((n) => n.dataset.taskId === 't-s2')!
  assert.equal(succRow.dataset.relationKind, 'succession')
  assert.match(succRow.textContent, /第 2 次尝试/)

  // 7. Clean amend / same-worktree reuse after R1 PASS without any rejection must NOT say 返工提交
  const reuseSlice = mkSlice({
    key: 's-reuse', label: 'wt-reuse', tier: 'L2', stage: 4, head: newHead,
    verify: 'pass', verifyHead: oldHead, verifyReusedFrom: oldHead,
    crossReview: 'pass', receiptHead: oldHead, reviewReusedFrom: oldHead,
    lastRound: { round: 1, head: oldHead, status: 'VERIFIED', verdict: 'PASS', reasonCode: null, at: tStart }
  })
  const reuseReviewPost: BoardPost = {
    ...redlinePost('p-reuse-pass', 'VERIFIED', '终审通过', null, { sliceKey: 's-reuse', head: oldHead, at: tStart }),
    kind: 'review', round: 1, outcome: 'PASS'
  }
  const reuseSnap = redlineSnapshot({ slices: [reuseSlice], roster: [], board: [reuseReviewPost] })
  const reuseEntry = buildDeliveryEntries(reuseSnap, buildProgressLedger(reuseSnap), 'all').all[0]!
  const reuseTree = buildExecutionTree(reuseSnap, reuseEntry, buildDeliveryDetail(reuseSnap, reuseEntry))!
  const implNode = reuseTree.find((n) => n.phase === 'implementation')!
  const verifyNode = reuseTree.find((n) => n.phase === 'verification')!
  assert.equal(implNode.label, '实现', 'non-rework reuse commit must not be labeled 返工提交')
  assert.equal(verifyNode.label, '本地验证')
  assert.doesNotMatch(reuseTree.map((n) => `${n.label}:${n.result}`).join(' '), /返工提交/)
}))

test('Swarm conflict 09 — invalid receipt or actual check failure', () => {
  for (const [verify, status, exitCode, label] of [
    ['invalid', 'PASS', 0, '检查记录异常'],
    ['invalid', 'FAIL', 2, '检查报错'],
    ['fail', 'FAIL', 7, '检查未通过']
  ] as const) {
    const head = 'abcd1234'
    const slice = mkSlice({ stage: 2, head, verify, verifyHead: head,
      verifyChecks: [{ name: 'drive', status, head, exitCode, durationMs: 42 }] })
    const snap = redlineSnapshot({ slices: [slice] })
    const view = renderDeliveryEvidence(snap)
    assert.equal(view.stage.label, label)
    assert.match(view.inspector, new RegExp(`drive.*${status}.*退出码 ${exitCode}`))
    const advice = nextStepSuggestion(slice, snap)
    if (exitCode === 0) {
      assert.match(advice, /核对记录/)
      assert.doesNotMatch(advice + view.hero, /修复失败项/)
    } else {
      assert.match(advice, /重新检查/)
    }
  }
})

test('Swarm conflict 18 — original reviewer opinion survives receipt invalidation', () => {
  const head = 'abcd1234'
  const passed = mkSlice({ stage: 3, head, verify: 'pass', crossReview: 'invalid', receiptHead: head,
    lastRound: { round: 2, at: redlineTime, head, status: 'VERIFIED', verdict: 'PASS', reasonCode: null } })
  const snap = redlineSnapshot({ slices: [passed] })
  const view = renderDeliveryEvidence(snap)
  assert.equal(view.stage.label, '审查记录异常')
  assert.match(view.inspector + view.hero, /(?:原审查意见|审查意见为)通过/)
  assert.doesNotMatch(view.hero + view.tree + view.inspector, /审查员未通过/)
  const failed = { ...passed, crossReview: 'fail', receiptHead: null,
    lastRound: { ...passed.lastRound!, status: 'REJECTED', verdict: 'FAIL' } } satisfies Slice
  assert.equal(resolveSliceReviewJudgment(failed, emptySnapshot()).label, '审查未通过')
})

test('Swarm conflict 26 — paused retries use one status across task and project views', () => {
  const slice = mkSlice({ stage: 1, verify: 'pass', crossReview: 'fail', failures: 2, circuitOpen: true })
  const snap = redlineSnapshot({ slices: [slice] })
  const view = renderDeliveryEvidence(snap)
  const label = '自动重试已暂停'
  assert.equal(sliceStatus(slice, snap).label, label)
  assert.equal(formatSliceStageSummary(slice, snap), label)
  assert.equal(view.stage.label, label)
  for (const surface of [view.hero, view.tree, view.inspector]) assert.match(surface, new RegExp(label))
  assert.notEqual(formatSliceStageSummary({ ...slice, circuitOpen: false }), label)
})

test('Swarm conflict 29 — history gives no current-version instructions', () => {
  const head = '87cee8d7'
  const old = redlinePost('historical-pass', 'VERIFIED', 'PASS', 1, {
    kind: 'review', sliceKey: 's-1', head: '0b16c0da', round: 1, outcome: 'PASS', taskId: null, dispatchId: null
  })
  for (const props of [
    { crossReview: 'stale' }, { crossReview: 'pending' }, { crossReview: 'pass' },
    { crossReview: 'pass', stage: 5, ci: { status: 'closed', at: redlineTime + 2_000, armedAt: redlineTime, merged: true } }
  ] satisfies Partial<Slice>[]) {
    const slice = mkSlice({ key: 's-1', stage: 3, verify: 'pass', head, ...props })
    const snap = redlineSnapshot({ slices: [slice], board: [old] })
    const desc = describeBoardReviewPost(snap, old)
    assert.equal(desc?.label, '历史 · 审查通过')
    assert.match(desc!.detail, /0b16c0da.*当时通过/)
    assert.doesNotMatch(desc!.detail, /重新|需重|当前 HEAD/)
  }
  assert.equal(resolveSliceReviewJudgment(mkSlice({ head, crossReview: 'stale', receiptHead: old.head, verify: 'pass' }), emptySnapshot()).label,
    '新版待审查')
})

test('Swarm conflict 30 — only a rejected round can appear as prior rework', () => {
  const head = '87cee8d7'
  const old = redlinePost('historical-round', 'VERIFIED', 'PASS', 1, {
    kind: 'review', sliceKey: 's-1', head: '0b16c0da', round: 1, outcome: 'PASS', taskId: null, dispatchId: null
  })
  const slice = mkSlice({ key: 's-1', stage: 3, verify: 'pass', crossReview: 'invalid', receiptHead: head, head })
  const render = (row: BoardPost) => renderDeliveryEvidence(redlineSnapshot({ slices: [slice], board: [row] }))
  const passed = render(old)
  assert.match(passed.tree, /历史 · 第 1 轮通过/)
  assert.doesNotMatch(passed.tree + passed.hero, /曾退回|返工提交/)
  const rejected = render({ ...old, type: 'REJECTED', outcome: 'FAIL', reasonCode: 'FAIL', rejectionReason: '边界校验失败' })
  assert.match(rejected.tree, /历史 · 第 1 轮退回/)
  assert.match(rejected.tree, /边界校验失败/)
})

test('Swarm conflict 36 — ready CI cannot stand in for current independent review', () => {
  const slice = mkSlice({ stage: 5, pr: 2, verify: 'pass', crossReview: 'unknown',
    ci: { status: 'ready', at: redlineTime, armedAt: redlineTime - 1_000 } })
  const snap = redlineSnapshot({ slices: [slice] })
  const view = renderDeliveryEvidence(snap)
  assert.equal(view.stage.label, '本版验收未完成')
  assert.match(view.hero + view.inspector, /待独立审查/)
  assert.doesNotMatch(view.hero + view.inspector, /等你确认合并|待合并收口/)
  const ready = { ...slice, crossReview: 'pass' } satisfies Slice
  assert.equal(formatSliceStageSummary(ready, { ...snap, slices: [ready] }), '等你确认合并')
})

test('Swarm state copy matrix 01–40', async (t) => {
  const head = '87cee8d7'
  const old = '0b16c0da'
  const pass = { status: 'VERIFIED', verdict: 'PASS', head, currentHead: head }
  const reject = { status: 'REJECTED', verdict: 'FAIL' }
  const review = (input: Parameters<typeof describeReviewState>[0]) => describeReviewState(input)
  const judgment = (overrides: Partial<Slice>) => resolveSliceReviewJudgment(mkSlice({ head, ...overrides }), emptySnapshot())
  const verify = (overrides: Partial<Slice>) => {
    const slice = mkSlice({ head, stage: 2, ...overrides })
    return verificationStatus(slice)
  }
  const check = { name: 'drive', head, status: 'PASS', exitCode: 0, durationMs: 20 } as const
  const row = (overrides: Partial<Slice>, checks: Slice['verifyChecks'] = [check]) => {
    const slice = mkSlice({ head, verifyChecks: checks, ...overrides })
    return verificationCheckViews(slice, redlineSnapshot({ slices: [slice] }))[0]!
  }
  const ci = { status: 'ready', at: redlineTime, armedAt: redlineTime - 1_000 } as const
  const sliceStage = (overrides: Partial<Slice>) => {
    const slice = mkSlice({ head, ...overrides })
    return { label: formatSliceStageSummary(slice), detail: nextStepSuggestion(slice) }
  }
  const dirty = { verify: 'invalid', verifyHead: head, reviewRestartRequired: true,
    deliveryGaps: ['工作树有未提交的产品改动'] } as const
  const dirtySlice: Partial<Slice> = { ...dirty, deliveryGaps: [...dirty.deliveryGaps] }
  const rejection = { ...reject, processViolation: '审查报告明确记录越权读取受限输入' }
  const historyResult = (rejected: boolean) => {
    const slice = mkSlice({ key: 's-1', head, stage: 3, verify: 'pass', crossReview: 'invalid' })
    const prior = redlinePost('prior-result', rejected ? 'REJECTED' : 'VERIFIED', '', 1, {
      kind: 'review', sliceKey: slice.key, head: old, round: 1,
      outcome: rejected ? 'FAIL' : 'PASS', taskId: null, dispatchId: null,
      ...(rejected && { rejectionReason: '边界校验失败' })
    })
    const snap = redlineSnapshot({ slices: [slice], board: [prior] })
    const view = renderDeliveryEvidence(snap)
    const node = buildExecutionTree(snap, view.entry, buildDeliveryDetail(snap, view.entry)).find(({ phase }) => phase === 'history')
    return { label: node?.result, detail: node?.note || node?.twigs.map(({ label }) => label).join(' ') }
  }
  const reworkMatrixRow = () => {
    const slice = mkSlice({ stage: 3, head, verify: 'pass', crossReview: 'fail',
      lastRound: { ...reject, head, round: 1, at: redlineTime + 4_000, reasonCode: 'FAIL' } })
    const assigned = redlineTask('task', 'running', { members: ['worker'], detail: {
      sliceKey: slice.key, attemptMember: 'worker', goal: '修复边界', report: null, gateQuestion: null,
      canPreviewReview: false, recentPosts: ['dispatch']
    } })
    const pending = redlineSnapshot({ slices: [slice], tasks: [assigned], board: [redlineDispatch] })
    const ack = redlinePost('worker-ack', 'reply', '已接手本轮返工。', 9, { sliceKey: slice.key })
    const active = { ...pending, tasks: [{ ...assigned, detail: { ...assigned.detail!, recentPosts: ['dispatch', ack.id] } }],
      board: [...pending.board, ack] }
    return [renderDeliveryEvidence(active).stage.label, renderDeliveryEvidence(pending).entry.guidance.action] as const
  }
  const rows: [string | null | undefined, string | null | undefined, string, RegExp][] = [
    [verify(dirtySlice).label, verify(dirtySlice).detail, '有未提交改动', /提交后需要重新检查/],
    [row(dirtySlice).label, verify(dirtySlice).detail, '上版检查通过', /改动提交后/],
    [verify({ verify: 'stale' }).label, verify({ verify: 'stale' }).detail, '新版待检查', /只覆盖旧版/],
    [verify({ verify: 'stale', baselineStatus: 'baseline_stale' }).label, verify({ baselineStatus: 'baseline_stale' }).detail, '目标分支有更新', /按最新目标分支/],
    [verify({ verify: 'stale', baselineStatus: 'base_behind' }).label, verify({ baselineStatus: 'base_behind' }).detail, '待同步目标分支', /同步最新改动/],
    [verify({ verify: 'pending', verifyChecks: [{ ...check, status: 'RUNNING', exitCode: null }] }).label,
      verify({ verify: 'pending', verifyChecks: [{ ...check, status: 'RUNNING' }] }).detail, '检查中', /正在运行drive/],
    [verify({ verify: 'fail', deliveryGaps: ['缺失检查 · drive'] }).label,
      verify({ verify: 'fail', deliveryGaps: ['缺失检查 · drive'] }).detail, '检查未齐', /drive/],
    [verify({ verify: 'pending' }).label, verify({ verify: 'pending' }).detail, '检查结果待确认', /覆盖本版/],
    [verify({ verify: 'invalid', verifyChecks: [check] }).label, verify({ verify: 'invalid' }).detail, '检查记录异常', /核对记录/],
    [verify({ verify: 'invalid', verifyChecks: [{ ...check, status: 'FAIL', exitCode: 2 }] }).label,
      verify({ verify: 'invalid', verifyChecks: [{ ...check, status: 'FAIL', exitCode: 2 }] }).detail, '检查报错', /drive报错.*重新检查/],
    [verify({ verify: 'fail' }).label, verify({ verify: 'fail' }).detail, '检查未通过', /处理后重新检查/],
    [verify({ verify: 'pass', verifyReusedFrom: old }).label, verify({ verify: 'pass', verifyReusedFrom: old }).detail, '检查通过', /两版内容一致/],
    [judgment({ verify: 'pass', crossReview: 'stale', receiptHead: old }).label,
      judgment({ verify: 'pass', crossReview: 'stale', receiptHead: old }).detail, '新版待审查', /本版检查已通过/],
    [judgment({ crossReview: 'stale' }).label, judgment({ crossReview: 'stale' }).detail, '本版尚未送审', /最近一次审查针对旧版/],
    [review({ status: 'STARTED' }).label, review({ status: 'STARTED' }).detail, '独立审查中', /等待审查结果/],
    [review({ status: 'UNVERIFIED_PASS' }).label, review({ status: 'UNVERIFIED_PASS' }).detail, '审查结果待确认', /审查意见为通过/],
    [judgment({ reviewRestartRequired: true }).label, judgment({ reviewRestartRequired: true }).detail, '需重新审查', /重新发起独立终审/],
    [review({ ...pass, currentAssessment: 'invalid' }).label, review({ ...pass, currentAssessment: 'invalid' }).detail, '审查记录异常', /原审查意见通过.*无法用于本版/],
    [review({ status: 'FORMAT_ERROR', verdict: 'MISSING_VERDICT' }).label, review({ status: 'FORMAT_ERROR', verdict: 'MISSING_VERDICT' }).detail, '审查未得出结论', /^审查报告没有明确结论，本轮作废/],
    [review({ status: 'TAMPERED' }).label, review({ status: 'TAMPERED' }).detail, '审查期间有改动', /^审查期间有改动，本轮作废/],
    [review({ status: 'HEAD_MISMATCH' }).label, review({ status: 'HEAD_MISMATCH' }).detail, '送审版本已变更', /发生变化/],
    [review(reject).label, review(reject).detail, '审查未通过', /核对退回原因/],
    [review(rejection).label, review(rejection).detail, '审查过程违规', /核对审查过程与访问限制/],
    [...reworkMatrixRow(), '正在修改', /接手未确认/],
    [review({ status: 'STARTED', round: 2 }).label, review({ status: 'STARTED', round: 2 }).detail, '第 2 轮复审中', /已送审/],
    [sliceStage({ circuitOpen: true, failures: 2 }).label, sliceStage({ circuitOpen: true, failures: 2 }).detail, '自动重试已暂停', /共享前提冲突/],
    [review({ status: 'CIRCUIT_UNLOCK' }).label, review({ status: 'CIRCUIT_UNLOCK' }).detail, '可重新送审', /重新发起终审/],
    [review({ ...pass, currentAssessment: 'pass' }).label, review({ ...pass, currentAssessment: 'pass' }).detail, '独立审查通过', /覆盖当前版本/],
    [review({ ...pass, head: old }).label, review({ ...pass, head: old }).detail, '历史 · 审查通过', /0b16c0da 当时通过/],
    [historyResult(true).label, historyResult(true).detail, '历史 · 第 1 轮退回', /边界校验失败/],
    [historyResult(false).label, historyResult(false).detail, '历史 · 第 1 轮通过', /0b16c0da/],
    [taskStateBadge(redlineTask('completed', 'succeeded')).label, formatOutcome('succeeded')?.tone, '执行者已回报', /neutral/],
    [sliceStage({ verify: 'pass', crossReview: 'pass', deliveryGaps: ['缺独立运行证据'] }).label,
      judgment({ verify: 'pass', crossReview: 'pass', deliveryGaps: ['缺独立运行证据'] }).detail, '交付条件未齐', /缺独立运行证据/],
    [sliceStage({ ci: { ...ci, status: 'waiting' } }).label, sliceStage({ ci: { ...ci, status: 'waiting' } }).detail, '等待 CI', /等待当前提交/],
    [sliceStage({ ci: { ...ci, status: 'unconfirmed' } }).label, sliceStage({ ci: { ...ci, status: 'unconfirmed' } }).detail, 'CI 结果待确认', /核对当前仓库.*提交/],
    [sliceStage({ stage: 5, ci, verify: 'pass' }).label, sliceStage({ stage: 5, ci, verify: 'pass' }).detail, '本版验收未完成', /^待独立审查$/],
    [sliceStage({ ci, mergeRestriction: '还缺必需审批' }).label, sliceStage({ ci, mergeRestriction: '还缺必需审批' }).detail, '暂不能合并', /还缺必需审批/],
    [sliceStage({ stage: 5, ci, verify: 'pass', crossReview: 'pass' }).label, sliceStage({ stage: 5, ci, verify: 'pass', crossReview: 'pass' }).detail, '等你确认合并', /原会话/],
    [sliceStage({ pr: 2, ci: { ...ci, status: 'closed', merged: true } }).label,
      sliceStage({ pr: 2, ci: { ...ci, status: 'closed', merged: true } }).detail, '已合并', /保留.*记录/],
    [sliceStage({ pr: 2, ci: { ...ci, at: null, status: 'closed', merged: true } }).label,
      historicalPrMerge(mkSlice({ head, ci: { ...ci, at: null, status: 'closed', merged: true } })), '合并范围待确认', /核对是否包含本版/]
  ]
  assert.equal(rows.length, 40)
  for (const [index, [label, detail, expected, reason]] of rows.entries()) {
    await t.test(`${String(index + 1).padStart(2, '0')} ${expected}`, () => {
      assert.equal(label, expected)
      assert.match(detail ?? '', reason)
    })
  }
})

test('memory-doc-repo replay preserves two explicit process failures, unlock, R3 pass and PR #2 merge', () => {
  const repo = '/fixture/memory-doc-repo'
  const current = '87cee8d7'
  const older = '0b16c0da'
  const rejected = '9e4c658e'
  const at = redlineTime + 25_000
  const reason = '审查报告记录审查者越权读取受限输入。'
  const metric = (status: string, verdict: string, revision: string, id: string, order: number, data = {}) => ({
    repo, head: revision.repeat(5), review_id: id, verified_at: at + order * 1_000,
    status, verdict, tree_unchanged: true, ...data
  })
  const records = [
    metric('VERIFIED', 'PASS', older, '0'.repeat(12), 0),
    metric('REJECTED', 'FAIL', rejected, '1'.repeat(12), 1, { review_process_violation: reason }),
    metric('REJECTED', 'FAIL', rejected, '2'.repeat(12), 2, {
      review_process_violation: reason, premise_suspect: '两轮采用相同的访问假设'
    }),
    metric('CIRCUIT_UNLOCK', 'RESET', rejected, '3'.repeat(12), 3, { reason: '重新核对访问边界', unlock_number: 1 }),
    metric('VERIFIED', 'PASS', current, '4'.repeat(12), 4)
  ]
  const key = 's-replay'
  const fixture = (count: number, overrides: Partial<Slice>) => {
    const metrics = parseMetrics({ text: records.slice(0, count).map((row) => JSON.stringify(row)).join('\n'), partial: false })
    const events = reviewEvents(metrics, repo, new Map([['4'.repeat(12), 3]]))
    const board = events.map(({ details, unlock, subject, index, effect }) => redlinePost(`event-${index}`, details.status, '', index, {
      at: details.at!, kind: effect === 'reset' ? 'unlock' : 'review', sliceKey: key, head: details.head, round: details.round,
      outcome: details.verdict, processViolation: details.processViolation, reasonCode: details.reasonCode, unlock, subject,
      taskId: null, dispatchId: null
    }))
    const lastRound = events.filter(({ effect }) => effect !== 'reset').at(-1)?.details ?? null
    const slice = mkSlice({ key, label: 'memory-doc-repo', head: rejected, stage: 3, verify: 'pass',
      failures: circuitFailures(metrics, repo), circuitOpen: circuitState(metrics)?.circuitOpen ?? false, lastRound, ...overrides })
    const snap = redlineSnapshot({ slices: [slice], board, at: at + 10_000 })
    return { slice, snap, view: renderDeliveryEvidence(snap) }
  }
  const paused = fixture(3, { crossReview: 'fail', unlocksUsed: 0 })
  assert.equal(paused.slice.failures, 2)
  assert.equal(paused.view.stage.label, '自动重试已暂停')
  assert.match(paused.view.inspector, /审查过程违规|越权读取受限输入/)
  assert.match(nextStepSuggestion(paused.slice, paused.snap), /共享前提冲突/)
  assert.equal(fixture(4, { crossReview: 'fail', unlocksUsed: 1 }).slice.circuitOpen, false)
  const ready = { head: current, crossReview: 'pass', stage: 5, pr: 2, unlocksUsed: 1 } satisfies Partial<Slice>
  const candidate = fixture(5, { ...ready, ci: { status: 'ready', at: at + 6_000, armedAt: at + 5_000 } })
  assert.equal(candidate.view.stage.label, '等你确认合并')
  assert.match(candidate.view.tree + candidate.view.inspector, /第 3 轮复审通过/)
  assert.match(candidate.view.tree, /历史 · 第 2 轮退回/)
  assert.match(candidate.view.tree, /越权读取受限输入/)
  assert.doesNotMatch(candidate.view.inspector + candidate.view.tree, /当前 HEAD 需重新终审|需重新审查|等待重新送审|处理后重新送审/)
  const merged = fixture(5, { ...ready, targetBranch: 'main', ci: { status: 'closed', at: at + 9_000, armedAt: at + 5_000, merged: true } })
  assert.equal(merged.view.stage.label, '已合并')
  assert.equal(merged.view.entry.result, 'merged')
  assert.match(merged.view.tree, /PR #2 已合并.*已合入main/)
  assert.match(merged.view.inspector, /目标分支main/)
})

test('an unlocked review cannot authorize sending a version with outstanding checks or an invalid review record', () => {
  const head = 'abcd1234'
  const unlocked = mkSlice({ head, stage: 3, verify: 'pass', crossReview: 'fail', lastUnlockAt: redlineTime,
    lastRound: { head, at: redlineTime - 5_000, round: 2, status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL' } })
  assert.equal(resolveSliceReviewJudgment(unlocked, emptySnapshot()).label, '可重新送审')
  assert.match(nextStepSuggestion(unlocked), /暂停已解除/)
  for (const [overrides, label, action] of [
    [{ verify: 'fail' }, '检查未通过', /处理后重新检查/],
    [{ verify: 'stale' }, '新版待检查', /重新.*验证/],
    [{ verify: 'pending' }, '检查结果待确认', /是否覆盖本版/],
    [{ baselineStatus: 'base_behind', verify: 'stale' }, '待同步目标分支', /目标基线/],
    [{ verify: 'invalid', verifyHead: head, deliveryGaps: ['工作树有未提交的产品改动'] }, '有未提交改动', /提交后/]
  ] satisfies [Partial<Slice>, string, RegExp][]) {
    const slice = { ...unlocked, ...overrides }
    const snap = redlineSnapshot({ slices: [slice], roster: [redlineMember(slice, 'worker', 'working')] })
    assert.equal(formatSliceStageSummary(slice, snap), label)
    assert.match(nextStepSuggestion(slice, snap), action)
    assert.doesNotMatch(nextStepSuggestion(slice, snap), /暂停已解除/)
  }
  const invalid = { ...unlocked, crossReview: 'invalid', receiptHead: head, lastRound: {
    ...unlocked.lastRound!, status: 'VERIFIED', verdict: 'PASS', reasonCode: null
  } } satisfies Slice
  assert.equal(resolveSliceReviewJudgment(invalid, emptySnapshot()).label, '审查记录异常')
  assert.match(nextStepSuggestion(invalid), /原审查意见通过/)
})

test('explicit review process violations keep their classification and guidance through all delivery surfaces', () => {
  const head = 'abcd1234'
  const failure = mkSlice({ head, stage: 3, verify: 'pass', crossReview: 'fail',
    lastRound: { head, at: redlineTime, round: 1, status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL',
      processViolation: '审查记录明确记载越权读取受限输入', rejectionReason: '受限访问边界' },
    blockingFindings: ['受限访问边界'] })
  for (const timeline of [[], [{ slice: failure.key, kind: 'review-fail', at: redlineTime, head, round: 1 }]] satisfies Snapshot['timeline'][]) {
    const snap = redlineSnapshot({ slices: [failure], timeline, roster: [redlineMember(failure, 'worker', 'working')],
      tasks: [redlineTask('task', 'running', { members: ['worker'] })] })
    const view = renderDeliveryEvidence(snap)
    assert.equal(view.stage.label, '审查过程违规')
    assert.match(pickPrimarySituation(snap).title, /审查过程违规/)
    assert.match(buildDispatchGroups(snap)[0]?.badge.label ?? '', /审查过程违规/)
    assert.match(view.entry.guidance.action, /核对审查过程与访问限制/)
    assert.doesNotMatch(view.entry.guidance.owner, /执行者/)
    assert.match(view.hero + view.inspector, /审查过程违规/)
    assert.doesNotMatch(view.hero + view.tree, /接手未确认|修复阻塞项|返工提交/)
    assert.match(sliceReviewHistory(snap, failure)[0]?.desc.label ?? '', /审查过程违规/)
    assert.ok(view.entry.progress?.chain.some((item) => item.title.includes('审查过程违规')))
  }
  const ordinary = { ...failure, lastRound: { ...failure.lastRound!, processViolation: undefined } }
  assert.equal(resolveSliceReviewJudgment(ordinary, emptySnapshot()).label, '审查未通过')
  const updated = { ...failure, head: 'dcba4321', crossReview: 'stale' as const, blockingFindings: [] }
  const historical = renderDeliveryEvidence(redlineSnapshot({ slices: [updated] }))
  assert.match(historical.tree, /历史 · 第 1 轮退回/)
  assert.match(historical.tree, /越权读取受限输入/)
  assert.doesNotMatch(historical.tree, /返工提交|重新验证|接手未确认/)
})

test('review fallback and overview display the same canonical state labels', () => {
  const noVerdict = describeReviewState({ status: 'FORMAT_ERROR', verdict: 'MISSING_VERDICT' })
  assert.match(noVerdict.detail, /报告没有明确结论/)
  const tampered = describeReviewState({ status: 'TAMPERED' })
  assert.match(tampered.detail, /^审查期间有改动/)
  const circuit = mkSlice({ stage: 3, verify: 'pass', crossReview: 'fail', circuitOpen: true })
  const incomplete = mkSlice({ stage: 5, verify: 'pass', crossReview: 'unknown',
    ci: { status: 'ready', at: redlineTime, armedAt: redlineTime - 1 } })
  const surface = (slice: Slice) => withStubDocument(() => {
    const snap = redlineSnapshot({ slices: [slice], timeline: [{ slice: slice.key, kind: 'ci-ready',
      head: slice.head, at: redlineTime, round: null }] })
    const ctx = makeStubCtx(snap)
    renderMembers(ctx)
    return ctx.contentEl.textContent ?? ''
  })
  assert.match(surface(circuit), /自动重试已暂停/)
  assert.doesNotMatch(surface(circuit), /已熔断/)
  assert.match(surface(incomplete), /本版验收未完成/)
  assert.doesNotMatch(surface(incomplete), /CI 就绪·未验审/)
  assert.equal(verificationStatus(mkSlice({ stage: 1, verify: 'unknown', deliveryGaps: ['缺失检查 · doctor'] })).label,
    '提交后检查')
})

test('Slice 1 alignment: headerStatus uses 暂不能合并 and snapshot unlock posts flow through review helpers', () => {
  const head = 'abcd1234'
  const restricted = mkSlice({
    key: 's-res', label: 'issue-res', head, stage: 4, verify: 'pass', crossReview: 'pass',
    verifyHead: head, receiptHead: head, mergeRestriction: '分支保护要求至少 1 位批准',
    ci: { status: 'restricted', at: redlineTime, armedAt: redlineTime - 1 }
  })
  const restrictedSnap = redlineSnapshot({ slices: [restricted] })
  assert.deepEqual(headerStatus(restrictedSnap), { text: '暂不能合并', tone: 'warn' })

  const unlockedViaBoard = mkSlice({
    key: 's-unl', label: 'issue-unl', head, stage: 3, verify: 'pass', crossReview: 'fail',
    verifyHead: head, failures: 0, circuitOpen: false,
    lastRound: { head, at: redlineTime - 60_000, round: 3, status: 'REJECTED', verdict: 'FAIL', reasonCode: 'FAIL' }
  })
  const boardUnlockSnap = redlineSnapshot({
    slices: [unlockedViaBoard],
    board: [{
      ...postFields, id: 'p-unlock', kind: 'unlock', sliceKey: unlockedViaBoard.key, head,
      at: redlineTime, type: 'CIRCUIT_UNLOCK', subject: '解锁', body: '重置前提',
      from: '@main', to: '@project', member: null, recipient: null, taskId: null, dispatchId: null, outcome: null
    }]
  })
  assert.equal(sliceBlockingKind(unlockedViaBoard, boardUnlockSnap), null)
  assert.equal(sliceStatus(unlockedViaBoard, boardUnlockSnap).label, '可重新送审')
  assert.match(nextStepSuggestion(unlockedViaBoard, boardUnlockSnap), /暂停已解除/)
  const unlockEntry = buildDeliveryEntries(boardUnlockSnap, buildProgressLedger(boardUnlockSnap), 'all').all[0]!
  assert.equal(deliveryStage(boardUnlockSnap, unlockEntry).label, '可重新送审')

  const reFailedAfterUnlock = { ...unlockedViaBoard, lastRound: null, failures: 1 }
  const reFailedSnap = redlineSnapshot({
    slices: [reFailedAfterUnlock],
    board: [
      ...boardUnlockSnap.board,
      {
        ...postFields, id: 'p-fail-after', kind: 'review', round: 4, sliceKey: reFailedAfterUnlock.key, head,
        at: redlineTime + 10_000, type: 'REJECTED', subject: 'R4 FAIL', body: 'FAIL',
        from: '@reviewer', to: '@main', member: null, recipient: null, taskId: null, dispatchId: null, outcome: 'FAIL', reasonCode: 'FAIL'
      }
    ]
  })
  assert.equal(sliceBlockingKind(reFailedAfterUnlock, reFailedSnap), 'review-fail')
})

test('reconcileSelectOptions and renderRuns preserve option node identity and guard user selection', () => withStubDocument(() => {
  const select = document.createElement('select') as unknown as HTMLSelectElement
  const snap = redlineSnapshot({
    runs: [
      { id: 'r1', label: 'Run 1', at: redlineTime, retired: false },
      { id: 'r2', label: 'Run 2', at: redlineTime - 10_000, retired: true }
    ],
    selectedRun: 'r1'
  })
  renderRuns(select, snap)
  const initialNodes = [...(select as unknown as StubDomNode).childNodes]
  assert.equal(initialNodes.length, 3)
  assert.equal(select.value, 'r1')

  renderRuns(select, { ...snap, revision: snap.revision + 1 })
  assert.deepEqual([...(select as unknown as StubDomNode).childNodes], initialNodes)

  select.value = 'r2'
  reconcileSelectOptions(select, [
    { value: 'r1', label: 'Run 1' },
    { value: 'r2', label: 'Run 2 · 已更新' },
    { value: 'r3', label: 'Run 3' }
  ], 'r1', { preserveUserValue: true })
  assert.equal((select as unknown as StubDomNode).childNodes[0], initialNodes[1])
  assert.equal((select as unknown as StubDomNode).childNodes[1], initialNodes[2])
  assert.equal(select.value, 'r2', 'preserveUserValue keeps valid in-progress selection')

  reconcileSelectOptions(select, [
    { value: 'r1', label: 'Run 1' },
    { value: 'r3', label: 'Run 3' }
  ], 'r1', { preserveUserValue: true })
  assert.equal(select.value, 'r1', 'falls back to committed selection when highlighted option is removed')
}))

test('renderProgress and evidence inspector preserve interactive DOM nodes across 20 live refreshes', () => withStubDocument(() => {
  const headA = '1111aaaa'
  const headB = '2222bbbb'
  const sliceA = mkSlice({
    key: 'slice-a', label: 'worktree-a', head: headA, stage: 2, verify: 'pass', verifyHead: headA,
    crossReview: 'unknown', decisions: 2, verifySummary: { name: 'doctor', exitCode: 0, durationMs: 40, head: headA }
  })
  const sliceB = mkSlice({
    key: 'slice-b', label: 'worktree-b', head: headB, stage: 3, verify: 'pass', verifyHead: headB,
    crossReview: 'in-progress' as unknown as Slice['crossReview'], decisions: 1
  })
  const snap = redlineSnapshot({
    slices: [sliceA, sliceB],
    roster: [
      redlineMember(sliceA, 'm-a', 'working'),
      redlineMember(sliceB, 'm-b', 'working')
    ],
    tasks: [
      redlineTask('t-a', 'running', { title: '任务 A', members: ['m-a'], detail: { sliceKey: sliceA.key, attemptMember: 'm-a', goal: null, report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] } }),
      redlineTask('t-b', 'running', { title: '任务 B', members: ['m-b'], detail: { sliceKey: sliceB.key, attemptMember: 'm-b', goal: null, report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] } })
    ]
  })
  const ctx = makeStubCtx(snap, { inspectorState: openedInspector('evidence') })
  const inspEl = new StubDomNode('aside') as unknown as HTMLElement
  const walk = (root: StubDomNode): StubDomNode[] => [root, ...root.childNodes.flatMap(walk)]
  const findByAction = (root: StubDomNode, action: string) => walk(root).find((n) => n.dataset.action === action)!
  const findByClass = (root: StubDomNode, cls: string) => walk(root).find((n) => n.className.split(/\s+/).includes(cls))!

  renderProgress(ctx)
  renderCanvasInspector(ctx, inspEl, null, null)

  const contentNode = ctx.contentEl as unknown as StubDomNode
  const inspNode = inspEl as unknown as StubDomNode
  const initialRow = findByClass(contentNode, 'delivery-queue-row')
  const initialFilter = findByClass(contentNode, 'progress-filter-pill')
  const initialStageSeg = findByClass(contentNode, 'lg-stage-seg')
  const initialInspectBtn = findByAction(contentNode, 'progress-inspect-evidence')
  const initialFoldTitle = findByClass(contentNode, 'worktrees-fold-title')
  const initialSelect = findByClass(inspNode, 'inspector-slice-select')
  const initialOpt0 = initialSelect.childNodes[0]!
  const initialBackBtn = findByAction(inspNode, 'inspector-back')

  let switchedTo: string | null = null
  ctx.inspectSliceEvidence = (key) => { switchedTo = key }

  for (let i = 1; i <= 20; i += 1) {
    ctx.snapshot = {
      ...ctx.snapshot,
      revision: ctx.snapshot.revision + 1,
      at: (ctx.snapshot.at ?? redlineTime) + i * 1000,
      slices: ctx.snapshot.slices.map((s) =>
        s.key === sliceA.key
          ? { ...s, decisions: 2 + i, verifySummary: { name: 'doctor', exitCode: 0, durationMs: 40 + i, head: headA } }
          : s.key === sliceB.key && i >= 10
            ? { ...s, decisions: 1 + i }
            : s
      )
    }
    renderProgress(ctx)
    renderCanvasInspector(ctx, inspEl, null, null)
  }

  assert.equal(findByClass(contentNode, 'delivery-queue-row'), initialRow)
  assert.equal(findByClass(contentNode, 'progress-filter-pill'), initialFilter)
  assert.equal(findByClass(contentNode, 'lg-stage-seg'), initialStageSeg)
  assert.equal(findByAction(contentNode, 'progress-inspect-evidence'), initialInspectBtn)
  assert.equal(findByClass(contentNode, 'worktrees-fold-title'), initialFoldTitle)
  assert.equal(findByClass(inspNode, 'inspector-slice-select'), initialSelect)
  assert.equal(initialSelect.childNodes[0], initialOpt0)
  assert.equal(findByAction(inspNode, 'inspector-back'), initialBackBtn)
  assert.match(inspNode.textContent, /决策记录（22 条）/)

  // Cross-run scope switch invalidates an in-flight select interaction
  initialSelect.dispatch('pointerdown')
  ctx.snapshot = { ...ctx.snapshot, selectedRun: 'other-run', revision: ctx.snapshot.revision + 1 }
  renderCanvasInspector(ctx, inspEl, null, null)
  initialSelect.value = 'slice-b'
  initialSelect.dispatch('change')
  assert.equal(switchedTo, null, 'stale change from pre-switch interaction is rejected')

  initialSelect.dispatch('pointerdown')
  initialSelect.value = 'slice-b'
  initialSelect.dispatch('change')
  assert.equal(switchedTo, 'slice-b', 'fresh interaction in new scope works')

  switchedTo = null
  initialSelect.dispatch('pointerdown')
  initialSelect.value = 'nonexistent-slice'
  initialSelect.dispatch('change')
  assert.equal(switchedTo, null, 'removed worktree option is ignored safely')
}))

test('createFeedbackController handles all 6 scoped fetch error recovery scenarios without false recovery', () => {
  const scopeA = { stream: 's1', project: 'demo', selectedRun: 'r1' }
  const scopeB = { stream: 's1', project: 'demo', selectedRun: 'r2' }
  const snapA = (availability: Snapshot['availability'] = 'ready') => ({ availability, ...scopeA })
  const snapB = { availability: 'ready' as const, ...scopeB }
  const err = '无法读取项目进度，请刷新后重试。'

  // 1. Fetch fails -> same-scope push clears error
  const fb = createFeedbackController()
  const initSeq = fb.beginRequest()
  fb.recordRendered(snapA(), initSeq)
  const failSeq = fb.beginRequest()
  assert.equal(fb.recordFetchFailure(failSeq, scopeA, err), true)
  assert.equal(fb.getText(), err)
  fb.recordRendered(snapA(), fb.nextPushSeq())
  assert.equal(fb.getText(), '')

  // 2. Fetch fails -> auto soft refresh succeeds -> clears error
  const fail2 = fb.beginRequest()
  fb.recordFetchFailure(fail2, scopeA, err)
  const softSeq = fb.beginRequest()
  fb.recordRendered(snapA(), softSeq)
  assert.equal(fb.getText(), '')

  // 3. Fetch fails -> manual retry succeeds -> clears error
  const fail3 = fb.beginRequest()
  fb.recordFetchFailure(fail3, scopeA, err)
  const retrySeq = fb.beginRequest()
  fb.recordRendered(snapA(), retrySeq)
  assert.equal(fb.getText(), '')

  // 4. Out-of-order: loading snapshot & pre-failure request cannot falsely clear; late failure cannot overwrite newer success
  const preReq = fb.beginRequest()
  const fail4 = fb.beginRequest()
  fb.recordFetchFailure(fail4, scopeA, err)
  assert.equal(fb.recordRendered(snapA('loading'), fb.nextPushSeq()), false)
  assert.equal(fb.getText(), err, 'loading snapshot must not clear fetch error')
  fb.recordRendered(snapA(), preReq)
  assert.equal(fb.getText(), err, 'pre-failure response must not falsely clear fetch error')

  const slowFail = fb.beginRequest()
  fb.recordRendered(snapA(), fb.nextPushSeq())
  assert.equal(fb.getText(), '')
  assert.equal(fb.recordFetchFailure(slowFail, scopeA, err), false, 'late failure must not overwrite newer render')
  assert.equal(fb.getText(), '')

  // 5. Continued failure keeps error visible
  const f5a = fb.beginRequest()
  fb.recordFetchFailure(f5a, scopeA, err)
  const f5b = fb.beginRequest()
  fb.recordFetchFailure(f5b, scopeA, err)
  assert.equal(fb.getText(), err)

  // 6. Scope switch clears old fetch error; independent report/canvas/unlock errors survive same-scope pushes
  fb.recordRendered(snapB, fb.beginRequest())
  assert.equal(fb.getText(), '', 'switching run clears previous scope fetch error')
  for (const [kind, text] of [
    ['report', '终审报告暂时无法打开，请刷新后核对。'],
    ['canvas', '无法打开全宽画布。'],
    ['unlock', '无法核验解锁条件。']
  ] as const) {
    const action = fb.beginAction(kind, scopeB)
    assert.equal(fb.finishAction(kind, action, scopeB, text), true)
    fb.recordRendered(snapB, fb.nextPushSeq())
    assert.equal(fb.getText(), text, `${kind} feedback survives same-scope snapshot push`)
  }
})

test('feedback drops in-flight work across run, project and stream round trips', () => {
  const scope = { stream: 'first', project: 'demo', selectedRun: 'active' }
  for (const change of [{ selectedRun: 'retired' }, { project: 'other' }, { stream: 'second' }]) {
    const fb = createFeedbackController(scope)
    const read = fb.beginRequest()
    const pending = (['report', 'canvas', 'unlock', 'focus'] as const).map((kind) =>
      ({ kind, seq: fb.beginAction(kind, scope) }))
    fb.recordRendered({ availability: 'ready', ...scope, ...change }, fb.nextPushSeq())
    fb.recordRendered({ availability: 'ready', ...scope }, fb.nextPushSeq())
    assert.equal(fb.isCurrentRequest(read, scope), false)
    for (const { kind, seq } of pending) {
      assert.equal(fb.finishAction(kind, seq, scope, '迟到的错误'), false)
      assert.equal(fb.finishAction(kind, seq, scope, ''), false)
    }
    assert.equal(fb.getText(), '')
  }
})

test('newer attempts supersede only their own feedback and reads require a current sequence', () => {
  const scope = { stream: 'one', project: 'demo', selectedRun: 'active' }
  const fb = createFeedbackController(scope)
  const firstRead = fb.beginRequest()
  const secondRead = fb.beginRequest()
  assert.equal(fb.isCurrentRequest(firstRead, scope), false)
  assert.equal(fb.recordFetchFailure(firstRead, scope, 'late'), false)
  assert.equal(fb.isCurrentRequest(secondRead, scope), true)
  const report = fb.beginAction('report', scope)
  fb.finishAction('report', report, scope, '报告不可用')
  const older = fb.beginAction('unlock', scope)
  const newer = fb.beginAction('unlock', scope)
  fb.finishAction('unlock', newer, scope, '未确认')
  assert.equal(fb.finishAction('unlock', older, scope, ''), false)
  assert.equal(fb.finishAction('unlock', older, scope, '过期'), false)
  fb.recordRendered({ ...scope, availability: 'ready' }, fb.nextPushSeq())
  assert.equal(fb.getText(), '未确认')
  const retry = fb.beginAction('unlock', scope)
  fb.finishAction('unlock', retry, scope, '')
  assert.equal(fb.getText(), '报告不可用')
})

test('Slice 2 presentation separates viewing vs other active task, execution status vs recent event, prior attempts, and recycled worktree', () => withStubDocument(() => {
  const now = redlineTime
  const dispatchedAt = now - 43 * 60_000
  const slice1 = mkSlice({
    key: 'slice-1', label: 'swarm-r2-state', head: '1111aaaa', pr: 61, tier: 'L2', stage: 5,
    verify: 'pass', verifyHead: '1111aaaa', crossReview: 'pass', receiptHead: '1111aaaa',
    ci: { status: 'ready', at: now - 5 * 60_000, armedAt: now - 10 * 60_000 }
  })
  const slice2 = mkSlice({
    key: 'slice-2', label: 'swarm-r2-ui', head: '2222bbbb', tier: 'L2', stage: 1,
    verify: 'unknown', crossReview: 'unknown'
  })
  const task1: SwarmTask = {
    id: 'task-s1', title: 'Slice 1 状态收口', summary: '等待放行', state: 'waiting',
    members: ['m-s1'], dependsOn: [], at: now - 60 * 60_000, completedAt: null,
    detail: { sliceKey: slice1.key, attemptMember: 'm-s1', goal: '状态模型收口', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  }
  const task2Old: SwarmTask = {
    id: 'task-s2-old', title: '初版 UI 尝试', summary: '超时失败', state: 'failed',
    members: ['m-s2-old'], dependsOn: [], at: dispatchedAt - 30 * 60_000, completedAt: dispatchedAt - 5 * 60_000
  }
  const task2: SwarmTask = {
    id: 'task-s2', title: 'Slice 2 交互稳定', summary: '实现中', state: 'running',
    members: ['m-s2'], dependsOn: ['task-s1'], at: dispatchedAt, completedAt: null,
    detail: {
      sliceKey: slice2.key, attemptMember: 'm-s2', goal: '解决闪烁与下拉框', report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [],
      attempt: {
        dispatchId: 'ctx-s2', dispatchedAt, worktreeKey: slice2.key,
        events: [{ kind: 'dispatch', at: dispatchedAt }],
        previous: [{ taskId: task2Old.id, dispatchId: 'ctx-s2-old', outcome: 'failed', completedAt: dispatchedAt - 5 * 60_000 }]
      }
    }
  }
  const snap = redlineSnapshot({
    at: now,
    slices: [slice1, slice2],
    roster: [
      redlineMember(slice1, 'm-s1', 'done'),
      { ...redlineMember(slice2, 'm-s2', 'working'), since: null, observedAt: now - 20 * 60_000 }
    ],
    tasks: [task1, task2Old, task2],
    alerts: [{ slice: slice1.key, kind: 'gate2' }]
  })

  const ctx = makeStubCtx(snap)
  renderProgress(ctx)
  const rootNode = ctx.contentEl as unknown as StubDomNode
  const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
  const strip = walk(rootNode).find((n) => n.className.includes('other-active-strip'))!
  assert.ok(strip, 'other-active-strip renders while viewing Slice 1')
  assert.match(strip.textContent, /正在查看 · Slice 1 状态收口/)
  assert.match(strip.textContent, /同运行正在执行（1）/)
  assert.match(strip.textContent, /Slice 2 交互稳定/)
  assert.match(strip.textContent, /执行者工作中/)
  assert.match(strip.textContent, /43 分钟没有新的推进记录/)

  // Background refresh keeps viewing Slice 1 without stealing focus
  ctx.snapshot = { ...snap, revision: snap.revision + 1, at: now + 60_000 }
  renderProgress(ctx)
  assert.equal(ctx.progressMount?.active?.id, task1.id)

  // One-click switch moves focus card to Slice 2 and renders execution strip, stall notice, and prior attempt
  const switchBtn = walk(strip).find((n) => n.dataset.action === 'switch-other-active')!
  switchBtn.click()
  assert.equal(ctx.progressMount?.active?.id, task2.id)
  const focusCard = walk(rootNode).find((n) => n.className.includes('focus-task-card'))!
  assert.match(focusCard.textContent, /执行者工作中/)
  assert.match(focusCard.textContent, /最近记录 · .*已派工，尚无新提交/)
  assert.match(focusCard.textContent, /44 分钟没有新的推进记录/)
  assert.match(focusCard.textContent, /未见本次派工的新提交、检查、审查或执行回报。/)
  assert.match(focusCard.textContent, /同工作树前序尝试（1）/)
  assert.match(focusCard.textContent, /初版 UI 尝试/)
  assert.match(focusCard.textContent, /前序失败/)

  // Verify waiting / blocked / offline / unknown executor states & recycled worktree visibility
  for (const [override, expectedLabel] of [
    [{ state: 'waiting' as const }, '等待中'],
    [{ state: 'blocked' as const }, '已阻塞'],
    [{ offline: true }, '已离线']
  ]) {
    ctx.snapshot = {
      ...snap, revision: ctx.snapshot.revision + 1,
      roster: snap.roster.map((m) => m.key === 'm-s2' ? { ...m, ...override } : m),
      tasks: override.state === 'blocked' ? snap.tasks.map((t) => t.id === task2.id ? { ...t, state: 'blocked' } : t) : snap.tasks
    }
    renderProgress(ctx)
    const execStrip = walk(rootNode).find((n) => n.className.includes('focus-execution-strip'))!
    assert.match(execStrip.textContent, new RegExp(expectedLabel))
  }

  ctx.snapshot = {
    ...snap, revision: ctx.snapshot.revision + 1,
    slices: [slice1],
    roster: [redlineMember(slice1, 'm-s1', 'done')],
    tasks: [task1, {
      ...task2, state: 'completed', completedAt: now - 60_000,
      detail: {
        ...task2.detail!, sliceKey: null,
        attempt: { ...task2.detail!.attempt!, worktreeRecycled: true }
      }
    }]
  }
  renderProgress(ctx)
  assert.match(rootNode.textContent, /工作树已回收/)
  assert.match(rootNode.textContent, /核对本次任务回报及交付证据/)
}))

test('R2 review regressions: cross-run filtering, unavailable & stale action fencing, unknown status, inspector & members focus', () => withStubDocument(() => {
  const now = redlineTime
  const sliceR1A = mkSlice({ key: 's-r1-a', label: 'r1-a', head: '1111aaaa', stage: 5, verify: 'pass', verifyHead: '1111aaaa', crossReview: 'pass', receiptHead: '1111aaaa' })
  const sliceR1B = mkSlice({ key: 's-r1-b', label: 'r1-b', head: '2222bbbb', stage: 1, verify: 'unknown', crossReview: 'unknown' })
  const sliceR2B = mkSlice({ key: 's-r2-b', label: 'r2-b', head: '3333cccc', stage: 1, verify: 'unknown', crossReview: 'unknown' })

  // 1. All Runs (selectedRun: null) excludes other-run tasks from 同运行正在执行
  const makeTask = (id: string, title: string, state: string, runId: string, sliceKey: string, memberKey: string | null): SwarmTask => ({
    id, title, summary: title, state, members: memberKey ? [memberKey] : [], dependsOn: [], at: now - 60_000, completedAt: null,
    detail: { sliceKey, attemptMember: memberKey, runId, goal: title, report: null, gateQuestion: null, canPreviewReview: false, recentPosts: [] }
  })
  const crossRunSnap = redlineSnapshot({
    at: now,
    selectedRun: null,
    runs: [
      { id: 'r1', label: 'Run 1', at: now - 10_000, retired: false },
      { id: 'r2', label: 'Run 2', at: now - 20_000, retired: false }
    ],
    slices: [sliceR1A, sliceR2B],
    roster: [
      redlineMember(sliceR1A, 'm-r1-a', 'done'),
      redlineMember(sliceR2B, 'm-r2-b', 'working')
    ],
    tasks: [
      makeTask('task:r1:A', 'R1 待确认任务', 'waiting', 'r1', sliceR1A.key, 'm-r1-a'),
      makeTask('task:r2:B', 'R2 进行中任务', 'running', 'r2', sliceR2B.key, 'm-r2-b')
    ],
    alerts: [{ slice: sliceR1A.key, kind: 'gate2' }]
  })
  const walk = (node: StubDomNode): StubDomNode[] => [node, ...node.childNodes.flatMap(walk)]
  const crossCtx = makeStubCtx(crossRunSnap)
  renderProgress(crossCtx)
  assert.equal(
    walk(crossCtx.contentEl as unknown as StubDomNode).find((n) => n.className.includes('other-active-strip')),
    undefined,
    'other-run active task must not appear under 同运行正在执行'
  )

  // Same-run running task with attemptMember=null and no attempt shows 状态无法确认 on both pill and focus card
  const sameRunUnknownSnap = redlineSnapshot({
    at: now,
    selectedRun: null,
    runs: [{ id: 'r1', label: 'Run 1', at: now - 10_000, retired: false }],
    slices: [sliceR1A, sliceR1B],
    roster: [redlineMember(sliceR1A, 'm-r1-a', 'done')],
    tasks: [
      makeTask('task:r1:A', 'R1 待确认任务', 'waiting', 'r1', sliceR1A.key, 'm-r1-a'),
      makeTask('task:r1:B', 'R1 未知执行者任务', 'running', 'r1', sliceR1B.key, null)
    ],
    alerts: [{ slice: sliceR1A.key, kind: 'gate2' }]
  })
  const sameCtx = makeStubCtx(sameRunUnknownSnap)
  renderProgress(sameCtx)
  const sameRoot = sameCtx.contentEl as unknown as StubDomNode
  const sameStrip = walk(sameRoot).find((n) => n.className.includes('other-active-strip'))!
  assert.ok(sameStrip, 'same-run active task renders in 同运行正在执行')
  assert.match(sameStrip.textContent, /同运行正在执行（1）/)
  assert.match(sameStrip.textContent, /状态无法确认/)
  walk(sameStrip).find((n) => n.dataset.action === 'switch-other-active')!.click()
  assert.equal(sameCtx.progressMount?.active?.id, 'task:r1:B')
  const unknownExecStrip = walk(sameRoot).find((n) => n.className.includes('focus-execution-strip'))
  assert.ok(unknownExecStrip, 'switching to running task without attemptMember must keep focus-execution-strip')
  assert.match(unknownExecStrip.textContent, /状态无法确认/)

  // 2. Feedback controller rejects unavailable fake recovery and stale cross-run action results
  const scopeA = { stream: 's1', project: 'demo', selectedRun: 'active' }
  const scopeB = { stream: 's1', project: 'demo', selectedRun: 'retired' }
  const fb = createFeedbackController()
  fb.recordRendered({ availability: 'ready', ...scopeA }, fb.beginRequest())
  const failSeq = fb.beginRequest()
  fb.recordFetchFailure(failSeq, scopeA, '无法读取项目进度，请刷新后重试。')
  assert.equal(fb.recordRendered({ availability: 'unavailable', ...scopeA }, fb.nextPushSeq()), false)
  assert.equal(fb.getText(), '无法读取项目进度，请刷新后重试。', 'unavailable snapshot must not clear fetch error')
  fb.recordRendered({ availability: 'ready', ...scopeA }, fb.nextPushSeq())
  assert.equal(fb.getText(), '')

  const canvasSeqA = fb.beginAction('canvas', scopeA)
  const reportSeqA = fb.beginAction('report', scopeA)
  fb.recordRendered({ availability: 'ready', ...scopeB }, fb.beginRequest())
  const canvasSeqB = fb.beginAction('canvas', scopeB)
  assert.equal(fb.finishAction('canvas', canvasSeqB, scopeB, '无法打开全宽画布，请检查工作树及 .orca 指针。'), true)
  assert.equal(fb.finishAction('canvas', canvasSeqA, scopeA, ''), false, 'stale canvas success from previous run must not clear new run error')
  assert.equal(fb.getText(), '无法打开全宽画布，请检查工作树及 .orca 指针。')
  assert.equal(fb.finishAction('report', reportSeqA, scopeA, '终审报告暂时无法打开，请刷新后核对。'), false, 'stale report error from previous run must be discarded')
  assert.equal(fb.getText(), '无法打开全宽画布，请检查工作树及 .orca 指针。')

  // 3. Members list keeps sibling worktree card mounted inside persistent childrenWrapEl when another worktree HEAD changes
  const memSnap1 = redlineSnapshot({
    slices: [
      mkSlice({ key: 'main', label: 'main', main: true, head: '0000aaaa' }),
      mkSlice({ key: 'w-a', label: 'tree-a', head: '1111aaaa', stage: 2 }),
      mkSlice({ key: 'w-b', label: 'tree-b', head: '2222bbbb', stage: 2 })
    ]
  })
  const memCtx = makeStubCtx(memSnap1)
  renderMembers(memCtx)
  const memRoot = memCtx.contentEl as unknown as StubDomNode
  const treeAWrapBefore = walk(memRoot).find((n) => n.className.includes('tree-children'))!
  const cardABefore = walk(treeAWrapBefore).find((n) => n.textContent.includes('tree-a'))!
  memCtx.snapshot = {
    ...memSnap1,
    revision: memSnap1.revision + 1,
    slices: memSnap1.slices.map((s) => s.key === 'w-b' ? { ...s, head: '9999ffff' } : s)
  }
  renderMembers(memCtx)
  const treeAWrapAfter = walk(memRoot).find((n) => n.className.includes('tree-children'))!
  assert.equal(treeAWrapAfter, treeAWrapBefore, 'childrenWrapEl stays mounted across sibling HEAD updates')
  assert.equal(walk(treeAWrapAfter).find((n) => n.textContent.includes('tree-a')), cardABefore, 'unchanged sibling card stays mounted')
}))

test('live delivery history preserves unlock reasons and void review events in Check', async () => {
  const fixture = deliveryCatalogFixture(0)
  fixture.metrics.rows.push({
    repo: fixture.root, head: fixture.head, status: 'CIRCUIT_UNLOCK', verdict: 'RESET',
    verified_at: fixture.at + 13_000, reason: '人工解锁依据'
  }, {
    repo: fixture.root, head: fixture.head, review_id: 'aa3000ff0001', status: 'TAMPERED',
    verified_at: fixture.at + 12_000, tamper_kind: 'dirty'
  })
  const { view, slices } = await fixture.projectView(true, true)
  const snapshot = redlineSnapshot({ ...view, slices })
  withStubDocument(() => {
    const entry = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all[0]!
    const detail = buildDeliveryDetail(snapshot, entry)
    assert.ok(detail.rounds.some((round) => round.kind === 'unlock' && round.desc.detail.includes('人工解锁依据')))
    assert.ok(detail.rounds.some((round) => round.desc.isVoid))
    const ctx = makeStubCtx(snapshot, { inspectorState: openedInspector('evidence') })
    renderProgress(ctx)
    const inspector = new StubDomNode('aside')
    renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
    assert.match(inspector.textContent, /终审与解锁轮次/)
    assert.match(inspector.textContent, /人工解锁依据/)
    assert.match(inspector.textContent, /不计入熔断/)
  })
})

test('catalog switcher preserves keyed controls and matches without a permanent queue or collapsed detail', async () => {
  const { view } = await deliveryCatalogFixture(2).projectView(true)
  withStubDocument(() => {
    const ctx = makeStubCtx(redlineSnapshot(view))
    renderProgress(ctx)
    const nodes = () => redlineNodes(ctx.contentEl)
    const find = (name: string) => nodes().find((node) => redlineHasClass(node, name))!
    const trigger = find('delivery-switcher-trigger')
    const panel = find('delivery-switcher-popover')
    const chip = nodes().find((node) => node.dataset.progressFilter === 'all')!
    const row = find('delivery-queue-row')
    assert.equal(panel.hidden, true)
    assert.equal(redlineNodes(trigger).some((node) => node.tagName.toLowerCase() === 'kbd'), false)
    assert.equal(trigger.textContent.includes('⌘K'), false)
    assert.ok(trigger.textContent.includes('全部交付 · 3 项'))
    assert.ok(chip.textContent.includes('3'))
    assert.equal(nodes().some((node) => node.tagName === 'select' || redlineHasClass(node, 'progress-queue-column') ||
      node.dataset.action === 'collapse-task-detail'), false)
    trigger.click()
    for (let i = 0; i < 20; i++) renderProgress(ctx)
    assert.equal(ctx.deliverySwitcherOpen, true)
    assert.equal(panel.hidden, false)
    for (const node of [trigger, panel, chip, row]) assert.ok(nodes().includes(node))
    const rows = nodes().filter((node) => redlineHasClass(node, 'delivery-queue-main'))
    rows[1]!.click()
    assert.equal(panel.hidden, true)
    assert.equal(find('focus-task-card').dataset.focusEntryId, ctx.progressMount?.active?.id)
    const latest = nodes().find((node) => node.dataset.action === 'return-latest-delivery')!
    assert.equal(latest.hidden, false)
    latest.click()
    assert.equal(ctx.progressMount?.active?.id, ctx.progressMount?.entries[0]?.id)
    assert.equal(latest.hidden, true)
  })
})

test('reset and direct active-task navigation recover from a conflicting delivery search', async () => {
  const fixture = deliveryCatalogFixture(2)
  fixture.input.incompleteInventory = true
  const other = fixture.task('task_running', '同时执行的交付', fixture.at + 20_000)
  other.status = 'running'
  fixture.input.rows.push(other)
  const { view } = await fixture.projectView(true)
  withStubDocument(() => {
    const ctx = makeStubCtx(redlineSnapshot(view), { deliveryQuery: '查无此项', deliveryPage: 5 })
    renderProgress(ctx)
    const reset = redlineNodes(ctx.contentEl).find(({ dataset }) => dataset.action === 'reset-progress-filter')!
    assert.ok(reset)
    reset.click()
    assert.equal(ctx.deliveryQuery, '')
    assert.equal(ctx.deliveryPage, 0)
    assert.equal(redlineNodes(ctx.contentEl).some((node) => redlineHasClass(node, 'progress-filter-empty')), false)

    ctx.deliveryQuery = fixture.title
    renderProgress(ctx)
    assert.equal(ctx.progressMount?.active?.title, fixture.title)
    const chip = redlineNodes(ctx.contentEl).find((node) => redlineHasClass(node, 'other-active-pill'))!
    assert.ok(chip)
    chip.click()
    assert.equal(ctx.progressMount?.active?.title, other.task_title)
    assert.equal(ctx.deliveryQuery, '')
  })
})

function inspectCatalog(snapshot: Snapshot, title: string) {
  const entries = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all')
  const entry = entries.all.find((item) => item.title === title)!
  const detail = buildDeliveryDetail(snapshot, entry)
  const ctx = makeStubCtx(snapshot, { inspectorState: openedInspector('evidence'), deliveryQuery: title })
  renderProgress(ctx)
  assert.equal(ctx.progressMount?.active?.id, entry.id)
  const card = redlineNodes(ctx.contentEl).find((node) => redlineHasClass(node, 'focus-task-card'))!
  const inspector = new StubDomNode('aside')
  renderCanvasInspector(ctx, inspector as unknown as HTMLElement, null, null)
  const model = deriveStageRulerModel(snapshot, entry, detail)
  return { entry, detail, card: card.textContent, check: inspector.textContent, model,
    stage: deliveryStage(snapshot, entry).label, cause: deriveRootCauseModel(snapshot, entry, detail),
    merged: queryDeliveryEntries(entries, { query: title, filter: 'merged', page: 0 }).total }
}

test('delivery reception belongs to the reported version before and after reclamation', async () => {
  for (const head of ['a157bc23', 'ffffffff', null]) {
    const f = deliveryCatalogFixture(0)
    const { view, sources, slices } = await f.projectView(true, !!head, undefined, f.parent, head ?? undefined)
    const target = parseTargetHistory('refs/remotes/origin/main',
      ['ae'.repeat(20), f.base + ' ' + f.head, f.at / 1000 + 40, 'Merge pull request #101 from demo/topic'].join('\t'))
    applyDeliveryReceptions(view.deliveryCatalog!.records, sources.prClaims!, target)
    if (head) Object.assign(slices[0]!, { ci: { status: 'ready', at: f.at + 10_000, armedAt: f.at + 10_000 },
      verify: 'pass', crossReview: 'pass', stage: 5, pr: 101 })
    const snapshot = redlineSnapshot({ ...view, slices, alerts: slices.map((slice) => ({ slice: slice.key, kind: 'gate2' })) })
    assert.equal(buildPendingCandidates(snapshot).some((row) => row.kind === 'gate2'), false)
    assert.notEqual(pickPrimarySituation(snapshot).kind, 'gate2')
    withStubDocument(() => {
      const { entry, detail, card, check, stage, model, cause, merged } = inspectCatalog(snapshot, f.title)
      assert.equal(entry.guidance.isWaitingOnHuman || cause.requiresHuman, false)
      assert.doesNotMatch(card + check, /等你确认合并|确认是否合并|未见交付完成记录/)
      assert.match(check, /#101 已合并/)
      if (head === 'ffffffff') {
        assert.equal(merged, 0)
        assert.notEqual(entry.lane, 'passed')
        assert.equal(entry.progress?.hasReportedEvidence, false)
        assert.equal(entry.ended, false)
        assert.equal(entry.delivery?.reviews[0]?.applicability, 'historical')
        assert.doesNotMatch(stage + (detail.conclusion ?? ''), /已合并|通过|已回报/)
        assert.match(check, /历史版本/)
        for (const phase of ['review', 'verification', 'ci', 'merge']) {
          assert.notEqual(model.stages.find(({ key }) => key === phase)?.state, 'pass')
        }
      } else {
        assert.deepEqual([stage, merged, entry.ended, model.currentStageIndex], ['已合并', 1, true, 5])
        assert.match(card, /#101 已合并/)
        assert.match(detail.conclusion!, /#101 已合并/)
        if (!head) {
          assert.match(check, /本地检查与远端检查结果待核实/)
          assert.deepEqual(model.stages.slice(2).map((step) => step.state), ['pending', 'pass', 'pending', 'pass'])
        }
      }
    })
  }
})

test('archived review success alone cannot prove local or remote checks and an exercise stays read-only', async () => {
  const f = deliveryCatalogFixture(0)
  f.input.mail[0]!.body = '交付提交 ' + f.head.slice(0, 8)
  const explore = f.task('task_explore', '只读探索演练', f.at + 60_000)
  explore.spec = '[Explore] 仅作只读探索'
  f.input.rows.push(explore)
  f.report(explore, '仅作只读演练总结')
  const { view } = await f.projectView(true)
  withStubDocument(() => {
    const snapshot = redlineSnapshot(view)
    const reviewed = inspectCatalog(snapshot, f.title)
    assert.equal(reviewed.stage, '独审通过')
    assert.match(reviewed.card, /独审通过/)
    assert.doesNotMatch(reviewed.card + reviewed.check, /本地验证与跨家族终审均通过|验审通过|CI 均通过/)
    assert.match(reviewed.check, /本地检查与远端检查结果待核实/)
    const exercise = inspectCatalog(snapshot, explore.task_title)
    assert.equal(exercise.stage, '只读演练')
    assert.doesNotMatch(exercise.card, /未见交付完成记录/)
  })
})

test('same-tree redispatch never inherits review rounds, even at the same commit', async () => {
  for (const selected of [true, false]) {
    const f = deliveryResumptionFixture()
    const second = f.task('task_next', '同树新交付', f.at + 80_000)
    Object.assign(second, { status: 'running', completed_at: null, spec: '独立的新需求' })
    f.input.rows.push(second)
    for (const submitted of [false, true]) {
      const next = submitted ? f.addReview(second, 1, 6, 'pass') : null
      const { view, slices } = await f.projectView(selected, true, f.proofs, second, (next?.head ?? f.firstPass.head).slice(0, 8))
      if (!next) Object.assign(slices[0]!, {
        verify: 'pass', verifyHead: slices[0]!.head, verifiedAt: f.at + 5_000, crossReview: 'pass',
        reportRef: { head: f.firstPass.head, reviewId: f.firstPass.id }, receiptHead: slices[0]!.head,
        ci: { status: 'ready', at: f.at + 10_000, armedAt: null }, stage: 5
      })
      withStubDocument(() => {
        const snapshot = redlineSnapshot({ ...view, slices })
        const { entry, detail, check, model } = inspectCatalog(snapshot, second.task_title)
        if (!next) {
          assert.equal(entry.guidance.isWaitingOnHuman, false)
          assert.equal(model.stages.slice(2).some((stage) => stage.state === 'pass'), false)
          assert.equal(entry.slice?.reportRef, null)
        }
        assert.deepEqual(detail.rounds.map((item) => item.reviewId), next ? [next.id] : [])
        assert.doesNotMatch(check, /终审 R2|审查通过.*审查通过|终审派发/)
        assert.equal(entry.progress?.chain.some((item) => item.post?.deliveryId && item.post.deliveryId !== entry.id), false)
        assert.equal(inspectCatalog(snapshot, f.title).detail.rounds.length, 2)
      })
    }
  }
})

test('settled execution and an actionable CI failure share the delivery, cause, and source link', async () => {
  for (const active of [true, false]) {
    const f = deliveryCatalogFixture(0)
    const mail = f.handoff('ci-blocked', f.head, null)
    const { view, slices } = await f.projectView(true, active)
    if (active) Object.assign(slices[0]!, { stage: 5, pr: 101, ci: { status: 'ready', at: f.at + 5000, armedAt: null } })
    withStubDocument(() => {
      const { entry, card, check, stage, model, cause } = inspectCatalog(redlineSnapshot({ ...view, slices }), f.title)
      assert.equal(entry.delivery?.attempts[0]?.ended, true)
      assert.equal(entry.attention, 'exception')
      assert.deepEqual([stage, model.currentStageIndex, model.stages[4]?.state], ['CI 受阻', 4, 'danger'])
      assert.equal(cause.requiresHuman, false)
      assert.equal(cause.post?.sequence, mail.sequence)
      assert.match(cause.summary, /build failed/)
      assert.match(card, /CI 阻塞原因.*build failed/)
      assert.doesNotMatch(card, /等你确认合并|确认是否合并|需要你决定/)
      assert.match(check, /查看 CI 交接原文/)
    })
  }
})

test('catalog review exposes the corroborated round report when metrics have no reason', async () => {
  const fixture = deliveryCatalogFixture(0)
  const [seed] = fixture.input.mail
  const summary = 'L2 独审报告已送达，已核对批次标题。'
  fixture.input.mail[1]!.body = `[drive] collecting logs\n${summary}`
  fixture.input.mail.push(...Array.from({ length: 42 }, (_, index) => ({
    ...seed, id: `other-mail-${index}`, type: 'message', sequence: index + 3, payload: null,
    created_at: fixture.at + 12_000 + index, subject: '无关进度', body: '另一个话题的进度。'
  })))
  const { view } = await fixture.projectView(true)
  const snapshot = redlineSnapshot(view)
  const entry = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all[0]!
  assert.equal(entry.delivery?.reviews[0]?.reason, null)
  assert.ok(view.board.some(({ id }) => id === entry.delivery?.reviews[0]?.postId))
  withStubDocument(() => {
    const ctx = makeStubCtx(snapshot)
    renderProgress(ctx)
    const rows = redlineNodes(ctx.contentEl)
    assert.equal(rows.find((node) => node.dataset.action === 'view-delivery-round')?.attributes['aria-expanded'], 'true')
    assert.equal(rows.find((node) => redlineHasClass(node, 'delivery-review-history')), undefined)
    assert.equal(rows.find((node) => redlineHasClass(node, 'delivery-attempt-history'))?.open, false)
    assert.equal(rows.find((node) => redlineHasClass(node, 'delivery-review-summary'))?.textContent, summary)
    assert.ok(rows.some((node) => node.dataset.action === 'open-delivery-round-post'))
  })
})

test('the current review alone can supply activity to its delivery and its dispatch rows', async () => {
  for (const state of ['working', 'unverified', 'reported', 'other-head', 'other-attempt', 'missing'] as const) {
    const f = deliveryCatalogFixture(0)
    f.metrics.rows.pop()
    if (state !== 'reported') {
      Object.assign(f.review, { status: 'running', completed_at: null, result: {} })
      f.input.mail.pop()
    }
    const { view, slices } = await f.projectView(true, true, { reports: new Map(), prClaims: new Map() })
    const snapshot = redlineSnapshot({ ...view, slices })
    const record = snapshot.deliveryCatalog!.records[0]!
    const review = record.reviews[0]!
    const reviewer = snapshot.roster.find((member) => member.key === review.member)!
    const slice = slices[0]!
    Object.assign(slice, { verify: 'pass', crossReview: 'pending',
      lastRound: { status: 'STARTED', round: review.round, at: review.at, head: slice.head } })
    if (state === 'unverified') reviewer.activityUnverified = true
    if (state === 'reported') {
      assert.ok(review.postId)
      reviewer.state = 'working'
      snapshot.tasks.find((task) => task.id === review.taskId)!.state = 'running'
    }
    if (state === 'other-head') review.head = 'ef'.repeat(20)
    if (state === 'other-attempt') review.attemptId = 'previous'
    if (state === 'missing') {
      snapshot.deliveryCatalog!.records = []
      snapshot.roster = []
    }
    const live = state === 'working'
    const entries = buildDeliveryEntries(snapshot, buildProgressLedger(snapshot), 'all').all
    const judgment = resolveSliceReviewJudgment(slice, snapshot)
    assert.equal(judgment.kind, live ? 'in-progress' : 'awaiting-review-evidence', state)
    if (state === 'reported') assert.match(judgment.label, /已收到/)
    assert.equal(pickPrimarySituation(snapshot).kind, live ? 'active' : 'waiting', state)
    assert.equal(hasSliceLiveRunEvidence(snapshot, slice), live, state)
    assert.equal(resolveSliceStagePalette(slice, snapshot), live ? 'active' : 'neutral', state)
    assert.equal(buildDispatchGroups(snapshot).some((group) => group.badge.palette === 'active'), live, state)
    assert.equal(deriveIdleWorktreesFold(snapshot, []).idleWorktrees.length, live ? 0 : 1, state)
    assert.equal(deriveOtherActiveTasks(snapshot, null, entries).length, live ? 1 : 0, state)
    assert.equal(sliceReviewHistory(snapshot, slice).some((item) => item.desc.tone === 'active'), live, state)
    withStubDocument(() => {
      const ctx = makeStubCtx(snapshot)
      renderMembers(ctx)
      const row = redlineNodes(ctx.contentEl).find((item) => item.dataset.memberKey === reviewer.key)
      if (state !== 'missing') {
        assert.ok(row)
        assert.equal(row.textContent.includes('工作中'), live, state)
      }
    })
  }
})
