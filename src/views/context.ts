import type { UiAction, UiState } from '../graph-state.ts'
import type { Snapshot } from '../protocol.ts'
import type { unlockConfirmation } from '../unlock-ui.ts'
import type { BoardMount } from './board.ts'
import type { BoardKindFilter, BoardMemberFilter } from './format.ts'
import type { GraphMount } from './graph.ts'
import type { MembersMount } from './members.ts'
import type { SwarmSurfaceId } from './surface.ts'

export type SwarmViewContext = {
  readonly surface: SwarmSurfaceId
  snapshot: Snapshot
  ui: UiState
  readonly contentEl: HTMLElement
  readonly unlock: ReturnType<typeof unlockConfirmation>
  tasksExpanded: boolean
  retiredExpanded: boolean
  boardFiltersOpen: boolean
  boardQuery: string
  memberQuery: string
  boardMemberFilter: BoardMemberFilter | null
  boardTaskFilter: { id: string; label: string } | null
  boardKindFilter: BoardKindFilter
  sidebarEvidenceSlice: string | null
  sidebarTasksExpanded: boolean
  sidebarHandoffMode: 'key' | 'all'
  readonly expandedSlices: Set<string>
  readonly expandedPosts: Set<string>
  graphMount: GraphMount | null
  boardMount: BoardMount | null
  membersMount: MembersMount | null
  setStatus(text: string): void
  dispatch(action: UiAction, skipRender?: boolean): void
  renderActiveTab(): void
  syncSourceNotice(): void
  openCanvas(): Promise<void>
}
