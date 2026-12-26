import { isExecuting } from '../graph-state.ts'
import { element } from '../frame.ts'
import { replaceViewChildren } from './focus.ts'
import { displayHandle, normalizedRoster } from '../graph-state.ts'
import type { BoardPost, RosterMember, Snapshot } from '../protocol.ts'
import { appendFormattedText } from '../safe-text.ts'
import type { SwarmViewContext } from './context.ts'
import {
  appendSourceTokens,
  BOARD_KINDS,
  buildBoardThreads,
  buildDispatchGroups,
  classifyPostKind,
  describeBoardReviewPost,
  disambiguateMemberLabels,
  formatClock,
  formatHandleLabel,
  formatRoleEngineChip,
  formatSliceStageSummary,
  iconSvg,
  isSliceCircuitOpen,
  newestBoard,
  paletteToSemanticTone,
  pickPrimarySituation,
  postDetailControl,
  postMatchesMemberFilter,
  postReference,
  reconcileKeyedChildren,
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveOutcomePalette,
  resolvePostActionPill,
  resolveReviewDescPalette,
  resolveRoleChipVariant,
  resolveSituationTargetSlice,
  resolveSliceStagePalette,
  resolveTaskBadgePalette,
  ROLE_CHIP_LABELS,
  StatusBadgeKind,
  statusGlyphForPalette,
  visibleSlices
} from './format.ts'
import type {
  BadgePalette,
  BoardMemberFilter,
  BoardThread,
  BoardThreadDepth,
  BoardThreadNode,
  PendingTarget,
  PostActionContext,
  PrimarySituation,
  RoleChipVariant,
  SemanticTone
} from './format.ts'
import { attachSlidingGlassLens, enhanceGlassSearchField } from './glass.ts'
import type { SearchFieldHandle, SlidingLensHandle } from './glass.ts'
import { buildKeyHandoffPlan } from './key-handoffs.ts'
import { locateDelivery } from './progress.ts'
import { deliveryIndex } from './task-detail.ts'

function deliveryLink(ctx: SwarmViewContext, post: BoardPost) {
  const id = post.deliveryId
  if (!id) return null
  const button = element('button', post.reviewId ? '定位该轮' : '定位交付', 'link-btn')
  button.type = 'button'
  button.addEventListener('click', () => {
    ctx.dispatch({ type: 'switchTab', tab: 'progress' }, true)
    locateDelivery(ctx, id, post.reviewId ?? null)
  })
  return button
}

export function situationActionLabel(target: PendingTarget): string {
  switch (target.kind) {
    case 'slice': return '核对证据'
    case 'post': return '查看交接'
    case 'task': return '查看派工'
    case 'member': return '查看成员'
  }
}

export function openSituationTarget(ctx: SwarmViewContext, target: PendingTarget, trigger: HTMLElement) {
  switch (target.kind) {
    case 'slice':
      ctx.inspectSliceEvidence(target.key, trigger)
      break
    case 'post': {
      const post = ctx.snapshot.board.find((item) => item.id === target.key)
      if (post) void ctx.openPostDetail(post, null, trigger)
      break
    }
    case 'member': {
      if (ctx.inspectorDrawerOpen) ctx.closeInspector(false)
      ctx.memberQuery = ''
      ctx.openWorktreesFold({ focusMemberKey: target.key })
      break
    }
    case 'task': {
      ctx.openInspectorDefault(trigger)
      const rows = document.querySelector('#inspector')?.querySelectorAll<HTMLElement>('.inspector-task-row')
      const row = Array.from(rows ?? [])
        .find((item) => item.dataset.taskId === target.key)
      row?.focus()
      break
    }
  }
}

export function situationActions(snapshot: Snapshot, situation: PrimarySituation) {
  const slice = resolveSituationTargetSlice(snapshot, situation)
  const sliceTarget = slice ? { kind: 'slice' as const, key: slice.key } : null
  const primary = situation.target ?? sliceTarget
  const alreadyOpensSlice = [primary, situation.otherPending[0]].some(
    (target) => target?.kind === 'slice' && target.key === slice?.key
  )
  return { slice, primary, evidence: alreadyOpensSlice ? null : sliceTarget }
}

