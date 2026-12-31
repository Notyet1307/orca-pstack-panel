const { writeFile } = await import('node:fs/promises')
const assert = (condition, message) => { if (!condition) throw new Error(message) }
const card = '.focus-task-card'
const controls = '.delivery-search-controls'
const row = (id) => `.delivery-queue-row[data-focus-entry-id="${id}"]`
const round = (number) => `${card} [data-review-round="replay-review-${number}"]`

const trigger = '#delivery-switcher-btn'
const panel = '#delivery-switcher-popover'
const chip = (key) => `${controls} [data-progress-filter="${key}"]`
async function openSwitcher() {
  await page.waitForSelector(trigger)
  if (await page.evaluate((sel) => document.querySelector(sel).hidden, panel)) {
    await page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: 'start' }), trigger)
    await page.click(trigger)
  }
  await page.waitForSelector(panel + ':not([hidden])')
}

async function clickVisible(selector) {
  if (selector.startsWith('.delivery-queue-row')) await openSwitcher()
  await page.evaluate((target) => document.querySelector(target).scrollIntoView({ block: 'center' }), selector)
  try {
    await page.click(selector)
  } catch (error) {
    const hit = await page.evaluate((target) => {
      const box = document.querySelector(target).getBoundingClientRect()
      const el = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return { target: box.toJSON(), hit: el?.className, popover: document.querySelector('#lg-popover:not([hidden])')?.innerText }
    }, selector)
    throw new Error(`${selector}: ${JSON.stringify(hit)}`, { cause: error })
  }
}

async function viewport(width, height) {
  const resize = (scale) => page.cdp('Emulation.setDeviceMetricsOverride', {
    width: Math.round(width * scale), height: Math.round(height * scale), deviceScaleFactor: 1, mobile: false
  })
  await resize(1)
  const scale = width / await page.evaluate(() => innerWidth)
  if (Math.abs(scale - 1) > 0.01) await resize(scale)
  return scale
}

async function capture(name, width, height, scale) {
  const { data } = await page.cdp('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: Math.round(width * scale), height: Math.round(height * scale), scale: 1 / scale }
  })
  await writeFile(OUTPUT + '/' + name + '.png', Buffer.from(data, 'base64'))
}

async function noOverflow() {
  const size = await page.evaluate(() => {
    const area = document.querySelector('.canvas-inner')
    const root = document.documentElement
    return {
      root: [root.scrollWidth, root.clientWidth],
      area: [area.scrollWidth, area.clientWidth],
      overflow: root.scrollWidth > root.clientWidth || area.scrollWidth > area.clientWidth,
      title: document.querySelector('.focus-title')?.getBoundingClientRect().width
    }
  })
  assert(!size.overflow && size.title > 0, JSON.stringify(size))
}

async function phase(name) {
  await page.evaluate((step) => window.stepDeliveryReplay(step), name)
  return page.evaluate(() => {
    const selected = document.querySelector('.focus-task-card')
    return {
      selected: selected?.dataset.focusEntryId,
      lead: document.querySelector('[data-focus-entry-id="replay-lead"]')?.textContent,
      sibling: document.querySelector('[data-focus-entry-id="replay-sibling"]')?.textContent,
      stage: selected?.querySelector('[data-current-stage="true"]')?.dataset.stageKey,
      reviewStage: selected?.querySelector('.lg-stage-seg[data-stage-key="review"]')?.dataset.stageState,
      hero: selected?.querySelector('.focus-callout-title')?.textContent,
      motion: [...(selected?.querySelectorAll('.lg-stage-seg.is-glow') ?? [])].map((node) => node.dataset.stageKey),
      pulses: selected?.querySelectorAll('.pulse-ring').length,
      current: selected?.querySelector('.delivery-round-comparison')?.textContent,
      decision: document.querySelector('#personal-decisions:not([hidden])')?.textContent ?? ''
    }
  })
}

const attemptHistory = `${card} .delivery-attempt-history`
const reviewHistory = `${card} .delivery-review-history`

async function openHistory(selector) {
  await page.waitForSelector(`${selector} > summary`)
  if (!await page.evaluate((sel) => document.querySelector(sel).open, selector)) {
    await clickVisible(`${selector} > summary`)
  }
  await page.waitForSelector(`${selector}[open]`)
}

for (const [width, entry] of [[280, ''], [1440, 'canvas']]) {
  const height = 1000
  await navigate(`${URL}${entry}?scenario=delivery-circuit&theme=light`)
  const scale = await viewport(width, height)
  const history = `${card} .delivery-circuit-history`
  await page.waitForSelector(history)
  const readHandoff = () => page.evaluate((selector) => {
    const fold = document.querySelector(selector)
    const focus = fold.closest('.focus-task-card')
    const clipped = [...fold.children].some((el) => {
      const box = el.getBoundingClientRect()
      return box.width && (box.left < 0 || box.right > innerWidth || el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight + 1)
    })
    return { selected: focus.dataset.focusEntryId, title: focus.querySelector('.focus-title').textContent,
      stage: focus.querySelector('[data-current-stage="true"]')?.dataset.stageKey,
      header: document.querySelector('#live-pill').innerText,
      chevron: fold.querySelector('summary svg').getBoundingClientRect().width,
      open: fold.open, text: fold.innerText, card: focus.innerText, clipped,
      decision: document.querySelector('#personal-decisions:not([hidden])')?.innerText ?? '' }
  }, history)
  const before = await readHandoff()
  assert(before.title.includes('第二项交付') && !before.open && !before.clipped && before.stage === 'implementation' &&
    before.chevron >= 10 && before.header.includes('进行中') &&
    /2 轮独审退回.*前提存疑.*claude 熔断停工.*codex 已接手，执行中。无需你操作/.test(before.text) &&
    !/申请解锁|返工已提交|归属未确认|当前阶段「独审」/.test(before.card) && !before.decision, JSON.stringify(before))
  await noOverflow()
  await capture('circuit-' + width, width, height, scale)
  await openHistory(history)
  const expanded = await readHandoff()
  assert(!expanded.clipped && ['派工 1', '原实施树', '派工 2', '救援树', '刷新后选中项丢失', '历史审查覆盖了当前状态',
    '运行记录 · claude / opus · high', '运行记录 · codex / astra · high', '仅请求 · codex / astra · max',
    '尚无本次独审记录'].every((line) => expanded.text.includes(line)), JSON.stringify(expanded))
  await noOverflow()
  await capture('circuit-expanded-' + width, width, height, scale)
  await openSwitcher()
  const ids = await page.evaluate(() => [...document.querySelectorAll('.delivery-queue-row')].map((el) => el.dataset.focusEntryId))
  assert(ids.length === 2 && ids.filter((id) => id === before.selected).length === 1, JSON.stringify(ids))
  await clickVisible(row(before.selected) + ' .delivery-queue-main')
  await openHistory(history)
  await clickVisible('#refresh')
  await page.waitForSelector(card + ' [data-review-id="b5b5b5b5b5b5"]')
  const after = await readHandoff()
  assert(after.selected === before.selected && after.open && !after.clipped && after.text.includes('已回报完成') &&
    after.stage === 'verification' && !/自动重试已暂停|受阻/.test(after.header) &&
    after.text.includes('第 3 轮 · 通过') && after.text.includes('熔断停工') && !after.card.includes('申请解锁'), JSON.stringify(after))
  await noOverflow()
  await writeFile(OUTPUT + '/circuit-' + width + '.json', JSON.stringify({ before, expanded, after }, null, 2))
}

