import { element } from '../frame.ts'
import { WORKSPACE_TARGET_ICON, focusWorkspace, replaceViewChildren } from './focus.ts'
import { attachedMainMembers, displayHandle, normalizedRoster } from '../graph-state.ts'
import { ACCEPTANCE_INCOMPLETE_LABEL, CIRCUIT_LIMIT, RETRY_PAUSED_LABEL } from '../protocol.ts'
import type { BoardPost, RosterMember, Slice, TimelineEvent } from '../protocol.ts'
import type { SwarmViewContext } from './context.ts'
import {
  ALERT_LABELS,
  ASSESSMENT_LABELS,
  EXTERNAL_ALERT_REASONS,
  clipPathLine,
  disambiguateMemberLabels,
  EVENT_LABELS,
  formatDateTime,
  formatEngineModel,
  formatModelEvidence,
  formatRoleEngineChip,
  formatSliceStageSummary,
  iconSvg,
  isCurrentCiReady,
  isReadOnlyMainSlice,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  isUnattachedMainMember,
  memberSortRank,
  memberStatusBadge,
  newestBoard,
  paletteToSemanticTone,
  postReference,
  reconcileKeyedChildren,
  renderStatusBadge,
  resolveMemberStatePalette,
  resolveReviewBadgePalette,
  resolveRoleChipVariant,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  ROLE_LABELS,
  selectPrimaryProofSlot,
  sliceName,
  statusGlyphForPalette,
  StatusBadgeKind,
  statusGlyphForTone,
  verifyBadgeLabel,
  verifyBadgeTone,
  visibleSlices
} from './format.ts'
import type { BadgePalette, SemanticTone } from './format.ts'
import { createGlassButtonGroup, enhanceGlassSearchField } from './glass.ts'
import type { GlassButtonGroupItem, SearchFieldHandle } from './glass.ts'
import { locateDelivery } from './progress.ts'
import { deliveryIndex, isMemberWorking } from './delivery-state.ts'

function liveMemberBadge(snapshot: SwarmViewContext['snapshot'], member: RosterMember) {
  if (!member.retired && member.state === 'working' && !isMemberWorking(snapshot, member)) {
    return { label: member.offline ? '已离线' : '活动未核实', tone: 'unknown' as const }
  }
  return memberStatusBadge(member)
}

function memberDelivery(snapshot: SwarmViewContext['snapshot'], key: string) {
  const index = deliveryIndex(snapshot)
  const targets = index.byMember.get(key)
  const target = targets?.length === 1 ? targets[0] : undefined
  const record = target && index.byId.get(target.deliveryId)
  return { target, task: record ? index.tasks.get(record.taskId) : snapshot.tasks.find((task) => task.members.includes(key)) }
}

export type MembersMount = {
  root: HTMLElement
  searchInput: HTMLInputElement
  searchField: SearchFieldHandle
  listHost: HTMLElement
}

export function createMembersMount(ctx: SwarmViewContext): MembersMount {
  const root = element('div', undefined, 'members-view')
  const searchWrap = element('div', undefined, 'search-field search-full')
  searchWrap.append(iconSvg('M11 11 L14 14 M7 11.5 A4.5 4.5 0 1 1 7 2.5 A4.5 4.5 0 0 1 7 11.5', 14))
  const searchInput = element('input', undefined, 'search-input')
  searchInput.type = 'search'
  searchInput.placeholder = '搜索成员、工作树或引擎'
  searchInput.setAttribute('aria-label', '搜索成员与工作树')
  searchInput.value = ctx.memberQuery
  searchInput.addEventListener('input', () => {
    ctx.memberQuery = searchInput.value
    if (ctx.membersMount) renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
  })
  searchWrap.append(searchInput)
  const searchField = enhanceGlassSearchField(searchWrap, searchInput, () => {
    ctx.memberQuery = ''
    if (ctx.membersMount) renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
  })
  const listHost = element('div', undefined, 'members-host')
  root.append(searchWrap, listHost)
  return { root, searchInput, searchField, listHost }
}

export function renderMembersInto(ctx: SwarmViewContext, container: HTMLElement) {
  if (ctx.membersMount && container.contains(ctx.membersMount.root)) {
    if (ctx.membersMount.searchInput.value !== ctx.memberQuery) ctx.membersMount.searchInput.value = ctx.memberQuery
    ctx.membersMount.searchField.sync()
    renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
    return
  }
  replaceViewChildren(container)
  ctx.membersMount = createMembersMount(ctx)
  container.append(ctx.membersMount.root)
  renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
}

export function renderMembers(ctx: SwarmViewContext) {
  renderMembersInto(ctx, ctx.contentEl)
}

function makeJumpButton(ctx: SwarmViewContext, member: RosterMember, extraClass?: string, workspace = false): HTMLButtonElement | null {
  if (!member.jump || member.retired) return null
  const cls = extraClass ? `ghost-btn ${extraClass}` : 'ghost-btn'
  const key = workspace ? member.workspaceJumpKey : member.key
  if (!key) return null
  const focusBtn = element('button', !workspace && member.jump === 'terminal' ? '定位终端' : '定位工作区', cls)
  focusBtn.type = 'button'
  focusBtn.addEventListener('click', (event) => {
    event?.stopPropagation()
    void focusWorkspace(ctx, key, focusBtn)
  })
  return focusBtn
}

