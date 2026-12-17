import { element } from '../frame.ts'
import { displayHandle, normalizedRoster } from '../graph-state.ts'
import type { BoardPost, RosterMember, Slice, Snapshot, SwarmTask } from '../protocol.ts'
import { appendFormattedText } from '../safe-text.ts'
import type { SwarmViewContext } from './context.ts'
import {
  appendSourceTokens,
  BOARD_KINDS,
  classifyPostKind,
  describeBoardReviewPost,
  disambiguateMemberLabels,
  formatClock,
  formatHandleLabel,
  formatRoleEngineChip,
  formatSliceStageSummary,
  iconSvg,
  isReadOnlyMainSlice,
  isSliceCircuitOpen,
  newestBoard,
  paletteToSemanticTone,
  pickKeyHandoffs,
  pickPrimarySituation,
  postDetailControl,
  postMatchesMemberFilter,
  postReference,
  reconcileKeyedChildren,
  resolveEffectiveTaskState,
  resolveOutcomePalette,
  resolvePostActionPill,
  resolveReviewDescPalette,
  resolveRoleChipVariant,
  resolveSituationTargetSlice,
  resolveSliceStagePalette,
  resolveTaskBadgePalette,
  ROLE_CHIP_LABELS,
  statusGlyphForTone,
  visibleSlices
} from './format.ts'
import type { BadgePalette, BoardMemberFilter, RoleChipVariant, SemanticTone } from './format.ts'
import { attachSlidingGlassLens, enhanceGlassSearchField } from './glass.ts'
import type { SearchFieldHandle, SlidingLensHandle } from './glass.ts'

export type BoardThreadDepth = 0 | 1 | 2

export type BoardThreadNode = {
  post: BoardPost
  depth: BoardThreadDepth
}

export type BoardThread = {
  key: string
  sliceKey: string | null
  sliceLabel: string | null
  slice: Slice | null
  taskId: string | null
  taskTitle: string | null
  hasSyntheticTrunk: boolean
  latestAt: number
  latestSequence: number
  nodes: BoardThreadNode[]
}

type CachedPost = {
  el: HTMLElement
  sig: string
}

type CachedThread = {
  el: HTMLElement
  structureSig: string
}

export type BoardMount = {
  root: HTMLElement
  situationHost: HTMLElement
  keyBtn: HTMLButtonElement
  allBtn: HTMLButtonElement
  modeLens: SlidingLensHandle
  searchInput: HTMLInputElement
  searchField: SearchFieldHandle
  filterBtn: HTMLButtonElement
  filterHost: HTMLElement
  newPostsBanner: HTMLButtonElement
  feedHost: HTMLElement
  postCache: Map<string, CachedPost>
  threadCache: Map<string, CachedThread>
  knownPostIds: Set<string>
  pendingNewIds: Set<string>
  renderedOrderIds: string[]
  scopeSig: string | null
  situationSig: string
  filterSig: string
  cleanup: () => void
}

function isMainHandle(raw: string): boolean {
  const lower = raw.trim().toLowerCase()
  return lower === '@main' || lower === '@coordinator'
}

function resolveChildSliceKey(
  post: BoardPost,
  sliceByKey: Map<string, Slice>,
  rosterByKey: Map<string, RosterMember>,
  taskById: Map<string, SwarmTask>
): string | null {
  if (post.sliceKey) {
    const slice = sliceByKey.get(post.sliceKey)
    if (!slice || !isReadOnlyMainSlice(slice)) return post.sliceKey
  }
  const isChildSlice = (key: string | null | undefined): key is string => {
    if (!key) return false
    const slice = sliceByKey.get(key)
    return !slice || !slice.main
  }
  if (post.member) {
    const sender = rosterByKey.get(post.member)
    if (sender && isChildSlice(sender.slice)) return sender.slice
  }
  if (post.recipient) {
    const target = rosterByKey.get(post.recipient)
    if (target && isChildSlice(target.slice)) return target.slice
  }
  if (post.taskId) {
    const task = taskById.get(post.taskId)
    if (task) {
      for (const memberKey of task.members) {
        const member = rosterByKey.get(memberKey)
        if (member && isChildSlice(member.slice)) return member.slice
      }
    }
  }
  return null
}

type ThreadBranch = {
  parent: BoardPost
  kind: 'question' | 'failed-review' | 'other'
  sourceThreadId: string | null
  askerMember: string | null
  askerHandle: string
  children: BoardPost[]
}

function isBroadcastHandle(raw: string): boolean {
  const lower = raw.trim().toLowerCase()
  return lower === '@all' || lower === '@project' || lower === '@broadcast'
}

function isCompatibleQuestionBranch(
  post: BoardPost,
  postThreadId: string | null,
  branch: ThreadBranch
): boolean {
  const targetHandle = post.to.trim().toLowerCase()
  if (isBroadcastHandle(targetHandle)) return false
  if (postThreadId !== null && branch.sourceThreadId !== null && postThreadId !== branch.sourceThreadId) {
    return false
  }
  if (post.recipient !== null && branch.askerMember !== null && post.recipient !== branch.askerMember) {
    return false
  }
  if ((post.recipient === null || branch.askerMember === null) && targetHandle && branch.askerHandle && targetHandle !== branch.askerHandle) {
    return false
  }
  return true
}

function matchReplyQuestionBranch(
  post: BoardPost,
  postThreadId: string | null,
  branches: readonly ThreadBranch[],
  openQuestions: readonly ThreadBranch[]
): ThreadBranch | null {
  if (!/^(reply)$/i.test(post.type)) return null
  const targetHandle = post.to.trim().toLowerCase()
  if (isBroadcastHandle(targetHandle)) return null

  const matchesRecipient = (branch: ThreadBranch): boolean =>
    Boolean(post.recipient && branch.askerMember && post.recipient === branch.askerMember)
  const matchesHandle = (branch: ThreadBranch): boolean =>
    Boolean(targetHandle) && targetHandle === branch.askerHandle
  const pickBest = (candidates: readonly ThreadBranch[]): ThreadBranch | null =>
    candidates.find(matchesRecipient) ?? candidates.find(matchesHandle) ?? candidates[0] ?? null

  if (postThreadId !== null) {
    const openInThread = openQuestions.filter(
      (b) => b.sourceThreadId === postThreadId && isCompatibleQuestionBranch(post, postThreadId, b)
    )
    if (openInThread.length > 0) return pickBest(openInThread)

    const repliedInThread = branches.filter(
      (b) => b.kind === 'question' && b.sourceThreadId === postThreadId && isCompatibleQuestionBranch(post, postThreadId, b)
    )
    if (repliedInThread.length > 0) return pickBest(repliedInThread)
  }

  const compatibleOpen = openQuestions.filter((b) => isCompatibleQuestionBranch(post, postThreadId, b))
  return compatibleOpen.find(matchesRecipient) ?? compatibleOpen.find(matchesHandle) ?? null
}

