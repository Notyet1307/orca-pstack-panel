import { mountSwarmView } from './views/app.ts'
import { CANVAS_SURFACE } from './views/canvas.ts'
import { SIDEBAR_SURFACE } from './views/sidebar.ts'
import type { SwarmSurfaceId } from './views/surface.ts'

export {
  assessmentTone,
  BLOCKED_THREAD_NODE_CAP,
  buildBoardThreads,
  buildDispatchGroups,
  buildKeyHandoffPlan,
  clipPathLine,
  describeBoardReviewPost,
  describeReviewState,
  disambiguateMemberLabels,
  formatClock,
  formatDispatchHeaderCounter,
  formatEngineModel,
  formatHandleLabel,
  formatOutcome,
  formatRoleEngineChip,
  formatSliceStageSummary,
  hasSliceLiveRunEvidence,
  HEALTHY_THREAD_NODE_CAP,
  headerStatus,
  isDirtyWorktreeInProgress,
  isReadOnlyMainSlice,
  isSliceCircuitOpen,
  isSliceVerifiedPass,
  isUnattachedMainMember,
  KEY_THREAD_LIMIT,
  memberSortRank,
  memberStatusBadge,
  newestBoard,
  nextStepSuggestion,
  paletteToSemanticTone,
  pickKeyHandoffs,
  pickPrimarySituation,
  postMatchesMemberFilter,
  postReference,
  preferNonMainSlice,
  renderStatusBadge,
  resolveEffectiveTaskState,
  resolveMemberStatePalette,
  resolveOutcomePalette,
  resolvePostActionPill,
  resolveReviewBadgePalette,
  resolveReviewDescPalette,
  resolveRoleChipVariant,
  resolveSituationTargetSlice,
  resolveSliceReviewJudgment,
  resolveSliceStagePalette,
  resolveTaskBadgePalette,
  reviewBadgeTone,
  selectPrimaryProofSlot,
  sliceReviewHistory,
  sliceStatus,
  StatusBadgeKind,
  taskStateBadge,
  verifyBadgeTone
} from './views/format.ts'
export type {
  BadgePalette,
  BoardThread,
  BoardThreadDepth,
  BoardThreadNode,
  DispatchBadge,
  DispatchGroup,
  DispatchPriorAttempt,
  KeyHandoffPlan,
  MemberStatusTone,
  PostActionContext,
  PrimarySituation,
  ReviewStateDescription,
  ReviewStateInput,
  RoleChipVariant,
  SemanticTone,
  SituationKind,
  SliceReviewEntry,
  SliceReviewJudgment,
  SliceReviewJudgmentKind,
  StatusBadgeOptions,
  TaskStateBadge,
  TaskStateKind
} from './views/format.ts'
export { buildCausalChain, buildProgressLedger } from './views/progress.ts'
export type { CausalChainItem, CausalChainKind, ProgressItem, ProgressLedger, ProgressTier } from './views/progress.ts'

const SURFACES = { panel: SIDEBAR_SURFACE, canvas: CANVAS_SURFACE } as const

export function mountSwarmSurface(surface: SwarmSurfaceId) {
  mountSwarmView(SURFACES[surface])
}

export {
  computePopoverPlacement,
  countVisibleUnlockGraphemes,
  deriveHeaderSourceModel,
  deriveIdleWorktreesFold,
  deriveInspectorVisibility,
  deriveMotionBudget,
  deriveOwnershipCapsules,
  deriveRootCauseModel,
  deriveStageRulerModel,
  initialOnDemandInspectorState,
  isUnlockReasonVisiblyValid,
  normalizePrimaryTab,
  reduceOnDemandInspector,
  resolveInspectedStage
} from './views/lg-fusion-model.ts'
export type {
  HeaderSourceModel,
  IdleWorktreesFold,
  InspectedStageAction,
  InspectedStageState,
  InspectorHeadComparison,
  InspectorScope,
  LgFusionDeliveryDetail,
  MotionBudget,
  OnDemandInspectorAction,
  OnDemandInspectorState,
  OwnershipCapsule,
  PopoverPlacement,
  PopoverPlacementInput,
  PopoverRect,
  PrimaryTab,
  ReworkAcknowledgment,
  RootCauseModel,
  SourceCoverage,
  StageDigest,
  StageKey,
  StageRulerModel,
  StageState
} from './views/lg-fusion-model.ts'
