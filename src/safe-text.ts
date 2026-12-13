export type TextSpan = { kind: 'text' | 'code'; value: string }
export type FormattedBlock = { kind: 'line' | 'bullet'; spans: TextSpan[] }

const INLINE_TOKEN = /`([^`\n]{1,120})`|(?:^|(?<=[\s(,]))((?:\.?\.?\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*-]+(?:\.[A-Za-z0-9_-]+)*|[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|json|md|yml|yaml|css|html|sh|tsv)|--[a-z][a-z0-9-]{1,40})(?=$|[\s),;:，。；：、])/g

export function tokenizeInline(text: string): TextSpan[] {
  const spans: TextSpan[] = []
  let last = 0
  INLINE_TOKEN.lastIndex = 0
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const index = match.index ?? 0
    if (index > last) spans.push({ kind: 'text', value: text.slice(last, index) })
    const code = match[1] ?? match[2] ?? ''
    if (code) spans.push({ kind: 'code', value: code })
    last = index + match[0].length
  }
  if (last < text.length) spans.push({ kind: 'text', value: text.slice(last) })
  return spans.length ? spans : [{ kind: 'text', value: text }]
}

export function tokenizeMessage(text: string): FormattedBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: FormattedBlock[] = []
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const bullet = /^(?:[-*•])\s+(.*)$/.exec(trimmed)
    if (bullet) {
      blocks.push({ kind: 'bullet', spans: tokenizeInline(bullet[1]) })
    } else {
      blocks.push({ kind: 'line', spans: tokenizeInline(trimmed) })
    }
  }
  return blocks
}

export function appendFormattedText(container: HTMLElement, text: string) {
  const blocks = tokenizeMessage(text)
  let list: HTMLUListElement | null = null
  for (const block of blocks) {
    if (block.kind === 'bullet') {
      if (!list) {
        list = document.createElement('ul')
        list.className = 'post-bullets'
        container.appendChild(list)
      }
      const li = document.createElement('li')
      appendSpans(li, block.spans)
      list.appendChild(li)
    } else {
      list = null
      const p = document.createElement('p')
      p.className = 'post-line'
      appendSpans(p, block.spans)
      container.appendChild(p)
    }
  }
}

function appendSpans(parent: HTMLElement, spans: TextSpan[]) {
  for (const span of spans) {
    if (span.kind === 'code') {
      const code = document.createElement('code')
      code.className = 'inline-code'
      code.textContent = span.value
      parent.appendChild(code)
    } else {
      parent.appendChild(document.createTextNode(span.value))
    }
  }
}
