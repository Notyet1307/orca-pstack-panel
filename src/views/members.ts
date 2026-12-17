import { element } from '../frame.ts'
import { attachedMainMembers, displayHandle, normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT } from '../protocol.ts'
import type { BoardPost, RosterMember, Slice, TimelineEvent } from '../protocol.ts'
import type { SwarmViewContext } from './context.ts'
import {
  ALERT_LABELS,
  ASSESSMENT_LABELS,
  clipPathLine,
  disambiguateMemberLabels,
  EVENT_LABELS,
  formatDateTime,
  formatEngineModel,
  formatRoleEngineChip,
  formatSliceStageSummary,
  iconSvg,
  isReadOnlyMainSlice,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  isUnattachedMainMember,
  memberSortRank,
  memberStatusBadge,
  newestBoard,
  paletteToSemanticTone,
  postReference,
  resolveMemberStatePalette,
  resolveReviewBadgePalette,
  resolveRoleChipVariant,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  ROLE_LABELS,
  sliceName,
  statusGlyphForTone,
  verifyBadgeTone,
  visibleSlices
} from './format.ts'
import type { SemanticTone } from './format.ts'
import { createGlassButtonGroup, enhanceGlassSearchField } from './glass.ts'
import type { GlassButtonGroupItem, SearchFieldHandle } from './glass.ts'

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

export function renderMembers(ctx: SwarmViewContext) {
  if (ctx.membersMount && ctx.contentEl.contains(ctx.membersMount.root)) {
    if (ctx.membersMount.searchInput.value !== ctx.memberQuery) ctx.membersMount.searchInput.value = ctx.memberQuery
    ctx.membersMount.searchField.sync()
    renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
    return
  }
  ctx.contentEl.replaceChildren()
  ctx.membersMount = createMembersMount(ctx)
  ctx.contentEl.append(ctx.membersMount.root)
  renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), newestBoard(ctx.snapshot))
}

function memberSemanticTone(member: RosterMember): SemanticTone {
  if (member.retired) return 'neutral'
  if (member.state === 'working') return 'active'
  if (member.state === 'blocked') return 'danger'
  return 'neutral'
}

