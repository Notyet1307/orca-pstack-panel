import type { SwarmSurfaceConfig } from './surface.ts'

export const SIDEBAR_SURFACE: SwarmSurfaceConfig = {
  id: 'panel',
  defaultTab: 'progress',
  canOpenCanvas: true,
  noProjectMessage: '未聚焦本机 Git 项目，可从上方选择项目。'
}
