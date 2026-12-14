import { beePaletteFor } from './bees.ts'
import type { BeePaletteName } from './bees.ts'
import { taskOutcome } from './protocol.ts'
import type { AgentState, BoardPost, Role, RosterMember, Snapshot, SwarmTask } from './protocol.ts'
export { taskOutcome } from './protocol.ts'
export type { TaskOutcome } from './protocol.ts'

export type TabId = 'overview' | 'board' | 'members' | 'graph'
export type PlaybackStatus = 'live' | 'paused' | 'playing'
export type GraphMode = 'hive' | 'mentions'
export type GraphPacing = 'even' | 'realtime'
export type GraphSpeed = 0.5 | 1 | 2
export type DialogState = 'closed' | 'open' | 'submitting'

export type UiState = {
  tab: TabId
  playback: PlaybackStatus
  cursor: number
  postCount: number
  mode: GraphMode
  hideInactive: boolean
  expandAll: boolean
  pacing: GraphPacing
  speed: GraphSpeed
  selectedNodeId: string | null
  unlockDialog: DialogState
}

export type UiAction =
  | { type: 'switchTab'; tab: TabId }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'tick' }
  | { type: 'stepBack' }
  | { type: 'stepForward' }
  | { type: 'jumpStart' }
  | { type: 'scrub'; cursor: number }
  | { type: 'snapshot'; postCount: number }
  | { type: 'setMode'; mode: GraphMode }
  | { type: 'setHideInactive'; value: boolean }
  | { type: 'setExpandAll'; value: boolean }
  | { type: 'setPacing'; pacing: GraphPacing }
  | { type: 'setSpeed'; speed: GraphSpeed }
  | { type: 'selectNode'; nodeId: string | null }
  | { type: 'reconcileSelection'; visibleNodeIds: readonly string[] }
  | { type: 'unlockOpen' }
  | { type: 'unlockCancel' }
  | { type: 'unlockSubmit' }
  | { type: 'unlockSettled' }

export function initialUiState(postCount = 0, defaultTab: TabId = 'overview'): UiState {
  const safeCount = Math.max(0, Math.floor(postCount))
  return {
    tab: defaultTab,
    playback: 'live',
    cursor: safeCount,
    postCount: safeCount,
    mode: 'mentions',
    hideInactive: false,
    expandAll: false,
    pacing: 'even',
    speed: 1,
    selectedNodeId: null,
    unlockDialog: 'closed'
  }
}