function resolveGroupInfo(
  post: BoardPost,
  sliceByKey: Map<string, Slice>,
  rosterByKey: Map<string, RosterMember>,
  taskById: Map<string, SwarmTask>
): { key: string; sliceKey: string | null } {
  const childSliceKey = resolveChildSliceKey(post, sliceByKey, rosterByKey, taskById)
  const key = childSliceKey
    ? `slice:${childSliceKey}`
    : post.taskId
      ? `task:${post.taskId}`
      : post.dispatchId
        ? `dispatch:${post.dispatchId}`
        : `singleton:${post.id}`
  return { key, sliceKey: childSliceKey }
}

export function buildBoardThreads(
  snapshot: Snapshot,
  posts: readonly BoardPost[],
  roster: readonly RosterMember[]
): BoardThread[] {
  if (!posts.length) return []
  const allSliceByKey = new Map(snapshot.slices.map((s) => [s.key, s]))
  const ownedSliceByKey = new Map(visibleSlices(snapshot).map((s) => [s.key, s]))
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]))
  const postSourceThreadId = new Map<string, string>()
  for (const thread of snapshot.threads) {
    for (const postId of thread.posts) {
      if (!postSourceThreadId.has(postId)) postSourceThreadId.set(postId, thread.id)
    }
  }

  const visibleIds = new Set(posts.map((p) => p.id))
  const fullPostsById = new Map<string, BoardPost>()
  for (const post of snapshot.board) fullPostsById.set(post.id, post)
  for (const post of posts) fullPostsById.set(post.id, post)

  const groups = new Map<string, { sliceKey: string | null; fullPosts: BoardPost[]; visiblePosts: BoardPost[] }>()
  for (const post of fullPostsById.values()) {
    const { key, sliceKey } = resolveGroupInfo(post, allSliceByKey, rosterByKey, taskById)
    let group = groups.get(key)
    if (!group) {
      group = { sliceKey, fullPosts: [], visiblePosts: [] }
      groups.set(key, group)
    }
    group.fullPosts.push(post)
    if (visibleIds.has(post.id)) group.visiblePosts.push(post)
  }

  const threads: BoardThread[] = []
  for (const [key, group] of groups) {
    if (!group.visiblePosts.length) continue
    const fullSorted = [...group.fullPosts].sort(
      (a, b) =>
        a.at - b.at ||
        (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id)
    )
    const latestAt = group.visiblePosts.reduce((max, post) => Math.max(max, post.at), -Infinity)
    const latestSequence = group.visiblePosts.reduce((max, post) => Math.max(max, post.sequence ?? -1), -1)
    const sliceLabel = group.sliceKey ? allSliceByKey.get(group.sliceKey)?.label ?? null : null
    const slice = group.sliceKey ? ownedSliceByKey.get(group.sliceKey) ?? null : null
    const taskId = group.visiblePosts.find((p) => p.taskId)?.taskId ?? fullSorted.find((p) => p.taskId)?.taskId ?? null
    const taskTitle = taskId ? taskById.get(taskId)?.title ?? null : null

    const nodes: BoardThreadNode[] = []
    if (key.startsWith('singleton:')) {
      nodes.push({ post: group.visiblePosts[0]!, depth: 0 })
      threads.push({
        key,
        sliceKey: group.sliceKey,
        sliceLabel,
        slice,
        taskId,
        taskTitle,
        hasSyntheticTrunk: false,
        latestAt,
        latestSequence,
        nodes
      })
      continue
    }

    const first = fullSorted[0]!
    const isRootInitiator = isMainHandle(first.from) &&
      first.kind === 'inbox' &&
      /^(dispatch|assignment|worker_start|handoff|message)/i.test(first.type)
    const canonicalRoot = isRootInitiator ? first : null
    const canonicalBody = isRootInitiator ? fullSorted.slice(1) : fullSorted

    const branches: ThreadBranch[] = []
    const openQuestions: ThreadBranch[] = []
    let activeFailedReview: ThreadBranch | null = null

    const pushBranch = (post: BoardPost, kind: ThreadBranch['kind']): ThreadBranch => {
      const branch: ThreadBranch = {
        parent: post,
        kind,
        sourceThreadId: postSourceThreadId.get(post.id) ?? null,
        askerMember: post.member,
        askerHandle: post.from.trim().toLowerCase(),
        children: []
      }
      branches.push(branch)
      return branch
    }

    for (const post of canonicalBody) {
      if (post.kind === 'review') {
        const desc = describeBoardReviewPost(snapshot, post)
        const failedOrVoid = Boolean(
          desc?.countsForBreaker ||
          desc?.isVoid ||
          post.outcome?.trim().toUpperCase() === 'FAIL'
        )
        const branch = pushBranch(post, failedOrVoid ? 'failed-review' : 'other')
        activeFailedReview = failedOrVoid ? branch : null
      } else if (post.kind === 'unlock') {
        if (activeFailedReview) activeFailedReview.children.push(post)
        else pushBranch(post, 'other')
      } else if (/^(question|ask|escalation)$/i.test(post.type)) {
        const branch = pushBranch(post, 'question')
        openQuestions.push(branch)
      } else if (isMainHandle(post.from)) {
        const matchedQuestion = matchReplyQuestionBranch(
          post,
          postSourceThreadId.get(post.id) ?? null,
          branches,
          openQuestions
        )
        if (matchedQuestion) {
          matchedQuestion.children.push(post)
          const idx = openQuestions.indexOf(matchedQuestion)
          if (idx >= 0) openQuestions.splice(idx, 1)
        } else if (activeFailedReview) {
          activeFailedReview.children.push(post)
        } else {
          pushBranch(post, 'other')
        }
      } else if (activeFailedReview) {
        activeFailedReview.children.push(post)
      } else {
        pushBranch(post, 'other')
        const fromLower = post.from.trim().toLowerCase()
        for (let idx = openQuestions.length - 1; idx >= 0; idx -= 1) {
          const q = openQuestions[idx]!
          const sameWorker = post.member
            ? q.askerMember === post.member
            : !q.askerMember && q.askerHandle === fromLower
          if (sameWorker) openQuestions.splice(idx, 1)
        }
      }
    }

    const hasVisibleRoot = Boolean(canonicalRoot && visibleIds.has(canonicalRoot.id))
    const hasSyntheticTrunk = !hasVisibleRoot
    if (hasVisibleRoot && canonicalRoot) {
      nodes.push({ post: canonicalRoot, depth: 0 })
    }

    for (const branch of branches) {
      const parentVisible = visibleIds.has(branch.parent.id)
      const visibleChildren = branch.children.filter((child) => visibleIds.has(child.id))
      if (parentVisible) {
        nodes.push({ post: branch.parent, depth: 1 })
        for (const child of visibleChildren) {
          nodes.push({ post: child, depth: 2 })
        }
      } else {
        for (const child of visibleChildren) {
          nodes.push({ post: child, depth: 1 })
        }
      }
    }

    threads.push({
      key,
      sliceKey: group.sliceKey,
      sliceLabel,
      slice,
      taskId,
      taskTitle,
      hasSyntheticTrunk,
      latestAt,
      latestSequence,
      nodes
    })
  }

  threads.sort(
    (a, b) =>
      b.latestAt - a.latestAt ||
      b.latestSequence - a.latestSequence ||
      a.key.localeCompare(b.key)
  )
  return threads
}