export function renderNextPendingButton(ctx: SwarmViewContext, pending: readonly PendingTarget[]) {
  const target = pending[0]
  if (!target) return null
  const button = element('button', `另有 ${pending.length} 项待处理 →`, 'sb-inline-link')
  button.type = 'button'
  button.dataset.action = 'next-pending'
  button.addEventListener('click', () => openSituationTarget(ctx, target, button))
  return button
}

export { buildBoardThreads } from './format.ts'
export type { BoardThread, BoardThreadDepth, BoardThreadNode } from './format.ts'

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
  moreThreadsBtn: HTMLButtonElement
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
    ctx.boardTaskFilter ? ctx.boardTaskFilter.ids.join(',') : null,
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
  const filteredTask = taskFilter
    ? (ctx.snapshot.tasks.find((t) => t.id === taskFilter.ids.at(-1)) ??
      ctx.snapshot.tasks.find((t) => taskFilter.ids.includes(t.id)) ??
      null)
    : null
  const filteredTaskBadge = filteredTask ? resolveEffectiveTaskState(filteredTask, ctx.snapshot.tasks, roster, ctx.snapshot.slices) : null
  const dispatchGroups = filteredTask ? buildDispatchGroups(ctx.snapshot) : []
  const matchedGroup = filteredTask
    ? dispatchGroups.find((g) => g.latest.id === filteredTask.id) ?? null
    : null
  const matchedPrior = filteredTask && !matchedGroup
    ? dispatchGroups.flatMap((g) => g.priorAttempts).find((p) => p.task.id === filteredTask.id) ?? null
    : null
  const bannerBadge = matchedGroup
    ? {
        label: matchedGroup.executionBadge.label,
        tone: matchedGroup.executionBadge.tone,
        palette: matchedGroup.executionBadge.palette
      }
    : matchedPrior
      ? {
          label: matchedPrior.badge.label,
          tone: matchedPrior.badge.tone,
          palette: matchedPrior.palette
        }
      : filteredTaskBadge
        ? {
            label: resolveTaskBadgePalette(filteredTaskBadge) === 'submitted' ? `◎ ${filteredTaskBadge.label}` : filteredTaskBadge.label,
            tone: filteredTaskBadge.tone,
            palette: resolveTaskBadgePalette(filteredTaskBadge)
          }
        : null
  const primaryIsBlocking = situation.kind === 'circuit' || situation.kind === 'review-fail' ||
    situation.kind === 'verify-fail' || situation.kind === 'blocked'
  const showTaskBanner = Boolean(taskFilter && filteredTask && filteredTaskBadge?.kind !== 'blocked' && bannerBadge)
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const ownerSliceKey = filteredTask
    ? (filteredTask.members.map((id) => rosterByKey.get(id)).find((item) =>
        item && ctx.snapshot.slices.some((slice) => slice.key === item.slice))?.slice ?? null)
    : null
  const { primary, evidence } = situationActions(ctx.snapshot, situation)

  const nextSig = JSON.stringify({
    showTaskBanner,
    taskId: filteredTask?.id ?? null,
    taskState: filteredTask?.state ?? null,
    taskTitle: filteredTask?.title ?? null,
    taskSummary: filteredTask?.summary ?? null,
    taskCompletedAt: filteredTask?.completedAt ?? null,
    taskBadgeLabel: bannerBadge?.label ?? null,
    taskBadgeTone: bannerBadge?.tone ?? null,
    taskBadgePalette: bannerBadge?.palette ?? null,
    ownerSliceKey,
    primaryIsBlocking,
    canOpenCanvas: ctx.canOpenCanvas,
    kind: situation.kind,
    tone: situation.tone,
    title: situation.title,
    body: situation.body,
    sourceLine: situation.sourceLine,
    sliceKey: situation.slice?.key ?? null,
    primary,
    evidence,
    nextPending: situation.otherPending[0],
    otherCount: situation.otherPending.length,
    extCount: situation.externalAlertCount
  })
  if (mount.situationSig === nextSig && mount.situationHost.childNodes.length > 0) return
  mount.situationSig = nextSig

  if (showTaskBanner && filteredTask && bannerBadge) {
    const card = element('section', undefined, `canvas-situation-card is-${bannerBadge.tone}`)
    card.dataset.situationKind = 'task-filter'
    card.dataset.tone = bannerBadge.tone

    const main = element('div', undefined, 'canvas-situation-main')
    const headRow = element('div', undefined, 'canvas-situation-head')
    const badgeEl = renderStatusBadge(bannerBadge)
    headRow.append(
      element('h2', `筛选派工 · ${filteredTask.title}`, 'canvas-situation-title'),
      badgeEl
    )
    main.append(headRow)
    main.append(element('p', filteredTask.summary || '正在查看该派工相关的交接与交付记录。', 'canvas-situation-body'))

    const actions = element('div', undefined, 'canvas-situation-actions')
    if (ctx.canOpenCanvas) {
      const openFullBtn = element('button', '在全宽画布中查看', 'toolbar-btn')
      openFullBtn.type = 'button'
      openFullBtn.dataset.action = 'task-open-canvas'
      openFullBtn.addEventListener('click', () => void ctx.openCanvas({
        taskId: filteredTask.id,
        sliceKey: ownerSliceKey,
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
    replaceViewChildren(mount.situationHost, card)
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
  const moreBtn = renderNextPendingButton(ctx, situation.otherPending)
  if (moreBtn) metaRow.append(moreBtn)
  if (situation.externalAlertCount > 0) {
    const extBtn = element('button', `其他工作树 ${situation.externalAlertCount} 项提醒`, 'sb-inline-link')
    extBtn.type = 'button'
    extBtn.addEventListener('click', () => {
      ctx.openWorktreesFold({ expandExternalAlerts: true })
    })
    metaRow.append(extBtn)
  }
  if (metaRow.childNodes.length > 0) main.append(metaRow)

  const actions = element('div', undefined, 'canvas-situation-actions')
  const inspectBtn = element('button', primary ? situationActionLabel(primary) : '核对证据', 'primary-btn')
  inspectBtn.type = 'button'
  inspectBtn.dataset.action = 'card-inspect-evidence'
  inspectBtn.disabled = primary === null
  inspectBtn.addEventListener('click', () => {
    if (primary) openSituationTarget(ctx, primary, inspectBtn)
  })
  if (evidence) {
    const evidenceBtn = element('button', '核对证据', 'toolbar-btn')
    evidenceBtn.type = 'button'
    evidenceBtn.dataset.action = 'card-source-evidence'
    evidenceBtn.addEventListener('click', () => openSituationTarget(ctx, evidence, evidenceBtn))
    actions.append(evidenceBtn)
  }
  actions.append(inspectBtn)

  card.append(main, actions)
  replaceViewChildren(mount.situationHost, card)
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

type ResolvedPostPill = {
  label: string
  tone: SemanticTone
  palette: BadgePalette
}

function resolvePostPresentation(
  snapshot: Snapshot,
  post: BoardPost,
  postCtx: PostActionContext,
  supersededTaskIds: ReadonlySet<string>
): { reviewDesc: ReturnType<typeof describeBoardReviewPost>; pill: ResolvedPostPill | null } {
  const reviewDesc = describeBoardReviewPost(snapshot, post)
  if (reviewDesc) {
    const isCircuit = isCircuitReviewPost(snapshot, post, reviewDesc)
    const palette = resolveReviewDescPalette(reviewDesc, isCircuit)
    return {
      reviewDesc,
      pill: { label: reviewDesc.label, tone: reviewDesc.tone, palette }
    }
  }
  if (post.kind === 'inbox' && /^(escalation|handoff|question|ask)$/i.test(post.type)) {
    const action = resolvePostActionPill(post, postCtx)
    return {
      reviewDesc: null,
      pill: action ? { label: action.label, tone: paletteToSemanticTone(action.palette), palette: action.palette } : null
    }
  }
  const out = resolveOutcomePalette(post.outcome, post)
  if (out) {
    if (out.palette === 'danger' && post.taskId && supersededTaskIds.has(post.taskId)) {
      return {
        reviewDesc: null,
        pill: { label: '前序失败', tone: 'neutral', palette: 'neutral' }
      }
    }
    return { reviewDesc: null, pill: out }
  }
  const action = resolvePostActionPill(post, postCtx)
  return {
    reviewDesc: null,
    pill: action ? { label: action.label, tone: paletteToSemanticTone(action.palette), palette: action.palette } : null
  }
}

function renderPostContent(
  ctx: SwarmViewContext,
  article: HTMLElement,
  post: BoardPost,
  depth: BoardThreadDepth,
  roster: RosterMember[],
  memberLabels: Map<string, string>,
  roleChipInfo: { text: string; variant: RoleChipVariant } | null,
  postCtx: PostActionContext,
  supersededTaskIds: ReadonlySet<string>,
  attachedPosts: readonly BoardPost[],
  onToggleExpand: () => void
) {
  replaceViewChildren(article)
  const depthClass = depth === 0 ? 'is-tree-root' : depth === 1 ? 'is-tree-branch' : 'is-tree-leaf'
  article.className = `board-post ${depthClass}`
  article.dataset.postId = post.id
  article.dataset.depth = String(depth)

  const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
  const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)

  const { reviewDesc, pill } = resolvePostPresentation(ctx.snapshot, post, postCtx, supersededTaskIds)
  const pillPalette: BadgePalette = pill?.palette ?? 'neutral'

  const glyphEl = element('span', statusGlyphForPalette(pillPalette), `post-status-glyph status-glyph is-${pillPalette}`)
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

  if (pill) {
    route.append(renderStatusBadge({ ...pill, kind: StatusBadgeKind.outcome }))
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
      const postId = post.id
      toggle.addEventListener('click', () => {
        if (ctx.expandedPosts.has(postId)) ctx.expandedPosts.delete(postId)
        else ctx.expandedPosts.add(postId)
        onToggleExpand()
      })
      right.append(toggle)
    }
  }

  if (post.truncated) {
    right.append(postDetailControl(ctx, post))
  }
  const link = deliveryLink(ctx, post)
  if (link) right.append(link)

  if (attachedPosts.length > 0) {
    const attachedList = element('div', undefined, 'post-attached-list')
    for (const att of attachedPosts) {
      const attItem = element('div', undefined, 'post-attached-item')
      attItem.dataset.attachedPostId = att.id
      const attPres = resolvePostPresentation(ctx.snapshot, att, postCtx, supersededTaskIds)
      const attFrom = (att.member ? memberLabels.get(att.member) : null) ?? formatHandleLabel(att.from, att.member, roster)
      const attTo = (att.recipient ? memberLabels.get(att.recipient) : null) ?? formatHandleLabel(att.to, att.recipient, roster)

      const attHead = element('div', undefined, 'post-attached-head')
      if (attPres.pill) {
        const tagClass = attPres.pill.palette === 'submitted' ? 'post-attached-tag is-submitted' : 'post-attached-tag'
        const tag = element('span', attPres.pill.label, tagClass)
        tag.dataset.palette = attPres.pill.palette
        attHead.append(tag)
      }
      attHead.append(
        element('span', `${attFrom} → ${attTo}`, 'post-attached-route muted')
      )
      const attTime = element('span', undefined, 'post-attached-time muted')
      const attRef = postReference(att)
      if (attRef) {
        if (attRef.startsWith('#')) attTime.append(element('span', attRef, 'mono'))
        else attTime.append(document.createTextNode(attRef))
        attTime.append(document.createTextNode(' · '))
      }
      attTime.append(element('span', formatClock(att.at), 'mono'))
      attHead.append(attTime)
      attItem.append(attHead)

      if (attPres.reviewDesc) {
        attItem.append(element('p', attPres.reviewDesc.detail, 'post-attached-line'))
        if (att.body && !attPres.reviewDesc.detail.includes(att.body)) {
          const attBodyWrap = element('div', undefined, 'post-attached-body')
          appendFormattedText(attBodyWrap, att.body)
          attItem.append(attBodyWrap)
        }
      } else {
        const attBodyWrap = element('div', undefined, 'post-attached-body')
        if (att.subject && att.body && att.subject !== att.type && !att.body.startsWith(att.subject)) {
          attBodyWrap.append(element('p', att.subject, 'post-attached-subject'))
        }
        appendFormattedText(attBodyWrap, att.body || att.subject)
        attItem.append(attBodyWrap)
      }

      if (att.truncated) {
        attItem.append(postDetailControl(ctx, att))
      }
      const attachedLink = deliveryLink(ctx, att)
      if (attachedLink) attItem.append(attachedLink)
      attachedList.append(attItem)
    }
    right.append(attachedList)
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
  postCtx: PostActionContext,
  supersededTaskIds: ReadonlySet<string>,
  attachedPosts: readonly BoardPost[],
  expanded: boolean
): string {
  const { reviewDesc, pill } = resolvePostPresentation(snapshot, post, postCtx, supersededTaskIds)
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
    post.deliveryId,
    post.reviewId,
    post.unlock,
    reviewDesc ? [reviewDesc.code, reviewDesc.label, reviewDesc.tone, reviewDesc.detail] : null,
    pill ? [pill.label, pill.tone, pill.palette] : null,
    fromLabel,
    toLabel,
    roleChipInfo ? [roleChipInfo.text, roleChipInfo.variant] : null,
    attachedPosts.map((att) => {
      const pres = resolvePostPresentation(snapshot, att, postCtx, supersededTaskIds)
      return [
        att.id,
        att.at,
        att.subject,
        att.body,
        att.truncated,
        att.deliveryId,
        att.reviewId,
        pres.reviewDesc?.detail ?? null,
        pres.pill ? [pres.pill.label, pres.pill.palette] : null
      ]
    }),
    expanded
  ])
}

function renderSyntheticTrunk(snapshot: Snapshot, thread: BoardThread): HTMLElement {
  const trunk = element('div', undefined, 'board-thread-trunk')
  trunk.dataset.depth = '0'
  const label = thread.slice?.label ?? thread.sliceLabel ?? thread.taskTitle ?? '交接线程'
  const stagePalette = thread.slice ? resolveSliceStagePalette(thread.slice, snapshot) : 'neutral'
  const head = element('div', undefined, 'board-trunk-head')
  const glyph = element('span', statusGlyphForPalette(stagePalette), `status-glyph is-${stagePalette}`)
  glyph.setAttribute('aria-hidden', 'true')
  head.append(glyph, element('strong', label, 'board-trunk-title'))
  if (thread.slice) {
    const stageLabel = formatSliceStageSummary(thread.slice, snapshot)
    const badge = renderStatusBadge({ label: stageLabel, palette: stagePalette })
    head.append(badge)
  }
  trunk.append(head)
  if (thread.taskTitle && thread.taskTitle !== label) {
    trunk.append(element('span', thread.taskTitle, 'board-trunk-task'))
  }
  if (thread.foldedPriorAttempts > 0) {
    trunk.append(element('span', `已折叠 ${thread.foldedPriorAttempts} 次前序尝试`, 'board-folded-tag'))
  }
  trunk.append(element('span', `${thread.nodes.length} 条`, 'board-trunk-count'))
  return trunk
}

function threadStructureSignature(snapshot: Snapshot, thread: BoardThread): string {
  const label = thread.slice?.label ?? thread.sliceLabel ?? thread.taskTitle ?? '交接线程'
  const trunkSig = thread.hasSyntheticTrunk
    ? [
        label,
        thread.slice ? (formatSliceStageSummary(thread.slice, snapshot)) : null,
        thread.slice ? resolveSliceStagePalette(thread.slice, snapshot) : null,
        thread.taskTitle && thread.taskTitle !== label ? thread.taskTitle : null,
        thread.nodes.length
      ]
    : null
  return JSON.stringify([
    thread.key,
    trunkSig,
    thread.foldedPriorAttempts,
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

  const moreThreadsBtn = element('button', '', 'toolbar-btn board-more-threads-btn')
  moreThreadsBtn.type = 'button'
  moreThreadsBtn.dataset.action = 'board-show-all-threads'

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
    moreThreadsBtn,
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

  moreThreadsBtn.addEventListener('click', () => {
    ctx.boardHandoffMode = 'all'
    updateBoardMount(ctx, mount)
  })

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
  const nextFilterClass = `icon-btn${ctx.boardFiltersOpen || hasFilter ? ' is-active' : ''}`
  if (mount.filterBtn.className !== nextFilterClass) mount.filterBtn.className = nextFilterClass
  const nextExpanded = String(ctx.boardFiltersOpen)
  if (mount.filterBtn.getAttribute?.('aria-expanded') !== nextExpanded) {
    mount.filterBtn.setAttribute('aria-expanded', nextExpanded)
  }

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

  replaceViewChildren(mount.filterHost)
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
  const keyClass = `seg-btn${effectiveMode === 'key' ? ' is-active' : ''}`
  if (mount.keyBtn.className !== keyClass) mount.keyBtn.className = keyClass
  const keyPressed = String(effectiveMode === 'key')
  if (mount.keyBtn.getAttribute?.('aria-pressed') !== keyPressed) mount.keyBtn.setAttribute('aria-pressed', keyPressed)
  const allText = `全部 ${allPosts.length} 条`
  if (mount.allBtn.textContent !== allText) mount.allBtn.textContent = allText
  const allClass = `seg-btn${effectiveMode === 'all' ? ' is-active' : ''}`
  if (mount.allBtn.className !== allClass) mount.allBtn.className = allClass
  const allPressed = String(effectiveMode === 'all')
  if (mount.allBtn.getAttribute?.('aria-pressed') !== allPressed) mount.allBtn.setAttribute('aria-pressed', allPressed)
  mount.modeLens.sync()

  updateFilterHost(ctx, mount, roster, memberLabels, allPosts)

  const keyPlan = effectiveMode === 'key' ? buildKeyHandoffPlan(ctx.snapshot) : null
  const basePosts = keyPlan ? keyPlan.nodePosts : allPosts
  const needle = ctx.boardQuery.trim().toLowerCase()
  const index = deliveryIndex(ctx.snapshot)
  const selectedDeliveries = new Set(ctx.boardTaskFilter?.ids.flatMap((id) => index.byTask.get(id)?.id ?? []) ?? [])
  const filtered = basePosts.filter((post) => {
    if (ctx.boardTaskFilter && !(post.taskId && ctx.boardTaskFilter.ids.includes(post.taskId)) &&
        !(post.deliveryId && selectedDeliveries.has(post.deliveryId))) return false
    if (ctx.boardKindFilter !== 'all' && classifyPostKind(post) !== ctx.boardKindFilter) return false
    if (ctx.boardMemberFilter && !postMatchesMemberFilter(post, ctx.boardMemberFilter)) return false
    if (needle) {
      const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
      const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)
      const hay = `${fromLabel} ${toLabel} ${post.subject} ${post.body} ${post.type} ${post.outcome ?? ''} ${post.reviewId ?? ''}`.toLowerCase()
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
    replaceViewChildren(mount.feedHost)
    if (!allPosts.length) {
      const guide = element('div', undefined, 'surface-card board-empty-guide')
      const slices = visibleSlices(ctx.snapshot)
      const activeMembers = roster.filter((m) => !m.retired && isExecuting(m)).length
      guide.append(
        element('h3', '当前运行暂无交接记录', 'empty-guide-title'),
        element('p', `当前包含 ${slices.length} 棵工作树、${activeMembers} 位执行中成员。可先查看成员与工作树状态，或在右侧检查栏核对本地证据。`, 'empty-guide-body')
      )
      const jumpBtn = element('button', '查看工作树与成员 →', 'toolbar-btn')
      jumpBtn.type = 'button'
      jumpBtn.addEventListener('click', () => ctx.openWorktreesFold())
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

  const rawThreads = buildBoardThreads(ctx.snapshot, visiblePosts, roster)
  const threads = keyPlan
    ? rawThreads
        .map((t) => {
          let latestAt = t.latestAt
          let latestSequence = t.latestSequence
          for (const node of t.nodes) {
            for (const att of keyPlan.attachedByPostId.get(node.post.id) ?? []) {
              if (att.at > latestAt) latestAt = att.at
              if ((att.sequence ?? -1) > latestSequence) latestSequence = att.sequence ?? -1
            }
          }
          return {
            ...t,
            latestAt,
            latestSequence,
            foldedPriorAttempts: keyPlan.foldedByThreadKey.get(t.key) ?? 0
          }
        })
        .sort(
          (a, b) =>
            (keyPlan.priorityByThreadKey.get(a.key) ?? 2) - (keyPlan.priorityByThreadKey.get(b.key) ?? 2) ||
            b.latestAt - a.latestAt ||
            b.latestSequence - a.latestSequence ||
            a.key.localeCompare(b.key)
        )
    : rawThreads

  const knownTaskIds = new Set(ctx.snapshot.tasks.map((t) => t.id))
  const activeBlockedTaskIds = new Set<string>()
  const supersededTaskIds = new Set<string>()
  for (const task of ctx.snapshot.tasks) {
    const kind = resolveEffectiveTaskState(task, ctx.snapshot.tasks, roster, ctx.snapshot.slices).kind
    if (kind === 'blocked') activeBlockedTaskIds.add(task.id)
    if (kind === 'superseded' || kind === 'archived-failed') supersededTaskIds.add(task.id)
  }

  const visiblePostIdSet = new Set(visiblePosts.map((p) => p.id))
  const visibleIds = new Set<string>()
  const visibleThreadKeys = new Set<string>()
  const articleById = new Map<string, HTMLElement>()

  for (const thread of threads) {
    const postCtx: PostActionContext = {
      openQuestionIds: new Set(thread.openQuestionIds),
      activeBlockedTaskIds,
      knownTaskIds
    }
    for (const { post, depth } of thread.nodes) {
      visibleIds.add(post.id)
      const fromLabel = (post.member ? memberLabels.get(post.member) : null) ?? formatHandleLabel(post.from, post.member, roster)
      const toLabel = (post.recipient ? memberLabels.get(post.recipient) : null) ?? formatHandleLabel(post.to, post.recipient, roster)
      const roleChipInfo = roleChipForPost(post.from, post.member, roster)
      const attachedPosts = (keyPlan?.attachedByPostId.get(post.id) ?? []).filter((att) => !visiblePostIdSet.has(att.id))
      const expanded = ctx.expandedPosts.has(post.id)
      const sig = postRenderSignature(
        ctx.snapshot,
        post,
        depth,
        fromLabel,
        toLabel,
        roleChipInfo,
        postCtx,
        supersededTaskIds,
        attachedPosts,
        expanded
      )
      const cached = mount.postCache.get(post.id)
      if (cached && cached.sig === sig) {
        articleById.set(post.id, cached.el)
        continue
      }
      const article = cached?.el ?? element('article', undefined, 'board-post')
      renderPostContent(
        ctx,
        article,
        post,
        depth,
        roster,
        memberLabels,
        roleChipInfo,
        postCtx,
        supersededTaskIds,
        attachedPosts,
        () => updateBoardMount(ctx, mount)
      )
      mount.postCache.set(post.id, { el: article, sig })
      articleById.set(post.id, article)
    }
  }

  const desiredThreads: HTMLElement[] = []
  for (const thread of threads) {
    visibleThreadKeys.add(thread.key)
    const structureSig = threadStructureSignature(ctx.snapshot, thread)
    const cachedThread = mount.threadCache.get(thread.key)
    if (cachedThread && cachedThread.structureSig === structureSig) {
      desiredThreads.push(cachedThread.el)
      continue
    }

    const section = cachedThread?.el ?? element('section', undefined, 'surface-card board-thread')
    section.className = `surface-card board-thread${thread.nodes.length === 1 && !thread.hasSyntheticTrunk ? ' is-singleton' : ''}`
    section.dataset.threadKey = thread.key
    replaceViewChildren(section)

    let childNodes: BoardThreadNode[]
    if (thread.hasSyntheticTrunk) {
      section.append(renderSyntheticTrunk(ctx.snapshot, thread))
      childNodes = thread.nodes
    } else {
      if (thread.foldedPriorAttempts > 0) {
        const foldedBar = element('div', undefined, 'board-thread-folded-bar')
        foldedBar.append(element('span', `已折叠 ${thread.foldedPriorAttempts} 次前序尝试`, 'board-folded-tag'))
        section.append(foldedBar)
      }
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

  if (keyPlan && keyPlan.hiddenThreadCount > 0 && !useFrozenOrder) {
    mount.moreThreadsBtn.textContent = keyPlan.hiddenCompletedCount === keyPlan.hiddenThreadCount
      ? `另有 ${keyPlan.hiddenThreadCount} 个已完成线程 · 查看全部`
      : `另有 ${keyPlan.hiddenThreadCount} 个线程 · 查看全部`
    desiredThreads.push(mount.moreThreadsBtn)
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
  replaceViewChildren(ctx.contentEl)
  ctx.boardMount = createBoardMount(ctx)
  ctx.contentEl.append(ctx.boardMount.root)
  updateBoardMount(ctx, ctx.boardMount)
}
