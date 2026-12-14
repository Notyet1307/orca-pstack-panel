import { appendBeePixelsToGroup, SVG_NS } from './bees.ts'
import type { GraphScene, GraphSceneNode } from './graph-state.ts'

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  return node
}

function borderDistance(node: GraphSceneNode, ux: number, uy: number, margin: number): number {
  const hw = node.width / 2
  const hh = node.height / 2
  const tx = Math.abs(ux) > 1e-4 ? hw / Math.abs(ux) : Infinity
  const ty = Math.abs(uy) > 1e-4 ? hh / Math.abs(uy) : Infinity
  return Math.min(tx, ty) + margin
}

function edgePath(from: GraphSceneNode, to: GraphSceneNode, bidirectional: boolean): { d: string; midX: number; midY: number } {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dist = Math.hypot(dx, dy) || 1
  const ux = dx / dist
  const uy = dy / dist
  const startPad = Math.min(dist * 0.4, borderDistance(from, ux, uy, 4))
  const endPad = Math.min(dist * 0.45, borderDistance(to, ux, uy, 8))
  const x1 = from.x + ux * startPad
  const y1 = from.y + uy * startPad
  const x2 = to.x - ux * endPad
  const y2 = to.y - uy * endPad
  const curve = bidirectional ? 28 : 16
  const nx = -uy * curve
  const ny = ux * curve
  const cx = (x1 + x2) / 2 + nx
  const cy = (y1 + y2) / 2 + ny
  const midX = 0.25 * x1 + 0.5 * cx + 0.25 * x2
  const midY = 0.25 * y1 + 0.5 * cy + 0.25 * y2
  return {
    d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`,
    midX,
    midY
  }
}

function statusDotColor(status: GraphSceneNode['status'], darkTheme: boolean): string {
  if (status === 'working') return darkTheme ? '#60a5fa' : '#2563eb'
  if (status === 'blocked') return darkTheme ? '#f87171' : '#dc2626'
  if (status === 'waiting') return darkTheme ? '#fbbf24' : '#b45309'
  return darkTheme ? '#94a3b8' : '#64748b'
}

export function renderGraphSvg(
  scene: GraphScene,
  selectedNodeId: string | null,
  onSelect: (nodeId: string | null) => void,
  darkTheme: boolean
): SVGSVGElement {
  const palette = darkTheme
    ? {
        bg: '#14171c',
        pillBg: '#1c2128',
        pillStroke: '#38414e',
        pillSelected: '#60a5fa',
        taskBg: '#1a2029',
        text: '#f1f5f9',
        muted: '#94a3b8',
        edge: '#7c8899',
        edgeHi: '#60a5fa',
        badgeBg: '#272f3a',
        badgeText: '#cbd5e1'
      }
    : {
        bg: '#ffffff',
        pillBg: '#ffffff',
        pillStroke: '#d1d5db',
        pillSelected: '#111827',
        taskBg: '#f8fafc',
        text: '#111827',
        muted: '#6b7280',
        edge: '#6b7280',
        edgeHi: '#111827',
        badgeBg: '#f1f3f5',
        badgeText: '#4b5563'
      }

  const svg = svgEl('svg', {
    xmlns: SVG_NS,
    viewBox: `0 0 ${scene.width} ${scene.height}`,
    role: 'img',
    'aria-label': `协作拓扑图：${scene.nodes.length} 个节点，${scene.edges.length} 条连线`,
    class: 'graph-svg'
  })

  const title = document.createElementNS(SVG_NS, 'title')
  title.textContent = `协作拓扑图（${scene.visiblePostCount} / ${scene.totalPostCount} 条消息）`
  svg.appendChild(title)

  const defs = svgEl('defs', {})
  for (const [id, fill] of [['arrow-default', palette.edge], ['arrow-hi', palette.edgeHi]] as const) {
    const marker = svgEl('marker', {
      id,
      viewBox: '0 0 10 10',
      refX: 8,
      refY: 5,
      markerWidth: 6,
      markerHeight: 6,
      orient: 'auto-start-reverse'
    })
    marker.appendChild(svgEl('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill }))
    defs.appendChild(marker)
  }
  svg.appendChild(defs)

  const backdrop = svgEl('rect', {
    x: 0,
    y: 0,
    width: scene.width,
    height: scene.height,
    fill: palette.bg,
    class: 'graph-backdrop'
  })
  backdrop.addEventListener('click', () => onSelect(null))
  svg.appendChild(backdrop)

  const nodeMap = new Map(scene.nodes.map((node) => [node.id, node]))
  const activeSelection = selectedNodeId && nodeMap.has(selectedNodeId) ? selectedNodeId : null
  const edgePairs = new Set(scene.edges.map((e) => `${e.from}:${e.to}`))
  const connectedIds = new Set<string>()
  if (activeSelection) {
    connectedIds.add(activeSelection)
    for (const edge of scene.edges) {
      if (edge.from === activeSelection || edge.to === activeSelection) {
        connectedIds.add(edge.from)
        connectedIds.add(edge.to)
      }
    }
  }

  const edgeLayer = svgEl('g', { class: 'graph-edges' })
  for (const edge of scene.edges) {
    const from = nodeMap.get(edge.from)
    const to = nodeMap.get(edge.to)
    if (!from || !to) continue
    const highlighted = activeSelection !== null && (edge.from === activeSelection || edge.to === activeSelection)
    const dimmed = activeSelection !== null && !highlighted
    const bi = edgePairs.has(`${edge.to}:${edge.from}`)
    const { d, midX, midY } = edgePath(from, to, bi)
    const strokeWidth = edge.kind === 'mention' ? Math.min(4.5, 1.5 + (edge.count - 1) * 0.75) : 1.5
    const attrs: Record<string, string | number> = {
      d,
      fill: 'none',
      stroke: highlighted ? palette.edgeHi : palette.edge,
      'stroke-width': strokeWidth,
      'stroke-linecap': 'round',
      'marker-end': highlighted ? 'url(#arrow-hi)' : 'url(#arrow-default)',
      opacity: dimmed ? 0.2 : edge.kind === 'broadcast' ? 0.72 : 0.88
    }
    if (edge.kind === 'broadcast' || edge.kind === 'dependency') {
      attrs['stroke-dasharray'] = edge.kind === 'broadcast' ? '5 4' : '3 3'
    }
    edgeLayer.appendChild(svgEl('path', attrs))
    if (edge.kind === 'mention' && edge.count > 1) {
      const badge = svgEl('g', { opacity: dimmed ? 0.2 : 1 })
      badge.appendChild(svgEl('rect', {
        x: midX - 10,
        y: midY - 9,
        width: 20,
        height: 17,
        rx: 8,
        fill: palette.bg,
        stroke: palette.pillStroke,
        'stroke-width': 1
      }))
      const countText = svgEl('text', {
        x: midX,
        y: midY + 3,
        'text-anchor': 'middle',
        fill: palette.muted,
        'font-size': 11,
        'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace'
      })
      countText.textContent = String(edge.count)
      badge.appendChild(countText)
      edgeLayer.appendChild(badge)
    }
  }
  svg.appendChild(edgeLayer)

  const nodeLayer = svgEl('g', { class: 'graph-nodes' })
  for (const node of scene.nodes) {
    const selected = activeSelection === node.id
    const dimmed = activeSelection !== null && !connectedIds.has(node.id)
    const g = svgEl('g', {
      class: `graph-node${selected ? ' selected' : ''}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `${node.label}（点击高亮连线）`,
      opacity: dimmed ? 0.32 : node.status === 'retired' ? 0.72 : 1,
      style: 'cursor:pointer'
    })
    const left = node.x - node.width / 2
    const top = node.y - node.height / 2
    const rectAttrs: Record<string, string | number> = {
      x: left,
      y: top,
      width: node.width,
      height: node.height,
      rx: node.kind === 'member' ? node.height / 2 : 10,
      fill: node.kind === 'member' ? palette.pillBg : palette.taskBg,
      stroke: selected ? palette.pillSelected : palette.pillStroke,
      'stroke-width': selected ? 2 : 1.25
    }
    if (node.postedWithoutMention) rectAttrs['stroke-dasharray'] = '4 3'
    g.appendChild(svgEl('rect', rectAttrs))

    let labelX = left + 14
    if (node.kind === 'member') {
      appendBeePixelsToGroup(g, node.palette, left + 12, top + 10, 20, node.sleeping)
      g.appendChild(svgEl('circle', {
        cx: left + 33,
        cy: top + 12,
        r: 3.4,
        fill: statusDotColor(node.status, darkTheme),
        stroke: palette.pillBg,
        'stroke-width': 1.5
      }))
      labelX = left + 42
    } else {
      g.appendChild(svgEl('circle', {
        cx: left + 14,
        cy: node.y,
        r: 4,
        fill: node.status === 'blocked' ? (darkTheme ? '#f87171' : '#dc2626') : node.status === 'working' ? (darkTheme ? '#60a5fa' : '#2563eb') : (darkTheme ? '#94a3b8' : '#64748b')
      }))
      labelX = left + 25
    }

    const text = svgEl('text', {
      x: labelX,
      y: node.y + 4.5,
      fill: palette.text,
      'font-size': node.kind === 'member' ? 13 : 12,
      'font-weight': node.kind === 'member' ? 600 : 500,
      'font-family': 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif'
    })
    text.textContent = node.label
    g.appendChild(text)

    if (node.broadcastCount > 0) {
      const badgeW = 38
      const badgeX = left + node.width - badgeW - 8
      g.appendChild(svgEl('rect', {
        x: badgeX,
        y: node.y - 9,
        width: badgeW,
        height: 18,
        rx: 9,
        fill: palette.badgeBg
      }))
      const bText = svgEl('text', {
        x: badgeX + badgeW / 2,
        y: node.y + 3.5,
        'text-anchor': 'middle',
        fill: palette.badgeText,
        'font-size': 11,
        'font-weight': 600,
        'font-family': 'system-ui, sans-serif'
      })
      bText.textContent = `广播 ${node.broadcastCount}`
      g.appendChild(bText)
    }

    g.addEventListener('click', (event) => {
      event.stopPropagation()
      onSelect(node.id)
    })
    g.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(node.id)
      }
    })
    nodeLayer.appendChild(g)
  }
  svg.appendChild(nodeLayer)
  return svg
}

export function serializeGraphSvg(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute('xmlns', SVG_NS)
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`
}