for (const [width, height] of [[960, 720], [1440, 900]]) {
  await navigate(URL + 'canvas?scenario=delivery-catalog&theme=light-warm')
  const scale = await viewport(width, height)
  await page.waitForSelector(card)
  await capture('focus-default-' + width, width, height, scale)
  assert(await page.evaluate(() => {
    const box = document.querySelector('.focus-task-card').getBoundingClientRect()
    const btn = document.querySelector('#delivery-switcher-btn')
    return !document.querySelector('.progress-queue-column, .progress-collapse-btn, .delivery-search-controls select') &&
      !btn.querySelector('kbd') && !btn.textContent.includes('⌘K') &&
      document.querySelector('#delivery-switcher-popover').hidden && box.width >= 880 && Math.abs(box.left + box.right - innerWidth) < 20
  }), 'catalog must default to a single centered detail without a ⌘K shortcut badge')
  await page.evaluate(() => {
    window.__cmdkEvents = []
    window.__cmdkListener = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        window.__cmdkEvents.push({ key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey, defaultPrevented: event.defaultPrevented })
      }
    }
    window.addEventListener('keydown', window.__cmdkListener)
  })
  await page.keyboard.press('Meta+k')
  await page.keyboard.press('Control+k')
  const cmdk = await page.evaluate(() => {
    window.removeEventListener('keydown', window.__cmdkListener)
    const events = window.__cmdkEvents
    delete window.__cmdkListener
    delete window.__cmdkEvents
    return { events, hidden: document.querySelector('#delivery-switcher-popover').hidden }
  })
  assert(cmdk.hidden && cmdk.events.length === 2 &&
    cmdk.events.some((event) => event.metaKey && !event.defaultPrevented) &&
    cmdk.events.some((event) => event.ctrlKey && !event.defaultPrevented),
    'Meta+k / Control+k must not open or intercept the delivery switcher: ' + JSON.stringify(cmdk))
  await openSwitcher()
  await capture('focus-switcher-' + width, width, height, scale)
  const layout = await page.evaluate(() => {
    const queue = document.querySelector('.delivery-switcher-list')
    const detail = document.querySelector('.progress-detail-column')
    const search = document.querySelector('.delivery-search-controls')
    const header = document.querySelector('.canvas-header')
    const before = search.getBoundingClientRect().top
    queue.scrollTop = 120
    const frame = [...document.querySelectorAll('.swarm-shell, .canvas-inner, .canvas-workbench, #content, .progress-view, .progress-ledger')]
      .map((el) => [el.className, el.clientWidth, el.clientHeight, getComputedStyle(el).gridTemplateRows])
    const snapshot = {
      internalId: /\b[0-9a-f]{24}\b/i.test(queue.innerText + ' ' + detail.innerText),
      viewport: [innerWidth, innerHeight],
      frame,
      queueBottom: queue.getBoundingClientRect().bottom,
      panelBottom: document.querySelector('#delivery-switcher-popover').getBoundingClientRect().bottom,
      queueScroll: queue.scrollTop,
      detailScroll: detail.scrollTop,
      headerBackground: getComputedStyle(header).backgroundColor,
      headerBlur: getComputedStyle(header).backdropFilter,
      searchShift: Math.abs(before - search.getBoundingClientRect().top),
      dataSource: document.querySelector('#source-pill')?.innerText,
      chips: search.querySelectorAll('.delivery-filter-chip .mono').length,
      queueMaterial: getComputedStyle(queue.querySelector('.delivery-queue-row')).backgroundColor,
      detailMaterial: getComputedStyle(detail.querySelector('.progress-card')).backgroundColor
    }
    queue.scrollTop = 0
    return snapshot
  })
  assert(layout.viewport[0] === width && layout.queueBottom <= layout.viewport[1] && layout.panelBottom <= layout.viewport[1] &&
    layout.queueScroll > 0 && layout.detailScroll === 0 && layout.searchShift <= 3,
    'The results must scroll independently below fixed search controls: ' + JSON.stringify({ width, layout }))
  assert(layout.headerBackground === 'rgba(255, 255, 255, 0.74)' && layout.headerBlur.includes('blur(20px)') &&
    layout.chips >= 8 && !layout.internalId &&
    layout.queueMaterial === 'rgb(242, 229, 188)' && layout.detailMaterial === layout.queueMaterial && layout.dataSource,
    'The header or task cards departed from the host theme: ' + JSON.stringify({ width, layout }))
  await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] })
  if (await page.evaluate(() => matchMedia('(prefers-reduced-transparency: reduce)').matches)) {
    await page.waitForFunction(() => {
      const style = getComputedStyle(document.querySelector('.canvas-header'))
      return style.backdropFilter === 'none' && style.backgroundColor === 'rgb(242, 229, 188)' &&
        ['.delivery-switcher-bar', '.delivery-switcher-popover'].every((selector) => {
          const surface = getComputedStyle(document.querySelector(selector))
          return surface.backdropFilter === 'none' && surface.backgroundColor === style.backgroundColor
        })
    })
  }
  await page.cdp('Emulation.setEmulatedMedia', { features: [] })
  await noOverflow()
  const first = await page.evaluate(() => document.querySelector('.delivery-queue-row').dataset.focusEntryId)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowUp')
  const history = await page.evaluate(() => document.activeElement.closest('.delivery-queue-row')?.dataset.focusEntryId)
  await page.keyboard.press('Enter')
  assert(await page.evaluate(({ first, history }) => history && history !== first &&
    document.querySelector('.focus-task-card').dataset.focusEntryId === history &&
    document.querySelector('#delivery-switcher-popover').hidden && document.activeElement.id === 'delivery-switcher-btn',
  { first, history }), 'keyboard selection did not switch and restore focus')
  await page.click('[data-action="return-latest-delivery"]')
  assert(await page.evaluate((id) => document.querySelector('.focus-task-card').dataset.focusEntryId === id, first), 'latest target')
  await page.keyboard.press('/')
  await page.waitForSelector(panel + ':not([hidden])')
  assert(await page.evaluate(() => document.activeElement?.matches('.delivery-search-field input')),
    'slash shortcut must focus the delivery search input')
  const outside = await page.evaluate(() => {
    const box = document.querySelector('.delivery-switcher-backdrop').getBoundingClientRect()
    return { x: box.left + 3, y: box.bottom - 10 }
  })
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.cdp('Input.dispatchMouseEvent', { type, ...outside, button: 'left', clickCount: 1 })
  }
  assert(await page.evaluate(() => document.querySelector('#delivery-switcher-popover').hidden &&
    document.activeElement.id === 'delivery-switcher-btn'), 'backdrop must close and restore focus')
}

