import { mountSwarmView } from './views/app.ts'
import { CANVAS_SURFACE } from './views/canvas.ts'
import { SIDEBAR_SURFACE } from './views/sidebar.ts'
import type { SwarmSurfaceId } from './views/surface.ts'

export {
  assessmentTone,
  describeReviewState,
  formatClock,
  formatHandleLabel,
  formatOutcome,
  headerStatus,
  memberStatusBadge,
  nextStepSuggestion,
  pickKeyHandoffs,
  pickPrimarySituation,
  playbackTimerSignature,
  postMatchesMemberFilter,
  postReference,
  resolveSliceReviewJudgment,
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
  SliceReviewJudgment,
  SliceReviewJudgmentKind,
  TaskStateBadge,
  TaskStateKind
} from './views/format.ts'

const SURFACES = { panel: SIDEBAR_SURFACE, canvas: CANVAS_SURFACE } as const

export function mountSwarmSurface(surface: SwarmSurfaceId) {
  mountSwarmView(SURFACES[surface])
}