export function reduceUiState(state: UiState, action: UiAction): UiState {
  switch (action.type) {
    case 'switchTab': {
      if (state.unlockDialog !== 'closed' || action.tab === state.tab) return state
      const playback = action.tab !== 'graph' && state.playback === 'playing' ? 'paused' : state.playback
      return { ...state, tab: action.tab, playback }
    }
    case 'play': {
      if (state.unlockDialog !== 'closed' || state.tab !== 'graph' || state.postCount <= 0) return state
      const cursor = state.cursor >= state.postCount ? 0 : state.cursor
      return { ...state, cursor, playback: 'playing' }
    }
    case 'pause': {
      if (state.playback !== 'playing') return state
      return { ...state, playback: 'paused' }
    }
    case 'tick': {
      if (state.unlockDialog !== 'closed' || state.tab !== 'graph' || state.playback !== 'playing') return state
      if (state.cursor >= state.postCount) return { ...state, cursor: state.postCount, playback: 'live' }
      const nextCursor = state.cursor + 1
      return { ...state, cursor: nextCursor, playback: nextCursor >= state.postCount ? 'live' : 'playing' }
    }
    case 'stepBack': {
      if (state.unlockDialog !== 'closed' || state.tab !== 'graph') return state
      const cursor = Math.max(0, state.cursor - 1)
      return { ...state, cursor, playback: cursor === state.postCount ? 'live' : 'paused' }
    }
    case 'stepForward': {
      if (state.unlockDialog !== 'closed' || state.tab !== 'graph') return state
      const cursor = Math.min(state.postCount, state.cursor + 1)
      return { ...state, cursor, playback: cursor === state.postCount ? 'live' : 'paused' }
    }
    case 'jumpStart': {
      if (state.unlockDialog !== 'closed' || state.tab !== 'graph') return state
      return { ...state, cursor: 0, playback: state.postCount === 0 ? 'live' : 'paused' }
    }
    case 'scrub': {
      if (state.unlockDialog !== 'closed' || state.tab !== 'graph') return state
      const cursor = Math.max(0, Math.min(state.postCount, Math.floor(action.cursor)))
      return { ...state, cursor, playback: cursor === state.postCount ? 'live' : 'paused' }
    }
    case 'snapshot': {
      const postCount = Math.max(0, Math.floor(action.postCount))
      const cursor = state.playback === 'live' ? postCount : Math.min(state.cursor, postCount)
      const playback: PlaybackStatus = postCount === 0
        ? 'live'
        : state.playback === 'playing' && cursor >= postCount
          ? 'live'
          : state.playback
      const selectedNodeId = postCount === 0 ? null : state.selectedNodeId
      return { ...state, postCount, cursor, playback, selectedNodeId }
    }
    case 'setMode':
      return state.mode === action.mode ? state : { ...state, mode: action.mode, selectedNodeId: null }
    case 'setHideInactive':
      return state.hideInactive === action.value ? state : { ...state, hideInactive: action.value }
    case 'setExpandAll':
      return state.expandAll === action.value ? state : { ...state, expandAll: action.value }
    case 'setPacing':
      return { ...state, pacing: action.pacing }
    case 'setSpeed':
      return { ...state, speed: action.speed }
    case 'selectNode': {
      if (state.unlockDialog !== 'closed') return state
      if (action.nodeId === null || state.selectedNodeId === action.nodeId) {
        return { ...state, selectedNodeId: null }
      }
      if (state.tab !== 'graph' || state.postCount === 0) return state
      return { ...state, selectedNodeId: action.nodeId }
    }
    case 'reconcileSelection': {
      if (state.selectedNodeId === null) return state
      return action.visibleNodeIds.includes(state.selectedNodeId) ? state : { ...state, selectedNodeId: null }
    }
    case 'unlockOpen': {
      if (state.unlockDialog !== 'closed') return state
      return {
        ...state,
        unlockDialog: 'open',
        playback: state.playback === 'playing' ? 'paused' : state.playback
      }
    }
    case 'unlockCancel': {
      if (state.unlockDialog !== 'open') return state
      return { ...state, unlockDialog: 'closed' }
    }
    case 'unlockSubmit': {
      if (state.unlockDialog !== 'open') return state
      return { ...state, unlockDialog: 'submitting' }
    }
    case 'unlockSettled': {
      if (state.unlockDialog !== 'submitting') return state
      return { ...state, unlockDialog: 'closed' }
    }
  }
}

export function computeStepDelayMs(
  posts: readonly { offsetMs: number }[],
  cursor: number,
  pacing: GraphPacing,
  speed: GraphSpeed
): number {
  if (pacing === 'even' || cursor <= 0 || cursor >= posts.length) {
    return Math.round(900 / speed)
  }
  const delta = Math.max(0, posts[cursor].offsetMs - posts[cursor - 1].offsetMs)
  const scaled = Math.round(delta / speed)
  return Math.max(180, Math.min(2400, scaled || Math.round(450 / speed)))
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rem = seconds % 60
  if (minutes < 60) return rem ? `${minutes} 分 ${rem} 秒` : `${minutes} 分`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return remMin ? `${hours} 小时 ${remMin} 分` : `${hours} 小时`
}

export function chronologicalBoard(snapshot: Snapshot): BoardPost[] {
  return [...snapshot.board].sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0))
}