function makeMemberRow(
  ctx: SwarmViewContext,
  member: RosterMember,
  memberLabels: Map<string, string>,
  newestPosts: BoardPost[]
): HTMLElement {
  const row = element('article', undefined, `member-row${member.retired ? ' is-retired' : ''}`)
  row.dataset.memberKey = member.key

  const { task, target } = memberDelivery(ctx.snapshot, member.key)
  const status = liveMemberBadge(ctx.snapshot, member)
  const statusPalette = resolveMemberStatePalette(status.tone)
  const glyphEl = element('span', statusGlyphForPalette(statusPalette), `member-status-glyph status-glyph is-${statusPalette}`)
  glyphEl.setAttribute('aria-hidden', 'true')
  row.append(glyphEl)

  const info = element('div', undefined, 'member-info')
  const top = element('div', undefined, 'member-top')
  const titleGroup = element('div', undefined, 'member-title-group')
  const label = memberLabels.get(member.key) ?? displayHandle(member)
  const unattached = isUnattachedMainMember(member)

  const filterBtn = element('button', label, 'member-handle-btn')
  filterBtn.type = 'button'
  filterBtn.dataset.action = 'filter-member'
  filterBtn.title = `在交接记录中筛选 ${label}`
  const filter = { key: member.key, label, isMain: member.role === 'main' }
  filterBtn.addEventListener('click', () => {
    ctx.boardMemberFilter = filter
    ctx.boardTaskFilter = null
    ctx.boardHandoffMode = 'all'
    ctx.boardFiltersOpen = true
    ctx.dispatch({ type: 'switchTab', tab: 'board' })
  })

  const statusPill = renderStatusBadge({
    kind: StatusBadgeKind.member, label: status.label, palette: statusPalette, memberState: status.tone
  })

  const roleVariant = resolveRoleChipVariant(member.role, member)
  const roleChip = element('span', formatRoleEngineChip(member), `role-chip role-${roleVariant}`)
  roleChip.dataset.roleVariant = roleVariant
  titleGroup.append(filterBtn, statusPill, roleChip)

  const completion = member.state === 'done'
    ? newestPosts.find((p) => p.member === member.key && p.type === 'worker_done') : undefined
  const lastPost = completion ?? newestPosts.find((p) =>
    p.member === member.key ||
    (member.role === 'main' && !p.member && (p.from === '@main' || p.from === '@coordinator'))
  )
  const seq = lastPost ? postReference(lastPost) : null
  const settings = unattached ? ['主控会话未附着'] : member.modelEvidence
    ? formatModelEvidence(member.modelEvidence) : [formatEngineModel(member)]
  const metaEl = element('span', undefined, 'member-meta muted' + (member.modelEvidence ? ' member-model-evidence' : ''))
  for (const line of settings) metaEl.append(element('span', line, 'member-model-setting'))
  const lastSetting = metaEl.lastElementChild!
  if (seq) {
    lastSetting.append(document.createTextNode(' · '), element('span', seq, seq.startsWith('#') ? 'mono' : undefined))
  }
  if (member.retired && (completion?.outcome === 'succeeded' || completion?.outcome === 'failed')) {
    lastSetting.append(document.createTextNode(completion.outcome === 'succeeded' ? ' · 回报成功' : ' · 回报失败'))
  }
  top.append(titleGroup, metaEl)
  info.append(top)

  const roleSubtitle = member.role === 'main'
    ? (unattached ? '主工作树只读协调（当前无附着终端会话）' : ROLE_LABELS.main)
    : (task?.title || ROLE_LABELS[member.role])
  const rawSummary = lastPost?.body || task?.summary || `${sliceName(ctx.snapshot, member.slice)} · ${roleSubtitle}`
  info.append(element('p', clipPathLine(rawSummary, 140), 'member-summary'))

  const handoffLink = element('button', '查看交接', 'link-btn member-handoff-link')
  handoffLink.type = 'button'
  handoffLink.addEventListener('click', () => filterBtn.click())

  const actionItems: GlassButtonGroupItem[] = [
    {
      button: handoffLink,
      iconPath: 'M3 4.5 H13 V10.5 H7 L4 13 V10.5 H3 Z',
      iconSize: 12
    }
  ]
  if (target) {
    const button = element('button', target.reviewId ? '定位独审' : '定位交付', 'link-btn')
    button.type = 'button'
    button.dataset.action = 'locate-delivery'
    if (target.reviewId) button.dataset.reviewId = target.reviewId
    button.addEventListener('click', () => {
      ctx.dispatch({ type: 'switchTab', tab: 'progress' }, true)
      locateDelivery(ctx, target.deliveryId, target.reviewId)
    })
    actionItems.push({ button, iconPath: 'M3 8 H12 M8 4 L12 8 L8 12', iconSize: 12 })
  }

  const focusBtn = makeJumpButton(ctx, member)
  if (focusBtn) {
    actionItems.push({
      button: focusBtn,
      iconPath: member.jump === 'terminal'
        ? 'M3.5 5.5 L6.5 8 L3.5 10.5 M8 10.5 H12.5'
        : WORKSPACE_TARGET_ICON,
      iconSize: 12
    })
  }
  const workspaceBtn = makeJumpButton(ctx, member, undefined, true)
  if (workspaceBtn) actionItems.push({ button: workspaceBtn, iconPath: WORKSPACE_TARGET_ICON, iconSize: 12 })

  const actions = createGlassButtonGroup({
    ariaLabel: '成员操作',
    className: 'member-actions',
    items: actionItems
  })

  info.append(actions)
  row.append(info)
  return row
}

