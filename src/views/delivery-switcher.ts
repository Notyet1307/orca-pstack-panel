import { element } from '../frame.ts'
import type { ProgressFilter, SwarmViewContext } from './context.ts'
import { swarmIcon } from './format.ts'
import { matchesDeliveryFilter, type DeliveryEntry, type queryDeliveryEntries } from './task-detail.ts'

export function createDeliverySwitcher(
  ctx: SwarmViewContext,
  labels: Partial<Record<ProgressFilter, string>>,
  select: (entry: DeliveryEntry) => void,
  locate: (id: string, reviewId: string | null) => void
) {
  const shell = element('div', undefined, 'delivery-switcher-shell')
  const bar = element('div', undefined, 'delivery-switcher-bar')
  const backdrop = element('div', undefined, 'delivery-switcher-backdrop')
  const panel = element('div', undefined, 'delivery-switcher-popover')
  panel.id = 'delivery-switcher-popover'
  const button = (text: string, onClick: () => void, className = 'link-btn') => {
    const node = element('button', text, className)
    node.type = 'button'
    node.addEventListener('click', onClick)
    return node
  }
  const trigger = button('', () => toggle(), 'delivery-switcher-trigger')
  trigger.id = 'delivery-switcher-btn'
  trigger.dataset.action = 'toggle-delivery-switcher'
  trigger.setAttribute('aria-controls', panel.id)
  const label = element('span')
  trigger.append(swarmIcon('layers', 16), label, swarmIcon('chevron', 12), element('kbd', '⌘K', 'delivery-kbd-hint'))
  const meta = element('div', undefined, 'delivery-switcher-meta')
  let first: DeliveryEntry | undefined
  let urgent: DeliveryEntry | undefined
  const jump = button('', () => urgent && select(urgent), 'queue-urgent-pill')
  const latest = button('回到最新', () => first && select(first))
  latest.dataset.action = 'return-latest-delivery'
  const reset = button('清空筛选', () => {
    ctx.progressFilter = 'all'
    changeQuery('')
    trigger.focus()
  })
  const position = element('span', '', 'mono muted')
  meta.append(jump, latest, reset, position)
  bar.append(trigger, meta)
  shell.append(bar, backdrop, panel)

  const controls = element('div', undefined, 'delivery-search-controls')
  const field = element('div', undefined, 'delivery-search-field')
  const search = element('input')
  search.type = 'search'
  search.setAttribute('aria-label', '搜索交付')
  search.placeholder = '搜任务、提交、PR 或独审'
  search.maxLength = 144
  search.addEventListener('input', () => changeQuery(search.value))
  const clear = button('', () => {
    changeQuery('')
    search.focus()
  })
  clear.dataset.action = 'clear-delivery-search'
  clear.setAttribute('aria-label', '清空搜索')
  clear.append(swarmIcon('clear'))
  field.append(swarmIcon('search', 16), search, clear)
  const chips = element('div', undefined, 'delivery-filter-chips')
  chips.setAttribute('role', 'group')
  chips.setAttribute('aria-label', '按交付状态筛选')
  const filters = (Object.keys(labels) as ProgressFilter[]).map((key) => {
    const chip = button(labels[key]!, () => {
      ctx.progressFilter = key
      changeQuery(search.value)
    }, 'delivery-filter-chip')
    chip.dataset.progressFilter = key
    const count = element('span', '', 'mono')
    chip.append(count)
    chips.append(chip)
    return { key, chip, count }
  })
  controls.append(field, chips)
  const list = element('div', undefined, 'delivery-switcher-list')
  const footer = element('div', undefined, 'delivery-switcher-footer')
  const status = element('span', '', 'muted')
  status.setAttribute('role', 'status')
  function movePage(delta: number) {
    ctx.deliveryPage = (ctx.deliveryPage ?? 0) + delta
    list.scrollTop = 0
    ctx.renderActiveTab()
  }
  const prev = button('上一页', () => movePage(-1))
  const next = button('下一页', () => movePage(1))
  const conflict = button('清除冲突筛选并定位', () => {
    const target = ctx.deliveryLocate
    if (!target) return
    ctx.progressFilter = 'all'
    ctx.deliveryQuery = ''
    locate(target.id, target.reviewId)
  })
  footer.append(status, prev, next, conflict, element('span', '↑↓ 移动 · Enter 切换 · Esc 关闭', 'delivery-kbd-hint muted'))
  panel.append(controls, list, footer)

  function changeQuery(value: string) {
    ctx.deliveryQuery = value
    ctx.deliveryPage = 0
    ctx.deliveryLocate = undefined
    list.scrollTop = 0
    ctx.renderActiveTab()
  }
  function focusSearch() {
    bar.scrollIntoView?.({ block: 'start' })
    search.focus({ preventScroll: true })
  }
  function toggle(open = !ctx.deliverySwitcherOpen) {
    if (open) ctx.popover.close(false)
    ctx.deliverySwitcherOpen = open
    ctx.renderActiveTab()
    if (open) focusSearch()
    else trigger.focus()
  }
  backdrop.addEventListener('click', () => toggle(false))
  panel.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    const down = event.key === 'ArrowDown'
    const submit = event.key === 'Enter' && event.target === search
    if (!down && !submit && event.key !== 'ArrowUp') return
    const rows = Array.from(list.querySelectorAll<HTMLButtonElement>('.delivery-queue-main'))
    if (!rows.length) return
    event.preventDefault()
    if (submit) return rows[0]!.click()
    const current = rows.findIndex((row) => row === document.activeElement)
    const index = current < 0 ? (down ? 0 : rows.length - 1) : (current + (down ? 1 : -1) + rows.length) % rows.length
    rows[index]!.focus()
  })

  function sync(all: DeliveryEntry[], active: DeliveryEntry | undefined, retired: boolean, query: ReturnType<typeof queryDeliveryEntries>) {
    if (!all.length) ctx.deliverySwitcherOpen = false
    panel.hidden = backdrop.hidden = !ctx.deliverySwitcherOpen
    trigger.setAttribute('aria-expanded', String(ctx.deliverySwitcherOpen))
    first = all[0]
    urgent = all.find((item) => item !== active && item.attention === 'human') ??
      all.find((item) => item !== active && item.attention === 'exception')
    jump.hidden = !urgent
    if (urgent) {
      jump.className = `queue-urgent-pill is-${urgent.attention}`
      jump.textContent = urgent.attention === 'human' ? '等你决定' : '有异常'
      jump.title = urgent.title
    }
    latest.hidden = !active || active === first
    const value = ctx.deliveryQuery ?? ''
    reset.hidden = !value && ctx.progressFilter === 'all'
    label.textContent = !reset.hidden ? `筛选结果 · ${query.total} / ${all.length} 项`
      : all.length === 1 ? '当前 1 项' : `全部交付 · ${all.length} 项`
    position.hidden = !active || !jump.hidden || !latest.hidden || !reset.hidden
    if (active) position.textContent = `第 ${all.indexOf(active) + 1} / ${all.length} 项`
    if (search.value !== value) search.value = value
    clear.hidden = !value
    for (const { key, chip, count } of filters) {
      chip.hidden = key === 'active' && retired
      chip.setAttribute('aria-pressed', String(ctx.progressFilter === key))
      count.textContent = String(all.filter((entry) => matchesDeliveryFilter(entry, key, retired)).length)
    }
    const { attempts, rounds } = query.matches.reduce((total, { delivery }) => ({
      attempts: total.attempts + (delivery?.attempts.length ?? 0), rounds: total.rounds + (delivery?.reviews.length ?? 0)
    }), { attempts: 0, rounds: 0 })
    const text = `${query.total} 项交付 · ${attempts} 次派工 · ${rounds} 轮独审 · 第 ${query.page + 1} / ${query.pages} 页`
    if (status.textContent !== text) status.textContent = text
    prev.hidden = next.hidden = query.pages === 1
    prev.disabled = query.page === 0
    next.disabled = query.page + 1 >= query.pages
    conflict.hidden = !ctx.deliveryLocate
  }
  return { shell, trigger, list, search, toggle, focusSearch, sync }
}
