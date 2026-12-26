import type { SwarmViewContext } from './context.ts'

export const WORKSPACE_TARGET_ICON = 'M8 1.5 V5 M8 11 V14.5 M1.5 8 H5 M11 8 H14.5 M8 5 A3 3 0 1 1 7.99 5'

export function handoffFocus(region: Node, preferred?: Element | null) {
  const active = region.ownerDocument?.activeElement
  if (!active || !region.contains(active)) return
  const inspector = active.closest<HTMLElement>('#inspector')
  const scope = inspector ?? active.closest<HTMLElement>('#content, #situation-strip')
  const selectors = inspector
    ? ['[data-action="inspector-back"], [data-action="routes-back"]', '.drawer-close-btn', '[data-action="inspector-open-evidence"]', '.inspector-task-row']
    : ['[data-action="progress-inspect-evidence"]', '[data-action="toggle-queue-collapse"]', '#overview-worktrees-fold > summary', '.strip-btn']
  const focus = (control?: Element | null) => {
    if (!(control instanceof HTMLElement) || region.contains(control) || control.matches(':disabled') ||
        control.closest('[hidden], [inert]') || !control.getClientRects().length) return false
    control.focus({ preventScroll: true })
    return document.activeElement === control
  }
  if (focus(preferred)) return
  if (scope && selectors.some((selector) => focus(scope.querySelector(selector)))) return
  if (inspector && inspector !== region) {
    inspector.tabIndex = -1
    inspector.focus({ preventScroll: true })
    return
  }
  focus(document.querySelector('.swarm-tabs [aria-selected="true"]'))
}

export function replaceViewChildren(parent: HTMLElement, ...children: Node[]) {
  const active = parent.ownerDocument?.activeElement
  if (active && active !== parent && parent.contains(active)) {
    if (parent.id === 'inspector') {
      parent.tabIndex = -1
      parent.focus({ preventScroll: true })
    } else {
      handoffFocus(parent)
    }
  }
  parent.replaceChildren(...children)
}

export async function focusWorkspace(ctx: SwarmViewContext, key: string, button: HTMLButtonElement) {
  const { revision } = ctx.snapshot
  const status = ctx.beginFocus()
  handoffFocus(button)
  button.disabled = true
  try {
    const res = await orca.plugin.request('swarm.focus', { revision, key })
    status(res.result === 'unavailable' ? '终端或工作区已不可用。' : '')
  } catch {
    status('定位失败。终端或工作区不可用。')
  } finally {
    button.disabled = false
  }
}