function renderWorktreeEvents(ctx: SwarmViewContext, slice: Slice, events: TimelineEvent[]): HTMLElement | null {
  if (!events.length) return null
  const commits = events.filter((ev) => ev.kind === 'commit')
  const milestones = events
    .filter((ev) => ev.kind !== 'commit')
    .sort((a, b) => (b.at ?? -1) - (a.at ?? -1))

  const details = element('details', undefined, 'worktree-events')
  const sliceKey = slice.key
  details.open = ctx.expandedSlices.has(sliceKey)
  details.addEventListener('toggle', () => {
    if (details.open) ctx.expandedSlices.add(sliceKey)
    else ctx.expandedSlices.delete(sliceKey)
  })

  const parts = [
    milestones.length ? `${milestones.length} 项验审与交付事件` : null,
    commits.length ? `${commits.length} 次提交` : null
  ].filter(Boolean)
  const summary = element('summary', undefined, 'worktree-events-summary')
  summary.append(
    element('span', `轮次事件 · ${parts.join(' · ')}`),
    element('span', undefined, 'worktree-events-chevron')
  )
  summary.lastElementChild!.append(iconSvg('M4.5 6.5 L8 10 L11.5 6.5', 13))
  details.append(summary)

  const list = element('ul', undefined, 'worktree-events-list')
  for (const ev of milestones) {
    const li = element('li', undefined, 'worktree-event-item')
    const meta = [formatDateTime(ev.at), ev.head, ev.round !== null ? `终审 R${ev.round}` : null].filter(Boolean)
    const left = element('span', EVENT_LABELS[ev.kind])
    const right = element('span', undefined, 'muted')
    meta.forEach((part, idx) => {
      if (idx > 0) right.append(document.createTextNode(' · '))
      if (/^(?:[a-f0-9]{7,40}|\d{2}:\d{2})$/i.test(part!)) right.append(element('span', part!, 'mono'))
      else right.append(document.createTextNode(part!))
    })
    li.append(left, right)
    list.append(li)
  }
  if (commits.length) {
    const sortedCommits = [...commits].sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
    const latestCommit = sortedCommits[0]
    const li = element('li', undefined, 'worktree-event-item is-commits')
    li.append(
      element('span', `${commits.length} 次提交（已折叠）`, 'muted'),
      element('span', latestCommit.head ? `最新 ${latestCommit.head}` : '', 'mono muted')
    )
    list.append(li)
  }
  details.append(list)
  return details
}