const versions = {}
for (const mode of ['live', 'archived']) {
  const scale = await viewport(1440, 900)
  await navigate(`${URL}canvas?scenario=delivery-versions-${mode}&theme=light`)
  const search = `${controls} input`
  await openSwitcher()
  await page.fill(search, '#102')
  await page.keyboard.press('Escape')
  await page.waitForSelector(reviewHistory + ' > summary')
  const folded = await page.evaluate(({ card, attemptHistory, reviewHistory }) => {
    const detail = document.querySelector(card)
    const latest = detail.querySelector('.delivery-round[aria-current="true"]')
    const ci = detail.querySelector('.lg-stage-seg[data-stage-key="ci"]')
    return {
      attemptsClosed: !document.querySelector(attemptHistory).open,
      historyClosed: !document.querySelector(reviewHistory).open,
      visibleHistory: /第 [12] 轮独审/.test(detail.innerText),
      expanded: latest?.querySelector('[aria-expanded]')?.getAttribute('aria-expanded'),
      latest: latest?.innerText,
      source: Boolean(latest?.querySelector('[data-action="open-delivery-round-post"]')),
      ciWaiting: ci?.innerText.includes('CI待核实') && ci.querySelector('.stage-point-rim')?.hasAttribute('stroke-dasharray') &&
        Boolean(ci.querySelector('svg[data-icon="pr"]')) && !ci.querySelector('svg[data-icon="check_solid"]'),
      visibleText: detail.innerText
    }
  }, { card, attemptHistory, reviewHistory })
  assert(folded.attemptsClosed && folded.historyClosed && !folded.visibleHistory && folded.expanded === 'true' &&
    folded.latest.includes('第 3 轮') && folded.source, JSON.stringify(folded))
  assert(!/\b[0-9a-f]{40}\b|https?:\/\/github\.com/i.test(folded.visibleText), 'default detail exposes raw evidence')
  assert(folded.ciWaiting, 'a linked PR with unknown CI must keep its dashed node and pending hint')
  await capture('light-glass-initial-' + mode, 1440, 900, scale)
  await openHistory(attemptHistory)
  await page.waitForSelector('.delivery-attempt-list li:nth-child(2)')
  await openHistory(reviewHistory)
  const rejected = await page.evaluate((sel) => [...document.querySelectorAll(sel + ' .delivery-round')]
    .map((row) => row.innerText), reviewHistory)
  assert(rejected.length === 2 && rejected.every((text) => /退回|未通过/.test(text)) &&
    rejected.some((text) => text.includes('第 1 轮')) && rejected.some((text) => text.includes('第 2 轮')),
    'expanded review history lost the rejected rounds')
  const read = () => page.evaluate(() => ({
    rows: [...document.querySelectorAll('.delivery-queue-main')].map((node) => node.innerText),
    selected: document.querySelector('.focus-title')?.textContent ?? null,
    attempts: [...document.querySelectorAll('.delivery-attempt-list li > span')].map((node) => node.innerText),
    failedReport: document.querySelector('.delivery-attempt-list li:first-child')?.innerText ?? '',
  }))
  const delivery = await read()
  await clickVisible(`${attemptHistory} li:first-child [data-action="open-delivery-round-post"]`)
  await page.waitForFunction(() => document.querySelector('.inspector-source-body')?.innerText.includes('独审退回，保留原文'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.textContent === '查看实施回报')
  await capture('delivery-versions-' + mode, 1440, 900, scale)
  await page.click(`${card} [data-action="progress-inspect-evidence"]`)
  const evidence = '#inspector:not([hidden]) [data-review-id]'
  await page.waitForSelector(evidence)
  delivery.rounds = await page.evaluate((selector) =>
    [...document.querySelectorAll(selector)].map((node) => node.innerText), evidence)
  await capture('delivery-versions-review-' + mode, 1440, 900, scale)
  await page.keyboard.press('Escape')
  await openSwitcher()
  const queries = {}
  for (const query of ['2222222', 'dadadad', 'd7ab3c0', '4444444', '5555555']) {
    await page.fill(search, query)
    queries[query] = await read()
  }
  versions[mode] = { delivery, queries }
}
await writeFile(OUTPUT + '/delivery-versions.json', JSON.stringify(versions, null, 2) + '\n')
for (const [mode, { delivery, queries }] of Object.entries(versions)) {
  assert(delivery.attempts[0]?.includes('44444444') && delivery.attempts[1]?.includes('55555555'),
    mode + ' attempt rows lost their reported versions: ' + JSON.stringify(delivery.attempts))
  assert(delivery.failedReport.includes('独审退回，保留原文') && delivery.failedReport.includes('查看实施回报'),
    mode + ' failed attempt lost its original report entry')
  assert(delivery.rounds.some((round) => round.includes('R3') && round.includes('通过') && round.includes('覆盖当前版本')) &&
    [1, 2].every((n) => delivery.rounds.some((round) => round.includes(`R${n}`) && round.includes('退回') && round.includes('历史'))),
    mode + ' wrong review applicability: ' + JSON.stringify(delivery.rounds))
  assert(queries['2222222'].rows.length === 1 && queries['2222222'].selected === '边界交付候选',
    mode + ' searching a baseline also found its successor')
  assert(queries.dadadad.rows.length === 0 && queries.dadadad.selected === null, mode + ' base-only query kept a delivery')
  assert(queries.d7ab3c0.rows.length === (mode === 'live' ? 1 : 0), mode + ' intermediate commit has wrong scope')
  assert(['4444444', '5555555'].every((query) => queries[query].rows.length === 1 &&
    queries[query].selected === delivery.selected), mode + ' could not find both attempts')
}

const ownershipScale = await viewport(1440, 900)
const ownershipSearch = `${controls} input`
const mergedChip = chip('merged')
const readOwnership = () => page.evaluate(() => ({
  rows: [...document.querySelectorAll('.delivery-queue-main')].map((node) => node.innerText),
  selected: document.querySelector('.focus-title')?.textContent ?? null,
  detail: document.querySelector('.focus-task-card')?.innerText ?? '',
  decision: document.querySelector('#personal-decisions:not([hidden])')?.textContent ?? '',
  empty: Boolean(document.querySelector('.progress-filter-empty'))
}))
await navigate(`${URL}canvas?scenario=delivery-pr-comment&theme=light`)
await page.waitForSelector(card)
assert(await page.evaluate(() => document.querySelector('#delivery-switcher-btn').textContent.includes('当前 1 项') &&
  !document.querySelector('.focus-task-card [data-action^="progress-jump"], .delivery-queue-row [data-action="progress-jump"]')),
'one recycled delivery must not show jump actions')
await capture('focus-sparse', 1440, 900, ownershipScale)
await openHistory(attemptHistory)
const commentOnly = await readOwnership()
assert(commentOnly.rows.length === 1 && !commentOnly.rows[0].includes('PR #101') && !commentOnly.decision &&
  commentOnly.detail.includes('已提交 PR #101 的评论') && !commentOnly.detail.includes('#101 已合并'),
  'comment was attributed to the PR it discusses: ' + JSON.stringify(commentOnly))
await capture('delivery-pr-comment', 1440, 900, ownershipScale)
await openSwitcher()
await page.fill(ownershipSearch, '#101')
const commentSearch = await readOwnership()
assert(commentSearch.empty && !commentSearch.selected, 'comment appeared in PR search')
await page.fill(ownershipSearch, '')
await page.click(mergedChip)
const commentMerged = await readOwnership()
assert(commentMerged.empty && !commentMerged.selected, 'comment appeared as merged')

await navigate(`${URL}canvas?scenario=delivery-pr-ownership&theme=light`)
await openSwitcher()
await page.click(mergedChip)
const mergedPr = await readOwnership()
assert(mergedPr.rows.length === 1 && mergedPr.selected === '边界交付候选' && mergedPr.detail.includes('#101 已合并'),
  'merged filter attributed acceptance to the wrong delivery: ' + JSON.stringify(mergedPr))
await capture('delivery-pr-merged', 1440, 900, ownershipScale)
await page.fill(ownershipSearch, '#102')
const unmergedPr = await readOwnership()
assert(unmergedPr.empty && unmergedPr.selected === null, 'unmerged PR kept a selected delivery in the merged filter')
await page.click(chip('all'))
await page.keyboard.press('Escape')
await openHistory(attemptHistory)
await openHistory(reviewHistory)
const maintenancePr = await readOwnership()
assert(maintenancePr.rows.length === 1 && maintenancePr.selected === '第二项交付' &&
  !maintenancePr.decision && maintenancePr.detail.includes('的审查意见') &&
  maintenancePr.detail.includes('独审退回，保留原文') && !maintenancePr.detail.includes('#101 已合并'),
  'maintenance PR search lost its own delivery or failure history: ' + JSON.stringify(maintenancePr))
await page.click(`${card} [data-action="progress-inspect-evidence"]`)
const maintenanceRounds = '#inspector:not([hidden]) [data-review-id]'
await page.waitForSelector(maintenanceRounds)
const rejectionHistory = await page.evaluate((selector) =>
  [...document.querySelectorAll(selector)].map((node) => node.innerText), maintenanceRounds)
assert(rejectionHistory.some((round) => round.includes('R2') && round.includes('退回')),
  'maintenance PR lost its rejection history: ' + JSON.stringify(rejectionHistory))
await capture('delivery-pr-rejection', 1440, 900, ownershipScale)
await page.keyboard.press('Escape')
await openSwitcher()
const ownershipResults = {}
for (const query of ['#101', '2222222', '#999']) {
  await page.fill(ownershipSearch, query)
  const { rows, selected, empty } = await readOwnership()
  ownershipResults[query] = { rows, selected, empty }
}
assert(ownershipResults['#101'].rows.length === 1 && ownershipResults['#101'].selected === '边界交付候选',
  'reference PR search found the referencing task')
assert(ownershipResults['2222222'].rows.length === 2, 'commit search failed to retain both independent deliveries')
assert(ownershipResults['#999'].empty && ownershipResults['#999'].selected === null,
  'missing PR search kept a selected delivery')
await writeFile(OUTPUT + '/delivery-pr-ownership.json', JSON.stringify({
  commentOnly, commentSearch, commentMerged, mergedPr, unmergedPr, maintenancePr, rejectionHistory, queries: ownershipResults
}, null, 2) + '\n')

await navigate(URL + 'canvas?scenario=delivery-followup&theme=light')
await page.waitForSelector(trigger)
const followed = {}
const run = await page.evaluate(() => document.querySelector('#run').value)
for (const scope of [run, '', run]) {
  await page.selectOption('#run', scope)
  await page.waitForFunction((id) => document.querySelector('#run').value === id, scope)
  for (const query of ['#102', '5555555', '6666666', 'b5b5b5b5b5b5']) {
    await openSwitcher()
    await page.fill(ownershipSearch, query)
    await page.keyboard.press('Escape')
    await openHistory(attemptHistory)
    await page.waitForSelector('.delivery-attempt-list li:nth-child(3)')
    const selected = await page.evaluate(() => ({
      id: document.querySelector('.focus-task-card')?.dataset.focusEntryId,
      rows: document.querySelectorAll('.delivery-queue-main').length,
      attempts: [...document.querySelectorAll('.delivery-attempt-list li')].map((node) => node.innerText),
      review: document.querySelector('.focus-task-card [data-stage-key="review"]')?.dataset.stageState
    }))
    assert(selected.rows === 1 && selected.attempts[2]?.includes('续派实施') &&
      selected.attempts[1]?.includes('55555555') && selected.attempts[2]?.includes('66666666') &&
      selected.review === 'pass', JSON.stringify(selected))
    assert(!followed[query] || followed[query] === selected.id, 'the continuation changed delivery when switching run scope')
    followed[query] = selected.id
  }
}
assert(new Set(Object.values(followed)).size === 1, 'the continuation had multiple searchable owners')
await clickVisible(row(followed['#102']) + ' [data-action="open-delivery-reviews"]')
await openHistory(reviewHistory)
const oldPass = card + ' .delivery-round[data-review-id="b5b5b5b5b5b5"]'
await clickVisible(oldPass + ' [data-action="view-delivery-round"]')
await page.waitForFunction(() => {
  const comparison = document.querySelector('.delivery-round-comparison')
  return comparison?.textContent.includes('查看第 3 轮') && comparison.textContent.includes('当前 第 1 轮 · 通过')
})
await capture('delivery-followup-history', 1440, 900, ownershipScale)
await clickVisible('[data-action="return-latest-review"]')
assert(await page.evaluate(() => !document.querySelector('.delivery-round-comparison') &&
  document.activeElement?.dataset.reviewRound === 'b5b5b5b5b5b5'), 'return did not restore the review control')
await writeFile(OUTPUT + '/delivery-followup.json', JSON.stringify({ searches: followed, previous: 3, current: 1 }, null, 2) + '\n')

const reviewFrames = []
await viewport(1440, 900)
await navigate(URL + 'canvas?scenario=d11-replay&theme=light')
await openSwitcher()
await clickVisible(row('replay-lead') + ' .delivery-queue-main')
for (const [step, scope, expected] of [
  ['review-1', 'solo', '审查中'], ['unverified', 'solo', '等待审查'], ['offline', 'solo', '等待审查'],
  ['retired', 'solo', '等待审查'], ['reported', 'others-done', '待核对'], ['reported', 'solo', '待核对'],
  ['reported', 'stale-worker', '待核对'], ['reported', 'parallel', '待核对'], ['review-2', 'recheck', '审查中']
]) {
  const running = expected === '审查中'
  const parallel = scope === 'parallel'
  await phase(step === 'reported' || step === 'review-2' ? step : 'review-1')
  if (!parallel && scope !== 'recheck') await page.evaluate(async ([step, scope]) => {
    const snapshot = await window.orca.plugin.request('swarm.get')
    const reviewer = snapshot.roster.find((member) => member.role === 'reviewer')
    if (step === 'unverified') reviewer.activityUnverified = true
    if (step === 'offline') reviewer.offline = true
    if (step === 'retired') reviewer.retired = true
    if (scope === 'stale-worker') {
      reviewer.state = 'working'
      snapshot.deliveryCatalog.records.find((record) => record.id === 'replay-lead').reviews[0].status = 'pending'
    }
    if (scope === 'solo' || scope === 'stale-worker') {
      snapshot.roster = snapshot.roster.filter((member) => member.key !== 'm-replay-sibling')
      snapshot.tasks = snapshot.tasks.filter((task) => task.id !== 't-replay-sibling')
      snapshot.slices = snapshot.slices.filter((slice) => slice.key !== 'slice-replay-sibling')
      snapshot.deliveryCatalog.records = snapshot.deliveryCatalog.records.filter((record) => record.id !== 'replay-sibling')
      snapshot.deliveryCatalog.scope.raw--
    } else {
      snapshot.roster.forEach((member) => { member.state = 'done' })
      snapshot.tasks.forEach((task) => { task.state = 'done'; task.completedAt = snapshot.at })
    }
    window.replaySnapshot(snapshot)
  }, [step, scope])
  const overview = await page.evaluate(() => ({
    selected: document.querySelector('.focus-task-card')?.dataset.focusEntryId,
    label: document.querySelector('.delivery-queue-row.is-selected .delivery-review-shortcut')?.textContent,
    stage: document.querySelector('.focus-task-card [data-stage-key="review"]')?.innerText,
    action: document.querySelector('.focus-callout-title')?.textContent,
    pulses: document.querySelectorAll('.focus-task-card .lg-stage-seg.is-glow').length,
    other: document.querySelector('.other-active-pill')?.dataset.entryId,
    pill: document.querySelector('#live-pill').innerText
  }))
  await page.click('#tab-board')
  await page.waitForSelector('#inspector .inspector-task-row')
  const audit = await page.evaluate(() => {
    const badge = document.querySelector('#inspector [data-task-id="t-lc"] .sb-badge')
    return {
      badge: badge?.textContent, palette: badge?.dataset.palette,
      strip: document.querySelector('#situation-strip .strip-main').innerText,
      banner: document.querySelector('.canvas-situation-card').innerText,
      pill: document.querySelector('#live-pill').innerText,
      decision: !document.querySelector('#personal-decisions').hidden
    }
  })
  await page.click('[data-action="card-inspect-evidence"]')
  await page.waitForSelector('.inspector-evidence-card')
  const evidence = await page.evaluate(() => ({
    tree: document.querySelector('#inspector .inspector-slice-select')?.value,
    text: document.querySelector('.inspector-evidence-card').innerText
  }))
  await page.click('[data-action="inspector-back"]')
  const frame = { step, scope, overview, audit, evidence }
  reviewFrames.push(frame)
  const check = (ok) => assert(ok, JSON.stringify(frame))
  check(overview.selected === 'replay-lead' && overview.label.includes(expected) &&
    overview.pulses === Number(running) && overview.stage.includes(running ? '进行中' : expected))
  check(overview.pill === audit.pill && !audit.decision && audit.palette === (running ? 'active' : 'neutral') &&
    audit.badge.includes(running ? (step === 'review-2' ? 'R2' : 'R1') : expected))
  if (parallel) {
    await page.click('#inspector .inspector-task-row[data-task-id="t-lc"]')
    check(await page.evaluate(() => document.querySelector('.canvas-situation-card .sb-badge')?.innerText.includes('待核对')))
    await page.click('[data-action="clear-task-filter"]')
    check(overview.other === 'replay-sibling' && audit.strip.includes('索引工作树') &&
      audit.banner.includes('校正独立任务') && audit.banner.includes('1 人工作中') &&
      evidence.tree === 'slice-replay-sibling' && evidence.text.includes('bb01f9c1'))
  } else if (running) {
    check(audit.pill === '进行中' && /审查中|复审中/.test(evidence.text) && overview.action.includes('终审'))
  } else {
    check(!/进行中|正在推进|已完成|通过|审查中/.test([audit.pill, audit.strip, audit.banner].join()) &&
      /等待|待核/.test(audit.strip) && evidence.text.includes(expected) && !/审查中|复审中/.test(evidence.text) &&
      overview.action.includes(step === 'reported' ? '已收到' : '等待'))
  }
  await page.click('#tab-progress')
  await page.waitForSelector(card)
  if (parallel) {
    check(await page.evaluate(() => document.querySelector('.focus-task-card').dataset.focusEntryId === 'replay-lead'))
    await clickVisible('.other-active-pill')
    check(await page.evaluate(() => document.querySelector('.focus-task-card').dataset.focusEntryId === 'replay-sibling' &&
      !document.querySelector('.other-active-pill')))
    await phase('review-2')
    await page.waitForSelector('.other-active-pill[data-entry-id="replay-lead"]')
    await clickVisible('.other-active-pill')
  }
}
await writeFile(OUTPUT + '/review-frames.json', JSON.stringify(reviewFrames, null, 2) + '\n')

await viewport(340, 820)
await navigate(URL + '?scenario=d11-replay&theme=dark')
await openSwitcher()
await phase('review-1')
await clickVisible(row('replay-lead') + ' .delivery-review-shortcut')
await clickVisible(round(1))
await page.click('#tab-board')
await phase('reported')
const strip = '#situation-strip [data-action="strip-inspect-evidence"]'
await page.focus(strip)
await page.keyboard.press('Enter')
await page.waitForSelector('.inspector-evidence-card')
assert(await page.evaluate(() => document.querySelector('.inspector-evidence-card').innerText.includes('bb01f9c1')),
  'The narrow strip must open the parallel task after the first review reports')
await page.keyboard.press('Escape')
await page.waitForFunction((selector) => document.activeElement?.matches(selector), strip)
await page.click('#tab-progress')
await page.waitForSelector(card)
assert(await page.evaluate(() => document.querySelector('.focus-task-card').dataset.focusEntryId === 'replay-lead' &&
  document.querySelector('.delivery-round[aria-current="true"][data-review-id="replay-review-1"]')?.innerText.includes('待核对')),
  'The audit round trip lost the selected delivery or its reviewed round')

const titleChecks = []
for (const width of [320, 340, 960, 1440, 240]) {
  await viewport(width, 820)
  await navigate(URL + (width < 500 ? '' : 'canvas') + '?scenario=d11-replay&theme=dark')
  await page.waitForSelector(card)
  await noOverflow()
  assert(await page.evaluate(() => document.querySelector('.focus-title').getBoundingClientRect().bottom < innerHeight &&
    !document.querySelector('.progress-queue-column, .progress-collapse-btn')), 'focus must be visible before opening the list')
  await openSwitcher()
  await phase('merged')
  const sizes = await page.evaluate(async () => {
    const snapshot = await window.orca.plugin.request('swarm.get')
    for (const [i, record] of snapshot.deliveryCatalog.records.entries()) {
      const title = '多端同步改造与回归验证 ' + (i ? '离线索引与消息排序' : '草稿恢复与键盘导航') + '及异常重试结果'
      const task = snapshot.tasks.find(({ id }) => id === record.taskId)
      task.title = title
      task.detail.sliceKey = null
      task.detail.attempt.worktreeRecycled = true
      record.attempts[0].title = title
    }
    snapshot.slices = []
    window.replaySnapshot(snapshot)
    return [...document.querySelectorAll('.delivery-queue-row')].map((item) => {
      const title = item.querySelector('strong')
      const badge = item.querySelector('.sb-badge')
      const shortcut = item.querySelector('.delivery-review-shortcut')
      const fits = (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1
      const a = title.getBoundingClientRect()
      const b = badge?.getBoundingClientRect()
      return { title: title.innerText, badges: item.querySelectorAll('.sb-badge').length,
        neutralShortcut: !shortcut || getComputedStyle(shortcut).backgroundColor === 'rgba(0, 0, 0, 0)',
        fits: [item, title, item.querySelector('.delivery-queue-meta')].every(fits) &&
        (!b || a.right <= b.left || a.bottom <= b.top || b.bottom <= a.top),
        singleLine: Boolean(badge && fits(badge) && badge.clientHeight < 2 * parseFloat(getComputedStyle(badge).lineHeight)) }
    })
  })
  assert(sizes.length === 2 && sizes.every((size) => size.fits && size.singleLine && size.badges === 1 && size.neutralShortcut) &&
    sizes.some(({ title }) => title.includes('离线索引')) && sizes.some(({ title }) => title.includes('草稿恢复')),
    JSON.stringify({ width, sizes }))
  titleChecks.push({ width, sizes })
  await noOverflow()
}
await writeFile(OUTPUT + '/queue-readability.json', JSON.stringify(titleChecks, null, 2) + '\n')

const results = []
for (const [width, height, theme] of [[240, 780, 'dark'], [320, 780, 'dark'], [340, 780, 'light'], [960, 720, 'dark'], [1440, 900, 'light'], [1440, 900, 'dark']]) {
  const scale = await viewport(width, height)
  await navigate(`${URL}${width < 500 ? '' : 'canvas'}?scenario=d11-replay&theme=${theme}`)
  await page.waitForSelector(card)
  if (width === 340 || width === 1440) {
    await capture(`focus-${width}-${theme}`, width, height, scale)
    await openSwitcher()
    await capture(`switcher-${width}-${theme}`, width, height, scale)
  }
  const key = `${theme}-${width}`
  console.log(`Delivery replay ${key}`)
  const select = (id) => clickVisible(`${row(id)} [data-action="select-progress-slice"]`)
  await select('replay-lead')
  await noOverflow()

  const developing = await phase('developing')
  if (width === 1440 && theme === 'light') await capture('light-glass-developing', width, height, scale)
  assert(developing.selected === 'replay-lead' && developing.motion.join() === 'implementation' && developing.pulses === 1, JSON.stringify(developing))
  await select('replay-sibling')
  const review = await phase('review-1')
  assert(review.selected === 'replay-sibling' && review.lead.includes('审查中'), JSON.stringify(review))
  await clickVisible(`${row('replay-lead')} [data-action="open-delivery-reviews"]`)
  await page.waitForSelector(`${round(1)}[aria-expanded="true"]`)
  assert(await page.evaluate(() => document.activeElement?.closest('.delivery-review-section')), 'shortcut did not focus review')
  const reviewing = await phase('review-1')
  assert(reviewing.stage === 'review' && reviewing.motion.length === 1 && reviewing.pulses === 1, JSON.stringify(reviewing))
  if (width === 340 || width === 1440) {
    if (width === 340) await page.evaluate(() =>
      document.querySelector('.focus-task-card').scrollIntoView({ block: 'start' }))
    await capture('d11-review-' + key, width, height, scale)
  }
  await page.evaluate(async () => {
    const snapshot = await window.orca.plugin.request('swarm.get')
    snapshot.roster.find(({ key }) => key === 'm-lc-rev-1').activityUnverified = true
    window.replaySnapshot(snapshot)
  })
  await page.waitForFunction(() => document.querySelector('.focus-callout-title')?.textContent.includes('等待独审推进') &&
    document.querySelector('.focus-task-card .lg-stage-seg[data-stage-key="review"]')?.dataset.stageState === 'wait' &&
    !document.querySelector('.focus-task-card .lg-stage-seg.is-glow'))

  const reported = await phase('reported')
  assert(reported.lead.includes('待核对') && reported.motion.length === 0 &&
    reported.reviewStage !== 'running' && reported.hero?.includes('已收到'), JSON.stringify(reported))
  const returned = await phase('returned')
  assert(returned.lead.includes('退回') && returned.motion.length === 0 && returned.pulses === 0, JSON.stringify(returned))
  const rejectedRound = '.delivery-round[data-review-id="replay-review-1"]'
  const reviewNote = '.delivery-review-summary'
  const rejection = '切换批次后仍显示旧标题。'
  const selectedRejection = `${card} ${rejectedRound}[aria-current="true"] ${reviewNote}`
  assert(await page.evaluate((selector) => document.querySelector(selector)?.innerText, selectedRejection) === rejection,
    'current rejected round did not show the loaded reason')
  await clickVisible(round(1))
  await page.waitForSelector(`${round(1)}[aria-expanded="true"]`)
  await clickVisible(`${card} .delivery-round[data-review-id="replay-review-1"] [data-action="open-delivery-round-post"]`)
  await page.waitForFunction(() => document.querySelector('.inspector-source-body')?.textContent.includes('切换批次后仍显示旧标题'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.dataset.postId === 'report-replay-review-1')

  const repair = await phase('rework')
  await phase('submitted')
  await phase('reverify')
  const rereview = await phase('review-2')
  assert(rereview.sibling.includes('已合并') && rereview.current.includes('查看第 1 轮') &&
    rereview.lead.includes('第 2 轮'), JSON.stringify(rereview))
  assert(repair.selected === 'replay-lead', JSON.stringify(repair))
  const ci = await phase('ci')
  const gate = await phase('gate')
  assert(ci.decision === '' && gate.decision === '需要我处理 1' && gate.current.includes('当前 第 2 轮 · 通过'),
    JSON.stringify({ ci, gate }))
  assert(await page.evaluate((selector) => document.querySelector(selector)?.innerText, selectedRejection) === rejection,
    'selecting a historical rejection discarded the loaded reason')
  await page.click('#personal-decisions')
  await page.waitForFunction(() => document.querySelector('#lg-popover:not([hidden])')?.textContent.includes('是否放行已核对的当前提交'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.id === 'personal-decisions')
  if (width === 340 || width === 960 || width === 1440) await capture('d11-gate-' + key, width, height, scale)

  await clickVisible('[data-action="return-latest-review"]')
  assert(await page.evaluate(() => document.activeElement?.dataset.reviewRound === 'replay-review-1'), 'return lost the round control')
  const historicalRejection = `${reviewHistory}[open] ${rejectedRound} ${reviewNote}`
  assert(await page.evaluate((selector) => document.querySelector(selector)?.innerText, historicalRejection) === rejection,
    'expanded history discarded the loaded rejection reason')
  const latestNote = `${card} .delivery-round[aria-current="true"][data-review-id="replay-review-2"] ${reviewNote}`
  assert(await page.evaluate((selector) => document.querySelector(selector)?.innerText, latestNote) ===
    'L2 独审通过，已核对批次标题。', 'latest review dropped a Chinese summary starting with L2')
  if (width === 1440 && theme === 'light') {
    await clickVisible(round(1))
    await clickVisible(`${reviewHistory}[open] > summary`)
    await page.focus(`${round(1)}[aria-pressed="true"]`)
    await page.keyboard.press('Enter')
    assert(await page.evaluate((selector) => !document.querySelector('.delivery-round-comparison') &&
      document.activeElement?.matches(selector), `${reviewHistory}[open] [data-review-round="replay-review-1"]`),
    'deselecting a historical round must reopen its history and restore focus to its control')
  }
  await phase('merged')
  assert(await page.evaluate(() => document.querySelector('#personal-decisions').hidden &&
    document.querySelector('.focus-task-card').innerText.includes('#74 已合并') &&
    !document.querySelector('.focus-task-card .pulse-ring')), 'merge left a decision, a pulse, or lost its evidence')
  await noOverflow()
  await page.evaluate(() => document.querySelector('.canvas-inner').scrollTo(0, 0))
  const search = `${controls} input`
  await openSwitcher()
  await page.focus(search)
  for (const key of ['x', 'y', 'z']) await page.keyboard.press(key)
  assert(await page.evaluate(() => !document.querySelector('.focus-task-card') &&
    document.querySelector('.progress-filter-empty') && document.activeElement?.value === 'xyz' &&
    document.activeElement?.matches('.delivery-search-controls input')), 'empty search lost focus, keystrokes or detail')
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace')
  assert(await page.evaluate(() => document.querySelector('.focus-task-card') &&
    document.activeElement?.matches('.delivery-search-controls input') && document.activeElement.value === ''),
    'clearing the empty search lost focus or failed to restore results')
  await page.fill(search, 'xyz')
  await page.click('[data-action="clear-delivery-search"]')
  assert(await page.evaluate(() => document.activeElement?.matches('.delivery-search-field input') &&
    !document.activeElement.value && document.querySelector('[data-icon="search"]')), 'clear search lost input focus')
  await page.click(chip('unfinished'))
  assert(await page.evaluate(() => document.activeElement?.matches('.delivery-filter-chip[aria-pressed="true"]') &&
    document.querySelector('.progress-filter-empty')), 'empty filter lost focus')
  await page.keyboard.press('Escape')
  assert(await page.evaluate(() => !document.querySelector('.focus-task-card') &&
    document.querySelector('.progress-filter-empty').getBoundingClientRect().height > 0), 'closed empty state lost reset')
  await openSwitcher()
  await page.click(chip('all'))
  assert(await page.evaluate(() => document.activeElement?.matches('.delivery-filter-chip[aria-pressed="true"]') &&
    document.querySelector('.focus-task-card')), 'restoring results lost filter focus')
  results.push({ width, height, theme, developing, review, reviewing, reported, returned, repair, rereview, ci, gate })
}

await viewport(1440, 820)
await navigate(`${URL}canvas?scenario=d11-replay&theme=light`)
await page.waitForSelector(trigger)
await phase('review-1')
await clickVisible(`${card} .lg-stage-seg[data-stage-key="dispatch"]`)
await page.waitForSelector('[data-action="reset-inspected-stage"]:not([hidden])')
await viewport(340, 820)
await page.waitForFunction(() => !document.querySelector('.progress-collapse-btn') &&
  !document.querySelector('[data-action="reset-inspected-stage"]:not([hidden])'))
await viewport(1440, 820)
await page.waitForFunction(() => !document.querySelector('.progress-collapse-btn') &&
  document.querySelector('[data-action="reset-inspected-stage"]:not([hidden])'))

await page.evaluate(async () => {
  const snapshot = await window.orca.plugin.request('swarm.get')
  snapshot.slices.find(({ key }) => key === 'slice-lc').explore = true
  window.replaySnapshot(snapshot)
})
const marks = await page.evaluate(() => {
  const stages = [...document.querySelectorAll('.focus-task-card .lg-stage-seg')]
  return {
    count: stages.length,
    stray: Boolean(document.querySelector('.lg-stage-ruler .glass-sliding-lens, .lg-stage-current-dot')),
    na: stages.filter((node) => node.dataset.stageState === 'na').map((node) =>
      node.querySelector('.stage-point svg')?.getAttribute('data-icon') ?? null)
  }
})
assert(marks.count === 6 && !marks.stray && marks.na.length > 0 &&
  marks.na.every((icon) => icon === null), JSON.stringify(marks))

await viewport(960, 720)
await navigate(`${URL}canvas?scenario=d11-replay&theme=light`)
await page.waitForSelector(`${card} [data-action="progress-jump-workspace"]`)
const jumpIcons = await page.evaluate((card) => ['progress-jump-workspace', 'progress-jump'].map((action) => {
  const svg = document.querySelector(`${card} [data-action="${action}"] svg`)
  return [svg?.getAttribute('data-icon'), svg?.getAttribute('stroke-width'),
    svg?.querySelector('rect')?.getAttribute('rx'), svg?.querySelector('path')?.getAttribute('d')]
}), card)
assert(jumpIcons[0].join('|') === 'workspace|1.5|2|M9.5 6.5h2.25v2.25M11.5 6.75L7.5 10.75' &&
  jumpIcons[1].join('|') === 'terminal|1.5|2|M5.25 6.5L7.25 8l-2 1.5M8.5 9.75h2.5', JSON.stringify(jumpIcons))
await page.click(`${card} [data-action="progress-jump-workspace"]`)
await page.click(`${card} [data-action="progress-jump"]`)
await page.evaluate(() => { window.focusTargetMissing = true })
await page.click(`${card} [data-action="progress-jump"]`)
await page.waitForFunction(() => document.querySelector('#feedback')?.textContent.includes('不可用'))
const requests = await page.evaluate(() => window.focusRequests.map(({ key }) => key))
assert(requests.join() === 'replay-lead-workspace,m-lc-impl,m-lc-impl', JSON.stringify(requests))

const menus = []
for (const width of [340, 960, 1175, 1180, 1440]) {
  console.log(`Delivery menu replay ${width}`)
  const scale = await viewport(width, 820)
  await navigate(`${URL}${width < 500 ? '' : 'canvas'}?scenario=d11-replay&theme=light`)
  await page.waitForSelector(`${card} [data-action="progress-inspect-evidence"]`)
  await phase('review-1')
  await clickVisible(`${row('replay-lead')} [data-action="select-progress-slice"]`)
  await clickVisible(`${card} [data-action="progress-inspect-evidence"]`)
  const menu = '.inspector-slice-select'
  await page.waitForSelector(menu)
  if (width >= 960) {
    await noOverflow()
    const bounds = await page.evaluate(() => {
      const inspector = document.querySelector('#inspector').getBoundingClientRect()
      const workbench = document.querySelector('.canvas-workbench').getBoundingClientRect()
      return { width: inspector.width, rightGap: workbench.right - inspector.right }
    })
    assert(bounds.width >= 320 && bounds.width <= 360 && Math.abs(bounds.rightGap) < 1,
      `Inspector must fill the workbench column at ${width}: ${JSON.stringify(bounds)}`)
    await capture(`focus-inspector-${width}`, width, 820, scale)
    await openSwitcher()
    const stable = await page.evaluate(async () => {
      const selectors = ['#delivery-switcher-btn', '#delivery-switcher-popover', '.delivery-search-field input',
        '.delivery-filter-chip', '.delivery-queue-row', '.focus-task-card .lg-stage-seg', '#tab-progress']
      const nodes = selectors.map((selector) => document.querySelector(selector))
      const snapshot = await window.orca.plugin.request('swarm.get')
      for (const target of [nodes[2], nodes[3]]) {
        if (target === nodes[3]) target.focus()
        for (let i = 0; i < 20; i++) {
          window.replaySnapshot(snapshot)
          await new Promise((resolve) => requestAnimationFrame(resolve))
          if (nodes[1].hidden || document.activeElement !== target ||
            nodes.some((node, index) => !node || node !== document.querySelector(selectors[index]))) return false
        }
      }
      return true
    })
    assert(stable, `switcher focus or identity changed during pushes at ${width}`)
    await page.keyboard.press('Escape')
    assert(await page.evaluate(() => !document.querySelector('#inspector').hidden &&
      document.querySelector('#delivery-switcher-popover').hidden && document.activeElement.id === 'delivery-switcher-btn'),
    'Escape closed the inspector or missed the trigger')
  }
  await page.focus(menu)
  await page.keyboard.press('Space')
  await page.waitForFunction((selector) => document.querySelector(selector)?.matches(':open'), menu)
  const audit = await page.evaluate(async (selector) => {
    const select = document.querySelector(selector)
    const options = [...select.options]
    const stage = document.querySelector('.focus-task-card [data-stage-key="review"]')
    const row = document.querySelector('.delivery-queue-row.is-selected')
    const filter = document.querySelector('.delivery-filter-chip')
    const tab = document.querySelector('#tab-progress')
    const snapshot = await window.orca.plugin.request('swarm.get')
    const activeSlice = snapshot.slices.find(({ key }) => key === select.value)
    for (let i = 1; i <= 20; i++) {
      activeSlice.decisions = i
      window.replaySnapshot(snapshot)
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
    return {
      open: select.matches(':open') && document.querySelector(selector) === select &&
        options.every((option, idx) => option === select.options[idx]),
      unchanged: stage === document.querySelector('.focus-task-card [data-stage-key="review"]') &&
        row === document.querySelector('.delivery-queue-row.is-selected') &&
        filter && filter === document.querySelector('.delivery-filter-chip') && tab === document.querySelector('#tab-progress'),
      updated: document.querySelector('#inspector').textContent.includes('决策记录（20 条）')
    }
  }, menu)
  assert(audit.open && audit.unchanged && audit.updated, `D1.1 ${width} menu: ${JSON.stringify(audit)}`)
  await page.keyboard.press('Escape')
  await page.waitForFunction((selector) => !document.querySelector(selector)?.matches(':open') &&
    !document.querySelector('#inspector').hidden, menu)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('#inspector').hidden)
  await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await phase('review-1')
  assert(await page.evaluate(() => {
    const rings = [...document.querySelectorAll('.focus-task-card .pulse-ring')]
    return rings.length === 1 && getComputedStyle(rings[0]).animationName === 'none'
  }), 'reduced motion did not stop the active review pulse')
  await page.cdp('Emulation.setEmulatedMedia', { features: [] })
  menus.push({ width, pushes: 20, ...audit })
}

await viewport(960, 720)
await navigate(`${URL}canvas?scenario=d11-replay&theme=light`)
await openSwitcher()
await page.evaluate(async () => {
  const request = window.orca.plugin.request
  const old = await request('swarm.get')
  window.orca.plugin.request = async (name, data) => {
    if (name !== 'swarm.select' || data.key !== 'other') return request(name, data)
    const next = {
      ...old, project: 'other', pinned: 'other', stream: 'other-project', goal: '独立项目',
      selectedRun: null, runs: [], slices: [], tasks: [], roster: [], members: [], board: [],
      deliveryCatalog: { records: [], extraTasks: [], scope: { raw: 0, known: true, limited: false } },
      projectDecisions: []
    }
    window.replaySnapshot(next)
    window.replaySnapshot(old)
    return old
  }
})
await page.selectOption('#project', 'other')
await page.waitForFunction(() => document.querySelector('#project')?.value === 'other' &&
  !document.querySelector('.focus-task-card') && document.querySelector('#swarm-title')?.textContent === '独立项目')
await page.click('#worktrees-toggle')
await page.waitForSelector('#overview-worktrees-fold[open]')
await page.focus('#overview-worktrees-fold > summary')
await page.keyboard.press('Enter')
await page.waitForFunction(() => !document.querySelector('#overview-worktrees-fold').open &&
  document.activeElement?.id === 'worktrees-toggle')

await viewport(320, 780)
await navigate(`${URL}?scenario=delivery-49&theme=dark`)
await openSwitcher()
await page.waitForFunction(() => document.querySelector('.delivery-switcher-footer')?.textContent.includes('48 项交付'))
await page.fill(`${controls} input`, 'fa71db451004')
await page.waitForFunction(() => document.querySelector('.focus-title')?.textContent === '边界交付候选' &&
  document.querySelectorAll('.delivery-queue-row').length === 1)
await page.keyboard.press('Escape')
await page.click('#source-pill')
await page.waitForFunction(() => document.querySelector('#lg-popover:not([hidden])')?.textContent.includes('原始记录已读取 49 条'))
await page.keyboard.press('Escape')

await writeFile(OUTPUT + '/delivery-drive.json',
  JSON.stringify({ results, requests, menus, marks, responsiveControls: true, projectFence: true, source49: true }, null, 2) + '\n')
