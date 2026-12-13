import type { Snapshot } from './protocol.ts'

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const child = document.createElement(tag)
  if (text !== undefined) child.textContent = text
  if (className) child.className = className
  return child
}

export function renderRuns(select: HTMLSelectElement, snapshot: Snapshot) {
  const all = element('option', '全部运行')
  all.value = ''
  select.replaceChildren(all, ...snapshot.runs.map((run) => {
    const option = element('option', run.retired ? `${run.label} · RETIRED` : run.label)
    option.value = run.id
    return option
  }))
  select.value = snapshot.selectedRun ?? ''
}

export function snapshotOrder() {
  const retired = new Set<string>()
  return (current: Snapshot, next: Snapshot) => {
    if (retired.has(next.stream) || (next.stream === current.stream && next.revision < current.revision)) return false
    if (current.stream && current.stream !== next.stream) retired.add(current.stream)
    return true
  }
}
