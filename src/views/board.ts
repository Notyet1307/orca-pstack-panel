import { element } from '../frame.ts'
import { chronologicalBoard, displayHandle, normalizedRoster } from '../graph-state.ts'
import type { BoardPost, RosterMember } from '../protocol.ts'
import { appendFormattedText } from '../safe-text.ts'
import type { SwarmViewContext } from './context.ts'
import {
  beeAvatar,
  BOARD_KINDS,
  classifyPostKind,
  describeReviewState,
  formatClock,
  formatHandleLabel,
  formatOutcome,
  iconSvg,
  paletteForHandle,
  postMatchesMemberFilter,
  postReference,
  renderSourceNotice
} from './format.ts'
import type { BoardMemberFilter } from './format.ts'

export type BoardMount = {
  root: HTMLElement
  searchInput: HTMLInputElement
  filterBtn: HTMLButtonElement
  filterHost: HTMLElement
  feedHost: HTMLElement
}

export function createBoardMount(ctx: SwarmViewContext): BoardMount {
  const root = element('div', undefined, 'board-view')
  const searchRow = element('div', undefined, 'search-bar-row')
  const searchWrap = element('div', undefined, 'search-field')
  searchWrap.append(iconSvg('M11 11 L14 14 M7 11.5 A4.5 4.5 0 1 1 7 2.5 A4.5 4.5 0 0 1 7 11.5', 14))
  const searchInput = element('input', undefined, 'search-input')
  searchInput.type = 'search'
  searchInput.placeholder = '搜索消息'
  searchInput.setAttribute('aria-label', '搜索消息')
  searchInput.value = ctx.boardQuery
  searchInput.addEventListener('input', () => {
    ctx.boardQuery = searchInput.value
    if (ctx.boardMount) renderBoardFeed(ctx, ctx.boardMount.feedHost, normalizedRoster(ctx.snapshot), chronologicalBoard(ctx.snapshot))
  })
  searchWrap.append(searchInput)

  const filterBtn = element('button', undefined, 'icon-btn')
  filterBtn.type = 'button'
  filterBtn.setAttribute('aria-label', '筛选消息')
  filterBtn.append(iconSvg('M2.5 4.5 H13.5 M4.5 8 H11.5 M6.5 11.5 H9.5', 15))
  filterBtn.addEventListener('click', () => {
    ctx.boardFiltersOpen = !ctx.boardFiltersOpen
    if (ctx.boardMount) updateBoardMount(ctx, ctx.boardMount)
  })
  searchRow.append(searchWrap, filterBtn)

  const filterHost = element('div', undefined, 'filter-host')
  const feedHost = element('div', undefined, 'board-feed')
  root.append(searchRow, filterHost, feedHost)
  return { root, searchInput, filterBtn, filterHost, feedHost }
}

export function updateBoardMount(ctx: SwarmViewContext, mount: BoardMount) {
  const roster = normalizedRoster(ctx.snapshot)
  const allPosts = chronologicalBoard(ctx.snapshot)
  if (mount.searchInput.value !== ctx.boardQuery) mount.searchInput.value = ctx.boardQuery
  const hasActiveFilter = Boolean(ctx.boardMemberFilter || ctx.boardTaskFilter || ctx.boardKindFilter !== 'all')
  mount.filterBtn.className = `icon-btn${ctx.boardFiltersOpen || hasActiveFilter ? ' is-active' : ''}`
  mount.filterBtn.setAttribute('aria-expanded', String(ctx.boardFiltersOpen))

  mount.filterHost.replaceChildren()
  if (ctx.boardFiltersOpen || hasActiveFilter) {
    const panel = element('div', undefined, 'filter-panel')
    if (ctx.boardTaskFilter) {
      const taskGroup = element('div', undefined, 'filter-chips')
      const taskChip = element('button', `任务：${ctx.boardTaskFilter.label} ×`, 'filter-chip is-selected')
      taskChip.type = 'button'
      taskChip.setAttribute('aria-label', `清除任务筛选 ${ctx.boardTaskFilter.label}`)
      taskChip.addEventListener('click', () => {
        ctx.boardTaskFilter = null
        updateBoardMount(ctx, mount)
      })
      taskGroup.append(taskChip)
      panel.append(taskGroup)
    }

    const kindGroup = element('div', undefined, 'filter-chips')
    for (const item of BOARD_KINDS) {
      const chip = element('button', item.label, `filter-chip${ctx.boardKindFilter === item.id ? ' is-selected' : ''}`)
      chip.type = 'button'
      chip.setAttribute('aria-pressed', String(ctx.boardKindFilter === item.id))
      chip.addEventListener('click', () => {
        ctx.boardKindFilter = item.id
        updateBoardMount(ctx, mount)
      })
      kindGroup.append(chip)
    }
    panel.append(kindGroup)

    const memberOptions: BoardMemberFilter[] = []
    const seenKeys = new Set<string>()
    const labelCounts = new Map<string, number>()
    const addParticipant = (key: string, label: string, isMain: boolean) => {
      if (seenKeys.has(key)) return
      seenKeys.add(key)
      const count = (labelCounts.get(label) ?? 0) + 1
      labelCounts.set(label, count)
      memberOptions.push({ key, label: count > 1 ? `${label} (${count})` : label, isMain })
    }
    for (const member of roster) {
      const label = displayHandle(member)
      const hasPosts = allPosts.some((p) => postMatchesMemberFilter(p, { key: member.key, label, isMain: member.role === 'main' }))
      if (hasPosts) addParticipant(member.key, label, member.role === 'main')
    }
    if (ctx.boardMemberFilter && !seenKeys.has(ctx.boardMemberFilter.key)) {
      addParticipant(ctx.boardMemberFilter.key, ctx.boardMemberFilter.label, ctx.boardMemberFilter.isMain)
    }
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
          updateBoardMount(ctx, mount)
        })
        memberGroup.append(chip)
      }
      panel.append(memberGroup)
    }
    mount.filterHost.append(panel)
  }

  renderBoardFeed(ctx, mount.feedHost, roster, allPosts)
}

