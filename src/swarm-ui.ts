import { mountSwarmView } from './views/app.ts'
import { CANVAS_SURFACE } from './views/canvas.ts'
import { SIDEBAR_SURFACE } from './views/sidebar.ts'
import type { SwarmSurfaceId } from './views/surface.ts'

export {
  assessmentTone,
  describeReviewState,
  disambiguateMemberLabels,
  formatClock,
  formatEngineModel,
  formatHandleLabel,
  formatOutcome,
  formatSliceStageSummary,
  headerStatus,
  memberSortRank,
  memberStatusBadge,
  newestBoard,
  nextStepSuggestion,
  pickKeyHandoffs,
  pickPrimarySituation,
  playbackTimerSignature,
  postMatchesMemberFilter,
  postReference,
  resolveEffectiveTaskState,
  resolveSituationTargetSlice,
  resolveSliceReviewJudgment,
  sliceReviewHistory,
  sliceStatus,
  taskStateBadge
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

const SURFACES = { panel: SIDEBAR_SURFACE, canvas: CANVAS_SURFACE } as const

export function mountSwarmSurface(surface: SwarmSurfaceId) {
  mountSwarmView(SURFACES[surface])
}
