const existing = SPACE === null
  ? (await listTaskSpaces()).find((s) => s.name === 'Pstack Swarm visual QA')
  : (await listTaskSpaces()).find((s) => s.id === SPACE)
const task = !existing ? await taskSpace('Pstack Swarm visual QA') : await taskSpace(existing.id)
const page = (await task.pages())[0] ?? task.page('p1')
const { writeFile } = await import('node:fs/promises')
const assert = (value, message) => { if (!value) throw new Error(message) }
const report = { taskSpaceId: task.spaceId, checks: [] }

async function setViewport(width, height) {
  const apply = (scale) => page.cdp('Emulation.setDeviceMetricsOverride', {
    width: Math.round(width * scale), height: Math.round(height * scale), deviceScaleFactor: 2, mobile: false
  })
  await apply(1)
  const scale = width / await page.evaluate(() => innerWidth)
  if (Math.abs(scale - 1) > 0.01) await apply(scale)
  return scale
}

async function capture(name, width, height, scale) {
  const shot = await page.cdp('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: width * scale, height: height * scale, scale: 1 / scale }
  })
  await writeFile(`${OUTPUT}/${name}.png`, Buffer.from(shot.data, 'base64'))
}

async function assertCleanLayout(label) {
  const metrics = await page.evaluate(() => {
    const sizes = new Set()
    for (const el of document.querySelectorAll('body, body *')) {
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      const fs = Math.round(parseFloat(style.fontSize) * 10) / 10
      if (Number.isFinite(fs) && fs > 0) sizes.add(fs)
    }
    const fontList = [...sizes].sort((a, b) => a - b)
    return {
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: document.documentElement.clientHeight,
      fontSizes: fontList,
      xssFired: Boolean(window.__xss),
      injectedImg: document.querySelectorAll('main img').length,
      injectedScript: document.querySelectorAll('main script').length
    }
  })
  assert(!metrics.overflowX, `${label}: horizontal overflow ${metrics.scrollWidth} > ${metrics.clientWidth}`)
  assert(!metrics.xssFired, `${label}: XSS fired`)
  assert(metrics.injectedImg === 0 && metrics.injectedScript === 0, `${label}: raw HTML injected`)
  assert(metrics.fontSizes.length <= 6 && metrics.fontSizes.every((s) => s >= 11),
    `${label}: font size audit failed (${JSON.stringify(metrics.fontSizes)})`)
  report.checks.push({ label, ...metrics })
  return metrics
}

function assertNotGreenRgb(colorStr, label) {
  const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
  if (!m) return
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const isGreen = g > r + 25 && g > b + 20
  assert(!isGreen, `${label}: forbidden green color ${colorStr}`)
}

