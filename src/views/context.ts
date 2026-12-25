import type { UiAction, UiState } from '../graph-state.ts'
import type { BoardPost, CanvasIntent, PostDetail, Snapshot } from '../protocol.ts'
import type { unlockConfirmation } from '../unlock-ui.ts'
import type { BoardMount } from './board.ts'
import type { BoardKindFilter, BoardMemberFilter } from './format.ts'
import type { InspectedStageState, InspectorHeadComparison, OnDemandInspectorState } from './lg-fusion-model.ts'
import type { MembersMount } from './members.ts'
import type { PopoverController } from './popover.ts'
import type { ProgressMount } from './progress.ts'
import type { SwarmSurfaceId } from './surface.ts'
import type { TaskSelection } from './task-detail.ts'

export type DrawerFocusTarget = {
  el: HTMLElement | null
  action: string | null
  sliceKey: string | null
  taskId?: string | null
}

export type RoutesReturnState = {
  mode: 'default' | 'evidence' | 'source'
  pinned: boolean
  drawerWasOpen: boolean
  inspectorState: OnDemandInspectorState
}

export type ProgressFilter = 'all' | 'pending' | 'active' | 'passed' | 'reported' | 'verified' | 'merged' | 'unfinished' | 'unconfirmed'

export type SwarmViewContext = {
  readonly surface: SwarmSurfaceId
  readonly canOpenCanvas: boolean
  snapshot: Snapshot
  ui: UiState
  readonly contentEl: HTMLElement
  readonly unlock: ReturnType<typeof unlockConfirmation>
  readonly popover: PopoverController
  retiredExpanded: boolean
  externalAlertsExpanded: boolean
  archivedProgressExpanded: boolean
  worktreesFoldOpen: boolean | null
  queueCollapsed: boolean | null
  progressFilter: ProgressFilter
  taskSelection: TaskSelection
  inspectedStage: InspectedStageState | null
  readonly stageToggleOverrides: Map<string, boolean>
  boardFiltersOpen: boolean
  boardHandoffMode: 'key' | 'all'
  boardQuery: string
  memberQuery: string
  boardMemberFilter: BoardMemberFilter | null
  boardTaskFilter: { ids: string[]; label: string } | null
  boardKindFilter: BoardKindFilter
  inspectorState: OnDemandInspectorState
  inspectorMode: 'default' | 'evidence' | 'source' | 'routes'
  inspectorPinned: boolean
  inspectorSliceKey: string | null
  inspectorDrawerOpen: boolean
  drawerReturnFocus: DrawerFocusTarget | null
  sourcePost: BoardPost | null
  sourcePostDetail: PostDetail | null
  sourcePostLoading: boolean
  sourcePostHeadComparison: InspectorHeadComparison | null
  routesTaskId: string | null
  routesReturnState: RoutesReturnState | null
  routesReturnFocus: DrawerFocusTarget | null
  readonly expandedSlices: Set<string>
  readonly expandedPosts: Set<string>
  readonly expandedProgressChains: Set<string>
  readonly expandedActiveSlices: Set<string>
  readonly expandedPassedSlices: Set<string>
  progressMount: ProgressMount | null
  boardMount: BoardMount | null
  membersMount: MembersMount | null
  isDrawerViewport(): boolean
  setStatus(text: string): void
  dispatch(action: UiAction, skipRender?: boolean): void
  renderActiveTab(): void
  renderInspector(): void
  syncInspectorContext(): void
  inspectSliceEvidence(sliceKey: string | null, triggerEl?: HTMLElement | null): void
  openInspectorDefault(triggerEl?: HTMLElement | null): void
  closeInspectorDrawer(restoreFocus?: boolean): void
  closeInspector(restoreFocus?: boolean): void
  openWorktreesFold(opts?: { expandExternalAlerts?: boolean; focusMemberKey?: string }): void
  syncSourceNotice(): void
  openCanvas(intent?: CanvasIntent): Promise<void>
  openReport(key: string): Promise<void>
  openRoutes(taskId?: string, triggerEl?: HTMLElement | null): void
  closeRoutes(restoreFocus?: boolean): void
  openPostDetail(post: BoardPost, headComparison?: InspectorHeadComparison | null, triggerEl?: HTMLElement | null): Promise<void>
}
