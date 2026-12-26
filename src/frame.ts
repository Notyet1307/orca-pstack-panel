import type { Snapshot } from './protocol.ts'

export type SelectOptionSpec = {
  value: string
  label: string
  disabled?: boolean
}

type AtomicMoveParent = ParentNode & {
  moveBefore?: (node: Node, child: Node | null) => void
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const child = document.createElement(tag)
  if (text !== undefined) child.textContent = text
  if (className) child.className = className
  return child
}

export function moveOrInsertBefore(parent: HTMLElement, node: Node, before: Node | null) {
  const atomic = parent as AtomicMoveParent
  if (
    typeof atomic.moveBefore === 'function' &&
    parent.isConnected &&
    (node as Element).isConnected &&
    parent.getRootNode?.() === node.getRootNode?.() &&
    node !== parent &&
    !(node as Element).contains?.(parent)
  ) {
    atomic.moveBefore(node, before)
  } else {
    parent.insertBefore(node, before)
  }
}

export function reconcileSelectOptions(
  select: HTMLSelectElement,
  desired: readonly SelectOptionSpec[],
  selectedValue: string,
  opts?: { preserveUserValue?: boolean }
) {
  const existing = Array.from(select.childNodes).filter(
    (node): node is HTMLOptionElement =>
      typeof (node as HTMLElement).tagName === 'string' &&
      (node as HTMLElement).tagName.toLowerCase() === 'option'
  )

  const exactMatch = existing.length === desired.length && existing.every((opt, idx) => {
    const spec = desired[idx]!
    return opt.value === spec.value &&
      opt.textContent === spec.label &&
      Boolean(opt.disabled) === Boolean(spec.disabled)
  })

  const activeEl = typeof document !== 'undefined' ? document.activeElement : null
  let removedFocusedOpt = false
  let nextNodes: HTMLOptionElement[] = existing

  if (!exactMatch) {
    const byValue = new Map<string, HTMLOptionElement[]>()
    for (const opt of existing) {
      const bucket = byValue.get(opt.value)
      if (bucket) bucket.push(opt)
      else byValue.set(opt.value, [opt])
    }

    nextNodes = []
    const kept = new Set<Node>()
    for (const spec of desired) {
      const pool = byValue.get(spec.value)
      const opt = pool?.shift() ?? element('option', spec.label)
      if (opt.value !== spec.value) opt.value = spec.value
      if (opt.textContent !== spec.label) opt.textContent = spec.label
      const nextDisabled = Boolean(spec.disabled)
      if (Boolean(opt.disabled) !== nextDisabled) opt.disabled = nextDisabled
      kept.add(opt)
      nextNodes.push(opt)
    }

    removedFocusedOpt = Boolean(
      activeEl &&
      activeEl !== select &&
      typeof select.contains === 'function' &&
      select.contains(activeEl) &&
      (!kept.has(activeEl) || Boolean((activeEl as HTMLOptionElement).disabled))
    )

    for (let child = select.firstChild; child;) {
      const next = child.nextSibling
      if (!kept.has(child)) child.remove()
      child = next
    }

    let cursor = select.firstChild
    for (const opt of nextNodes) {
      if (opt === cursor) {
        cursor = cursor.nextSibling
      } else {
        moveOrInsertBefore(select, opt, cursor)
      }
    }
  }

  const hasCurrentValid = Boolean(
    opts?.preserveUserValue &&
    desired.some((spec) => spec.value === select.value && !spec.disabled)
  )
  if (!hasCurrentValid && select.value !== selectedValue) {
    select.value = selectedValue
  }

  if (removedFocusedOpt) {
    const fallbackOpt =
      nextNodes.find((opt) => !opt.disabled && opt.value === select.value) ??
      nextNodes.find((opt) => !opt.disabled && opt.value === selectedValue) ??
      nextNodes.find((opt) => !opt.disabled)
    fallbackOpt?.focus?.()
    const nextActive = typeof document !== 'undefined' ? document.activeElement : null
    const stillInside = nextActive === select ||
      Boolean(nextActive && typeof select.contains === 'function' && select.contains(nextActive))
    if (!stillInside) select.focus?.()
  }
}

export function renderRuns(select: HTMLSelectElement, snapshot: Snapshot) {
  const options: SelectOptionSpec[] = [
    { value: '', label: '全部运行' },
    ...snapshot.runs.map((run) => ({
      value: run.id,
      label: run.retired ? `${run.label} · 已结束` : run.label
    }))
  ]
  reconcileSelectOptions(select, options, snapshot.selectedRun ?? '')
}

export function snapshotOrder() {
  const retired = new Set<string>()
  return (current: Snapshot, next: Snapshot) => {
    if (retired.has(next.stream) || (next.stream === current.stream && next.revision < current.revision)) return false
    if (current.stream && current.stream !== next.stream) retired.add(current.stream)
    return true
  }
}
