import type { Role } from './protocol.ts'

export type BeePaletteName = 'coordinator' | 'coral' | 'mint' | 'sky' | 'amber' | 'lavender'

export type BeeRect = readonly [x: number, y: number, w: number, h: number, fill: string]

type PaletteSpec = {
  outline: string
  bodyLight: string
  bodyMid: string
  bodyDark: string
  stripe: string
  wingHi: string
  wingLo: string
  cheek: string
  eye: string
  zzz: string
}

export const SVG_NS = 'http://www.w3.org/2000/svg'

export const BEE_PALETTES: Record<BeePaletteName, PaletteSpec> = {
  coordinator: {
    outline: '#1d140c', bodyLight: '#ffd966', bodyMid: '#f2b134', bodyDark: '#cc7c16', stripe: '#2a1d15',
    wingHi: '#eef6ff', wingLo: '#bfd8f2', cheek: '#f28b66', eye: '#14100d', zzz: '#94a3b8'
  },
  coral: {
    outline: '#2c1f24', bodyLight: '#f699aa', bodyMid: '#e66c84', bodyDark: '#c54e66', stripe: '#35232b',
    wingHi: '#ffffff', wingLo: '#e4eef5', cheek: '#ffbfd0', eye: '#1e161a', zzz: '#a06a77'
  },
  mint: {
    outline: '#1f2c21', bodyLight: '#a6e07f', bodyMid: '#72c258', bodyDark: '#4f9c3a', stripe: '#263327',
    wingHi: '#ffffff', wingLo: '#e1f0e8', cheek: '#d4f2b8', eye: '#182119', zzz: '#66876a'
  },
  sky: {
    outline: '#1c2a33', bodyLight: '#99d9ea', bodyMid: '#63b7cf', bodyDark: '#3f92ad', stripe: '#243440',
    wingHi: '#ffffff', wingLo: '#ddeef5', cheek: '#c5ecf7', eye: '#152028', zzz: '#5c8191'
  },
  amber: {
    outline: '#2d2113', bodyLight: '#fbd37a', bodyMid: '#e7a93c', bodyDark: '#c3811c', stripe: '#332515',
    wingHi: '#ffffff', wingLo: '#eeeae0', cheek: '#ffe3ad', eye: '#21180e', zzz: '#8f7752'
  },
  lavender: {
    outline: '#251e36', bodyLight: '#c4b3f3', bodyMid: '#9980df', bodyDark: '#7459be', stripe: '#2c2440',
    wingHi: '#ffffff', wingLo: '#e8e4f5', cheek: '#ded4fb', eye: '#1b1528', zzz: '#7b6ea3'
  }
}

const WORKER_PALETTES: readonly BeePaletteName[] = ['coral', 'mint', 'sky', 'amber', 'lavender']

export function beePaletteFor(role: Role, seed: string): BeePaletteName {
  if (role === 'main') return 'coordinator'
  if (role === 'reviewer') return 'amber'
  if (role === 'watch-pr') return 'lavender'
  let hash = 5381
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) + hash + seed.charCodeAt(i)) | 0
  }
  return WORKER_PALETTES[Math.abs(hash) % WORKER_PALETTES.length]
}

export function beePixels(palette: BeePaletteName, options?: { sleeping?: boolean }): BeeRect[] {
  const p = BEE_PALETTES[palette]
  const rects: BeeRect[] = [
    [6, 3, 2, 1, p.wingHi], [9, 3, 2, 1, p.wingHi],
    [5, 4, 3, 2, p.wingHi], [8, 4, 3, 2, p.wingLo],
    [4, 5, 1, 1, p.outline], [11, 5, 1, 1, p.outline],
    [5, 6, 7, 1, p.outline],
    [4, 7, 1, 4, p.outline], [12, 7, 1, 4, p.outline],
    [5, 11, 7, 1, p.outline],
    [3, 7, 1, 1, p.outline], [13, 8, 1, 2, p.outline],
    [5, 7, 2, 4, p.bodyLight], [7, 7, 1, 4, p.stripe],
    [8, 7, 2, 4, p.bodyMid], [10, 7, 1, 4, p.stripe],
    [11, 7, 1, 4, p.bodyDark],
    [5, 10, 2, 1, p.bodyMid], [8, 10, 2, 1, p.bodyDark],
    [5, 8, 1, 1, p.eye], [6, 9, 1, 1, p.cheek],
    [6, 12, 1, 1, p.outline], [9, 12, 1, 1, p.outline]
  ]
  if (options?.sleeping) {
    rects.push(
      [1, 1, 3, 1, p.zzz], [2, 2, 1, 1, p.zzz], [1, 3, 3, 1, p.zzz],
      [12, 2, 2, 1, p.zzz], [12, 3, 2, 1, p.zzz]
    )
  }
  return rects
}

export function createBeeSvg(
  palette: BeePaletteName,
  options?: { size?: number; sleeping?: boolean; retired?: boolean; className?: string }
): SVGSVGElement {
  const size = options?.size ?? 24
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('shape-rendering', 'crispEdges')
  svg.setAttribute('aria-hidden', 'true')
  const classes = ['bee-svg', `bee-${palette}`]
  if (options?.retired) classes.push('bee-retired')
  if (options?.className) classes.push(options.className)
  svg.setAttribute('class', classes.join(' '))
  for (const [x, y, w, h, fill] of beePixels(palette, { sleeping: options?.sleeping })) {
    const rect = document.createElementNS(SVG_NS, 'rect')
    rect.setAttribute('x', String(x))
    rect.setAttribute('y', String(y))
    rect.setAttribute('width', String(w))
    rect.setAttribute('height', String(h))
    rect.setAttribute('fill', fill)
    svg.appendChild(rect)
  }
  return svg
}

export function appendBeePixelsToGroup(
  group: SVGGElement,
  palette: BeePaletteName,
  x: number,
  y: number,
  size: number,
  sleeping = false
) {
  const scale = size / 16
  const inner = document.createElementNS(SVG_NS, 'g')
  inner.setAttribute('transform', `translate(${x} ${y}) scale(${scale})`)
  inner.setAttribute('shape-rendering', 'crispEdges')
  for (const [rx, ry, rw, rh, fill] of beePixels(palette, { sleeping })) {
    const rect = document.createElementNS(SVG_NS, 'rect')
    rect.setAttribute('x', String(rx))
    rect.setAttribute('y', String(ry))
    rect.setAttribute('width', String(rw))
    rect.setAttribute('height', String(rh))
    rect.setAttribute('fill', fill)
    inner.appendChild(rect)
  }
  group.appendChild(inner)
}