export function normalizedRoster(snapshot: Snapshot): RosterMember[] {
  const sliceNames = new Map(snapshot.slices.map((s) => [s.key, s.label]))
  const selectedRunObj = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const byKey = new Map<string, RosterMember>()

  if (snapshot.selectedRun) {
    for (const row of snapshot.roster) byKey.set(row.key, row)
    const hasMain = [...byKey.values()].some((m) => m.role === 'main')
    const mentionsMain = snapshot.board.some((p) => p.from === '@main' || p.to === '@main' || p.from === '@coordinator' || p.to === '@coordinator')
    if (!hasMain && mentionsMain) {
      const retiredRun = selectedRunObj?.retired === true || (byKey.size > 0 && [...byKey.values()].every((m) => m.retired))
      byKey.set('synthetic:coordinator', {
        key: 'synthetic:coordinator',
        slice: '',
        role: 'main',
        label: 'main',
        engine: null,
        model: null,
        state: 'unknown',
        since: selectedRunObj?.at ?? snapshot.at,
        retired: retiredRun,
        jump: null
      })
    }
    return [...byKey.values()]
  }

  for (const member of snapshot.members) {
    byKey.set(member.key, {
      ...member,
      label: sliceNames.get(member.slice) ?? '工作树',
      retired: false
    })
  }
  for (const row of snapshot.roster) {
    const existing = byKey.get(row.key)
    if (existing) {
      const role: Role = existing.role === 'reviewer' || row.role === 'reviewer'
        ? 'reviewer'
        : existing.role !== 'member' && row.role === 'member'
          ? existing.role
          : row.role
      const jump = existing.jump === 'terminal' || row.jump === 'terminal'
        ? 'terminal'
        : existing.jump ?? row.jump
      byKey.set(row.key, {
        ...row,
        role,
        engine: row.engine ?? existing.engine,
        model: row.model ?? existing.model,
        state: existing.state !== 'unknown' ? existing.state : row.state,
        since: row.since ?? existing.since,
        retired: existing.retired && row.retired,
        jump
      })
    } else {
      byKey.set(row.key, row)
    }
  }
  const hasMain = [...byKey.values()].some((m) => m.role === 'main')
  const mainSlice = snapshot.slices.find((s) => s.main)
  const mentionsMain = snapshot.board.some((p) => p.from === '@main' || p.to === '@main' || p.from === '@coordinator' || p.to === '@coordinator')
  if (!hasMain && (mainSlice || mentionsMain)) {
    const allRetired = byKey.size > 0 && [...byKey.values()].every((m) => m.retired) && !mainSlice
    byKey.set('synthetic:coordinator', {
      key: 'synthetic:coordinator',
      slice: mainSlice?.key ?? '',
      role: 'main',
      label: mainSlice?.label ?? 'main',
      engine: null,
      model: null,
      state: 'unknown',
      since: snapshot.at,
      retired: allRetired,
      jump: null
    })
  }
  return [...byKey.values()]
}

export function displayHandle(member: Pick<RosterMember, 'role' | 'label'>): string {
  if (member.role === 'main') return '主管'
  const clean = member.label.replace(/^@+/, '').trim()
  if (member.role === 'reviewer') return clean ? `${clean} · 终审` : '终审方'
  if (member.role === 'watch-pr') return 'PR 监听'
  return clean || '成员'
}

export type GraphSceneNode = {
  id: string
  label: string
  filterTerm: string
  kind: 'member' | 'task'
  role: Role | 'task'
  palette: BeePaletteName
  status: AgentState | 'retired'
  sleeping: boolean
  active: boolean
  postedWithoutMention: boolean
  broadcastCount: number
  x: number
  y: number
  width: number
  height: number
}

export type GraphSceneEdge = {
  id: string
  from: string
  to: string
  kind: 'mention' | 'broadcast' | 'assignment' | 'dependency'
  count: number
}

export type GraphScene = {
  width: number
  height: number
  nodes: GraphSceneNode[]
  edges: GraphSceneEdge[]
  visiblePostCount: number
  totalPostCount: number
  spanMs: number
  activePostId: string | null
}

function isBroadcastTarget(to: string): boolean {
  const lower = to.toLowerCase()
  return lower === '@all' || lower === '@project' || lower === '@broadcast' || lower === 'all'
}

function estimatePillWidth(label: string, isMember: boolean, hasBadge: boolean): number {
  let units = 0
  for (const ch of label) units += ch.charCodeAt(0) > 0x7f ? 1.65 : 0.92
  const textPx = Math.min(180, Math.ceil(units * 7.8))
  return Math.max(isMember ? 128 : 112, (isMember ? 52 : 30) + textPx + (hasBadge ? 44 : 16))
}

function layoutRows<T extends { width: number }>(items: T[], canvasWidth: number, gap: number): T[][] {
  const maxRowWidth = canvasWidth - 64
  const rows: T[][] = []
  let current: T[] = []
  let currentWidth = 0
  for (const item of items) {
    const nextWidth = current.length ? currentWidth + gap + item.width : item.width
    if (current.length && nextWidth > maxRowWidth) {
      rows.push(current)
      current = [item]
      currentWidth = item.width
    } else {
      current.push(item)
      currentWidth = nextWidth
    }
  }
  if (current.length) rows.push(current)
  return rows
}

function placeRow(row: GraphSceneNode[], canvasWidth: number, y: number, gap: number, dip = false) {
  const totalWidth = row.reduce((sum, item) => sum + item.width, 0) + Math.max(0, row.length - 1) * gap
  let cursorX = (canvasWidth - totalWidth) / 2
  for (let i = 0; i < row.length; i += 1) {
    const item = row[i]
    item.x = cursorX + item.width / 2
    item.y = y + (dip && row.length > 2 && i > 0 && i < row.length - 1 ? 24 : 0)
    cursorX += item.width + gap
  }
}

