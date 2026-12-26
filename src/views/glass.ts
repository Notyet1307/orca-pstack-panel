import { element } from '../frame.ts'
import { iconSvg } from './format.ts'

export type GlassButtonGroupItem = {
  button?: HTMLButtonElement
  label?: string
  iconPath?: string
  iconSize?: number
  className?: string
  reveal?: boolean
  disabled?: boolean
  ariaLabel?: string
  title?: string
  ariaExpanded?: boolean
  ariaPressed?: boolean
  dataset?: Record<string, string>
  onClick?: (event: MouseEvent, button: HTMLButtonElement) => void
}

export type GlassButtonGroupOptions = {
  ariaLabel: string
  className?: string
  nested?: boolean
  separators?: boolean
  items: readonly (GlassButtonGroupItem | HTMLButtonElement | null | undefined | false)[]
}

export type SlidingLensHandle = {
  sync: (instant?: boolean) => void
  disconnect: () => void
}

export type SearchFieldHandle = {
  clearBtn: HTMLButtonElement
  sync: () => void
}

type NodeLike = {
  tagName?: string
  parentNode?: NodeLike | null
  childNodes?: ArrayLike<unknown>
}

function collectButtons(container: HTMLElement): HTMLButtonElement[] {
  if (typeof container.querySelectorAll === 'function') {
    return Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
  }
  const out: HTMLButtonElement[] = []
  const walk = (node: NodeLike) => {
    const list = node.childNodes
    if (!list) return
    for (let i = 0; i < list.length; i += 1) {
      const child = list[i] as NodeLike
      if (child.tagName?.toLowerCase() === 'button') {
        out.push(child as unknown as HTMLButtonElement)
      }
      walk(child)
    }
  }
  walk(container as unknown as NodeLike)
  return out
}

function findOwnedButton(
  target: EventTarget | null,
  container: HTMLElement,
  buttons: readonly HTMLButtonElement[]
): HTMLButtonElement | null {
  let cursor = target as NodeLike | null
  while (cursor && cursor !== (container as unknown as NodeLike)) {
    if (buttons.includes(cursor as unknown as HTMLButtonElement)) {
      return cursor as unknown as HTMLButtonElement
    }
    cursor = cursor.parentNode ?? null
  }
  return null
}

function syncRovingTabIndex(buttons: readonly HTMLButtonElement[], preferred?: HTMLButtonElement | null) {
  const enabled = buttons.filter((button) => !button.disabled)
  if (!enabled.length) {
    for (const button of buttons) {
      if (button.tabIndex !== -1) button.tabIndex = -1
    }
    return
  }
  const active = preferred && enabled.includes(preferred)
    ? preferred
    : enabled.find((button) => button.tabIndex === 0) ?? enabled[0]!
  for (const button of buttons) {
    const nextIndex = button === active ? 0 : -1
    if (button.tabIndex !== nextIndex) button.tabIndex = nextIndex
  }
}

export type ToolbarNavigationHandle = {
  sync: () => void
}

const wiredToolbars = new WeakMap<HTMLElement, ToolbarNavigationHandle>()

export function wireGlassToolbarNavigation(container: HTMLElement): ToolbarNavigationHandle {
  const existing = wiredToolbars.get(container)
  if (existing) {
    existing.sync()
    return existing
  }
  container.setAttribute('focusgroup', 'toolbar wrap')
  const hasNativeFocusGroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype
  if (hasNativeFocusGroup) {
    const noop = { sync() {} }
    wiredToolbars.set(container, noop)
    return noop
  }

  const sync = () => {
    const buttons = collectButtons(container)
    syncRovingTabIndex(buttons)
  }

  sync()

  container.addEventListener('focusin', (event) => {
    const buttons = collectButtons(container)
    const owned = findOwnedButton(event.target, container, buttons)
    if (owned && !owned.disabled) {
      syncRovingTabIndex(buttons, owned)
    }
  })

  container.addEventListener('keydown', (event) => {
    const keyEvent = event as KeyboardEvent
    const key = keyEvent.key
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return

    const buttons = collectButtons(container)
    const enabled = buttons.filter((button) => !button.disabled)
    if (!enabled.length) return

    const owned = findOwnedButton(keyEvent.target, container, enabled)
    const currentIndex = owned ? enabled.indexOf(owned) : enabled.findIndex((button) => button.tabIndex === 0)
    const safeIndex = currentIndex >= 0 ? currentIndex : 0

    const rtl = typeof getComputedStyle === 'function' && getComputedStyle(container).direction === 'rtl'
    let nextIndex = safeIndex
    if (key === 'Home') {
      nextIndex = 0
    } else if (key === 'End') {
      nextIndex = enabled.length - 1
    } else {
      const delta = key === 'ArrowRight' ? (rtl ? -1 : 1) : (rtl ? 1 : -1)
      nextIndex = (safeIndex + delta + enabled.length) % enabled.length
    }

    const nextButton = enabled[nextIndex]
    if (!nextButton) return
    keyEvent.preventDefault?.()
    syncRovingTabIndex(buttons, nextButton)
    nextButton.focus?.()
  })

  const handle = { sync }
  wiredToolbars.set(container, handle)
  return handle
}

