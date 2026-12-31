import { taskOutcome } from './protocol.ts'
import type { Member, Role, RosterMember, Snapshot } from './protocol.ts'
export { taskOutcome } from './protocol.ts'
export type { TaskOutcome } from './protocol.ts'

export type TabId = 'progress' | 'board'
export type DialogState = 'closed' | 'open' | 'submitting'

export type UiState = {
  tab: TabId
  unlockDialog: DialogState
}

export type UiAction =
  | { type: 'switchTab'; tab: TabId }
  | { type: 'unlockOpen' }
  | { type: 'unlockCancel' }
  | { type: 'unlockSubmit' }
  | { type: 'unlockSettled' }

export function initialUiState(defaultTab: TabId = 'progress'): UiState {
  return {
    tab: defaultTab,
    unlockDialog: 'closed'
  }
}

export function reduceUiState(state: UiState, action: UiAction): UiState {
  switch (action.type) {
    case 'switchTab': {
      if (state.unlockDialog !== 'closed' || action.tab === state.tab) return state
      return { ...state, tab: action.tab }
    }
    case 'unlockOpen': {
      if (state.unlockDialog !== 'closed') return state
      return { ...state, unlockDialog: 'open' }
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

export function chronologicalBoard(snapshot: Snapshot) {
  return [...snapshot.board].sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0))
}

function isAttachedMainSource(member: Member): boolean {
  if (member.role !== 'main') return false
  return Boolean(member.engine || member.model || member.state !== 'unknown' || member.jump === 'terminal')
}

export function attachedMainMembers(snapshot: Snapshot): RosterMember[] {
  if (snapshot.runs.some((run) => run.id === snapshot.selectedRun && run.retired)) return []
  const sliceNames = new Map(snapshot.slices.map((s) => [s.key, s.label]))
  const rosterByKey = new Map(snapshot.roster.map((r) => [r.key, r]))
  const out: RosterMember[] = []
  const seen = new Set<string>()
  for (const member of snapshot.members) {
    if (!isAttachedMainSource(member) || seen.has(member.key)) continue
    seen.add(member.key)
    const matched = rosterByKey.get(member.key)
    const activity = member.state === 'unknown' ? matched ?? member : member
    out.push({
      ...member,
      label: matched?.label || sliceNames.get(member.slice) || 'main',
      state: activity.state,
      ...(activity.offline && { offline: true }),
      ...(activity.activityUnverified && { activityUnverified: true }),
      since: member.since ?? matched?.since ?? null,
      jump: member.jump === 'terminal' ? 'terminal' : (member.jump ?? matched?.jump ?? null),
      retired: false
    })
  }
  return out
}

export function isExecuting(member: Pick<Member, 'state' | 'offline' | 'activityUnverified'>) {
  return member.state === 'working' && !member.offline && !member.activityUnverified
}

export function mainActivity(snapshot: Snapshot) {
  const members = attachedMainMembers(snapshot)
  const observed = members.length ? members : snapshot.roster.filter((member) => member.role === 'main')
  const working = members.some(isExecuting)
  const finished = observed.length > 0 && observed.every((member) => member.state === 'done')
  const identified = observed.length || snapshot.runs.some((run) =>
    run.coordinatorKnown && (!snapshot.selectedRun || run.id === snapshot.selectedRun))
  return {
    members, working, label: working ? '主控执行中' : finished ? '主控已结束'
      : identified ? '主控会话可识别' : '主控会话未附着'
  }
}

function mergeRosterIntoLive(existing: RosterMember, row: RosterMember): RosterMember {
  const role: Role = existing.role === 'reviewer' || row.role === 'reviewer'
    ? 'reviewer'
    : existing.role !== 'member' && row.role === 'member'
      ? existing.role
      : row.role
  const jump = existing.jump === 'terminal' || row.jump === 'terminal'
    ? 'terminal'
    : existing.jump ?? row.jump
  return {
    ...row,
    slice: existing.slice || row.slice,
    label: row.label || existing.label,
    role,
    state: existing.state !== 'unknown' ? existing.state : row.state,
    activityUnverified: existing.state !== 'unknown' ? existing.activityUnverified : row.activityUnverified,
    offline: existing.state !== 'unknown' ? existing.offline : row.offline,
    since: existing.since ?? row.since,
    retired: existing.retired && row.retired,
    workspaceJumpKey: existing.workspaceJumpKey ?? row.workspaceJumpKey,
    jump
  }
}

export function normalizedRoster(snapshot: Snapshot): RosterMember[] {
  const sliceNames = new Map(snapshot.slices.map((s) => [s.key, s.label]))
  const mainSlice = snapshot.slices.find((s) => s.main)
  const selectedRunObj = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const attachedMains = attachedMainMembers(snapshot)
  const attachedMainKeys = new Set(attachedMains.map((m) => m.key))
  const byKey = new Map<string, RosterMember>()

  for (const main of attachedMains) {
    byKey.set(main.key, main)
  }

  if (snapshot.selectedRun) {
    for (const row of snapshot.roster) {
      const existing = byKey.get(row.key)
      if (existing) {
        byKey.set(row.key, mergeRosterIntoLive(existing, row))
      } else if (row.role === 'main') {
        const isSyntheticOrUnattached = row.key === 'synthetic:coordinator' ||
          (!row.engine && !row.model && row.state === 'unknown')
        if (attachedMainKeys.size > 0 && isSyntheticOrUnattached) continue
        byKey.set(row.key, { ...row, retired: true })
      } else {
        byKey.set(row.key, row)
      }
    }
    const hasActiveMain = attachedMainKeys.size > 0
    const mentionsMain = snapshot.board.some((p) => p.from === '@main' || p.to === '@main' || p.from === '@coordinator' || p.to === '@coordinator')
    if (!hasActiveMain && mentionsMain && !byKey.has('synthetic:coordinator')) {
      const retiredRun = selectedRunObj?.retired === true || (byKey.size > 0 && [...byKey.values()].every((m) => m.retired))
      if (![...byKey.values()].some((m) => m.role === 'main')) {
        byKey.set('synthetic:coordinator', {
          key: 'synthetic:coordinator',
          slice: mainSlice?.key ?? '',
          role: 'main',
          label: mainSlice?.label ?? 'main',
          engine: null,
          model: null,
          state: 'unknown',
          since: null,
          retired: retiredRun,
          jump: null
        })
      }
    }
    return [...byKey.values()]
  }

  for (const member of snapshot.members) {
    if (byKey.has(member.key)) continue
    byKey.set(member.key, {
      ...member,
      label: sliceNames.get(member.slice) ?? (member.role === 'main' ? 'main' : '工作树'),
      retired: false
    })
  }
  for (const row of snapshot.roster) {
    const existing = byKey.get(row.key)
    if (existing) {
      byKey.set(row.key, mergeRosterIntoLive(existing, row))
    } else if (row.role === 'main') {
      const isSyntheticOrUnattached = row.key === 'synthetic:coordinator' ||
        (!row.engine && !row.model && row.state === 'unknown')
      if (attachedMainKeys.size > 0 && isSyntheticOrUnattached) continue
      byKey.set(row.key, { ...row, retired: true })
    } else {
      byKey.set(row.key, row)
    }
  }
  const hasMain = [...byKey.values()].some((m) => m.role === 'main')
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
      since: null,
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