function getScrollContainer(mount: BoardMount): HTMLElement | null {
  const inner = typeof mount.root.closest === 'function' ? mount.root.closest<HTMLElement>('.canvas-inner') : null
  if (inner && inner.scrollHeight > inner.clientHeight + 1) return inner
  if (mount.feedHost.scrollHeight > mount.feedHost.clientHeight + 1) return mount.feedHost
  return null
}

function getBoardScrollTop(mount: BoardMount): number {
  const inner = typeof mount.root.closest === 'function' ? mount.root.closest<HTMLElement>('.canvas-inner') : null
  const innerTop = inner ? inner.scrollTop || 0 : 0
  const docTop = typeof document !== 'undefined' && document.documentElement ? document.documentElement.scrollTop : 0
  const winTop = typeof window !== 'undefined' ? window.scrollY || 0 : 0
  return Math.max(innerTop, winTop, docTop, mount.feedHost.scrollTop || 0)
}

function scrollBoardToTop(mount: BoardMount) {
  const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const behavior: ScrollBehavior = reduced ? 'auto' : 'smooth'
  const container = getScrollContainer(mount)
  if (container) {
    if (typeof container.scrollTo === 'function') container.scrollTo({ top: 0, behavior })
    else container.scrollTop = 0
    return
  }
  if (mount.feedHost.scrollTop > 0) {
    if (typeof mount.feedHost.scrollTo === 'function') mount.feedHost.scrollTo({ top: 0, behavior })
    else mount.feedHost.scrollTop = 0
  }
  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, behavior })
  }
  if (typeof document !== 'undefined' && document.documentElement && reduced) {
    document.documentElement.scrollTop = 0
  }
}

function boardScopeSignature(ctx: SwarmViewContext, effectiveMode: 'key' | 'all'): string {
  return JSON.stringify([
    ctx.snapshot.project,
    ctx.snapshot.selectedRun,
    effectiveMode,
    ctx.boardTaskFilter?.id ?? null,
    ctx.boardMemberFilter?.key ?? null,
    ctx.boardKindFilter,
    ctx.boardQuery.trim().toLowerCase()
  ])
}

function hasActiveBoardFilters(ctx: SwarmViewContext): boolean {
  return Boolean(
    ctx.boardTaskFilter ||
    ctx.boardMemberFilter ||
    ctx.boardKindFilter !== 'all' ||
    ctx.boardQuery.trim()
  )
}

function updateSituationCard(ctx: SwarmViewContext, mount: BoardMount) {
  const situation = pickPrimarySituation(ctx.snapshot)
  const roster = normalizedRoster(ctx.snapshot)
  const taskFilter = ctx.boardTaskFilter
  const filteredTask = taskFilter ? ctx.snapshot.tasks.find((t) => t.id === taskFilter.id) ?? null : null
  const filteredTaskBadge = filteredTask ? resolveEffectiveTaskState(filteredTask, ctx.snapshot.tasks, roster) : null
  const filteredTaskPalette = filteredTaskBadge ? resolveTaskBadgePalette(filteredTaskBadge) : null
  const primaryIsBlocking = situation.kind === 'circuit' || situation.kind === 'review-fail' ||
    situation.kind === 'verify-fail' || situation.kind === 'blocked'
  const showTaskBanner = Boolean(taskFilter && filteredTask && filteredTaskBadge?.kind !== 'blocked')

  const nextSig = JSON.stringify({
    showTaskBanner,
    taskId: filteredTask?.id ?? null,
    taskState: filteredTask?.state ?? null,
    taskTitle: filteredTask?.title ?? null,
    taskSummary: filteredTask?.summary ?? null,
    taskCompletedAt: filteredTask?.completedAt ?? null,
    taskBadgeLabel: filteredTaskBadge?.label ?? null,
    taskBadgeTone: filteredTaskBadge?.tone ?? null,
    taskBadgePalette: filteredTaskPalette,
    primaryIsBlocking,
    canOpenCanvas: ctx.canOpenCanvas,
    kind: situation.kind,
    tone: situation.tone,
    title: situation.title,
    body: situation.body,
    sourceLine: situation.sourceLine,
    sliceKey: situation.slice?.key ?? null,
    nextPending: situation.nextPendingSliceKey,
    otherCount: situation.otherCount,
    extCount: situation.externalAlertCount
  })
  if (mount.situationSig === nextSig && mount.situationHost.childNodes.length > 0) return
  mount.situationSig = nextSig

  if (showTaskBanner && filteredTask && filteredTaskBadge && filteredTaskPalette) {
    const badge = filteredTaskBadge
    const card = element('section', undefined, `canvas-situation-card is-${badge.tone}`)
    card.dataset.situationKind = 'task-filter'
    card.dataset.tone = badge.tone

    const main = element('div', undefined, 'canvas-situation-main')
    const headRow = element('div', undefined, 'canvas-situation-head')
    const badgeEl = element('span', badge.label, `sb-badge is-${filteredTaskPalette}`)
    badgeEl.dataset.tone = badge.tone
    badgeEl.dataset.palette = filteredTaskPalette
    headRow.append(
      element('h2', `筛选派工 · ${filteredTask.title}`, 'canvas-situation-title'),
      badgeEl
    )
    main.append(headRow)
    main.append(element('p', filteredTask.summary || '正在查看该派工相关的交接与回报记录。', 'canvas-situation-body'))

    const actions = element('div', undefined, 'canvas-situation-actions')
    if (ctx.canOpenCanvas) {
      const rosterByKey = new Map(roster.map((m) => [m.key, m]))
      const owner = filteredTask.members.map((id) => rosterByKey.get(id)).find((item) =>
        item && ctx.snapshot.slices.some((slice) => slice.key === item.slice))
      const openFullBtn = element('button', '在全宽画布中查看', 'toolbar-btn')
      openFullBtn.type = 'button'
      openFullBtn.dataset.action = 'task-open-canvas'
      openFullBtn.addEventListener('click', () => void ctx.openCanvas({
        taskId: filteredTask.id,
        sliceKey: owner?.slice ?? null,
        tab: 'board',
        detail: false
      }))
      actions.append(openFullBtn)
    }
    const backBtn = element('button', primaryIsBlocking ? '回到当前阻塞' : '清除派工筛选', primaryIsBlocking ? 'primary-btn' : 'toolbar-btn')
    backBtn.type = 'button'
    backBtn.dataset.action = 'clear-task-filter'
    backBtn.addEventListener('click', () => {
      ctx.boardTaskFilter = null
      updateBoardMount(ctx, mount)
      ctx.renderInspector()
    })
    actions.append(backBtn)
    card.append(main, actions)
    mount.situationHost.replaceChildren(card)
    return
  }

  const card = element('section', undefined, `canvas-situation-card is-${situation.tone}`)
  card.dataset.situationKind = situation.kind
  card.dataset.tone = situation.tone

  const main = element('div', undefined, 'canvas-situation-main')
  main.append(element('h2', situation.title, 'canvas-situation-title'))
  main.append(element('p', situation.body, 'canvas-situation-body'))

  const metaRow = element('div', undefined, 'canvas-situation-meta')
  if (situation.sourceLine) {
    const source = element('span', undefined, 'situation-source')
    appendSourceTokens(source, situation.sourceLine)
    metaRow.append(source)
  }
  if (situation.otherCount > 0) {
    const moreBtn = element('button', `另有 ${situation.otherCount} 项待处理 →`, 'sb-inline-link')
    moreBtn.type = 'button'
    moreBtn.addEventListener('click', () => {
      if (situation.nextPendingSliceKey) ctx.inspectSliceEvidence(situation.nextPendingSliceKey, moreBtn)
      else ctx.dispatch({ type: 'switchTab', tab: 'members' })
    })
    metaRow.append(moreBtn)
  }
  if (situation.externalAlertCount > 0) {
    const extBtn = element('button', `其他工作树 ${situation.externalAlertCount} 项提醒`, 'sb-inline-link')
    extBtn.type = 'button'
    extBtn.addEventListener('click', () => {
      ctx.externalAlertsExpanded = true
      ctx.dispatch({ type: 'switchTab', tab: 'members' })
    })
    metaRow.append(extBtn)
  }
  if (metaRow.childNodes.length > 0) main.append(metaRow)

  const targetSliceKey = resolveSituationTargetSlice(ctx.snapshot, situation)?.key ?? null

  const actions = element('div', undefined, 'canvas-situation-actions')
  const inspectBtn = element('button', '核对证据', 'primary-btn')
  inspectBtn.type = 'button'
  inspectBtn.dataset.action = 'card-inspect-evidence'
  inspectBtn.disabled = targetSliceKey === null
  inspectBtn.addEventListener('click', () => {
    if (!targetSliceKey) return
    ctx.inspectSliceEvidence(targetSliceKey, inspectBtn)
  })
  actions.append(inspectBtn)

  card.append(main, actions)
  mount.situationHost.replaceChildren(card)
}