for (const theme of ['light', 'dark']) {
  await page.goto(`${URL}canvas?theme=${theme}`)
  const wideScale = await setViewport(1100, 860)
  await page.waitForSelector('.goal-card')
  await assertCleanLayout(`canvas-overview-${theme}`)

  const doneTaskColors = await page.evaluate(() =>
    [...document.querySelectorAll('.task-icon.is-done')].map((el) => ({
      bg: getComputedStyle(el).backgroundColor,
      fg: getComputedStyle(el).color
    }))
  )
  assert(doneTaskColors.length >= 2, `expected done task icons on canvas (${theme})`)
  for (const c of doneTaskColors) {
    assertNotGreenRgb(c.bg, `canvas task-icon.is-done bg (${theme})`)
    assertNotGreenRgb(c.fg, `canvas task-icon.is-done fg (${theme})`)
  }
  await capture(`canvas-overview-${theme}`, 1100, 860, wideScale)

  await page.click('#tab-board', { label: 'open Board tab' })
  await page.waitForSelector('.board-post')
  const boardChecks = await page.evaluate(() => ({
    posts: document.querySelectorAll('.board-post').length,
    codePills: document.querySelectorAll('.inline-code').length,
    hasRawXssText: document.querySelector('#content')?.textContent?.includes('<img src=x onerror="window.__xss=1">') ?? false
  }))
  assert(boardChecks.posts === 5 && boardChecks.codePills >= 3 && boardChecks.hasRawXssText, `board rendering failed (${theme})`)
  await assertCleanLayout(`canvas-board-${theme}`)
  await capture(`canvas-board-${theme}`, 1100, 860, wideScale)

  await page.click('#tab-members', { label: 'open Members tab' })
  await page.waitForSelector('.member-row')
  const memberChecks = await page.evaluate(() => ({
    totalRows: document.querySelectorAll('.member-row').length,
    retiredRows: document.querySelectorAll('.member-row.is-retired').length,
    stateBadges: document.querySelectorAll('.member-row .member-state').length
  }))
  assert(memberChecks.totalRows === 5 && memberChecks.retiredRows === 3 && memberChecks.stateBadges === 5, `members rendering failed (${theme})`)
  const canvasTransitions = await page.evaluate(() => {
    const initial = structuredClone(snapshot)
    const states = ['working', 'blocked', 'waiting', 'done']
    const observed = states.map((state, idx) => {
      const next = structuredClone(initial)
      next.revision += idx + 1
      next.roster.find((m) => m.key === 'member').state = state
      listeners.get('swarm.snapshot')(next)
      const row = [...document.querySelectorAll('.member-row')].find((el) => el.textContent?.includes('issue-1b'))
      const pill = row?.querySelector('.member-state')
      return {
        label: pill?.textContent ?? '',
        tone: pill?.getAttribute('data-member-state') ?? '',
        hasPostBody: row?.querySelector('.member-summary')?.textContent?.includes('载荷安全自检') ?? false,
        hasFocusBtn: row?.querySelector('.ghost-btn')?.textContent === '定位终端'
      }
    })
    const reset = structuredClone(initial)
    reset.revision += 10
    listeners.get('swarm.snapshot')(reset)
    snapshot.revision = reset.revision
    return observed
  })
  assert(
    JSON.stringify(canvasTransitions.map((x) => [x.label, x.tone])) ===
      JSON.stringify([['工作中', 'working'], ['阻塞', 'blocked'], ['等待中', 'waiting'], ['已回报', 'done']]) &&
      canvasTransitions.every((x) => x.hasPostBody && x.hasFocusBtn),
    `canvas member state transitions failed (${theme}): ${JSON.stringify(canvasTransitions)}`
  )
  await assertCleanLayout(`canvas-members-${theme}`)
  await capture(`canvas-members-${theme}`, 1100, 860, wideScale)

  await page.click('#tab-graph', { label: 'open Graph tab' })
  await page.waitForSelector('.graph-svg')
  const graphChecks = await page.evaluate(() => {
    const svg = document.querySelector('.graph-svg')
    return {
      nodes: svg?.querySelectorAll('.graph-node').length ?? 0,
      edges: svg?.querySelectorAll('.graph-edges path').length ?? 0
    }
  })
  assert(graphChecks.nodes >= 4 && graphChecks.edges >= 3, `graph mentions failed (${theme})`)
  await assertCleanLayout(`canvas-graph-${theme}`)
  await capture(`canvas-graph-${theme}`, 1100, 860, wideScale)

  if (theme === 'light') {
    await page.evaluate(() => {
      const s = document.querySelector('.graph-scrubber')
      window.__scrubberRef = s
      s.focus()
      s.value = '0'
      s.dispatchEvent(new Event('input', { bubbles: true }))
      s.value = '1'
      s.dispatchEvent(new Event('input', { bubbles: true }))
      s.value = '2'
      s.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const scrubCheck = await page.evaluate(() => {
      const s = document.querySelector('.graph-scrubber')
      return {
        sameNode: s === window.__scrubberRef,
        focused: document.activeElement === s,
        value: Number(s?.value ?? -1),
        label: document.querySelector('.graph-live')?.textContent ?? ''
      }
    })
    assert(scrubCheck.sameNode && scrubCheck.focused && scrubCheck.value === 2 && scrubCheck.label.includes('2 / 5'),
      `scrubber lost DOM identity or focus: ${JSON.stringify(scrubCheck)}`)

    await page.evaluate(() => {
      const s = document.querySelector('.graph-scrubber')
      s.value = '5'
      s.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await page.click('.seg-btn:first-child', { label: 'switch Graph to Hive mode' })
    await page.waitForFunction(() => document.querySelectorAll('.graph-node').length >= 6)
    await capture('canvas-graph-hive-light', 1100, 860, wideScale)

    await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('.graph-node'))
      const taskNode = nodes.find((n) => n.textContent?.includes('像素小蜜蜂'))
      taskNode?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await page.waitForSelector('.selection-bar')
    await page.click('.seg-btn:last-child', { label: 'switch back to Mentions mode' })
    const afterSwitch = await page.evaluate(() => ({
      selectionBar: Boolean(document.querySelector('.selection-bar')),
      dimmedNodes: Array.from(document.querySelectorAll('.graph-node')).filter((n) => Number(n.getAttribute('opacity') ?? '1') < 0.5).length
    }))
    assert(!afterSwitch.selectionBar && afterSwitch.dimmedNodes === 0, `stale selection dimmed graph: ${JSON.stringify(afterSwitch)}`)

    await page.click('.seg-btn:first-child', { label: 're-open Hive mode for task filter jump' })
    await page.waitForFunction(() => document.querySelectorAll('.graph-node').length >= 6)
    await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('.graph-node'))
      const taskNode = nodes.find((n) => n.textContent?.includes('像素小蜜蜂'))
      taskNode?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await page.waitForSelector('.selection-bar .ghost-btn')
    await page.click('.selection-bar .ghost-btn', { label: 'filter task posts in Board' })
    await page.waitForSelector('.board-post')
    const taskBoardCount = await page.evaluate(() => document.querySelectorAll('.board-post').length)
    assert(taskBoardCount === 2, `expected 2 posts bound to task-1 via post.taskId, got ${taskBoardCount}`)

    const searchFocusKept = await page.evaluate(() => {
      const input = document.querySelector('.search-input')
      input.focus()
      window.pushStatusOnlySnapshot()
      return document.activeElement === input
    })
    assert(searchFocusKept, 'Board search input lost focus on background snapshot push')

    await page.click('#tab-graph', { label: 'test Graph playback under rapid status pushes' })
    await page.waitForSelector('.ctrl-play')
    await page.click('.ctrl-play', { label: 'start Graph replay' })
    await page.evaluate(async () => {
      for (let i = 0; i < 4; i += 1) {
        await new Promise((r) => setTimeout(r, 300))
        window.pushStatusOnlySnapshot()
      }
    })
    const advanced = await page.evaluate(() => Number(document.querySelector('.graph-scrubber')?.value ?? '0'))
    assert(advanced >= 1, `Graph replay starved under status-only pushes (cursor=${advanced})`)
  }

  await page.goto(`${URL}?theme=${theme}`)
  const narrowScale = await setViewport(280, 760)
  await page.waitForSelector('.situation-card')
  const sidebarMetrics = await assertCleanLayout(`sidebar-now-${theme}`)
  assert(sidebarMetrics.scrollHeight <= 760,
    `sidebar-now-${theme}: first screen must fit 280x760 without vertical scroll (${sidebarMetrics.scrollHeight} > 760)`)

  const sidebarAudit = await page.evaluate(() => {
    const card = document.querySelector('.situation-card')
    const cardHeight = card ? Math.round(card.getBoundingClientRect().height) : 0
    const unlockOnHome = Boolean(document.querySelector('.unlock-offer'))
    const tabLabels = [...document.querySelectorAll('[role="tab"]')].map((b) => b.textContent?.trim() ?? '')
    const reportedBadges = [...document.querySelectorAll('[data-task-state="reported"]')].map((el) => ({
      text: el.textContent?.trim() ?? '',
      bg: getComputedStyle(el).backgroundColor,
      fg: getComputedStyle(el).color
    }))
    const shellText = [
      document.querySelector('.sidebar-meta-row')?.textContent ?? '',
      document.querySelector('.sidebar-seg')?.textContent ?? '',
      document.querySelector('.situation-btn')?.textContent ?? '',
      ...[...document.querySelectorAll('.sb-heading, .sb-count, .sb-badge, .sb-canvas-btn')].map((el) => el.textContent ?? '')
    ].join(' ')
    const allow = new Set(['Gate', 'HEAD', 'PR', 'CI', 'L1', 'L2', 'L3', 'SVG'])
    const badEnglish = [...shellText.matchAll(/\b[A-Za-z]{3,}\b/g)].map((m) => m[0]).filter((w) => !allow.has(w))
    return {
      cardHeight,
      unlockOnHome,
      tabCount: tabLabels.length,
      reportedBadges,
      badEnglish,
      hasNoise: Boolean(document.querySelector('.goal-card, .stage-nodes, .timeline-card, .team-card, .graph-svg'))
    }
  })
  assert(sidebarAudit.cardHeight > 0 && sidebarAudit.cardHeight <= 168,
    `situation card height ${sidebarAudit.cardHeight}px exceeds 168px (${theme})`)
  assert(!sidebarAudit.unlockOnHome, `unlock button must NOT appear directly on sidebar home (${theme})`)
  assert(sidebarAudit.tabCount === 2, `sidebar must have 2 tabs, got ${sidebarAudit.tabCount}`)
  assert(!sidebarAudit.hasNoise, `sidebar still contains removed noise cards (${theme})`)
  assert(sidebarAudit.badEnglish.length === 0, `sidebar shell English leak (${theme}): ${sidebarAudit.badEnglish.join(', ')}`)
  assert(sidebarAudit.reportedBadges.length === 2, `expected 2 reported task badges (${theme})`)
  for (const badge of sidebarAudit.reportedBadges) {
    assert(badge.text === '已回报', `expected 已回报 badge, got ${badge.text}`)
    assertNotGreenRgb(badge.bg, `sidebar reported badge bg (${theme})`)
    assertNotGreenRgb(badge.fg, `sidebar reported badge fg (${theme})`)
  }
  await capture(`sidebar-now-${theme}`, 280, 760, narrowScale)

  for (const w of [240, 320, 400, 480]) {
    await setViewport(w, 760)
    await assertCleanLayout(`sidebar-w${w}-${theme}`)
  }
  await setViewport(280, 760)

  await page.click('[data-action="inspect-evidence"]', { label: 'open sidebar evidence subview' })
  await page.waitForSelector('.evidence-card')
  const evidenceAudit = await page.evaluate(() => ({
    rows: document.querySelectorAll('.evidence-dl dt').length,
    hasUnlock: Boolean(document.querySelector('.evidence-actions .unlock-offer')),
    hasBack: Boolean(document.querySelector('.back-btn'))
  }))
  assert(evidenceAudit.rows === 5 && evidenceAudit.hasUnlock && evidenceAudit.hasBack,
    `evidence subview check failed (${theme}): ${JSON.stringify(evidenceAudit)}`)
  await assertCleanLayout(`sidebar-evidence-${theme}`)
  await capture(`sidebar-evidence-${theme}`, 280, 760, narrowScale)

  await page.click('.back-btn', { label: 'return to sidebar now view' })
  await page.waitForSelector('.situation-card')

  await page.click('#tab-board', { label: 'open sidebar handoffs tab' })
  await page.waitForSelector('.sb-post')
  const handoffAudit = await page.evaluate(() => {
    const keyCount = document.querySelectorAll('.sb-post').length
    const hasTruncatedTag = Boolean(document.querySelector('.truncated-tag'))
    const neutralOutcomes = [...document.querySelectorAll('.sb-post .sb-badge.is-neutral')].map((el) => ({
      bg: getComputedStyle(el).backgroundColor,
      fg: getComputedStyle(el).color
    }))
    return { keyCount, hasTruncatedTag, neutralOutcomes }
  })
  assert(handoffAudit.keyCount >= 2 && handoffAudit.hasTruncatedTag,
    `sidebar handoffs check failed (${theme}): ${JSON.stringify(handoffAudit)}`)
  for (const c of handoffAudit.neutralOutcomes) {
    assertNotGreenRgb(c.bg, `handoff neutral badge bg (${theme})`)
    assertNotGreenRgb(c.fg, `handoff neutral badge fg (${theme})`)
  }
  await assertCleanLayout(`sidebar-handoffs-${theme}`)
  await capture(`sidebar-handoffs-${theme}`, 280, 760, narrowScale)

  await page.click('.handoff-mode-bar .seg-btn:last-child', { label: 'switch to all handoffs' })
  const allCount = await page.evaluate(() => document.querySelectorAll('.sb-post').length)
  assert(allCount === 5, `expected 5 total handoffs, got ${allCount}`)

  await page.evaluate(() => {
    const nonPstack = structuredClone(snapshot)
    nonPstack.revision += 99
    nonPstack.availability = 'non-pstack'
    nonPstack.runs = []
    nonPstack.selectedRun = null
    nonPstack.tasks = []
    nonPstack.board = []
    nonPstack.slices = []
    listeners.get('swarm.snapshot')(nonPstack)
  })
  await page.waitForSelector('.empty-state')
  const nonPstackAudit = await page.evaluate(() => ({
    text: document.querySelector('.empty-state')?.textContent ?? '',
    canvasDisabled: document.querySelector('#open-canvas')?.disabled ?? false,
    pill: document.querySelector('#live-pill')?.textContent?.trim() ?? ''
  }))
  assert(
    nonPstackAudit.text.includes('未启用 pstack 工作流') && nonPstackAudit.canvasDisabled && nonPstackAudit.pill === '非工作流项目',
    `non-pstack state check failed (${theme}): ${JSON.stringify(nonPstackAudit)}`
  )
  await assertCleanLayout(`sidebar-non-pstack-${theme}`)
  await capture(`sidebar-non-pstack-${theme}`, 280, 760, narrowScale)
}

await page.cdp('Emulation.clearDeviceMetricsOverride', {})
await writeFile(`${OUTPUT}/swarm-ui-qa.json`, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