function renderMainRootCard(
  ctx: SwarmViewContext,
  mainSlice: Slice | null,
  mainMembers: RosterMember[],
  allAttachedMain: RosterMember[],
  memberLabels: Map<string, string>,
  newestPosts: BoardPost[]
): HTMLElement {
  const readOnly = mainSlice ? isReadOnlyMainSlice(mainSlice) : true
  const card = element('section', undefined, 'surface-card worktree-card tree-root-card')
  if (mainSlice) card.dataset.sliceKey = mainSlice.key
  card.dataset.treeRole = 'main-root'

  const stagePalette = mainSlice ? resolveSliceStagePalette(mainSlice, ctx.snapshot) : 'neutral'
  const stageTone = paletteToSemanticTone(stagePalette)
  const attachedMain = allAttachedMain[0] ?? null
  const headTone: SemanticTone = attachedMain && isMemberWorking(ctx.snapshot, attachedMain)
    ? 'active'
    : attachedMain?.state === 'blocked'
      ? 'danger'
      : stageTone

  const head = element('div', undefined, 'worktree-card-head')
  const headInfo = element('div', undefined, 'tree-root-info')
  const titleRow = element('div', undefined, 'worktree-title-row')
  const rootStageBadge = renderStatusBadge({
    label: mainSlice ? formatSliceStageSummary(mainSlice, ctx.snapshot) : '只读协调', palette: stagePalette
  })
  titleRow.append(
    element('span', statusGlyphForTone(headTone), `status-glyph is-${headTone}`),
    element('strong', mainSlice ? `${mainSlice.label} 主控` : 'main 主控', 'worktree-title'),
    rootStageBadge
  )
  if (mainSlice?.tier) {
    titleRow.append(element('span', mainSlice.tier, `tier-pill tier-${mainSlice.tier.toLowerCase()}`))
  }

  const metaRow = element('div', undefined, 'worktree-meta-row')
  if (mainSlice?.head) {
    metaRow.append(element('span', `HEAD ${mainSlice.head}`, 'mono'))
  }
  if (readOnly) {
    if (mainSlice?.head) metaRow.append(document.createTextNode(' · '))
    if (attachedMain) {
      const status = liveMemberBadge(ctx.snapshot, attachedMain)
      const mainStatePalette = resolveMemberStatePalette(status.tone)
      const mainRoleVariant = resolveRoleChipVariant(attachedMain.role, attachedMain)
      const mainRoleChip = element('span', formatRoleEngineChip(attachedMain), `role-chip role-${mainRoleVariant}`)
      mainRoleChip.dataset.roleVariant = mainRoleVariant
      const mainStatusPill = renderStatusBadge({
        kind: StatusBadgeKind.member, label: status.label, palette: mainStatePalette, memberState: status.tone
      })
      metaRow.append(
        mainRoleChip,
        document.createTextNode(' · '),
        mainStatusPill
      )
    } else {
      metaRow.append(element('span', '主控会话未附着', 'muted'))
    }
  } else if (mainSlice) {
    const judgment = resolveSliceReviewJudgment(mainSlice, ctx.snapshot)
    const vTone = verifyBadgeTone(mainSlice, ctx.snapshot)
    const rPalette = resolveReviewBadgePalette(mainSlice, ctx.snapshot)
    const verifyLabel = verifyBadgeLabel(mainSlice, ctx.snapshot)
    const verifyPrefix = verifyLabel === ASSESSMENT_LABELS.unknown ? '验证 ' : ''
    const reviewPrefix = judgment.badgeLabel === ASSESSMENT_LABELS.unknown ? '终审 ' : ''
    const mainSlots: Array<{ id: string; palette: BadgePalette; prefix: string; badgeText: string; plainText: string }> = [
      { id: 'verify', palette: vTone, prefix: verifyPrefix, badgeText: verifyLabel, plainText: verifyPrefix + verifyLabel },
      { id: 'review', palette: rPalette, prefix: reviewPrefix, badgeText: judgment.badgeLabel, plainText: reviewPrefix + judgment.badgeLabel }
    ]
    const primaryId = selectPrimaryProofSlot(mainSlots)
    if (mainSlice.head) metaRow.append(document.createTextNode(' · '))
    mainSlots.forEach((slot, idx) => {
      if (idx > 0) metaRow.append(document.createTextNode(' · '))
      if (slot.id === primaryId) {
        metaRow.append(document.createTextNode(slot.prefix))
        metaRow.append(renderStatusBadge({ label: slot.badgeText, palette: slot.palette }))
      } else {
        metaRow.append(document.createTextNode(slot.plainText))
      }
    })
  }

  headInfo.append(titleRow, metaRow)
  head.append(headInfo)

  const mainRenderedInRows = attachedMain !== null && mainMembers.some((m) => m.key === attachedMain.key)
  const rootJumpBtn = attachedMain && !mainRenderedInRows
    ? makeJumpButton(ctx, attachedMain, 'worktree-jump-btn')
    : null
  let inspectBtn: HTMLButtonElement | null = null
  if (mainSlice && !readOnly) {
    inspectBtn = element('button', '核对证据', 'toolbar-btn worktree-inspect-btn')
    inspectBtn.type = 'button'
    inspectBtn.dataset.action = 'worktree-inspect-evidence'
    const key = mainSlice.key
    inspectBtn.addEventListener('click', () => ctx.inspectSliceEvidence(key, inspectBtn))
  }
  if (rootJumpBtn || inspectBtn) {
    const headActions = element('div', undefined, 'worktree-head-actions')
    if (rootJumpBtn) headActions.append(rootJumpBtn)
    if (inspectBtn) headActions.append(inspectBtn)
    head.append(headActions)
  }
  card.append(head)

  if (mainMembers.length) {
    const memberList = element('div', undefined, 'worktree-member-list')
    for (const member of mainMembers) {
      memberList.append(makeMemberRow(ctx, member, memberLabels, newestPosts))
    }
    card.append(memberList)
  } else if (allAttachedMain.length > 0) {
    card.append(element('p', '当前搜索未命中主控成员行，主控会话仍在线。', 'worktree-empty-members'))
  } else {
    card.append(element('p', '主控会话未附着 · 主工作树仅用于只读协调与派发。', 'worktree-empty-members'))
  }

  return card
}