function roleChipForPost(from: string, memberKey: string | null, roster: RosterMember[]): { text: string; variant: RoleChipVariant } | null {
  if (memberKey) {
    const match = roster.find((m) => m.key === memberKey)
    if (match) return { text: formatRoleEngineChip(match), variant: resolveRoleChipVariant(match.role, match) }
  }
  const lower = from.replace(/^@+/, '').toLowerCase()
  if (lower === 'main' || lower === 'coordinator') return { text: ROLE_CHIP_LABELS.main, variant: 'main' }
  if (lower.includes('review')) return { text: ROLE_CHIP_LABELS.reviewer, variant: 'reviewer' }
  if (lower.includes('watch')) return { text: ROLE_CHIP_LABELS['watch-pr'], variant: 'watch' }
  if (lower === 'implementer') return { text: ROLE_CHIP_LABELS.implementer, variant: 'implementer' }
  return null
}

function isCircuitReviewPost(
  snapshot: Snapshot,
  post: BoardPost,
  desc: ReturnType<typeof describeBoardReviewPost>
): boolean {
  if (!desc || post.kind !== 'review' || !desc.countsForBreaker) return false
  const slice = post.sliceKey ? visibleSlices(snapshot).find((s) => s.key === post.sliceKey) ?? null : null
  if (!slice || !isSliceCircuitOpen(slice)) return false
  if (slice.lastRound?.round !== null && slice.lastRound?.round !== undefined && post.round !== null && post.round !== slice.lastRound.round) {
    return false
  }
  if (slice.head && post.head && post.head !== slice.head) return false
  return true
}