function resolveGraphEndpoint(
  memberKey: string | null,
  handleStr: string,
  roster: readonly RosterMember[],
  byKey: Map<string, RosterMember>,
  mainNode: RosterMember | undefined
): string | null {
  if (memberKey && byKey.has(memberKey)) return memberKey
  const normalized = handleStr.replace(/^@/, '').toLowerCase()
  if ((normalized === 'main' || normalized === 'coordinator') && mainNode) return mainNode.key
  for (const member of roster) {
    if (member.role === normalized || displayHandle(member).toLowerCase() === normalized) return member.key
  }
  return null
}

export function graphHandoffPosts(snapshot: Snapshot): BoardPost[] {
  const roster = normalizedRoster(snapshot)
  const byKey = new Map(roster.map((m) => [m.key, m]))
  const mainNode = roster.find((m) => m.role === 'main')
  return chronologicalBoard(snapshot).filter((post) => {
    if (post.kind !== 'inbox') return false
    const fromId = resolveGraphEndpoint(post.member, post.from, roster, byKey, mainNode)
    if (!fromId) return false
    if (isBroadcastTarget(post.to)) return true
    const toId = resolveGraphEndpoint(post.recipient, post.to, roster, byKey, mainNode)
    return Boolean(toId && toId !== fromId)
  })
}

export function graphTimelinePosts(snapshot: Snapshot): { id: string; offsetMs: number }[] {
  const posts = graphHandoffPosts(snapshot)
  const firstAt = posts[0]?.at ?? 0
  return posts.map((post) => ({ id: post.id, offsetMs: Math.max(0, post.at - firstAt) }))
}

