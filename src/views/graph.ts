import { element } from '../frame.ts'
import { buildGraphScene, formatDuration, reduceUiState } from '../graph-state.ts'
import type { GraphPacing, GraphSpeed } from '../graph-state.ts'
import { renderGraphSvg, serializeGraphSvg } from '../graph-svg.ts'
import type { SwarmViewContext } from './context.ts'
import { filledIconSvg, iconSvg, isDarkModeActive } from './format.ts'

export type GraphMount = {
  root: HTMLElement
  btnStart: HTMLButtonElement
  btnPrev: HTMLButtonElement
  btnPlay: HTMLButtonElement
  btnNext: HTMLButtonElement
  slider: HTMLInputElement
  liveState: HTMLElement
  stat: HTMLElement
  segButtons: Map<'hive' | 'mentions', HTMLButtonElement>
  moreWrap: HTMLElement
  moreBtn: HTMLButtonElement
  hideInput: HTMLInputElement
  expandInput: HTMLInputElement
  pacingSelect: HTMLSelectElement
  speedSelect: HTMLSelectElement
  stage: HTMLElement
  selectionHost: HTMLElement
  lastSvg: SVGSVGElement | null
}

export function createGraphMount(ctx: SwarmViewContext): GraphMount {
  const wrap = element('div', undefined, 'graph-view')
  const playbackBar = element('div', undefined, 'graph-playback')

  const btnStart = element('button', undefined, 'ctrl-btn')
  btnStart.type = 'button'
  btnStart.setAttribute('aria-label', '回到起点')
  btnStart.append(filledIconSvg('M3.5 3.5 H5 V12.5 H3.5 Z M12.5 3.5 L6.5 8 L12.5 12.5 Z', 13))
  btnStart.addEventListener('click', () => ctx.dispatch({ type: 'jumpStart' }))

  const btnPrev = element('button', undefined, 'ctrl-btn')
  btnPrev.type = 'button'
  btnPrev.setAttribute('aria-label', '上一步')
  btnPrev.append(iconSvg('M10 3.5 L5.5 8 L10 12.5', 14))
  btnPrev.addEventListener('click', () => ctx.dispatch({ type: 'stepBack' }))

  const btnPlay = element('button', undefined, 'ctrl-btn ctrl-play')
  btnPlay.type = 'button'
  btnPlay.addEventListener('click', () => ctx.dispatch({ type: ctx.ui.playback === 'playing' ? 'pause' : 'play' }))

  const btnNext = element('button', undefined, 'ctrl-btn')
  btnNext.type = 'button'
  btnNext.setAttribute('aria-label', '下一步')
  btnNext.append(iconSvg('M6 3.5 L10.5 8 L6 12.5', 14))
  btnNext.addEventListener('click', () => ctx.dispatch({ type: 'stepForward' }))

  const slider = element('input', undefined, 'graph-scrubber')
  slider.type = 'range'
  slider.min = '0'
  slider.setAttribute('aria-label', '交接时间轴进度')
  slider.addEventListener('input', () => ctx.dispatch({ type: 'scrub', cursor: Number(slider.value) }))

  const liveState = element('span', undefined, 'graph-live')
  playbackBar.append(btnStart, btnPrev, btnPlay, btnNext, slider, liveState)
  wrap.append(playbackBar)

  const metaRow = element('div', undefined, 'graph-meta-row')
  const stat = element('span', undefined, 'graph-stat')
  metaRow.append(stat)
  if (ctx.canOpenCanvas) {
    const openFull = element('button', '在全宽打开 →', 'sb-inline-link graph-open-canvas-btn')
    openFull.type = 'button'
    openFull.addEventListener('click', () => void ctx.openCanvas({ tab: 'graph', detail: false }))
    metaRow.append(openFull)
  }
  wrap.append(metaRow)

  const controls = element('div', undefined, 'graph-controls')

  const seg = element('div', undefined, 'segmented')
  seg.setAttribute('role', 'group')
  seg.setAttribute('aria-label', '拓扑视图模式')
  const segButtons = new Map<'hive' | 'mentions', HTMLButtonElement>()
  for (const [mode, label] of [['hive', '按派工'], ['mentions', '按消息']] as const) {
    const btn = element('button', label, 'seg-btn')
    btn.type = 'button'
    btn.addEventListener('click', () => ctx.dispatch({ type: 'setMode', mode }))
    segButtons.set(mode, btn)
    seg.append(btn)
  }

  const makeSwitch = (id: string, labelText: string, onChange: (val: boolean) => void) => {
    const label = element('label', undefined, 'switch-control')
    label.htmlFor = id
    const input = element('input', undefined, 'switch-input')
    input.type = 'checkbox'
    input.id = id
    input.setAttribute('role', 'switch')
    input.addEventListener('change', () => onChange(input.checked))
    label.append(input, element('span', undefined, 'switch-track'), element('span', labelText))
    return { label, input }
  }

  const hideSw = makeSwitch(`sw-hide-${ctx.surface}`, '隐藏非活跃', (value) => ctx.dispatch({ type: 'setHideInactive', value }))
  const expandSw = makeSwitch(`sw-expand-${ctx.surface}`, '展开广播', (value) => ctx.dispatch({ type: 'setExpandAll', value }))

  const pacingSelect = element('select', undefined, 'compact-select')
  pacingSelect.setAttribute('aria-label', '回放节奏')
  for (const [val, text] of [['even', '均匀节奏'], ['realtime', '真实间隔']] as const) {
    const opt = element('option', text)
    opt.value = val
    pacingSelect.append(opt)
  }
  pacingSelect.addEventListener('change', () => ctx.dispatch({ type: 'setPacing', pacing: pacingSelect.value as GraphPacing }))

  const speedSelect = element('select', undefined, 'compact-select')
  speedSelect.setAttribute('aria-label', '回放倍速')
  for (const val of [0.5, 1, 2] as const) {
    const opt = element('option', `${val}×`)
    opt.value = String(val)
    speedSelect.append(opt)
  }
  speedSelect.addEventListener('change', () => ctx.dispatch({ type: 'setSpeed', speed: Number(speedSelect.value) as GraphSpeed }))

  const moreWrap = element('div', undefined, 'graph-more-wrap')
  const moreBtn = element('button', '⋯ 选项', 'toolbar-btn graph-more-btn')
  moreBtn.type = 'button'
  moreBtn.setAttribute('aria-haspopup', 'true')
  moreBtn.setAttribute('aria-expanded', 'false')

  const optionsGroup = element('div', undefined, 'graph-options-group')
  optionsGroup.append(hideSw.label, expandSw.label, pacingSelect, speedSelect)

  const setMoreOpen = (open: boolean) => {
    moreWrap.classList.toggle('is-open', open)
    moreBtn.setAttribute('aria-expanded', String(open))
  }
  moreBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    setMoreOpen(!moreWrap.classList.contains('is-open'))
  })
  const onDocClick = (event: MouseEvent) => {
    if (!wrap.isConnected) {
      document.removeEventListener('click', onDocClick)
      return
    }
    if (moreWrap.classList.contains('is-open') && !moreWrap.contains(event.target as Node)) {
      setMoreOpen(false)
    }
  }
  const onDocKey = (event: KeyboardEvent) => {
    if (!wrap.isConnected) {
      document.removeEventListener('keydown', onDocKey)
      return
    }
    if (event.key === 'Escape' && moreWrap.classList.contains('is-open')) {
      event.stopPropagation()
      setMoreOpen(false)
      moreBtn.focus()
    }
  }
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onDocKey)

  moreWrap.append(moreBtn, optionsGroup)

  const mount: GraphMount = {
    root: wrap,
    btnStart,
    btnPrev,
    btnPlay,
    btnNext,
    slider,
    liveState,
    stat,
    segButtons,
    moreWrap,
    moreBtn,
    hideInput: hideSw.input,
    expandInput: expandSw.input,
    pacingSelect,
    speedSelect,
    stage: element('div', undefined, 'graph-stage'),
    selectionHost: element('div', undefined, 'selection-host'),
    lastSvg: null
  }

  const exportBtn = element('button', undefined, 'export-btn')
  exportBtn.type = 'button'
  exportBtn.setAttribute('aria-label', '导出 SVG')
  exportBtn.title = '导出 SVG'
  exportBtn.append(iconSvg('M8 2.5 V10.5 M5 7.5 L8 10.5 L11 7.5 M3 13 H13', 13), element('span', '导出 SVG', 'export-btn-label'))
  exportBtn.addEventListener('click', () => {
    if (!mount.lastSvg) return
    const xml = serializeGraphSvg(mount.lastSvg)
    const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'pstack-swarm-graph.svg'
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    ctx.setStatus('已导出本地 SVG 拓扑图。')
  })

  controls.append(seg, moreWrap, exportBtn)
  wrap.append(controls)

  wrap.append(mount.stage, mount.selectionHost)

  const legend = element('div', undefined, 'graph-legend')
  const item1 = element('span', undefined, 'legend-item')
  item1.append(iconSvg('M2 8 H13 M9.5 4.5 L13 8 L9.5 11.5', 14), document.createTextNode('定向交接，线宽表示次数'))
  const item2 = element('span', undefined, 'legend-item')
  item2.append(element('span', undefined, 'legend-dashed-arrow'), document.createTextNode('全员广播连线'))
  const item3 = element('span', undefined, 'legend-item')
  item3.append(element('span', '广播 2', 'legend-all-pill'), document.createTextNode('全员广播数，开启展开广播后绘制连线'))
  legend.append(item1, item2, item3)
  wrap.append(legend)

  return mount
}