function renderPostContent(
  ctx: SwarmViewContext,
  article: HTMLElement,
  post: BoardPost,
  depth: BoardThreadDepth,
  roster: RosterMember[],
  memberLabels: Map<string, string>,
  roleChipInfo: { text: string; variant: RoleChipVariant } | null,
  onToggleExpand: () => void
) {
  article.replaceChildren()
  const depthClass = depth === 0 ? 'is-tree-root' : depth === 1 ? 'is-tree-branch' : 'is-tree-leaf'
  article.className = `board-post ${depthClass}`
  article.dataset.postId = post.id
  article.dataset.depth = String(depth)

  const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
  const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)

  const reviewDesc = describeBoardReviewPost(ctx.snapshot, post)
  const isCircuit = isCircuitReviewPost(ctx.snapshot, post, reviewDesc)
  const out = reviewDesc ? null : resolveOutcomePalette(post.outcome, post)
  const actionPill = !reviewDesc && !out ? resolvePostActionPill(post) : null
  const pillPalette: BadgePalette = reviewDesc
    ? resolveReviewDescPalette(reviewDesc, isCircuit)
    : out
      ? out.palette
      : actionPill?.palette ?? 'neutral'
  const postTone: SemanticTone = reviewDesc
    ? reviewDesc.tone
    : out
      ? out.tone
      : actionPill
        ? paletteToSemanticTone(actionPill.palette)
        : 'neutral'

  const glyphEl = element('span', statusGlyphForTone(postTone), `post-status-glyph status-glyph is-${pillPalette}`)
  glyphEl.setAttribute('aria-hidden', 'true')
  article.append(glyphEl)

  const right = element('div', undefined, 'post-content')
  const head = element('div', undefined, 'post-head')
  const route = element('div', undefined, 'post-route')
  route.append(element('strong', fromLabel), element('span', ' → ', 'muted'), element('span', toLabel, 'muted'))

  if (roleChipInfo) {
    const chipEl = element('span', roleChipInfo.text, `role-chip role-${roleChipInfo.variant}`)
    chipEl.dataset.roleVariant = roleChipInfo.variant
    route.append(chipEl)
  }

  if (reviewDesc) {
    const pill = element('span', reviewDesc.label, `outcome-pill is-${pillPalette}`)
    pill.dataset.tone = reviewDesc.tone
    pill.dataset.palette = pillPalette
    route.append(pill)
  } else if (out) {
    const pill = element('span', out.label, `outcome-pill is-${out.palette}`)
    pill.dataset.tone = out.tone
    pill.dataset.palette = out.palette
    route.append(pill)
  } else if (actionPill) {
    const pill = element('span', actionPill.label, `outcome-pill is-${actionPill.palette}`)
    pill.dataset.tone = postTone
    pill.dataset.palette = actionPill.palette
    route.append(pill)
  }

  const timeWrap = element('span', undefined, 'post-time muted')
  const ref = postReference(post)
  if (ref) {
    if (ref.startsWith('#')) timeWrap.append(element('span', ref, 'mono'))
    else timeWrap.append(document.createTextNode(ref))
    timeWrap.append(document.createTextNode(' · '))
  }
  timeWrap.append(element('span', formatClock(post.at), 'mono'))
  head.append(route, timeWrap)
  right.append(head)

  if (reviewDesc) {
    right.append(element('p', reviewDesc.detail, 'post-line'))
    if (post.body && !reviewDesc.detail.includes(post.body)) {
      const bodyWrap = element('div', undefined, 'post-body-wrap')
      appendFormattedText(bodyWrap, post.body)
      right.append(bodyWrap)
    }
  } else {
    const fullText = post.body || post.subject
    const isLong = !post.truncated && (fullText.length > 260 || fullText.split('\n').length > 5)
    const expanded = ctx.expandedPosts.has(post.id)
    const bodyWrap = element('div', undefined, `post-body-wrap${isLong && !expanded ? ' is-clamped' : ''}`)
    if (post.subject && post.body && post.subject !== post.type && !post.body.startsWith(post.subject)) {
      bodyWrap.append(element('p', post.subject, 'post-subject'))
    }
    appendFormattedText(bodyWrap, fullText)
    right.append(bodyWrap)

    if (isLong) {
      const toggle = element('button', expanded ? '收起' : '展开', 'link-btn')
      toggle.type = 'button'
      toggle.addEventListener('click', () => {
        if (ctx.expandedPosts.has(post.id)) ctx.expandedPosts.delete(post.id)
        else ctx.expandedPosts.add(post.id)
        onToggleExpand()
      })
      right.append(toggle)
    }
  }

  if (post.truncated) {
    right.append(postDetailControl(post, ctx.openPostDetail))
  }

  article.append(right)
}

function postRenderSignature(
  snapshot: SwarmViewContext['snapshot'],
  post: BoardPost,
  depth: BoardThreadDepth,
  fromLabel: string,
  toLabel: string,
  roleChipInfo: { text: string; variant: RoleChipVariant } | null,
  expanded: boolean
): string {
  const reviewDesc = describeBoardReviewPost(snapshot, post)
  const isCircuit = isCircuitReviewPost(snapshot, post, reviewDesc)
  const pillPalette = reviewDesc
    ? resolveReviewDescPalette(reviewDesc, isCircuit)
    : resolveOutcomePalette(post.outcome, post)?.palette ?? resolvePostActionPill(post)?.palette ?? 'neutral'
  return JSON.stringify([
    post.id,
    depth,
    post.at,
    post.kind,
    post.type,
    post.sequence,
    post.round,
    post.subject,
    post.body,
    post.outcome,
    post.reasonCode,
    post.head,
    post.truncated,
    post.tamperKind,
    post.unlock,
    reviewDesc ? [reviewDesc.code, reviewDesc.label, reviewDesc.tone, reviewDesc.detail] : null,
    pillPalette,
    fromLabel,
    toLabel,
    roleChipInfo ? [roleChipInfo.text, roleChipInfo.variant] : null,
    expanded
  ])
}

function renderSyntheticTrunk(thread: BoardThread): HTMLElement {
  const trunk = element('div', undefined, 'board-thread-trunk')
  trunk.dataset.depth = '0'
  const label = thread.slice?.label ?? thread.sliceLabel ?? thread.taskTitle ?? '交接线程'
  const stagePalette = thread.slice ? resolveSliceStagePalette(thread.slice) : 'neutral'
  const stageTone = paletteToSemanticTone(stagePalette)
  const head = element('div', undefined, 'board-trunk-head')
  const glyph = element('span', statusGlyphForTone(stageTone), `status-glyph is-${stagePalette}`)
  glyph.setAttribute('aria-hidden', 'true')
  head.append(glyph, element('strong', label, 'board-trunk-title'))
  if (thread.slice) {
    const stageLabel = isSliceCircuitOpen(thread.slice) ? '已熔断' : formatSliceStageSummary(thread.slice)
    const badge = element('span', stageLabel, `sb-badge is-${stagePalette}`)
    badge.dataset.palette = stagePalette
    head.append(badge)
  }
  trunk.append(head)
  if (thread.taskTitle && thread.taskTitle !== label) {
    trunk.append(element('span', thread.taskTitle, 'board-trunk-task'))
  }
  trunk.append(element('span', `${thread.nodes.length} 条`, 'board-trunk-count'))
  return trunk
}

function threadStructureSignature(thread: BoardThread): string {
  const label = thread.slice?.label ?? thread.sliceLabel ?? thread.taskTitle ?? '交接线程'
  const trunkSig = thread.hasSyntheticTrunk
    ? [
        label,
        thread.slice ? (isSliceCircuitOpen(thread.slice) ? '已熔断' : formatSliceStageSummary(thread.slice)) : null,
        thread.slice ? resolveSliceStagePalette(thread.slice) : null,
        thread.taskTitle && thread.taskTitle !== label ? thread.taskTitle : null,
        thread.nodes.length
      ]
    : null
  return JSON.stringify([
    thread.key,
    trunkSig,
    thread.nodes.map((node) => [node.post.id, node.depth])
  ])
}