function makeJumpButton(ctx: SwarmViewContext, member: RosterMember, extraClass?: string): HTMLButtonElement | null {
  if (!member.jump || member.retired) return null
  const cls = extraClass ? `ghost-btn ${extraClass}` : 'ghost-btn'
  const focusBtn = element('button', member.jump === 'terminal' ? '定位终端' : '打开工作区', cls)
  focusBtn.type = 'button'
  const revision = ctx.snapshot.revision
  focusBtn.addEventListener('click', async (event) => {
    event?.stopPropagation()
    focusBtn.disabled = true
    try {
      const res = await orca.plugin.request('swarm.focus', { revision, key: member.key })
      ctx.setStatus(res.result === 'unavailable' ? '终端或工作区已不可用。' : '')
    } catch {
      ctx.setStatus('定位失败。终端或工作区不可用。')
    } finally {
      focusBtn.disabled = false
    }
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

  const tone = memberSemanticTone(member)
  const glyphEl = element('span', statusGlyphForTone(tone), `member-status-glyph status-glyph is-${tone}`)
  glyphEl.setAttribute('aria-hidden', 'true')
  row.append(glyphEl)

  const info = element('div', undefined, 'member-info')
  const top = element('div', undefined, 'member-top')
  const titleGroup = element('div', undefined, 'member-title-group')
  const task = ctx.snapshot.tasks.find((t) => t.members.includes(member.key))
  const status = memberStatusBadge(member)
  const label = memberLabels.get(member.key) ?? displayHandle(member)
  const unattached = isUnattachedMainMember(member)

  const filterBtn = element('button', label, 'member-handle-btn')
  filterBtn.type = 'button'
  filterBtn.dataset.action = 'filter-member'
  filterBtn.title = `在交接记录中筛选 ${label}`
  filterBtn.addEventListener('click', () => {
    ctx.boardMemberFilter = { key: member.key, label, isMain: member.role === 'main' }
    ctx.boardTaskFilter = null
    ctx.boardHandoffMode = 'all'
    ctx.boardFiltersOpen = true
    ctx.dispatch({ type: 'switchTab', tab: 'board' })
  })

  const statusPalette = resolveMemberStatePalette(status.tone)
  const statusPill = element(
    'span',
    status.label,
    `member-state is-${status.tone}${statusPalette !== status.tone ? ` is-${statusPalette}` : ''}`
  )
  statusPill.dataset.memberState = status.tone
  statusPill.dataset.palette = statusPalette

  const roleVariant = resolveRoleChipVariant(member.role, member)
  const roleStateClass = tone === 'active' ? ' is-active' : tone === 'danger' ? ' is-danger' : ''
  const roleChip = element('span', formatRoleEngineChip(member), `role-chip role-${roleVariant}${roleStateClass}`)
  roleChip.dataset.roleVariant = roleVariant
  titleGroup.append(filterBtn, statusPill, roleChip)

  const lastPost = newestPosts.find((p) =>
    p.member === member.key ||
    (member.role === 'main' && !p.member && (p.from === '@main' || p.from === '@coordinator'))
  )
  const seq = lastPost ? postReference(lastPost) : null
  const modelMeta = unattached ? '主控会话未附着' : formatEngineModel(member)
  const metaEl = element('span', undefined, 'member-meta muted')
  metaEl.append(document.createTextNode(modelMeta))
  if (seq) {
    metaEl.append(document.createTextNode(' · '), element('span', seq, seq.startsWith('#') ? 'mono' : undefined))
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

  const focusBtn = makeJumpButton(ctx, member)
  if (focusBtn) {
    actionItems.push({
      button: focusBtn,
      iconPath: member.jump === 'terminal'
        ? 'M3.5 5.5 L6.5 8 L3.5 10.5 M8 10.5 H12.5'
        : 'M2.5 4.5 H6.5 L8 6 H13.5 V12 H2.5 Z',
      iconSize: 12
    })
  }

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
  details.open = ctx.expandedSlices.has(slice.key)
  details.addEventListener('toggle', () => {
    if (details.open) ctx.expandedSlices.add(slice.key)
    else ctx.expandedSlices.delete(slice.key)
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

  const stagePalette = mainSlice ? resolveSliceStagePalette(mainSlice) : 'neutral'
  const stageTone = paletteToSemanticTone(stagePalette)
  const attachedMain = allAttachedMain[0] ?? null
  const headTone: SemanticTone = attachedMain?.state === 'working'
    ? 'active'
    : attachedMain?.state === 'blocked'
      ? 'danger'
      : stageTone

  const head = element('div', undefined, 'worktree-card-head')
  const headInfo = element('div', undefined, 'tree-root-info')
  const titleRow = element('div', undefined, 'worktree-title-row')
  const rootStageBadge = element('span', mainSlice ? formatSliceStageSummary(mainSlice) : '只读协调', `sb-badge is-${stagePalette}`)
  rootStageBadge.dataset.palette = stagePalette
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
      const status = memberStatusBadge(attachedMain)
      const mainTone = memberSemanticTone(attachedMain)
      const mainStatePalette = resolveMemberStatePalette(status.tone)
      const mainRoleVariant = resolveRoleChipVariant(attachedMain.role, attachedMain)
      const mainRoleStateClass = mainTone === 'active' ? ' is-active' : mainTone === 'danger' ? ' is-danger' : ''
      const mainRoleChip = element('span', formatRoleEngineChip(attachedMain), `role-chip role-${mainRoleVariant}${mainRoleStateClass}`)
      mainRoleChip.dataset.roleVariant = mainRoleVariant
      const mainStatusPill = element(
        'span',
        status.label,
        `member-state is-${status.tone}${mainStatePalette !== status.tone ? ` is-${mainStatePalette}` : ''}`
      )
      mainStatusPill.dataset.memberState = status.tone
      mainStatusPill.dataset.palette = mainStatePalette
      metaRow.append(
        mainRoleChip,
        document.createTextNode(' · '),
        mainStatusPill
      )
    } else {
      metaRow.append(element('span', '主控会话未附着', 'muted'))
    }
  } else if (mainSlice) {
    const judgment = resolveSliceReviewJudgment(mainSlice)
    const vTone = verifyBadgeTone(mainSlice)
    const rPalette = resolveReviewBadgePalette(mainSlice)
    const vBadge = element('span', ASSESSMENT_LABELS[mainSlice.verify], `sb-badge is-${vTone}`)
    vBadge.dataset.palette = vTone
    const rBadge = element('span', judgment.badgeLabel, `sb-badge is-${rPalette}`)
    rBadge.dataset.palette = rPalette
    if (mainSlice.head) metaRow.append(document.createTextNode(' · '))
    metaRow.append(
      document.createTextNode('验证 '),
      vBadge,
      document.createTextNode(' · 终审 '),
      rBadge
    )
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
    inspectBtn.addEventListener('click', () => ctx.inspectSliceEvidence(mainSlice.key, inspectBtn))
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

  const judgment = resolveSliceReviewJudgment(slice)
  const readOnly = isReadOnlyMainSlice(slice)
  const sliceEvents = ctx.snapshot.timeline.filter((ev) => ev.slice === slice.key)
  const hasCiReady = sliceEvents.some((ev) => ev.kind === 'ci-ready')
  const hasPr = sliceEvents.some((ev) => ev.kind === 'pr')
  const isCircuit = isSliceCircuitOpen(slice)
  const verifiedPass = isSliceVerifiedPass(slice)
  const stagePalette = resolveSliceStagePalette(slice)
  const stageTone = paletteToSemanticTone(stagePalette)

  const head = element('div', undefined, 'worktree-card-head')
  const headMain = element('button', undefined, 'worktree-head-trigger')
  headMain.type = 'button'
  headMain.dataset.action = 'worktree-head-inspect'
  headMain.addEventListener('click', () => ctx.inspectSliceEvidence(slice.key, headMain))

  const titleRow = element('div', undefined, 'worktree-title-row')
  titleRow.append(
    element('span', statusGlyphForTone(stageTone), `status-glyph is-${stagePalette}`),
    element('strong', slice.label, 'worktree-title')
  )
  if (slice.tier) {
    titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))
  }
  const stageBadge = element('span', formatSliceStageSummary(slice), `sb-badge is-${stagePalette}`)
  stageBadge.dataset.palette = stagePalette
  titleRow.append(stageBadge)

  const metaRow = element('div', undefined, 'worktree-meta-row')
  if (readOnly) {
    metaRow.append(
      element('span', slice.head ? `HEAD ${slice.head}` : 'HEAD 未知', slice.head ? 'mono' : 'muted'),
      document.createTextNode(' · 只读协调')
    )
  } else {
    if (verifiedPass) {
      const passChip = element('span', `✓ 已验审:${slice.head ?? 'HEAD'}`, 'proof-chip is-pass mono')
      passChip.dataset.palette = 'pass'
      metaRow.append(passChip)
    } else {
      metaRow.append(element('span', slice.head ?? 'HEAD 未知', slice.head ? 'mono' : 'muted'))
    }
    const vTone = verifyBadgeTone(slice)
    const rPalette = resolveReviewBadgePalette(slice)
    const vBadge = element('span', ASSESSMENT_LABELS[slice.verify], `sb-badge is-${vTone}`)
    vBadge.dataset.palette = vTone
    const rBadge = element('span', judgment.badgeLabel, `sb-badge is-${rPalette}`)
    rBadge.dataset.palette = rPalette
    metaRow.append(
      document.createTextNode(' · 验证 '),
      vBadge,
      document.createTextNode(' · 终审 '),
      rBadge
    )
    if (isCircuit) {
      const circuitBadge = element('span', '已熔断', 'sb-badge is-circuit')
      circuitBadge.dataset.palette = 'circuit'
      metaRow.append(document.createTextNode(' · '), circuitBadge)
    } else if (slice.failures !== null && slice.failures > 0) {
      const failBadge = element('span', `连续失败 ${slice.failures}/${CIRCUIT_LIMIT}`, 'sb-badge is-warn')
      failBadge.dataset.palette = 'warn'
      metaRow.append(document.createTextNode(' · '), failBadge)
    }
    if (hasCiReady) {
      const ciPalette = verifiedPass ? 'pass' : 'active'
      const ciBadge = element('span', 'CI 就绪', `sb-badge is-${ciPalette}`)
      ciBadge.dataset.palette = ciPalette
      metaRow.append(document.createTextNode(' · '), ciBadge)
    } else if (hasPr) {
      const prBadge = element('span', '已关联 PR', 'sb-badge is-active')
      prBadge.dataset.palette = 'active'
      metaRow.append(document.createTextNode(' · '), prBadge)
    }
  }

  headMain.append(titleRow, metaRow)

  const inspectBtn = element('button', '核对证据', 'toolbar-btn worktree-inspect-btn')
  inspectBtn.type = 'button'
  inspectBtn.dataset.action = 'worktree-inspect-evidence'
  inspectBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    ctx.inspectSliceEvidence(slice.key, inspectBtn)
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

export function renderMemberLists(ctx: SwarmViewContext, host: HTMLElement, roster: RosterMember[], newestPosts: BoardPost[]) {
  host.replaceChildren()
  const memberLabels = disambiguateMemberLabels(roster)
  const needle = ctx.memberQuery.trim().toLowerCase()

  const matchesMember = (member: RosterMember) => {
    if (!needle) return true
    const task = ctx.snapshot.tasks.find((t) => t.members.includes(member.key))
    const status = memberStatusBadge(member)
    const label = memberLabels.get(member.key) ?? displayHandle(member)
    const hay = `${label} ${member.label} ${sliceName(ctx.snapshot, member.slice)} ${member.role} ${member.state} ${status.label} ${formatEngineModel(member)} ${task?.title ?? ''}`.toLowerCase()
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

  const childCards: HTMLElement[] = []
  for (const slice of childSlices) {
    const sliceMembers = activeMembers.filter((m) => !assignedKeys.has(m.key) && m.slice === slice.key)
    const sliceMatchesNeedle = !needle || `${slice.label} ${slice.head ?? ''} ${slice.tier ?? ''}`.toLowerCase().includes(needle)
    if (!sliceMatchesNeedle && !sliceMembers.length) continue
    for (const m of sliceMembers) assignedKeys.add(m.key)
    childCards.push(renderWorktreeCard(ctx, slice, sliceMembers, memberLabels, newestPosts))
  }

  const unassignedActive = activeMembers.filter((m) => !assignedKeys.has(m.key))
  const hasTreeContent = showMainRoot || childCards.length > 0 || unassignedActive.length > 0

  if (!hasTreeContent && !retiredMembers.length && !ctx.snapshot.externalAlerts.length) {
    host.append(element('p', roster.length || slices.length ? '没有匹配的成员或工作树。' : '当前运行暂无工作树或活跃成员。', 'empty-inline'))
    return
  }

  if (hasTreeContent) {
    const tree = element('div', undefined, 'tree-hierarchy')
    if (showMainRoot) {
      tree.append(renderMainRootCard(ctx, mainSlice, mainMembers, allAttachedMain, memberLabels, newestPosts))
    }
    if (childCards.length) {
      const childrenWrap = element('div', undefined, showMainRoot ? 'tree-children' : 'worktree-card-list')
      for (const card of childCards) {
        const branch = showMainRoot ? element('div', undefined, 'tree-branch') : null
        if (branch) {
          branch.append(card)
          childrenWrap.append(branch)
        } else {
          childrenWrap.append(card)
        }
      }
      tree.append(childrenWrap)
    }
    if (unassignedActive.length) {
      const card = element('section', undefined, 'surface-card worktree-card is-unassigned')
      const head = element('div', undefined, 'worktree-card-head')
      head.append(element('strong', '未归属成员', 'worktree-title'))
      card.append(head)
      const memberList = element('div', undefined, 'worktree-member-list')
      for (const member of unassignedActive) {
        memberList.append(makeMemberRow(ctx, member, memberLabels, newestPosts))
      }
      card.append(memberList)
      tree.append(card)
    }
    host.append(tree)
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
      renderMemberLists(ctx, host, roster, newestPosts)
    })
    divider.append(header)
    if (isOpen) {
      const retiredList = element('div', undefined, 'member-list retired-list')
      for (const member of retiredMembers) retiredList.append(makeMemberRow(ctx, member, memberLabels, newestPosts))
      divider.append(retiredList)
    }
    host.append(divider)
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
      renderMemberLists(ctx, host, roster, newestPosts)
    })
    extSection.append(header)
    if (ctx.externalAlertsExpanded) {
      const list = element('ul', undefined, 'external-alert-list')
      for (const item of ctx.snapshot.externalAlerts) {
        const li = element('li', undefined, 'external-alert-row')
        const reason = item.reason === 'shared-worktree' ? '归属不唯一' : '不属于本运行'
        const reasonBadge = element('span', reason, 'sb-badge is-warn')
        reasonBadge.dataset.palette = 'warn'
        li.append(
          element('strong', item.label),
          element('span', ALERT_LABELS[item.kind], 'muted'),
          reasonBadge
        )
        list.append(li)
      }
      extSection.append(list)
    }
    host.append(extSection)
  }
}