function renderWorktreeCard(
  ctx: SwarmViewContext,
  slice: Slice,
  members: RosterMember[],
  memberLabels: Map<string, string>,
  newestPosts: BoardPost[]
): HTMLElement {
  const card = element('section', undefined, 'surface-card worktree-card tree-child-card')
  card.dataset.sliceKey = slice.key

  const judgment = resolveSliceReviewJudgment(slice, ctx.snapshot)
  const readOnly = isReadOnlyMainSlice(slice)
  const sliceEvents = ctx.snapshot.timeline.filter((ev) => ev.slice === slice.key)
  const hasCiReady = isCurrentCiReady(slice, ctx.snapshot)
  const hasPr = sliceEvents.some((ev) => ev.kind === 'pr')
  const isCircuit = isSliceCircuitOpen(slice)
  const verifiedPass = isSliceVerifiedPass(slice)
  const stagePalette = resolveSliceStagePalette(slice, ctx.snapshot)

  const head = element('div', undefined, 'worktree-card-head')
  const headMain = element('button', undefined, 'worktree-head-trigger')
  headMain.type = 'button'
  headMain.dataset.action = 'worktree-head-inspect'
  const sliceKey = slice.key
  headMain.addEventListener('click', () => ctx.inspectSliceEvidence(sliceKey, headMain))

  const titleRow = element('div', undefined, 'worktree-title-row')
  titleRow.append(
    element('span', statusGlyphForPalette(stagePalette), `status-glyph is-${stagePalette}`),
    element('strong', slice.label, 'worktree-title')
  )
  if (slice.tier) {
    titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))
  }
  const stageBadge = renderStatusBadge({ label: formatSliceStageSummary(slice, ctx.snapshot), palette: stagePalette })
  titleRow.append(stageBadge)

  const metaRow = element('div', undefined, 'worktree-meta-row')
  if (readOnly) {
    metaRow.append(
      element('span', slice.head ? `HEAD ${slice.head}` : 'HEAD 未知', slice.head ? 'mono' : 'muted'),
      document.createTextNode(' · 只读协调')
    )
  } else {
    const vTone = verifyBadgeTone(slice, ctx.snapshot)
    const rPalette = resolveReviewBadgePalette(slice, ctx.snapshot)
    const verifyLabel = verifyBadgeLabel(slice, ctx.snapshot)
    const verifyPrefix = verifyLabel === ASSESSMENT_LABELS.unknown ? '验证 ' : ''
    const reviewPrefix = judgment.badgeLabel === ASSESSMENT_LABELS.unknown ? '终审 ' : ''
    type MetaSlot = {
      id: string
      palette: BadgePalette
      prefix?: string
      badgeText: string
      plainText: string
      isMono?: boolean
      isPassChip?: boolean
    }
    const slots: MetaSlot[] = [
      verifiedPass
        ? {
            id: 'head',
            palette: 'pass',
            badgeText: `✓ 已验审:${slice.head ?? 'HEAD'}`,
            plainText: slice.head ?? 'HEAD 未知',
            isMono: true,
            isPassChip: true
          }
        : {
            id: 'head',
            palette: 'neutral',
            badgeText: slice.head ?? 'HEAD 未知',
            plainText: slice.head ?? 'HEAD 未知',
            isMono: Boolean(slice.head)
          },
      {
        id: 'verify',
        palette: vTone,
        prefix: verifyPrefix,
        badgeText: verifyLabel,
        plainText: verifyPrefix + verifyLabel
      },
      {
        id: 'review',
        palette: rPalette,
        prefix: reviewPrefix,
        badgeText: judgment.badgeLabel,
        plainText: reviewPrefix + judgment.badgeLabel
      }
    ]
    if (isCircuit) {
      slots.push({ id: 'breaker', palette: 'circuit', badgeText: RETRY_PAUSED_LABEL, plainText: RETRY_PAUSED_LABEL })
    } else if (slice.failures !== null && slice.failures > 0) {
      const text = `连续失败 ${slice.failures}/${CIRCUIT_LIMIT}`
      slots.push({ id: 'breaker', palette: 'warn', badgeText: text, plainText: text })
    }
    if (hasCiReady) {
      const ciPalette: BadgePalette = verifiedPass ? 'pass' : 'warn'
      const text = verifiedPass ? 'CI 通过' : ACCEPTANCE_INCOMPLETE_LABEL
      slots.push({ id: 'delivery', palette: ciPalette, badgeText: text, plainText: text })
    } else if (hasPr) {
      slots.push({ id: 'delivery', palette: 'neutral', badgeText: '已关联 PR', plainText: '已关联 PR' })
    }

    const primaryId = selectPrimaryProofSlot(slots)
    slots.forEach((slot, idx) => {
      if (idx > 0) metaRow.append(document.createTextNode(' · '))
      if (slot.id === primaryId) {
        if (slot.prefix) metaRow.append(document.createTextNode(slot.prefix))
        metaRow.append(renderStatusBadge({
          kind: slot.isPassChip ? StatusBadgeKind.proof : StatusBadgeKind.standard,
          label: slot.badgeText,
          palette: slot.palette,
          mono: slot.isPassChip
        }))
      } else if (slot.id === 'head') {
        metaRow.append(element('span', slot.plainText, slot.isMono ? 'mono' : 'muted'))
      } else {
        metaRow.append(document.createTextNode(slot.plainText))
      }
    })
  }

  headMain.append(titleRow, metaRow)

  const inspectBtn = element('button', '核对证据', 'toolbar-btn worktree-inspect-btn')
  inspectBtn.type = 'button'
  inspectBtn.dataset.action = 'worktree-inspect-evidence'
  inspectBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    ctx.inspectSliceEvidence(sliceKey, inspectBtn)
  })

  head.append(headMain, inspectBtn)
  card.append(head)

  const eventsBox = renderWorktreeEvents(ctx, slice, sliceEvents)
  if (eventsBox) card.append(eventsBox)

  if (members.length) {
    const memberList = element('div', undefined, 'worktree-member-list')
    for (const member of members) {
      memberList.append(makeMemberRow(ctx, member, memberLabels, newestPosts))
    }
    card.append(memberList)
  } else {
    card.append(element('p', '该工作树当前无活跃成员。', 'worktree-empty-members'))
  }

  return card
}