export function createBoardMount(ctx: SwarmViewContext): BoardMount {
  const root = element('div', undefined, 'board-view')
  const situationHost = element('div', undefined, 'board-situation-host')

  const toolbar = element('div', undefined, 'board-toolbar')
  const modeGroup = element('div', undefined, 'segmented board-mode-seg')
  modeGroup.setAttribute('role', 'group')
  modeGroup.setAttribute('aria-label', '交接显示模式')

  const keyBtn = element('button', '关键交接', 'seg-btn')
  keyBtn.type = 'button'
  keyBtn.dataset.mode = 'key'

  const allBtn = element('button', '全部', 'seg-btn')
  allBtn.type = 'button'
  allBtn.dataset.mode = 'all'

  modeGroup.append(keyBtn, allBtn)
  const modeLens = attachSlidingGlassLens(modeGroup, '.seg-btn')

  const searchWrap = element('div', undefined, 'search-field')
  searchWrap.append(iconSvg('M11 11 L14 14 M7 11.5 A4.5 4.5 0 1 1 7 2.5 A4.5 4.5 0 0 1 7 11.5', 14))
  const searchInput = element('input', undefined, 'search-input')
  searchInput.type = 'search'
  searchInput.placeholder = '搜索交接记录、成员或路径'
  searchInput.setAttribute('aria-label', '搜索交接记录')
  searchInput.value = ctx.boardQuery
  searchWrap.append(searchInput)
  const searchField = enhanceGlassSearchField(searchWrap, searchInput, () => {
    ctx.boardQuery = ''
    updateBoardMount(ctx, mount)
  })

  const filterBtn = element('button', undefined, 'icon-btn')
  filterBtn.type = 'button'
  filterBtn.setAttribute('aria-label', '筛选交接记录')
  filterBtn.append(iconSvg('M2.5 4.5 H13.5 M4.5 8 H11.5 M6.5 11.5 H9.5', 15))

  toolbar.append(modeGroup, searchWrap, filterBtn)

  const filterHost = element('div', undefined, 'filter-host')

  const newPostsAnchor = element('div', undefined, 'new-posts-anchor')
  const newPostsBanner = element('button', '', 'new-posts-banner')
  newPostsBanner.type = 'button'
  newPostsBanner.hidden = true
  newPostsAnchor.append(newPostsBanner)

  const feedHost = element('div', undefined, 'board-feed')

  root.append(situationHost, toolbar, filterHost, newPostsAnchor, feedHost)

  let cleanedUp = false
  const innerEl = typeof document !== 'undefined' && typeof document.querySelector === 'function'
    ? document.querySelector<HTMLElement>('.canvas-inner')
    : null

  const onScroll = () => {
    if (!mount.root.isConnected) {
      cleanup()
      return
    }
    if (mount.pendingNewIds.size > 0 && getBoardScrollTop(mount) <= 40) {
      updateBoardMount(ctx, mount, 'flush')
    }
  }

  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    modeLens.disconnect()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('scroll', onScroll)
    }
    innerEl?.removeEventListener('scroll', onScroll)
  }

  const mount: BoardMount = {
    root,
    situationHost,
    keyBtn,
    allBtn,
    modeLens,
    searchInput,
    searchField,
    filterBtn,
    filterHost,
    newPostsBanner,
    feedHost,
    postCache: new Map(),
    threadCache: new Map(),
    knownPostIds: new Set(),
    pendingNewIds: new Set(),
    renderedOrderIds: [],
    scopeSig: null,
    situationSig: '',
    filterSig: '',
    cleanup
  }

  keyBtn.addEventListener('click', () => {
    ctx.boardHandoffMode = 'key'
    ctx.boardTaskFilter = null
    ctx.boardMemberFilter = null
    ctx.boardKindFilter = 'all'
    ctx.boardQuery = ''
    updateBoardMount(ctx, mount)
    ctx.renderInspector()
  })

  allBtn.addEventListener('click', () => {
    ctx.boardHandoffMode = 'all'
    updateBoardMount(ctx, mount)
  })

  searchInput.addEventListener('input', () => {
    ctx.boardQuery = searchInput.value
    updateBoardMount(ctx, mount)
  })

  filterBtn.addEventListener('click', () => {
    ctx.boardFiltersOpen = !ctx.boardFiltersOpen
    updateBoardMount(ctx, mount)
  })

  newPostsBanner.addEventListener('click', () => {
    updateBoardMount(ctx, mount, 'flush')
    scrollBoardToTop(mount)
  })

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('scroll', onScroll, { passive: true })
  }
  innerEl?.addEventListener('scroll', onScroll, { passive: true })

  return mount
}