export function buildGraphScene(snapshot: Snapshot, state: UiState): GraphScene {
  const posts = graphHandoffPosts(snapshot)
  const totalPostCount = posts.length
  const visibleCount = Math.max(0, Math.min(totalPostCount, state.cursor))
  const visiblePosts = posts.slice(0, visibleCount)
  const activePostId = visibleCount > 0 ? visiblePosts[visibleCount - 1].id : null
  const roster = normalizedRoster(snapshot)
  const byKey = new Map(roster.map((m) => [m.key, m]))
  const mainNode = roster.find((m) => m.role === 'main')
  const spanMs = posts.length >= 2 ? Math.max(0, posts[posts.length - 1].at - posts[0].at) : 0

  const activeNodeIds = new Set<string>()
  const mentionCounts = new Map<string, { from: string; to: string; count: number }>()
  const broadcastBySender = new Map<string, number>()
  const postedWithoutMention = new Set<string>()

  for (const post of visiblePosts) {
    const fromId = resolveGraphEndpoint(post.member, post.from, roster, byKey, mainNode)
    if (!fromId) continue
    activeNodeIds.add(fromId)
    if (isBroadcastTarget(post.to)) {
      broadcastBySender.set(fromId, (broadcastBySender.get(fromId) ?? 0) + 1)
      continue
    }
    const toId = resolveGraphEndpoint(post.recipient, post.to, roster, byKey, mainNode)
    if (!toId || toId === fromId) {
      postedWithoutMention.add(fromId)
      continue
    }
    activeNodeIds.add(toId)
    const edgeKey = `${fromId}->${toId}`
    const prev = mentionCounts.get(edgeKey)
    if (prev) prev.count += 1
    else mentionCounts.set(edgeKey, { from: fromId, to: toId, count: 1 })
  }

  let memberList = roster.filter((member) => {
    if (!state.hideInactive) return true
    if (activeNodeIds.has(member.key)) return true
    if (!member.retired && (member.state === 'working' || member.state === 'waiting')) return true
    return false
  })
  if (!memberList.length && mainNode) memberList = [mainNode]
  else if (!memberList.length && roster.length) memberList = [roster[0]]

  const memberIds = new Set(memberList.map((m) => m.key))
  const edges: GraphSceneEdge[] = []

  for (const { from, to, count } of mentionCounts.values()) {
    if (memberIds.has(from) && memberIds.has(to)) {
      edges.push({ id: `m:${from}:${to}`, from, to, kind: 'mention', count })
    }
  }

  if (state.expandAll) {
    for (const [from, count] of broadcastBySender.entries()) {
      if (!memberIds.has(from)) continue
      for (const target of memberList) {
        if (target.key === from) continue
        edges.push({ id: `b:${from}:${target.key}`, from, to: target.key, kind: 'broadcast', count })
      }
    }
  }

  const taskNodes: SwarmTask[] = state.mode === 'hive'
    ? snapshot.tasks.filter((t) => !state.hideInactive || t.members.some((id) => memberIds.has(id)) || taskOutcome(t) !== 'passed')
    : []
  const taskIds = new Set(taskNodes.map((t) => t.id))

  if (state.mode === 'hive') {
    for (const task of taskNodes) {
      for (const memberId of task.members) {
        if (memberIds.has(memberId)) {
          edges.push({ id: `a:${memberId}:${task.id}`, from: memberId, to: task.id, kind: 'assignment', count: 1 })
        }
      }
      for (const dep of task.dependsOn) {
        if (taskIds.has(dep) && dep !== task.id) {
          edges.push({ id: `d:${dep}:${task.id}`, from: dep, to: task.id, kind: 'dependency', count: 1 })
        }
      }
    }
  }

  const width = 860
  const nodes: GraphSceneNode[] = []
  const sortedMembers = [...memberList].sort((a, b) => Number(b.role === 'main') - Number(a.role === 'main'))

  const makeMemberNode = (member: RosterMember, x: number, y: number): GraphSceneNode => {
    const label = displayHandle(member)
    const broadcastCount = !state.expandAll ? (broadcastBySender.get(member.key) ?? 0) : 0
    return {
      id: member.key,
      label,
      filterTerm: member.role === 'main' ? '@main' : `@${member.role}`,
      kind: 'member',
      role: member.role,
      palette: beePaletteFor(member.role, `${member.role}:${member.label}:${member.key}`),
      status: member.retired ? 'retired' : member.state,
      sleeping: member.role === 'main' && member.state !== 'working',
      active: activeNodeIds.has(member.key) || (!member.retired && member.state === 'working'),
      postedWithoutMention: postedWithoutMention.has(member.key),
      broadcastCount,
      x,
      y,
      width: estimatePillWidth(label, true, broadcastCount > 0),
      height: 40
    }
  }

  let height = 320
  if (state.mode === 'mentions' || taskNodes.length === 0) {
    if (sortedMembers.length === 1) {
      nodes.push(makeMemberNode(sortedMembers[0], width / 2, 140))
      height = 280
    } else if (sortedMembers.length > 1) {
      const top = makeMemberNode(sortedMembers[0], width / 2, 62)
      nodes.push(top)
      const others = sortedMembers.slice(1).map((m) => makeMemberNode(m, 0, 0))
      const rows = layoutRows(others, width, 24)
      let y = 192
      for (const row of rows) {
        placeRow(row, width, y, 24, rows.length === 1)
        y += 88
      }
      nodes.push(...others)
      height = Math.max(290, y + 20)
    }
  } else {
    const memberNodes = sortedMembers.map((m) => makeMemberNode(m, 0, 0))
    const memberRows = layoutRows(memberNodes, width, 22)
    let y = 58
    for (const row of memberRows) {
      placeRow(row, width, y, 22, false)
      y += 74
    }
    nodes.push(...memberNodes)
    const taskSceneNodes: GraphSceneNode[] = taskNodes.map((task) => {
      const shortLabel = task.title.length > 18 ? `${task.title.slice(0, 17)}…` : task.title
      const outcome = taskOutcome(task)
      return {
        id: task.id,
        label: shortLabel,
        filterTerm: task.title,
        kind: 'task',
        role: 'task',
        palette: 'sky',
        status: outcome === 'failed' ? 'blocked' : outcome === 'passed' ? 'done' : 'working',
        sleeping: false,
        active: outcome === 'active',
        postedWithoutMention: false,
        broadcastCount: 0,
        x: 0,
        y: 0,
        width: estimatePillWidth(shortLabel, false, false),
        height: 36
      }
    })
    const taskRows = layoutRows(taskSceneNodes, width, 20)
    y += 42
    for (const row of taskRows) {
      placeRow(row, width, y, 20, false)
      y += 66
    }
    nodes.push(...taskSceneNodes)
    height = Math.max(330, y + 18)
  }

  return {
    width,
    height,
    nodes,
    edges,
    visiblePostCount: visibleCount,
    totalPostCount,
    spanMs,
    activePostId
  }
}
