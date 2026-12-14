import { mountSwarmView } from './views/app.ts'
import { CANVAS_SURFACE } from './views/canvas.ts'
import { SIDEBAR_SURFACE } from './views/sidebar.ts'
import type { SwarmSurfaceId } from './views/surface.ts'

export {
  headerStatus,
  memberStatusBadge,
  playbackTimerSignature,
  postMatchesMemberFilter,
  postReference,
  sliceStatus
} from './views/format.ts'
export type { MemberStatusTone } from './views/format.ts'

const SURFACES = { panel: SIDEBAR_SURFACE, canvas: CANVAS_SURFACE } as const

export function mountSwarmSurface(surface: SwarmSurfaceId) {
  mountSwarmView(SURFACES[surface])
}