function updateFilterHost(
  ctx: SwarmViewContext,
  mount: BoardMount,
  roster: RosterMember[],
  memberLabels: Map<string, string>,
  allPosts: BoardPost[]
) {
  const hasFilter = hasActiveBoardFilters(ctx)
  mount.filterBtn.className = `icon-btn${ctx.boardFiltersOpen || hasFilter ? ' is-active' : ''}`
  mount.filterBtn.setAttribute('aria-expanded', String(ctx.boardFiltersOpen))

  const memberOptions: BoardMemberFilter[] = []
  const seenKeys = new Set<string>()
  for (const member of roster) {
    const label = memberLabels.get(member.key) ?? displayHandle(member)
    const candidate: BoardMemberFilter = { key: member.key, label, isMain: member.role === 'main' }
    if (!seenKeys.has(member.key) && allPosts.some((p) => postMatchesMemberFilter(p, candidate))) {
      seenKeys.add(member.key)
      memberOptions.push(candidate)
    }
  }
  if (ctx.boardMemberFilter && !seenKeys.has(ctx.boardMemberFilter.key)) {
    memberOptions.push(ctx.boardMemberFilter)
  }

  const nextFilterSig = JSON.stringify({
    open: ctx.boardFiltersOpen,
    task: ctx.boardTaskFilter,
    member: ctx.boardMemberFilter,
    kind: ctx.boardKindFilter,
    query: ctx.boardQuery.trim(),
    options: memberOptions.map((o) => [o.key, o.label])
  })
  if (mount.filterSig === nextFilterSig) return
  mount.filterSig = nextFilterSig

  mount.filterHost.replaceChildren()
  if (!ctx.boardFiltersOpen && !hasFilter) return

  const panel = element('div', undefined, 'filter-panel')

  if (hasFilter) {
    const activeRow = element('div', undefined, 'filter-chips filter-active-row')
    if (ctx.boardTaskFilter) {
      const chip = element('button', `派工：${ctx.boardTaskFilter.label} ×`, 'filter-chip is-selected')
      chip.type = 'button'
      chip.setAttribute('aria-label', `清除派工筛选 ${ctx.boardTaskFilter.label}`)
      chip.addEventListener('click', () => {
        ctx.boardTaskFilter = null
        updateBoardMount(ctx, mount)
        ctx.renderInspector()
      })
      activeRow.append(chip)
    }
    if (ctx.boardMemberFilter) {
      const chip = element('button', `成员：${ctx.boardMemberFilter.label} ×`, 'filter-chip is-selected')
      chip.type = 'button'
      chip.setAttribute('aria-label', `清除成员筛选 ${ctx.boardMemberFilter.label}`)
      chip.addEventListener('click', () => {
        ctx.boardMemberFilter = null
        updateBoardMount(ctx, mount)
      })
      activeRow.append(chip)
    }
    if (ctx.boardKindFilter !== 'all') {
      const kindLabel = BOARD_KINDS.find((k) => k.id === ctx.boardKindFilter)?.label ?? ctx.boardKindFilter
      const chip = element('button', `类型：${kindLabel} ×`, 'filter-chip is-selected')
      chip.type = 'button'
      chip.addEventListener('click', () => {
        ctx.boardKindFilter = 'all'
        updateBoardMount(ctx, mount)
      })
      activeRow.append(chip)
    }
    const clearAllBtn = element('button', '清除全部筛选', 'link-btn filter-clear-all')
    clearAllBtn.type = 'button'
    clearAllBtn.addEventListener('click', () => {
      ctx.boardTaskFilter = null
      ctx.boardMemberFilter = null
      ctx.boardKindFilter = 'all'
      ctx.boardQuery = ''
      mount.searchInput.value = ''
      updateBoardMount(ctx, mount)
      ctx.renderInspector()
    })
    activeRow.append(clearAllBtn)
    panel.append(activeRow)
  }

  if (ctx.boardFiltersOpen) {
    const kindGroup = element('div', undefined, 'filter-chips')
    for (const item of BOARD_KINDS) {
      const chip = element('button', item.label, `filter-chip${ctx.boardKindFilter === item.id ? ' is-selected' : ''}`)
      chip.type = 'button'
      chip.setAttribute('aria-pressed', String(ctx.boardKindFilter === item.id))
      chip.addEventListener('click', () => {
        ctx.boardKindFilter = item.id
        if (item.id !== 'all') ctx.boardHandoffMode = 'all'
        updateBoardMount(ctx, mount)
      })
      kindGroup.append(chip)
    }
    panel.append(kindGroup)

    if (memberOptions.length) {
      const memberGroup = element('div', undefined, 'filter-chips')
      const allChip = element('button', '全部成员', `filter-chip${!ctx.boardMemberFilter ? ' is-selected' : ''}`)
      allChip.type = 'button'
      allChip.setAttribute('aria-pressed', String(!ctx.boardMemberFilter))
      allChip.addEventListener('click', () => {
        ctx.boardMemberFilter = null
        updateBoardMount(ctx, mount)
      })
      memberGroup.append(allChip)
      for (const opt of memberOptions) {
        const selected = ctx.boardMemberFilter?.key === opt.key
        const chip = element('button', opt.label, `filter-chip${selected ? ' is-selected' : ''}`)
        chip.type = 'button'
        chip.setAttribute('aria-pressed', String(selected))
        chip.addEventListener('click', () => {
          ctx.boardMemberFilter = selected ? null : opt
          if (!selected) ctx.boardHandoffMode = 'all'
          updateBoardMount(ctx, mount)
        })
        memberGroup.append(chip)
      }
      panel.append(memberGroup)
    }
  }

  mount.filterHost.append(panel)
}

