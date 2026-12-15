import { mountSwarmView } from './views/app.ts'
import { CANVAS_SURFACE } from './views/canvas.ts'
import { SIDEBAR_SURFACE } from './views/sidebar.ts'
import type { SwarmSurfaceId } from './views/surface.ts'

export {
  assessmentTone,
  clipPathLine,
  describeBoardReviewPost,
  describeReviewState,
  disambiguateMemberLabels,
  formatClock,
  formatEngineModel,
  formatHandleLabel,
  formatOutcome,
  formatRoleEngineChip,
  formatSliceStageSummary,
  headerStatus,
  isReadOnlyMainSlice,
  isSliceVerifiedPass,
  isUnattachedMainMember,
  memberSortRank,
  memberStatusBadge,
  newestBoard,
  nextStepSuggestion,
  pickKeyHandoffs,
  pickPrimarySituation,
  postMatchesMemberFilter,
  postReference,
  preferNonMainSlice,
  resolveEffectiveTaskState,
  resolveSituationTargetSlice,
  resolveSliceReviewJudgment,
  reviewBadgeTone,
  sliceReviewHistory,
  sliceStatus,
  taskStateBadge,
  verifyBadgeTone
} from './views/format.ts'
export type {
  MemberStatusTone,
  PrimarySituation,
  ReviewStateDescription,
  ReviewStateInput,
  SemanticTone,
  SituationKind,
  SliceReviewEntry,
  SliceReviewJudgment,
  SliceReviewJudgmentKind,
  TaskStateBadge,
  TaskStateKind
} from './views/format.ts'
export { buildCausalChain, buildProgressLedger } from './views/progress.ts'
export type { CausalChainItem, CausalChainKind, ProgressItem, ProgressLedger, ProgressTier } from './views/progress.ts'

const SURFACES = { panel: SIDEBAR_SURFACE, canvas: CANVAS_SURFACE } as const

export function mountSwarmSurface(surface: SwarmSurfaceId) {
  mountSwarmView(SURFACES[surface])
}