export function renderBoard(ctx: SwarmViewContext) {
  if (ctx.boardMount && ctx.contentEl.contains(ctx.boardMount.root)) {
    ctx.syncSourceNotice()
    updateBoardMount(ctx, ctx.boardMount)
    return
  }
  ctx.contentEl.replaceChildren()
  const notice = renderSourceNotice(ctx.snapshot)
  if (notice) ctx.contentEl.append(notice)
  ctx.boardMount = createBoardMount(ctx)
  ctx.contentEl.append(ctx.boardMount.root)
  updateBoardMount(ctx, ctx.boardMount)
}

export function renderBoardFeed(ctx: SwarmViewContext, host: HTMLElement, roster: RosterMember[], allPosts: BoardPost[]) {
  host.replaceChildren()
  const needle = ctx.boardQuery.trim().toLowerCase()
  const filtered = allPosts.filter((post) => {
    if (ctx.boardTaskFilter && post.taskId !== ctx.boardTaskFilter.id) return false
    if (ctx.boardKindFilter !== 'all' && classifyPostKind(post) !== ctx.boardKindFilter) return false
    if (ctx.boardMemberFilter && !postMatchesMemberFilter(post, ctx.boardMemberFilter)) return false
    if (needle) {
      const fromLabel = formatHandleLabel(post.from, post.member, roster)
      const toLabel = formatHandleLabel(post.to, post.recipient, roster)
      const hay = `${fromLabel} ${toLabel} ${post.subject} ${post.body} ${post.type} ${post.outcome ?? ''}`.toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })

  if (!filtered.length) {
    host.append(element('p', allPosts.length ? '没有符合筛选条件的消息。' : '当前运行暂无消息或终审记录。', 'empty-inline'))
    return
  }

  filtered.forEach((post) => {
    const article = element('article', undefined, 'board-post')
    const fromLabel = formatHandleLabel(post.from, post.member, roster)
    const toLabel = formatHandleLabel(post.to, post.recipient, roster)
    const palette = paletteForHandle(post.from, post.member, roster)
    article.append(beeAvatar(palette, { size: 22 }))

    const right = element('div', undefined, 'post-content')
    const head = element('div', undefined, 'post-head')
    const route = element('div', undefined, 'post-route')
    route.append(element('strong', fromLabel), element('span', ' → ', 'muted'), element('span', toLabel, 'muted'))
    if (post.kind === 'review' || post.kind === 'unlock') {
      const desc = describeReviewState({
        status: post.type,
        verdict: post.outcome,
        reasonCode: post.reasonCode,
        round: post.round,
        head: post.head,
        tamperKind: post.tamperKind,
        unlock: post.unlock
      })
      const pill = element('span', desc.label, `outcome-pill is-${desc.tone}`)
      pill.dataset.tone = desc.tone
      route.append(pill)
    } else {
      const out = formatOutcome(post.outcome, post)
      if (out) {
        const pill = element('span', out.label, `outcome-pill is-${out.tone}`)
        pill.dataset.tone = out.tone
        route.append(pill)
      }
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

    const fullText = post.body || post.subject
    const isLong = !post.truncated && (fullText.length > 260 || fullText.split('\n').length > 5)
    const expanded = ctx.expandedPosts.has(post.id)
    const bodyWrap = element('div', undefined, `post-body-wrap${isLong && !expanded ? ' is-clamped' : ''}`)
    if (post.subject && post.body && post.subject !== post.type && !post.body.startsWith(post.subject)) {
      bodyWrap.append(element('p', post.subject, 'post-subject'))
    }
    appendFormattedText(bodyWrap, fullText)
    right.append(bodyWrap)

    if (post.truncated) {
      right.append(element('span', '仅载入片段', 'truncated-tag'))
    } else if (isLong) {
      const toggle = element('button', expanded ? '收起' : '展开全文', 'link-btn')
      toggle.type = 'button'
      toggle.addEventListener('click', () => {
        if (ctx.expandedPosts.has(post.id)) ctx.expandedPosts.delete(post.id)
        else ctx.expandedPosts.add(post.id)
        renderBoardFeed(ctx, host, roster, allPosts)
      })
      right.append(toggle)
    }

    article.append(right)
    host.append(article)
  })
}