export function updateBoardMount(ctx: SwarmViewContext, mount: BoardMount, mode: 'sync' | 'flush' = 'sync') {
  const roster = normalizedRoster(ctx.snapshot)
  const memberLabels = disambiguateMemberLabels(roster)
  const allPosts = newestBoard(ctx.snapshot)
  const activeFilters = hasActiveBoardFilters(ctx)

  updateSituationCard(ctx, mount)

  if (mount.searchInput.value !== ctx.boardQuery) mount.searchInput.value = ctx.boardQuery
  mount.searchField.sync()

  const effectiveMode = activeFilters ? 'all' : ctx.boardHandoffMode
  mount.keyBtn.className = `seg-btn${effectiveMode === 'key' ? ' is-active' : ''}`
  mount.keyBtn.setAttribute('aria-pressed', String(effectiveMode === 'key'))
  mount.allBtn.textContent = `全部 ${allPosts.length} 条`
  mount.allBtn.className = `seg-btn${effectiveMode === 'all' ? ' is-active' : ''}`
  mount.allBtn.setAttribute('aria-pressed', String(effectiveMode === 'all'))
  mount.modeLens.sync()

  updateFilterHost(ctx, mount, roster, memberLabels, allPosts)

  const basePosts = effectiveMode === 'key' ? pickKeyHandoffs(ctx.snapshot, 8) : allPosts
  const needle = ctx.boardQuery.trim().toLowerCase()
  const filtered = basePosts.filter((post) => {
    if (ctx.boardTaskFilter && post.taskId !== ctx.boardTaskFilter.id) return false
    if (ctx.boardKindFilter !== 'all' && classifyPostKind(post) !== ctx.boardKindFilter) return false
    if (ctx.boardMemberFilter && !postMatchesMemberFilter(post, ctx.boardMemberFilter)) return false
    if (needle) {
      const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
      const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)
      const hay = `${fromLabel} ${toLabel} ${post.subject} ${post.body} ${post.type} ${post.outcome ?? ''}`.toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })

  const allPostsById = new Map(allPosts.map((post) => [post.id, post]))
  const nextScopeSig = boardScopeSignature(ctx, effectiveMode)
  const scopeChanged = mount.scopeSig !== nextScopeSig
  const scrolledAway = getBoardScrollTop(mount) > 40

  if (scopeChanged || mode === 'flush' || !scrolledAway) {
    mount.pendingNewIds.clear()
    mount.knownPostIds.clear()
    for (const post of filtered) mount.knownPostIds.add(post.id)
    mount.renderedOrderIds = filtered.map((post) => post.id)
    mount.scopeSig = nextScopeSig
  } else {
    const newlyArrived = filtered.filter((post) => !mount.knownPostIds.has(post.id))
    for (const post of newlyArrived) {
      mount.pendingNewIds.add(post.id)
      mount.knownPostIds.add(post.id)
    }
    const filteredIds = new Set(filtered.map((p) => p.id))
    for (const id of [...mount.pendingNewIds]) {
      if (!filteredIds.has(id)) mount.pendingNewIds.delete(id)
    }
    if (mount.pendingNewIds.size === 0) {
      mount.renderedOrderIds = filtered.map((post) => post.id)
    } else {
      mount.renderedOrderIds = mount.renderedOrderIds.filter((id) => allPostsById.has(id))
    }
  }

  if (mount.pendingNewIds.size > 0) {
    mount.newPostsBanner.textContent = `${mount.pendingNewIds.size} 条新消息 · 回到顶部`
    mount.newPostsBanner.hidden = false
  } else {
    mount.newPostsBanner.hidden = true
  }

  const useFrozenOrder = !scopeChanged && mode !== 'flush' && scrolledAway &&
    mount.pendingNewIds.size > 0 && mount.renderedOrderIds.length > 0
  const visiblePosts = useFrozenOrder
    ? mount.renderedOrderIds.map((id) => allPostsById.get(id)).filter((post): post is BoardPost => Boolean(post))
    : filtered

  if (!visiblePosts.length) {
    mount.postCache.clear()
    mount.threadCache.clear()
    mount.feedHost.replaceChildren()
    if (!allPosts.length) {
      const guide = element('div', undefined, 'surface-card board-empty-guide')
      const slices = visibleSlices(ctx.snapshot)
      const activeMembers = roster.filter((m) => !m.retired).length
      guide.append(
        element('h3', '当前运行暂无交接记录', 'empty-guide-title'),
        element('p', `当前包含 ${slices.length} 棵工作树、${activeMembers} 位活跃成员。可先查看成员与工作树状态，或在右侧检查栏核对本地证据。`, 'empty-guide-body')
      )
      const jumpBtn = element('button', '查看成员与工作树 →', 'toolbar-btn')
      jumpBtn.type = 'button'
      jumpBtn.addEventListener('click', () => ctx.dispatch({ type: 'switchTab', tab: 'members' }))
      guide.append(jumpBtn)
      mount.feedHost.append(guide)
      return
    }
    const emptyBox = element('div', undefined, 'board-empty-inline')
    if (effectiveMode === 'key' && !activeFilters) {
      emptyBox.append(element('p', '暂无关键交接，可切换到全部记录查看。', 'empty-inline'))
      const showAll = element('button', `查看全部 ${allPosts.length} 条记录`, 'toolbar-btn')
      showAll.type = 'button'
      showAll.addEventListener('click', () => {
        ctx.boardHandoffMode = 'all'
        updateBoardMount(ctx, mount)
      })
      emptyBox.append(showAll)
    } else {
      emptyBox.append(element('p', '没有符合当前筛选条件的交接记录。', 'empty-inline'))
      const clearBtn = element('button', '清除筛选', 'toolbar-btn')
      clearBtn.type = 'button'
      clearBtn.addEventListener('click', () => {
        ctx.boardTaskFilter = null
        ctx.boardMemberFilter = null
        ctx.boardKindFilter = 'all'
        ctx.boardQuery = ''
        mount.searchInput.value = ''
        updateBoardMount(ctx, mount)
        ctx.renderInspector()
      })
      emptyBox.append(clearBtn)
    }
    mount.feedHost.append(emptyBox)
    return
  }

  const threads = buildBoardThreads(ctx.snapshot, visiblePosts, roster)
  const visibleIds = new Set<string>()
  const visibleThreadKeys = new Set<string>()
  const articleById = new Map<string, HTMLElement>()

  for (const thread of threads) {
    for (const { post, depth } of thread.nodes) {
      visibleIds.add(post.id)
      const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
      const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)
      const roleChipInfo = roleChipForPost(post.from, post.member, roster)
      const expanded = ctx.expandedPosts.has(post.id)
      const sig = postRenderSignature(ctx.snapshot, post, depth, fromLabel, toLabel, roleChipInfo, expanded)
      const cached = mount.postCache.get(post.id)
      if (cached && cached.sig === sig) {
        articleById.set(post.id, cached.el)
        continue
      }
      const article = cached?.el ?? element('article', undefined, 'board-post')
      renderPostContent(ctx, article, post, depth, roster, memberLabels, roleChipInfo, () => updateBoardMount(ctx, mount))
      mount.postCache.set(post.id, { el: article, sig })
      articleById.set(post.id, article)
    }
  }

  const desiredThreads: HTMLElement[] = []
  for (const thread of threads) {
    visibleThreadKeys.add(thread.key)
    const structureSig = threadStructureSignature(thread)
    const cachedThread = mount.threadCache.get(thread.key)
    if (cachedThread && cachedThread.structureSig === structureSig) {
      desiredThreads.push(cachedThread.el)
      continue
    }

    const section = cachedThread?.el ?? element('section', undefined, 'surface-card board-thread')
    section.className = `surface-card board-thread${thread.nodes.length === 1 && !thread.hasSyntheticTrunk ? ' is-singleton' : ''}`
    section.dataset.threadKey = thread.key
    section.replaceChildren()

    let childNodes: BoardThreadNode[]
    if (thread.hasSyntheticTrunk) {
      section.append(renderSyntheticTrunk(thread))
      childNodes = thread.nodes
    } else {
      const rootNode = thread.nodes[0]!
      section.append(articleById.get(rootNode.post.id)!)
      childNodes = thread.nodes.slice(1)
    }

    if (childNodes.length > 0) {
      const branchList = element('div', undefined, 'board-tree-branch-list')
      branchList.dataset.treeLevel = '1'
      let i = 0
      while (i < childNodes.length) {
        const branchItem = element('div', undefined, 'board-tree-item')
        const branchNode = childNodes[i]!
        branchItem.append(articleById.get(branchNode.post.id)!)
        i += 1
        const subNodes: BoardThreadNode[] = []
        while (i < childNodes.length && childNodes[i]!.depth === 2) {
          subNodes.push(childNodes[i]!)
          i += 1
        }
        if (subNodes.length > 0) {
          const subList = element('div', undefined, 'board-tree-sublist')
          subList.dataset.treeLevel = '2'
          for (const sub of subNodes) {
            const subItem = element('div', undefined, 'board-tree-subitem')
            subItem.append(articleById.get(sub.post.id)!)
            subList.append(subItem)
          }
          branchItem.append(subList)
        }
        branchList.append(branchItem)
      }
      section.append(branchList)
    }

    mount.threadCache.set(thread.key, { el: section, structureSig })
    desiredThreads.push(section)
  }

  for (const id of [...mount.postCache.keys()]) {
    if (!visibleIds.has(id)) mount.postCache.delete(id)
  }
  for (const key of [...mount.threadCache.keys()]) {
    if (!visibleThreadKeys.has(key)) mount.threadCache.delete(key)
  }
  reconcileKeyedChildren(mount.feedHost, desiredThreads)
}

export function renderBoard(ctx: SwarmViewContext) {
  if (ctx.boardMount && ctx.contentEl.contains(ctx.boardMount.root)) {
    updateBoardMount(ctx, ctx.boardMount)
    return
  }
  ctx.boardMount?.cleanup()
  ctx.contentEl.replaceChildren()
  ctx.boardMount = createBoardMount(ctx)
  ctx.contentEl.append(ctx.boardMount.root)
  updateBoardMount(ctx, ctx.boardMount)
}
