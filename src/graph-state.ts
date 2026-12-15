import { taskOutcome } from './protocol.ts'
import type { Member, Role, RosterMember, Snapshot } from './protocol.ts'
export { taskOutcome } from './protocol.ts'
export type { TaskOutcome } from './protocol.ts'

export type TabId = 'progress' | 'board' | 'members'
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

function isLiveMainMember(member: Member): boolean {
  if (member.role !== 'main') return false
  if (member.state === 'done') return false
  return Boolean(member.engine || member.model || member.state !== 'unknown' || member.jump === 'terminal')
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
  const existingIsLive = !existing.retired && existing.state !== 'done'
  return {
    ...row,
    slice: existing.slice || row.slice,
    label: row.label || existing.label,
    role,
    engine: existingIsLive ? (existing.engine ?? row.engine) : (row.engine ?? existing.engine),
    model: existingIsLive ? (existing.model ?? row.model) : (row.model ?? existing.model),
    state: existing.state !== 'unknown' ? existing.state : row.state,
    since: existing.since ?? row.since,
    retired: existing.retired && row.retired,
    jump
  }
}

export function normalizedRoster(snapshot: Snapshot): RosterMember[] {
  const sliceNames = new Map(snapshot.slices.map((s) => [s.key, s.label]))
  const mainSlice = snapshot.slices.find((s) => s.main)
  const selectedRunObj = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const byKey = new Map<string, RosterMember>()

  if (snapshot.selectedRun) {
    const liveMains = snapshot.members.filter(isLiveMainMember)
    for (const member of liveMains) {
      byKey.set(member.key, {
        ...member,
        label: sliceNames.get(member.slice) ?? 'main',
        retired: false
      })
    }
    const hasLiveMain = liveMains.length > 0
    for (const row of snapshot.roster) {
      const existing = byKey.get(row.key)
      if (existing) {
        byKey.set(row.key, mergeRosterIntoLive(existing, row))
      } else if (hasLiveMain && row.role === 'main') {
        const isSyntheticOrUnattached = row.key === 'synthetic:coordinator' ||
          (!row.engine && !row.model && row.state === 'unknown')
        if (isSyntheticOrUnattached) continue
        byKey.set(row.key, row.state === 'done' || row.retired ? { ...row, retired: true } : row)
      } else {
        byKey.set(row.key, row)
      }
    }
    const hasMain = [...byKey.values()].some((m) => m.role === 'main')
    const mentionsMain = snapshot.board.some((p) => p.from === '@main' || p.to === '@main' || p.from === '@coordinator' || p.to === '@coordinator')
    if (!hasMain && mentionsMain) {
      const retiredRun = selectedRunObj?.retired === true || (byKey.size > 0 && [...byKey.values()].every((m) => m.retired))
      byKey.set('synthetic:coordinator', {
        key: 'synthetic:coordinator',
        slice: mainSlice?.key ?? '',
        role: 'main',
        label: mainSlice?.label ?? 'main',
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
      label: sliceNames.get(member.slice) ?? (member.role === 'main' ? 'main' : '工作树'),
      retired: false
    })
  }
  const hasLiveMain = [...byKey.values()].some((m) => isLiveMainMember(m))
  for (const row of snapshot.roster) {
    const existing = byKey.get(row.key)
    if (existing) {
      byKey.set(row.key, mergeRosterIntoLive(existing, row))
    } else if (hasLiveMain && row.role === 'main' && (row.state === 'done' || row.retired)) {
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
