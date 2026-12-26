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
