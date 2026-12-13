const existing = SPACE === null
  ? (await listTaskSpaces()).find((s) => s.name === 'Pstack Swarm 4-tab visual QA')
  : (await listTaskSpaces()).find((s) => s.id === SPACE)
const task = !existing ? await taskSpace('Pstack Swarm 4-tab visual QA') : await taskSpace(existing.id)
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
  const metrics = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    xssFired: Boolean(window.__xss),
    injectedImg: document.querySelectorAll('main img').length,
    injectedScript: document.querySelectorAll('main script').length,
    beeSvgs: document.querySelectorAll('.bee-svg').length
  }))
  assert(!metrics.overflowX, `${label}: horizontal overflow ${metrics.scrollWidth} > ${metrics.clientWidth}`)
  assert(!metrics.xssFired, `${label}: XSS fired`)
  assert(metrics.injectedImg === 0 && metrics.injectedScript === 0, `${label}: raw HTML injected`)
  report.checks.push({ label, ...metrics })
}

for (const theme of ['light', 'dark']) {
  await page.goto(`${URL}canvas?theme=${theme}`)
  const wideScale = await setViewport(1100, 860)
  await page.waitForSelector('.goal-card')
  await assertCleanLayout(`canvas-overview-${theme}`)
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
      const row = [...document.querySelectorAll('.member-row')].find((el) => el.textContent?.includes('@issue-1b'))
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
      JSON.stringify([['工作中', 'working'], ['阻塞', 'blocked'], ['等待中', 'waiting'], ['已完成', 'done']]) &&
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
    assert(scrubCheck.sameNode && scrubCheck.focused && scrubCheck.value === 2 && scrubCheck.label.includes('2/5'),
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
  await page.waitForSelector('.goal-card')
  await assertCleanLayout(`sidebar-overview-${theme}`)
  const auditCheck = await page.evaluate(() => {
    const details = document.querySelector('main details')
    if (details) details.open = true
    return {
      tsvRows: document.querySelectorAll('main details .tsv-list li').length,
      timelineRows: document.querySelectorAll('.timeline-row').length
    }
  })
  assert(auditCheck.tsvRows >= 7 && auditCheck.timelineRows >= 4, `missing TSV or timeline rows: ${JSON.stringify(auditCheck)}`)
  await page.evaluate(() => {
    const details = document.querySelector('main details')
    if (details) details.open = false
  })
  await capture(`sidebar-overview-${theme}`, 280, 760, narrowScale)

  await page.click('#tab-board', { label: 'open narrow sidebar Board tab' })
  await page.waitForSelector('.board-post')
  await assertCleanLayout(`sidebar-board-${theme}`)

  await page.click('#tab-members', { label: 'open narrow sidebar Members tab' })
  await page.waitForSelector('.member-row')
  const sidebarMemberChecks = await page.evaluate(() => {
    const initial = structuredClone(snapshot)
    const states = ['working', 'blocked', 'waiting', 'done']
    const observed = states.map((state, idx) => {
      const next = structuredClone(initial)
      next.revision += idx + 1
      const target = next.roster.find((m) => m.key === 'member')
      target.state = state
      target.engine = 'antigravity'
      target.model = 'gemini-4-neon-xhigh'
      next.board.find((p) => p.member === 'member').sequence = 8
      listeners.get('swarm.snapshot')(next)
      const row = [...document.querySelectorAll('.member-row')].find((el) => el.textContent?.includes('@issue-1b'))
      const pill = row?.querySelector('.member-state')
      const meta = row?.querySelector('.member-meta')
      return {
        label: pill?.textContent ?? '',
        tone: pill?.getAttribute('data-member-state') ?? '',
        meta: meta?.textContent ?? '',
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        maxRight: Math.max(...[...document.querySelectorAll('main *')].map((el) => el.getBoundingClientRect().right))
      }
    })
    const reset = structuredClone(initial)
    reset.revision += 10
    listeners.get('swarm.snapshot')(reset)
    snapshot.revision = reset.revision
    return observed
  })
  assert(
    JSON.stringify(sidebarMemberChecks.map((x) => [x.label, x.tone])) ===
      JSON.stringify([['工作中', 'working'], ['阻塞', 'blocked'], ['等待中', 'waiting'], ['已完成', 'done']]) &&
      sidebarMemberChecks.every((x) =>
        x.meta === 'antigravity/gemini-4-neon-xhigh · #8' && x.scrollWidth <= 280 && x.maxRight <= 280),
    `narrow sidebar member checks failed (${theme}): ${JSON.stringify(sidebarMemberChecks)}`
  )
  await assertCleanLayout(`sidebar-members-${theme}`)
  await capture(`sidebar-members-${theme}`, 280, 760, narrowScale)

  await page.click('#tab-graph', { label: 'open narrow sidebar Graph tab' })
  await page.waitForSelector('.graph-svg')
  await page.click('.ctrl-btn[aria-label="上一步"]', { label: 'step back on narrow Graph tab' })
  await assertCleanLayout(`sidebar-graph-paused-${theme}`)
}

await page.cdp('Emulation.clearDeviceMetricsOverride', {})
await writeFile(`${OUTPUT}/swarm-ui-qa.json`, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