function isButtonElement(
  entry: GlassButtonGroupItem | HTMLButtonElement
): entry is HTMLButtonElement {
  return typeof (entry as NodeLike).tagName === 'string' &&
    (entry as NodeLike).tagName!.toLowerCase() === 'button'
}

function buildGroupButton(entry: GlassButtonGroupItem | HTMLButtonElement): HTMLButtonElement {
  if (isButtonElement(entry)) {
    entry.classList.add('glass-group-item')
    return entry
  }

  const button = entry.button ?? element('button')
  if (!entry.button) button.type = 'button'
  if (entry.className) {
    for (const token of entry.className.split(/\s+/).filter(Boolean)) {
      button.classList.add(token)
    }
  }
  button.classList.add('glass-group-item')
  if (entry.reveal) button.classList.add('has-reveal')

  if (!entry.button) {
    if (entry.iconPath) {
      button.append(iconSvg(entry.iconPath, entry.iconSize ?? 13))
    }
    if (entry.label !== undefined) {
      if (entry.reveal) {
        button.append(element('span', entry.label, 'glass-reveal-label'))
      } else if (entry.iconPath) {
        button.append(element('span', entry.label, 'glass-item-label'))
      } else {
        button.textContent = entry.label
      }
    }
  } else if (entry.iconPath) {
    const existingText = button.textContent ?? ''
    button.textContent = ''
    button.append(
      iconSvg(entry.iconPath, entry.iconSize ?? 13),
      element('span', existingText, entry.reveal ? 'glass-reveal-label' : 'glass-item-label')
    )
  }

  if (entry.disabled !== undefined) button.disabled = entry.disabled
  if (entry.ariaLabel !== undefined) button.setAttribute('aria-label', entry.ariaLabel)
  if (entry.title !== undefined) button.title = entry.title
  if (entry.ariaExpanded !== undefined) button.setAttribute('aria-expanded', String(entry.ariaExpanded))
  if (entry.ariaPressed !== undefined) button.setAttribute('aria-pressed', String(entry.ariaPressed))
  if (entry.dataset) {
    for (const [key, value] of Object.entries(entry.dataset)) {
      button.dataset[key] = value
    }
  }
  if (entry.onClick) {
    const handler = entry.onClick
    button.addEventListener('click', (event) => handler(event as MouseEvent, button))
  }
  return button
}

export function createGlassButtonGroup(opts: GlassButtonGroupOptions): HTMLElement {
  const classes = ['glass-btn-group']
  if (opts.className) classes.push(opts.className)
  const group = element('div', undefined, classes.join(' '))
  group.setAttribute('role', opts.nested ? 'group' : 'toolbar')
  group.setAttribute('aria-label', opts.ariaLabel)

  const resolvedItems = opts.items.filter(
    (entry): entry is GlassButtonGroupItem | HTMLButtonElement => Boolean(entry)
  )
  const includeSeparators = opts.separators !== false

  resolvedItems.forEach((entry, index) => {
    if (includeSeparators && index > 0) {
      const sep = element('span', undefined, 'glass-group-sep')
      sep.setAttribute('role', 'separator')
      sep.setAttribute('aria-orientation', 'vertical')
      group.append(sep)
    }
    group.append(buildGroupButton(entry))
  })

  if (!opts.nested) {
    wireGlassToolbarNavigation(group)
  }
  return group
}