export function updateGraphMount(ctx: SwarmViewContext, mount: GraphMount) {
  const scene = buildGraphScene(ctx.snapshot, ctx.ui)
  if (ctx.ui.selectedNodeId && !scene.nodes.some((n) => n.id === ctx.ui.selectedNodeId)) {
    ctx.ui = reduceUiState(ctx.ui, { type: 'reconcileSelection', visibleNodeIds: scene.nodes.map((n) => n.id) })
  }

  const isPlaying = ctx.ui.playback === 'playing'
  mount.btnStart.disabled = ctx.ui.postCount === 0 || ctx.ui.cursor === 0
  mount.btnPrev.disabled = ctx.ui.postCount === 0 || ctx.ui.cursor === 0
  mount.btnPlay.disabled = ctx.ui.postCount === 0
  mount.btnPlay.setAttribute('aria-label', isPlaying ? '暂停回放' : '播放回放')
  mount.btnPlay.replaceChildren(filledIconSvg(isPlaying ? 'M4.5 3.5 H7 V12.5 H4.5 Z M9 3.5 H11.5 V12.5 H9 Z' : 'M5 3.2 L12.5 8 L5 12.8 Z', 14))
  mount.btnNext.disabled = ctx.ui.postCount === 0 || ctx.ui.cursor >= ctx.ui.postCount

  const nextMax = String(Math.max(1, ctx.ui.postCount))
  const nextVal = String(ctx.ui.postCount === 0 ? 1 : ctx.ui.cursor)
  if (mount.slider.max !== nextMax) mount.slider.max = nextMax
  if (mount.slider.value !== nextVal) mount.slider.value = nextVal
  mount.slider.disabled = ctx.ui.postCount === 0

  mount.liveState.className = `graph-live ${ctx.ui.playback === 'live' ? 'is-live' : ''}`
  mount.liveState.replaceChildren(
    element('span', undefined, 'status-dot'),
    element('span', ctx.ui.playback === 'live' ? '实时' : ctx.ui.playback === 'playing' ? `${ctx.ui.cursor} / ${ctx.ui.postCount}` : `已暂停 ${ctx.ui.cursor} / ${ctx.ui.postCount}`)
  )

  mount.stat.replaceChildren(
    element('strong', `${scene.visiblePostCount} 条交接`),
    element('span', ` · 跨度 ${formatDuration(scene.spanMs)}`, 'muted')
  )

  for (const [mode, btn] of mount.segButtons) {
    const active = ctx.ui.mode === mode
    btn.className = `seg-btn${active ? ' is-active' : ''}`
    btn.setAttribute('aria-pressed', String(active))
  }
  mount.hideInput.checked = ctx.ui.hideInactive
  mount.expandInput.checked = ctx.ui.expandAll
  mount.pacingSelect.value = ctx.ui.pacing
  mount.speedSelect.value = String(ctx.ui.speed)

  mount.stage.replaceChildren()
  if (!scene.nodes.length) {
    mount.stage.append(element('p', '当前运行暂无可绘制的成员或交接节点。', 'empty-inline'))
    mount.lastSvg = null
  } else {
    mount.lastSvg = renderGraphSvg(scene, ctx.ui.selectedNodeId, (nodeId) => ctx.dispatch({ type: 'selectNode', nodeId }), isDarkModeActive())
    mount.stage.append(mount.lastSvg)
  }

  mount.selectionHost.replaceChildren()
  if (ctx.ui.selectedNodeId) {
    const selectedNode = scene.nodes.find((n) => n.id === ctx.ui.selectedNodeId)
    if (selectedNode) {
      const bar = element('div', undefined, 'selection-bar')
      bar.append(element('span', `已选中 ${selectedNode.label}`))
      const jumpBtn = element('button', '在交接记录中筛选', 'ghost-btn')
      jumpBtn.type = 'button'
      jumpBtn.addEventListener('click', () => {
        if (selectedNode.kind === 'member') {
          ctx.boardMemberFilter = { key: selectedNode.id, label: selectedNode.label, isMain: selectedNode.role === 'main' }
          ctx.boardTaskFilter = null
          ctx.boardQuery = ''
        } else {
          ctx.boardTaskFilter = { id: selectedNode.id, label: selectedNode.label }
          ctx.boardMemberFilter = null
          ctx.boardQuery = ''
        }
        ctx.boardHandoffMode = 'all'
        ctx.boardFiltersOpen = true
        ctx.dispatch({ type: 'switchTab', tab: 'board' })
      })
      const clearBtn = element('button', '清除', 'link-btn')
      clearBtn.type = 'button'
      clearBtn.addEventListener('click', () => ctx.dispatch({ type: 'selectNode', nodeId: null }))
      bar.append(jumpBtn, clearBtn)
      mount.selectionHost.append(bar)
    }
  }
}

export function renderGraph(ctx: SwarmViewContext) {
  if (ctx.graphMount && ctx.contentEl.contains(ctx.graphMount.root)) {
    updateGraphMount(ctx, ctx.graphMount)
    return
  }
  ctx.contentEl.replaceChildren()
  ctx.graphMount = createGraphMount(ctx)
  ctx.contentEl.append(ctx.graphMount.root)
  updateGraphMount(ctx, ctx.graphMount)
}