type MembersHostCache = {
  sig: string
  treeEl: HTMLElement
  mainEl: HTMLElement | null
  mainSig: string
  childrenWrapEl: HTMLElement
  unassignedCardEl: HTMLElement
  unassignedListEl: HTMLElement
  memberRows: Map<string, { el: HTMLElement; sig: string }>
  childCards: Map<string, { el: HTMLElement; sig: string; branchEl: HTMLElement | null }>
}

const membersHostCaches = new WeakMap<HTMLElement, MembersHostCache>()

function getMembersHostCache(host: HTMLElement): MembersHostCache {
  let cache = membersHostCaches.get(host)
  if (!cache) {
    const treeEl = element('div', undefined, 'tree-hierarchy')
    const childrenWrapEl = element('div', undefined, 'tree-children')
    const unassignedCardEl = element('section', undefined, 'surface-card worktree-card is-unassigned')
    const head = element('div', undefined, 'worktree-card-head')
    head.append(element('strong', '未归属成员', 'worktree-title'))
    const unassignedListEl = element('div', undefined, 'worktree-member-list')
    unassignedCardEl.append(head, unassignedListEl)
    cache = {
      sig: '',
      treeEl,
      mainEl: null,
      mainSig: '',
      childrenWrapEl,
      unassignedCardEl,
      unassignedListEl,
      memberRows: new Map(),
      childCards: new Map()
    }
    membersHostCaches.set(host, cache)
  }
  return cache
}

function memberRowSignature(
  ctx: SwarmViewContext,
  member: RosterMember,
  memberLabels: Map<string, string>,
  newestPosts: BoardPost[]
): string {
  const { task, target } = memberDelivery(ctx.snapshot, member.key)
  const status = liveMemberBadge(ctx.snapshot, member)
  const label = memberLabels.get(member.key) ?? displayHandle(member)
  const completion = member.state === 'done'
    ? newestPosts.find((p) => p.member === member.key && p.type === 'worker_done') : undefined
  const lastPost = completion ?? newestPosts.find((p) =>
    p.member === member.key ||
    (member.role === 'main' && !p.member && (p.from === '@main' || p.from === '@coordinator'))
  )
  return JSON.stringify([
    member.key,
    member.slice,
    member.role,
    member.state,
    member.retired,
    member.offline ?? false,
    member.jump,
    member.workspaceJumpKey,
    member.engine,
    member.model,
    member.modelEvidence ?? null,
    label,
    status,
    task?.title ?? null,
    task?.summary ?? null,
    target,
    lastPost?.id ?? null,
    lastPost?.body ?? null,
    lastPost?.sequence ?? null,
    lastPost?.round ?? null,
    completion?.outcome ?? null,
    sliceName(ctx.snapshot, member.slice)
  ])
}

function sliceCardSignature(
  ctx: SwarmViewContext,
  slice: Slice,
  memberSigs: readonly string[],
  events: readonly TimelineEvent[]
): string {
  const judgment = resolveSliceReviewJudgment(slice, ctx.snapshot)
  return JSON.stringify([
    slice.key,
    slice.label,
    slice.main,
    slice.head,
    slice.tier,
    slice.stage,
    slice.verify,
    slice.verifyHead,
    slice.crossReview,
    slice.receiptHead,
    slice.failures,
    slice.failuresLowerBound,
    slice.circuitOpen,
    slice.ci,
    slice.baselineStatus,
    slice.reviewRestartRequired,
    slice.mergeRestriction,
    slice.deliveryGaps,
    judgment.kind,
    judgment.badgeLabel,
    resolveSliceStagePalette(slice, ctx.snapshot),
    formatSliceStageSummary(slice, ctx.snapshot),
    ctx.expandedSlices.has(slice.key),
    events.map((ev) => [ev.kind, ev.at, ev.head, ev.round]),
    memberSigs
  ])
}

