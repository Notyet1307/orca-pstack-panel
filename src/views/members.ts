import { element } from '../frame.ts'
import { chronologicalBoard, displayHandle, normalizedRoster } from '../graph-state.ts'
import type { BoardPost, RosterMember } from '../protocol.ts'
import type { SwarmViewContext } from './context.ts'
import {
  beeAvatar,
  iconSvg,
  memberPalette,
  memberStatusBadge,
  postReference,
  renderSourceNotice,
  ROLE_LABELS,
  sliceName
} from './format.ts'

export type MembersMount = {
  root: HTMLElement
  searchInput: HTMLInputElement
  listHost: HTMLElement
}

export function createMembersMount(ctx: SwarmViewContext): MembersMount {
  const root = element('div', undefined, 'members-view')
  const searchWrap = element('div', undefined, 'search-field search-full')
  searchWrap.append(iconSvg('M11 11 L14 14 M7 11.5 A4.5 4.5 0 1 1 7 2.5 A4.5 4.5 0 0 1 7 11.5', 14))
  const searchInput = element('input', undefined, 'search-input')
  searchInput.type = 'search'
  searchInput.placeholder = '搜索成员'
  searchInput.setAttribute('aria-label', '搜索成员')
  searchInput.value = ctx.memberQuery
  searchInput.addEventListener('input', () => {
    ctx.memberQuery = searchInput.value
    if (ctx.membersMount) renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), chronologicalBoard(ctx.snapshot))
  })
  searchWrap.append(searchInput)
  const listHost = element('div', undefined, 'members-host')
  root.append(searchWrap, listHost)
  return { root, searchInput, listHost }
}

export function renderMembers(ctx: SwarmViewContext) {
  if (ctx.membersMount && ctx.contentEl.contains(ctx.membersMount.root)) {
    ctx.syncSourceNotice()
    if (ctx.membersMount.searchInput.value !== ctx.memberQuery) ctx.membersMount.searchInput.value = ctx.memberQuery
    renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), chronologicalBoard(ctx.snapshot))
    return
  }
  ctx.contentEl.replaceChildren()
  const notice = renderSourceNotice(ctx.snapshot)
  if (notice) ctx.contentEl.append(notice)
  ctx.membersMount = createMembersMount(ctx)
  ctx.contentEl.append(ctx.membersMount.root)
  renderMemberLists(ctx, ctx.membersMount.listHost, normalizedRoster(ctx.snapshot), chronologicalBoard(ctx.snapshot))
}

export function renderMemberLists(ctx: SwarmViewContext, host: HTMLElement, roster: RosterMember[], posts: BoardPost[]) {
  host.replaceChildren()
  const needle = ctx.memberQuery.trim().toLowerCase()
  const matches = (member: RosterMember) => {
    if (!needle) return true
    const task = ctx.snapshot.tasks.find((t) => t.members.includes(member.key))
    const status = memberStatusBadge(member)
    const hay = `@${displayHandle(member)} ${member.label} ${member.role} ${member.state} ${status.label} ${member.engine ?? ''} ${member.model ?? ''} ${task?.title ?? ''}`.toLowerCase()
    return hay.includes(needle)
  }

  const active = roster.filter((m) => !m.retired && matches(m)).sort((a, b) => Number(b.role === 'main') - Number(a.role === 'main'))
  const retired = roster.filter((m) => m.retired && matches(m))

  const makeMemberCard = (member: RosterMember) => {
    const row = element('article', undefined, `member-row${member.retired ? ' is-retired' : ''}`)
    const sleeping = member.role === 'main' && member.state !== 'working'
    row.append(beeAvatar(memberPalette(member), { size: 28, sleeping, retired: member.retired }))

    const info = element('div', undefined, 'member-info')
    const top = element('div', undefined, 'member-top')
    const titleGroup = element('div', undefined, 'member-title-group')
    const task = ctx.snapshot.tasks.find((t) => t.members.includes(member.key))
    const roleSubtitle = member.role === 'main' ? ROLE_LABELS.main : (task?.title || member.label || ROLE_LABELS[member.role])
    const status = memberStatusBadge(member)
    const statusPill = element('span', status.label, `member-state is-${status.tone}`)
    statusPill.dataset.memberState = status.tone
    titleGroup.append(
      element('strong', displayHandle(member), 'member-handle'),
      statusPill,
      element('span', roleSubtitle, 'member-role muted')
    )

    const memberPosts = posts.filter((p) => p.member === member.key || (member.role === 'main' && !p.member && (p.from === '@main' || p.from === '@coordinator')))
    const lastPost = memberPosts.at(-1)
    const seq = lastPost ? postReference(lastPost) : null
    const modelMeta = [member.engine, member.model].filter(Boolean).join('/') || (member.role === 'main' ? '主管' : '引擎未知')
    const metaEl = element('span', undefined, 'member-meta muted')
    metaEl.append(document.createTextNode(modelMeta))
    if (seq) {
      metaEl.append(document.createTextNode(' · '), element('span', seq, seq.startsWith('#') ? 'mono' : undefined))
    }
    top.append(titleGroup, metaEl)
    info.append(top)

    const summaryText = lastPost?.body || task?.summary || `${sliceName(ctx.snapshot, member.slice)} · ${status.label}`
    info.append(element('p', summaryText, 'member-summary'))

    if (member.jump && !member.retired) {
      const focusBtn = element('button', member.jump === 'terminal' ? '定位终端' : '打开工作区', 'ghost-btn')
      focusBtn.type = 'button'
      const revision = ctx.snapshot.revision
      focusBtn.addEventListener('click', async () => {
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
      info.append(focusBtn)
    }

    row.append(info)
    return row
  }

  if (!active.length && !retired.length) {
    host.append(element('p', roster.length ? '没有匹配的成员。' : '暂无可确认的成员。', 'empty-inline'))
    return
  }

  if (active.length) {
    const activeList = element('div', undefined, 'member-list')
    for (const member of active) activeList.append(makeMemberCard(member))
    host.append(activeList)
  }

  if (retired.length) {
    const divider = element('div', undefined, 'retired-section')
    const header = element('button', undefined, 'retired-toggle')
    header.type = 'button'
    header.setAttribute('aria-expanded', String(ctx.retiredExpanded))
    const label = element('span', undefined, 'retired-label')
    label.append(element('span', '已结束'), element('span', String(retired.length), 'muted'))
    const chevron = element('span', undefined, `chevron${ctx.retiredExpanded ? ' is-open' : ''}`)
    chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
    header.append(label, chevron)
    header.addEventListener('click', () => {
      ctx.retiredExpanded = !ctx.retiredExpanded
      renderMemberLists(ctx, host, roster, posts)
    })
    divider.append(header)
    if (ctx.retiredExpanded) {
      const retiredList = element('div', undefined, 'member-list retired-list')
      for (const member of retired) retiredList.append(makeMemberCard(member))
      divider.append(retiredList)
    }
    host.append(divider)
  }
}
