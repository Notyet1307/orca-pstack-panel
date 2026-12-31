import { element } from '../frame.ts'
import type { SemanticTone } from './format.ts'
import { computePopoverPlacement } from './lg-fusion-model.ts'
import type { PopoverRect } from './lg-fusion-model.ts'

export type LgPopoverRow = {
  sourceLabel: string
  sourceKind?: string
  detail: string
}

export type LgPopoverAction = {
  label: string
  action?: string
  primary?: boolean
  onClick: () => void
}

export type LgPopoverPayload = {
  id: string
  title: string
  subtitle?: string | null
  tone?: SemanticTone
  lines?: readonly string[]
  rows?: readonly LgPopoverRow[]
  actions?: readonly LgPopoverAction[]
}

export type LgPopoverOpenOptions = {
  locked?: boolean
  modality?: 'pointer' | 'keyboard'
  ariaExpandedTarget?: HTMLElement | null
  animate?: boolean
  popoverKey?: string | null
}

export type LgPopoverTriggerOptions = {
  openOnHover?: boolean
  toggleOnClick?: boolean
  setAriaExpanded?: boolean
  popoverKey?: string
}

export type PopoverController = {
  open(trigger: HTMLElement, payload: LgPopoverPayload, opts?: LgPopoverOpenOptions): void
  toggle(trigger: HTMLElement, payload: LgPopoverPayload, opts?: Omit<LgPopoverOpenOptions, 'locked'>): void
  scheduleClose(trigger?: HTMLElement): void
  cancelClose(): void
  close(restoreFocus?: boolean): void
  refresh(): void
  isOpen(id?: string): boolean
  wireTrigger(trigger: HTMLElement, getPayload: () => LgPopoverPayload | null, opts?: LgPopoverTriggerOptions): void
  destroy(): void
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function rectFromElement(el: HTMLElement): PopoverRect | null {
  if (typeof el.getBoundingClientRect !== 'function') return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

function collectProtectedRects(trigger: HTMLElement, shell: HTMLElement): PopoverRect[] {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return []
  const selectors = [
    '.unlock-offer',
    '.focus-root-cause button',
    '.canvas-situation-actions .primary-btn',
    '.inspector-actions .primary-btn'
  ]
  const seen = new Set<HTMLElement>()
  const out: PopoverRect[] = []
  for (const selector of selectors) {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      if (seen.has(el) || el === trigger || shell.contains(el)) continue
      seen.add(el)
      const rect = rectFromElement(el)
      if (rect) out.push(rect)
    }
  }
  return out
}

export function createNoopPopoverController(): PopoverController {
  return {
    open() {},
    toggle() {},
    scheduleClose() {},
    cancelClose() {},
    close() {},
    refresh() {},
    isOpen: () => false,
    wireTrigger() {},
    destroy() {}
  }
}

export function nativeOverlayOpen() {
  if (document.querySelector('dialog[open]')) return true
  try {
    return Boolean(document.querySelector('select:open'))
  } catch {
    return false
  }
}

export function createPopoverController(deps: {
  shell: HTMLElement | null
  scrollHost: HTMLElement | null
  isFrozen: () => boolean
  canOpen: (locked: boolean) => boolean
  onBeforeLockedOpen?: () => void
}): PopoverController {
  const { shell, scrollHost } = deps
  if (!shell) return createNoopPopoverController()

  let contentEl = shell.querySelector<HTMLElement>('.morph-content')
  if (!contentEl) {
    contentEl = element('div', undefined, 'morph-content')
    shell.replaceChildren(contentEl)
  }

  let activeActions: LgPopoverPayload['actions']
  let activeId: string | null = null
  let activeKey: string | null = null
  let activeTrigger: HTMLElement | null = null
  let expandedTrigger: HTMLElement | null = null
  let scrollTopAtOpen = 0
  let scrollLeftAtOpen = 0
  let locked = false
  let prevRect: PopoverRect | null = null
  let prevTriggerSig = ''
  let prevPayloadSig = ''
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let keyboardModality = false
  let restoringFocusTo: HTMLElement | null = null
  type TriggerRegistration = {
    getPayload: () => LgPopoverPayload | null
    openOnHover: boolean
    setAriaExpanded: boolean
    toggleOnClick: boolean
    popoverKey: string | null
  }
  const triggerRegistry = new WeakMap<HTMLElement, TriggerRegistration>()
  const wiredTriggers = new WeakSet<HTMLElement>()
  const keyedTriggers = new Map<string, { trigger: HTMLElement; record: TriggerRegistration }>()

  const payloadSignature = (payload: LgPopoverPayload): string => JSON.stringify([
    payload.id,
    payload.title,
    payload.subtitle ?? null,
    payload.tone ?? null,
    payload.lines ?? null,
    payload.rows ?? null,
    payload.actions?.map((item) => [item.label, item.action ?? null, Boolean(item.primary)]) ?? null
  ])

  const clearCloseTimer = () => {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer)
      closeTimer = undefined
    }
  }

  const cancelAnimations = () => {
    for (const anim of shell.getAnimations?.() ?? []) anim.cancel()
    for (const anim of contentEl?.getAnimations?.() ?? []) anim.cancel()
  }

  const setExpanded = (target: HTMLElement | null, value: boolean) => {
    if (target && typeof target.setAttribute === 'function') {
      target.setAttribute('aria-expanded', String(value))
    }
  }

  const close = (restoreFocus = false) => {
    clearCloseTimer()
    cancelAnimations()
    const wasInside = typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement &&
      shell.contains(document.activeElement)
    const triggerToRestore = restoreFocus && wasInside ? activeTrigger : null
    if (expandedTrigger) setExpanded(expandedTrigger, false)
    activeActions = undefined
    activeId = null
    activeKey = null
    activeTrigger = null
    expandedTrigger = null
    locked = false
    prevRect = null
    prevTriggerSig = ''
    prevPayloadSig = ''
    shell.hidden = true
    shell.removeAttribute('data-popover-id')
    shell.removeAttribute('data-placement')
    shell.classList.remove('is-open', 'is-locked')
    contentEl?.replaceChildren()
    if (triggerToRestore?.isConnected) {
      restoringFocusTo = triggerToRestore
      try {
        triggerToRestore.focus()
      } finally {
        restoringFocusTo = null
      }
    }
  }

  const scheduleClose = (trigger?: HTMLElement) => {
    if (locked) return
    if (trigger && activeTrigger && trigger !== activeTrigger) return
    clearCloseTimer()
    closeTimer = setTimeout(() => {
      closeTimer = undefined
      if (!locked) close(false)
    }, 140)
  }

  const cancelClose = () => {
    clearCloseTimer()
  }

  const renderContent = (payload: LgPopoverPayload) => {
    const frag: HTMLElement[] = []
    const head = element('div', undefined, 'morph-popover-head')
    if (payload.tone) {
      const dot = element('span', undefined, `morph-popover-dot is-${payload.tone}`)
      dot.setAttribute('aria-hidden', 'true')
      head.append(dot)
    }
    head.append(element('strong', payload.title, 'morph-popover-title'))
    if (payload.subtitle) {
      head.append(element('span', payload.subtitle, 'morph-popover-subtitle muted'))
    }
    frag.push(head)

    if (payload.rows && payload.rows.length > 0) {
      const list = element('dl', undefined, 'morph-popover-rows')
      for (const row of payload.rows) {
        const dt = element('dt', row.sourceLabel, row.sourceKind ? `is-${row.sourceKind}` : undefined)
        const dd = element('dd', row.detail, 'mono')
        list.append(dt, dd)
      }
      frag.push(list)
    }

    if (payload.lines && payload.lines.length > 0) {
      const ul = element('ul', undefined, 'morph-popover-lines')
      for (const line of payload.lines) {
        ul.append(element('li', line, 'morph-popover-line'))
      }
      frag.push(ul)
    }

    if (payload.actions && payload.actions.length > 0) {
      const actionsWrap = element('div', undefined, 'morph-popover-actions')
      for (const [index, item] of payload.actions.entries()) {
        const btn = element('button', item.label, item.primary ? 'primary-btn morph-popover-btn' : 'toolbar-btn morph-popover-btn')
        btn.type = 'button'
        if (item.action) btn.dataset.action = item.action
        btn.addEventListener('click', (event) => {
          event.stopPropagation()
          const action = activeActions?.[index]
          close(false)
          action?.onClick()
        })
        actionsWrap.append(btn)
      }
      frag.push(actionsWrap)
    }

    contentEl!.replaceChildren(...frag)
    const hasInteractive = Boolean(payload.actions && payload.actions.length > 0)
    shell.setAttribute('role', hasInteractive ? 'region' : 'tooltip')
    shell.setAttribute('aria-label', payload.title)
  }

  const open = (trigger: HTMLElement, payload: LgPopoverPayload, opts: LgPopoverOpenOptions = {}) => {
    const nextLocked = Boolean(opts.locked)
    if (!deps.canOpen(nextLocked)) return
    if (nextLocked) {
      deps.onBeforeLockedOpen?.()
      if (!deps.canOpen(false)) return
    }

    clearCloseTimer()
    const triggerRect = rectFromElement(trigger)
    if (!triggerRect) return

    const vw = typeof window !== 'undefined'
      ? (window.innerWidth || document.documentElement.clientWidth || 0)
      : 0
    const vh = typeof window !== 'undefined'
      ? (window.innerHeight || document.documentElement.clientHeight || 0)
      : 0
    if (vw <= 0 || vh <= 0) return

    const wasOpen = !shell.hidden && prevRect !== null
    const previous = prevRect
    activeActions = payload.actions
    const nextPayloadSig = payloadSignature(payload)
    const nextTriggerSig = `${Math.round(triggerRect.left)}:${Math.round(triggerRect.top)}:${Math.round(triggerRect.width)}:${Math.round(triggerRect.height)}:${vw}:${vh}`
    const nextKey = opts.popoverKey ?? triggerRegistry.get(trigger)?.popoverKey ?? null
    const nextExpandedTarget = opts.ariaExpandedTarget ?? null

    if (
      wasOpen &&
      opts.animate === false &&
      activeId === payload.id &&
      activeTrigger === trigger &&
      locked === nextLocked &&
      expandedTrigger === nextExpandedTarget &&
      prevPayloadSig === nextPayloadSig &&
      prevTriggerSig === nextTriggerSig
    ) {
      activeKey = nextKey
      return
    }

    if (expandedTrigger && expandedTrigger !== nextExpandedTarget) {
      setExpanded(expandedTrigger, false)
    }
    if (scrollHost && (!wasOpen || activeTrigger !== trigger || activeId !== payload.id)) {
      scrollTopAtOpen = scrollHost.scrollTop
      scrollLeftAtOpen = scrollHost.scrollLeft
    }
    activeId = payload.id
    activeKey = nextKey
    activeTrigger = trigger
    expandedTrigger = nextExpandedTarget
    locked = nextLocked
    if (expandedTrigger) setExpanded(expandedTrigger, true)

    const contentChanged = !wasOpen || prevPayloadSig !== nextPayloadSig
    if (contentChanged) {
      renderContent(payload)
      prevPayloadSig = nextPayloadSig
    }

    const modality = opts.modality ?? (keyboardModality ? 'keyboard' : 'pointer')
    const animateMotion = opts.animate !== false && !prefersReducedMotion() && !deps.isFrozen() && modality !== 'keyboard'
    if (animateMotion || !wasOpen) cancelAnimations()
    if (!wasOpen) {
      shell.hidden = false
      shell.style.visibility = 'hidden'
    }
    const needReposition = !wasOpen || contentChanged || prevTriggerSig !== nextTriggerSig
    let rect: PopoverRect & { placement: 'bottom' | 'top' }
    let morphFrom = { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 }
    if (needReposition) {
      const prevLeft = shell.style.left
      const prevTop = shell.style.top
      if (!wasOpen) {
        shell.style.left = '0px'
        shell.style.top = '0px'
      }
      shell.style.width = ''
      shell.style.maxHeight = ''
      shell.style.maxWidth = `${Math.max(160, Math.min(320, vw - 16))}px`

      const measured = shell.getBoundingClientRect()
      const popoverSize = {
        width: Math.max(120, Math.min(Math.ceil(measured.width || shell.offsetWidth || 240), Math.max(120, vw - 16))),
        height: Math.max(36, Math.ceil(measured.height || shell.scrollHeight || 100))
      }
      const protectedRects = collectProtectedRects(trigger, shell)
      const placement = computePopoverPlacement({
        triggerRect,
        popoverSize,
        viewport: { width: vw, height: vh, margin: 8 },
        gap: 7,
        protectedRects
      })
      rect = placement.rect
      morphFrom = placement.morphFrom
      const nextLeft = `${Math.round(rect.left)}px`
      const nextTop = `${Math.round(rect.top)}px`
      if (nextLeft !== prevLeft || !wasOpen) shell.style.left = nextLeft
      if (nextTop !== prevTop || !wasOpen) shell.style.top = nextTop
      shell.style.width = `${Math.round(rect.width)}px`
      shell.style.maxHeight = `${Math.max(40, Math.round(rect.height))}px`
      if (shell.dataset.placement !== rect.placement) shell.dataset.placement = rect.placement
      prevRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      prevTriggerSig = nextTriggerSig
    } else {
      rect = { ...previous!, placement: (shell.dataset.placement === 'top' ? 'top' : 'bottom') }
    }
    if (!wasOpen) shell.style.visibility = ''
    if (shell.dataset.popoverId !== payload.id) shell.dataset.popoverId = payload.id
    shell.classList.add('is-open')
    shell.classList.toggle('is-locked', locked)
    if (animateMotion && typeof shell.animate === 'function' && rect.width > 0 && rect.height > 0) {
      const from = wasOpen && previous
        ? {
            translateX: previous.left - rect.left,
            translateY: previous.top - rect.top,
            scaleX: previous.width / rect.width,
            scaleY: previous.height / rect.height
          }
        : morphFrom
      shell.animate(
        [
          {
            transformOrigin: 'top left',
            transform: `translate3d(${from.translateX.toFixed(1)}px, ${from.translateY.toFixed(1)}px, 0) scale(${Math.max(0.25, Math.min(1.6, from.scaleX)).toFixed(3)}, ${Math.max(0.25, Math.min(1.6, from.scaleY)).toFixed(3)})`,
            opacity: wasOpen ? 0.92 : 0.72
          },
          {
            transformOrigin: 'top left',
            transform: 'translate3d(0, 0, 0) scale(1, 1)',
            opacity: 1
          }
        ],
        { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
      contentEl?.animate?.(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: 150, delay: 40, fill: 'backwards', easing: 'ease-out' }
      )
    }
  }

  const toggle = (trigger: HTMLElement, payload: LgPopoverPayload, opts: Omit<LgPopoverOpenOptions, 'locked'> = {}) => {
    if (activeId === payload.id && locked && !shell.hidden) {
      close(false)
      return
    }
    open(trigger, payload, { ...opts, locked: true })
  }

  const refresh = () => {
    if (shell.hidden) return
    if (!deps.canOpen(false)) {
      close(false)
      return
    }
    let trigger: HTMLElement | null = activeTrigger?.isConnected ? activeTrigger : null
    let record = trigger ? triggerRegistry.get(trigger) : undefined
    if (!trigger && activeKey) {
      const keyed = keyedTriggers.get(activeKey)
      if (keyed && keyed.trigger.isConnected) {
        trigger = keyed.trigger
        record = keyed.record
      }
    }
    if (!trigger || !record) {
      close(false)
      return
    }
    const payload = record.getPayload()
    if (!payload) {
      close(false)
      return
    }
    open(trigger, payload, {
      locked,
      modality: keyboardModality ? 'keyboard' : 'pointer',
      ariaExpandedTarget: record.setAriaExpanded ? trigger : null,
      animate: false,
      popoverKey: record.popoverKey
    })
  }

  const wireTrigger = (
    trigger: HTMLElement,
    getPayload: () => LgPopoverPayload | null,
    opts: LgPopoverTriggerOptions = {}
  ) => {
    const popoverKey = opts.popoverKey ?? null
    const record = {
      getPayload,
      openOnHover: opts.openOnHover !== false,
      setAriaExpanded: Boolean(opts.setAriaExpanded),
      toggleOnClick: Boolean(opts.toggleOnClick),
      popoverKey
    }
    triggerRegistry.set(trigger, record)
    if (popoverKey) {
      if (trigger.dataset.popoverKey !== popoverKey) trigger.dataset.popoverKey = popoverKey
      keyedTriggers.set(popoverKey, { trigger, record })
    }
    if (wiredTriggers.has(trigger)) return
    wiredTriggers.add(trigger)
    trigger.addEventListener('pointerenter', () => {
      const current = triggerRegistry.get(trigger)
      if (!current?.openOnHover) return
      keyboardModality = false
      if (locked && activeTrigger !== trigger) return
      const payload = current.getPayload()
      if (!payload) return
      open(trigger, payload, {
        locked: false,
        modality: 'pointer',
        ariaExpandedTarget: current.setAriaExpanded ? trigger : null,
        popoverKey: current.popoverKey
      })
    })
    trigger.addEventListener('pointerleave', () => {
      scheduleClose(trigger)
    })
    trigger.addEventListener('focus', () => {
      const current = triggerRegistry.get(trigger)
      if (!current) return
      if (restoringFocusTo === trigger || (locked && activeTrigger === trigger)) return
      const payload = current.getPayload()
      if (!payload) return
      open(trigger, payload, {
        locked: false,
        modality: 'keyboard',
        ariaExpandedTarget: current.setAriaExpanded ? trigger : null,
        popoverKey: current.popoverKey
      })
    })
    trigger.addEventListener('blur', (event) => {
      if (locked) return
      const next = (event as FocusEvent).relatedTarget
      if (next instanceof Node && shell.contains(next)) return
      scheduleClose(trigger)
    })
    trigger.addEventListener('click', (event) => {
      const current = triggerRegistry.get(trigger)
      if (!current?.toggleOnClick) return
      event.stopPropagation()
      const payload = current.getPayload()
      if (!payload) return
      toggle(trigger, payload, {
        modality: keyboardModality ? 'keyboard' : 'pointer',
        ariaExpandedTarget: current.setAriaExpanded ? trigger : null,
        popoverKey: current.popoverKey
      })
    })
  }

  const onShellEnter = () => cancelClose()
  const onShellLeave = () => scheduleClose()
  const onShellFocusOut = (event: FocusEvent) => {
    if (locked) return
    const next = event.relatedTarget
    if (next instanceof Node && (shell.contains(next) || (activeTrigger && activeTrigger.contains(next)))) return
    scheduleClose()
  }
  const onDocKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Tab' || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
      keyboardModality = true
    }
    if (event.key === 'Tab' && !event.shiftKey && locked && document.activeElement === activeTrigger) {
      const action = contentEl?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      if (action) {
        event.preventDefault()
        action.focus({ preventScroll: true })
      }
    }
    if (event.key === 'Escape' && !shell.hidden) {
      if (nativeOverlayOpen()) return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }
  }
  const onDocPointerDown = (event: Event) => {
    keyboardModality = false
    if (shell.hidden) return
    const target = event.target as Node | null
    if (target && (shell.contains(target) || (activeTrigger && activeTrigger.contains(target)))) return
    close(false)
  }
  const onScroll = (event: Event) => {
    if (shell.hidden) return
    if (event.target instanceof Node && shell.contains(event.target)) return
    if (scrollHost && event.target === scrollHost &&
        scrollHost.scrollTop === scrollTopAtOpen && scrollHost.scrollLeft === scrollLeftAtOpen) return
    close(false)
  }
  const onResize = () => {
    if (!shell.hidden) close(false)
  }

  shell.addEventListener('pointerenter', onShellEnter)
  shell.addEventListener('pointerleave', onShellLeave)
  shell.addEventListener('focusout', onShellFocusOut)
  document.addEventListener('keydown', onDocKeyDown, true)
  document.addEventListener('pointerdown', onDocPointerDown, true)
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', onResize)
  }

  const destroy = () => {
    close(false)
    shell.removeEventListener('pointerenter', onShellEnter)
    shell.removeEventListener('pointerleave', onShellLeave)
    shell.removeEventListener('focusout', onShellFocusOut)
    document.removeEventListener('keydown', onDocKeyDown, true)
    document.removeEventListener('pointerdown', onDocPointerDown, true)
    document.removeEventListener('scroll', onScroll, true)
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onResize)
    }
  }

  return {
    open,
    toggle,
    scheduleClose,
    cancelClose,
    close,
    refresh,
    isOpen: (id?: string) => !shell.hidden && (id === undefined || activeId === id),
    wireTrigger,
    destroy
  }
}
