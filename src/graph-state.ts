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
  return Boolean(member.engine || member.model || member.state !== 'unknown' || member.jump === 'terminal')
}

function mergeLiveMainIntoRoster(
  byKey: Map<string, RosterMember>,
  member: Member,
  sliceNames: Map<string, string>
) {
  const label = sliceNames.get(member.slice) ?? 'main'
  const existingByKey = byKey.get(member.key)
  if (existingByKey) {
    byKey.set(member.key, {
      ...existingByKey,
      slice: member.slice || existingByKey.slice,
      label: existingByKey.label || label,
      role: 'main',
      engine: member.engine ?? existingByKey.engine,
      model: member.model ?? existingByKey.model,
      state: member.state !== 'unknown' ? member.state : existingByKey.state,
      since: member.since ?? existingByKey.since,
      retired: false,
      jump: member.jump === 'terminal' ? 'terminal' : (member.jump ?? existingByKey.jump)
    })
    return
  }

  const existingMain = [...byKey.values()].find((m) => m.role === 'main')
  if (existingMain) {
    const isSyntheticOrUnattached = existingMain.key === 'synthetic:coordinator' ||
      (!existingMain.engine && !existingMain.model && existingMain.state === 'unknown')
    if (isSyntheticOrUnattached) {
      byKey.delete(existingMain.key)
      byKey.set(member.key, { ...member, label, retired: false })
    } else {
      byKey.set(existingMain.key, {
        ...existingMain,
        slice: existingMain.slice || member.slice,
        engine: member.engine ?? existingMain.engine,
        model: member.model ?? existingMain.model,
        state: member.state !== 'unknown' ? member.state : existingMain.state,
        since: member.since ?? existingMain.since,
        retired: false,
        jump: member.jump === 'terminal' ? 'terminal' : (existingMain.jump ?? member.jump)
      })
    }
    return
  }

  byKey.set(member.key, { ...member, label, retired: false })
}

export function normalizedRoster(snapshot: Snapshot): RosterMember[] {
  const sliceNames = new Map(snapshot.slices.map((s) => [s.key, s.label]))
  const mainSlice = snapshot.slices.find((s) => s.main)
  const selectedRunObj = snapshot.selectedRun ? snapshot.runs.find((r) => r.id === snapshot.selectedRun) ?? null : null
  const byKey = new Map<string, RosterMember>()

  if (snapshot.selectedRun) {
    for (const row of snapshot.roster) byKey.set(row.key, row)
    for (const member of snapshot.members) {
      if (isLiveMainMember(member)) {
        mergeLiveMainIntoRoster(byKey, member, sliceNames)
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