export function renderMemberLists(ctx: SwarmViewContext, host: HTMLElement, roster: RosterMember[], newestPosts: BoardPost[]) {
  const cache = getMembersHostCache(host)
  const memberLabels = disambiguateMemberLabels(roster)
  const needle = ctx.memberQuery.trim().toLowerCase()

  const matchesMember = (member: RosterMember) => {
    if (!needle) return true
    const { task, target } = memberDelivery(ctx.snapshot, member.key)
    const status = liveMemberBadge(ctx.snapshot, member)
    const label = memberLabels.get(member.key) ?? displayHandle(member)
    const model = member.modelEvidence ? formatModelEvidence(member.modelEvidence).join(' ') : formatEngineModel(member)
    const hay = `${label} ${member.label} ${sliceName(ctx.snapshot, member.slice)} ${member.role} ${member.state} ${status.label} ${model} ${task?.title ?? ''} ${target?.reviewId ?? ''}`.toLowerCase()
    return hay.includes(needle)
  }

  const sortMembers = (list: RosterMember[]) => [...list].sort((a, b) =>
    memberSortRank(a) - memberSortRank(b) ||
    Number(b.role === 'main') - Number(a.role === 'main') ||
    (a.since ?? Number.MAX_SAFE_INTEGER) - (b.since ?? Number.MAX_SAFE_INTEGER) ||
    a.key.localeCompare(b.key)
  )

  const slices = visibleSlices(ctx.snapshot)
  const mainSlice = slices.find((s) => s.main) ?? ctx.snapshot.slices.find((s) => s.main) ?? null
  const childSlices = slices.filter((s) => !s.main)
  const activeMembers = sortMembers(roster.filter((m) => !m.retired && matchesMember(m)))
  const retiredMembers = sortMembers(roster.filter((m) => m.retired && matchesMember(m)))

  const assignedKeys = new Set<string>()
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const allAttachedMain = sortMembers(
    attachedMainMembers(ctx.snapshot)
      .map((m) => rosterByKey.get(m.key) ?? m)
      .filter((m) => !m.retired)
  )
  const attachedMainKeys = new Set(allAttachedMain.map((m) => m.key))
  const mainMembers = activeMembers.filter((m) =>
    attachedMainKeys.has(m.key) || (m.role !== 'main' && mainSlice !== null && m.slice === mainSlice.key)
  )
  const mainMatchesNeedle = !needle ||
    `${mainSlice?.label ?? 'main'} 主控 只读协调 ${mainSlice?.head ?? ''}`.toLowerCase().includes(needle)
  const showMainRoot = Boolean((mainSlice || allAttachedMain.length || mainMembers.length) && (mainMatchesNeedle || mainMembers.length > 0))
  if (showMainRoot) {
    for (const m of mainMembers) assignedKeys.add(m.key)
    for (const m of activeMembers) {
      if (m.role === 'main' && !attachedMainKeys.has(m.key)) assignedKeys.add(m.key)
    }
  }

  const childPlans: Array<{ slice: Slice; members: RosterMember[]; events: TimelineEvent[]; sig: string }> = []
  for (const slice of childSlices) {
    const sliceMembers = activeMembers.filter((m) => !assignedKeys.has(m.key) && m.slice === slice.key)
    const sliceMatchesNeedle = !needle || `${slice.label} ${slice.head ?? ''} ${slice.tier ?? ''}`.toLowerCase().includes(needle)
    if (!sliceMatchesNeedle && !sliceMembers.length) continue
    for (const m of sliceMembers) assignedKeys.add(m.key)
    const events = ctx.snapshot.timeline.filter((ev) => ev.slice === slice.key)
    const memberSigs = sliceMembers.map((m) => memberRowSignature(ctx, m, memberLabels, newestPosts))
    childPlans.push({
      slice,
      members: sliceMembers,
      events,
      sig: sliceCardSignature(ctx, slice, memberSigs, events)
    })
  }

  const unassignedActive = activeMembers.filter((m) => !assignedKeys.has(m.key))
  const hasTreeContent = showMainRoot || childPlans.length > 0 || unassignedActive.length > 0
  const mainMemberSigs = mainMembers.map((m) => memberRowSignature(ctx, m, memberLabels, newestPosts))
  const unassignedSigs = unassignedActive.map((m) => memberRowSignature(ctx, m, memberLabels, newestPosts))
  const retiredSigs = retiredMembers.map((m) => memberRowSignature(ctx, m, memberLabels, newestPosts))

  const nextHostSig = JSON.stringify({
    needle,
    hasTreeContent,
    showMainRoot,
    mainSlice: mainSlice ? sliceCardSignature(ctx, mainSlice, mainMemberSigs, []) : null,
    allAttachedMain: allAttachedMain.map((m) => [m.key, m.state, m.engine, m.model, m.jump]),
    childSigs: childPlans.map((plan) => plan.sig),
    unassignedSigs,
    retiredExpanded: ctx.retiredExpanded || Boolean(needle),
    retiredSigs,
    externalAlertsExpanded: ctx.externalAlertsExpanded,
    externalAlerts: ctx.snapshot.externalAlerts,
    rosterLen: roster.length,
    slicesLen: slices.length
  })

  if (cache.sig === nextHostSig && host.childNodes.length > 0) return
  cache.sig = nextHostSig

  const getOrBuildMemberRow = (member: RosterMember, sig: string): HTMLElement => {
    const existing = cache.memberRows.get(member.key)
    if (existing && existing.sig === sig) return existing.el
    const el = makeMemberRow(ctx, member, memberLabels, newestPosts)
    cache.memberRows.set(member.key, { el, sig })
    return el
  }

  if (!hasTreeContent && !retiredMembers.length && !ctx.snapshot.externalAlerts.length) {
    cache.memberRows.clear()
    cache.childCards.clear()
    replaceViewChildren(host, element('p', roster.length || slices.length ? '没有匹配的成员或工作树。' : '当前运行暂无工作树或活跃成员。', 'empty-inline'))
    return
  }

  const desiredTop: HTMLElement[] = []

  if (hasTreeContent) {
    const treeChildren: HTMLElement[] = []
    if (showMainRoot) {
      const nextMainSig = JSON.stringify([
        mainSlice ? sliceCardSignature(ctx, mainSlice, mainMemberSigs, []) : null,
        allAttachedMain.map((m) => [m.key, m.state, m.engine, m.model, m.jump])
      ])
      if (!cache.mainEl || cache.mainSig !== nextMainSig) {
        cache.mainEl = renderMainRootCard(ctx, mainSlice, mainMembers, allAttachedMain, memberLabels, newestPosts)
        cache.mainSig = nextMainSig
      }
      treeChildren.push(cache.mainEl)
    } else {
      cache.mainEl = null
      cache.mainSig = ''
    }
    if (childPlans.length) {
      const nextWrapClass = showMainRoot ? 'tree-children' : 'worktree-card-list'
      if (cache.childrenWrapEl.className !== nextWrapClass) cache.childrenWrapEl.className = nextWrapClass
      const activeSliceKeys = new Set<string>()
      const desiredChildNodes: HTMLElement[] = []
      for (const plan of childPlans) {
        activeSliceKeys.add(plan.slice.key)
        const cached = cache.childCards.get(plan.slice.key)
        let card: HTMLElement
        if (cached && cached.sig === plan.sig) {
          card = cached.el
        } else {
          card = renderWorktreeCard(ctx, plan.slice, plan.members, memberLabels, newestPosts)
          cache.childCards.set(plan.slice.key, { el: card, sig: plan.sig, branchEl: cached?.branchEl ?? null })
        }
        if (showMainRoot) {
          const entry = cache.childCards.get(plan.slice.key)!
          const branch = entry.branchEl ?? element('div', undefined, 'tree-branch')
          if (card.parentNode !== branch) replaceViewChildren(branch, card)
          entry.branchEl = branch
          desiredChildNodes.push(branch)
        } else {
          desiredChildNodes.push(card)
        }
      }
      for (const key of [...cache.childCards.keys()]) {
        if (!activeSliceKeys.has(key)) cache.childCards.delete(key)
      }
      reconcileKeyedChildren(cache.childrenWrapEl, desiredChildNodes)
      treeChildren.push(cache.childrenWrapEl)
    } else {
      cache.childCards.clear()
    }
    if (unassignedActive.length) {
      reconcileKeyedChildren(
        cache.unassignedListEl,
        unassignedActive.map((member, idx) => getOrBuildMemberRow(member, unassignedSigs[idx]!))
      )
      treeChildren.push(cache.unassignedCardEl)
    }
    reconcileKeyedChildren(cache.treeEl, treeChildren)
    desiredTop.push(cache.treeEl)
  } else {
    cache.mainEl = null
    cache.mainSig = ''
    cache.childCards.clear()
  }

  if (retiredMembers.length) {
    const isOpen = ctx.retiredExpanded || Boolean(needle)
    const divider = element('div', undefined, 'retired-section')
    const header = element('button', undefined, 'retired-toggle')
    header.type = 'button'
    header.dataset.action = 'toggle-retired'
    header.setAttribute('aria-expanded', String(isOpen))
    const label = element('span', undefined, 'retired-label')
    label.append(element('span', '已退出成员'), element('span', String(retiredMembers.length), 'muted'))
    const chevron = element('span', undefined, `chevron${isOpen ? ' is-open' : ''}`)
    chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
    header.append(label, chevron)
    header.addEventListener('click', () => {
      ctx.retiredExpanded = !ctx.retiredExpanded
      renderMemberLists(ctx, host, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
    })
    divider.append(header)
    if (isOpen) {
      const retiredList = element('div', undefined, 'member-list retired-list')
      retiredMembers.forEach((member, idx) => {
        retiredList.append(getOrBuildMemberRow(member, retiredSigs[idx]!))
      })
      divider.append(retiredList)
    }
    desiredTop.push(divider)
  }

  if (ctx.snapshot.externalAlerts.length) {
    const extSection = element('div', undefined, 'retired-section external-alerts-section')
    const header = element('button', undefined, 'retired-toggle')
    header.type = 'button'
    header.dataset.action = 'toggle-external-alerts'
    header.setAttribute('aria-expanded', String(ctx.externalAlertsExpanded))
    const label = element('span', undefined, 'retired-label')
    label.append(element('span', '项目级外部工作树提醒'), element('span', String(ctx.snapshot.externalAlerts.length), 'muted'))
    const chevron = element('span', undefined, `chevron${ctx.externalAlertsExpanded ? ' is-open' : ''}`)
    chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
    header.append(label, chevron)
    header.addEventListener('click', () => {
      ctx.externalAlertsExpanded = !ctx.externalAlertsExpanded
      renderMemberLists(ctx, host, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
    })
    extSection.append(header)
    if (ctx.externalAlertsExpanded) {
      const list = element('ul', undefined, 'external-alert-list')
      for (const item of ctx.snapshot.externalAlerts) {
        const li = element('li', undefined, 'external-alert-row')
        const reason = EXTERNAL_ALERT_REASONS[item.reason]
        const reasonBadge = renderStatusBadge({ label: reason, palette: 'warn' })
        li.append(
          element('strong', item.label),
          element('span', ALERT_LABELS[item.kind], 'muted'),
          reasonBadge
        )
        list.append(li)
      }
      extSection.append(list)
    }
    desiredTop.push(extSection)
  }

  reconcileKeyedChildren(host, desiredTop)
}