export function attachSlidingGlassLens(trackEl: HTMLElement, itemSelector: string): SlidingLensHandle {
  const lens = element('span', undefined, 'glass-sliding-lens')
  lens.setAttribute('aria-hidden', 'true')
  trackEl.insertBefore(lens, trackEl.firstChild)

  let disconnected = false
  let animFrameId: number | null = null
  let lastX = ''
  let lastW = ''
  const observed = new Set<Element>()

  const getItems = (): HTMLElement[] => {
    if (typeof trackEl.querySelectorAll !== 'function') return []
    return Array.from(trackEl.querySelectorAll<HTMLElement>(itemSelector))
  }

  let observer: ResizeObserver | null = null

  const observeTargets = (items: readonly HTMLElement[]) => {
    if (!observer) return
    if (!observed.has(trackEl)) {
      observed.add(trackEl)
      observer.observe(trackEl)
    }
    for (const item of items) {
      if (!observed.has(item)) {
        observed.add(item)
        observer.observe(item)
      }
    }
  }

  const sync = (instant = false) => {
    if (disconnected) return
    if (!trackEl.style || typeof trackEl.getBoundingClientRect !== 'function') return

    const items = getItems()
    observeTargets(items)
    const active = items.find((item) => {
      if (typeof item.getAttribute !== 'function') return false
      return item.getAttribute('aria-selected') === 'true' || item.getAttribute('aria-pressed') === 'true'
    })
    if (!active || typeof active.getBoundingClientRect !== 'function') {
      if (trackEl.dataset.lensReady !== undefined) delete trackEl.dataset.lensReady
      if (trackEl.dataset.lensAnimated !== undefined) delete trackEl.dataset.lensAnimated
      lastX = ''
      lastW = ''
      return
    }

    const trackRect = trackEl.getBoundingClientRect()
    const activeRect = active.getBoundingClientRect()
    const width = activeRect.width > 0 ? activeRect.width : (active.offsetWidth || 0)
    if (width <= 0) {
      if (trackEl.dataset.lensReady !== undefined) delete trackEl.dataset.lensReady
      lastX = ''
      lastW = ''
      return
    }

    const x = activeRect.width > 0 && trackRect.width > 0
      ? activeRect.left - trackRect.left - (trackEl.clientLeft || 0) + (trackEl.scrollLeft || 0)
      : (active.offsetLeft || 0)

    const nextX = `${Math.max(0, x).toFixed(2)}px`
    const nextW = `${width.toFixed(2)}px`
    const wasReady = trackEl.dataset.lensReady === 'true'
    if (wasReady && nextX === lastX && nextW === lastW) return

    if (instant && lens.style) {
      lens.style.transition = 'none'
    }
    if (nextX !== lastX) {
      trackEl.style.setProperty('--lens-x', nextX)
      lastX = nextX
    }
    if (nextW !== lastW) {
      trackEl.style.setProperty('--lens-w', nextW)
      lastW = nextW
    }
    if (!wasReady) trackEl.dataset.lensReady = 'true'
    if (instant && lens.style) {
      void lens.offsetWidth
      lens.style.transition = ''
    }

    if (!wasReady && typeof requestAnimationFrame === 'function' && animFrameId === null) {
      animFrameId = requestAnimationFrame(() => {
        animFrameId = null
        if (!disconnected && trackEl.dataset.lensReady === 'true') {
          trackEl.dataset.lensAnimated = 'true'
        }
      })
    }
  }

  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(() => sync(true))
    observeTargets(getItems())
  }
  const onResize = () => sync(true)
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', onResize)
  }

  sync(true)

  const disconnect = () => {
    disconnected = true
    if (animFrameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(animFrameId)
      animFrameId = null
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onResize)
    }
    observer?.disconnect()
    observer = null
    observed.clear()
  }

  return { sync, disconnect }
}

export function enhanceGlassSearchField(
  wrapEl: HTMLElement,
  inputEl: HTMLInputElement,
  onClear: () => void
): SearchFieldHandle {
  const clearBtn = element('button', undefined, 'search-clear-btn')
  clearBtn.type = 'button'
  clearBtn.setAttribute('aria-label', '清空搜索')
  clearBtn.title = '清空搜索'
  clearBtn.append(iconSvg('M4.5 4.5 L11.5 11.5 M11.5 4.5 L4.5 11.5', 12))

  const sync = () => {
    clearBtn.hidden = inputEl.value.length === 0
  }

  inputEl.addEventListener('input', sync)
  clearBtn.addEventListener('click', () => {
    inputEl.value = ''
    onClear()
    sync()
    inputEl.focus?.()
  })

  wrapEl.append(clearBtn)
  sync()

  return { clearBtn, sync }
}
