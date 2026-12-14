import type { TabId } from '../graph-state.ts'

export type SwarmSurfaceId = 'panel' | 'canvas'

export type SwarmSurfaceConfig = {
  readonly id: SwarmSurfaceId
  readonly defaultTab: TabId
  readonly canOpenCanvas: boolean
  readonly noProjectMessage: string
}
