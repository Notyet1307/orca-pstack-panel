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
    retiredRows: document.querySelectorAll('.member-row.is-retired').length
  }))
  assert(memberChecks.totalRows === 5 && memberChecks.retiredRows === 3, `members rendering failed (${theme})`)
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
    await page.click('.seg-btn:first-child', { label: 'switch Graph to Hive mode' })
    await page.waitForFunction(() => document.querySelectorAll('.graph-node').length >= 6)
    await capture('canvas-graph-hive-light', 1100, 860, wideScale)
  }

  await page.goto(`${URL}?theme=${theme}`)
  const narrowScale = await setViewport(280, 760)
  await page.waitForSelector('.goal-card')
  await assertCleanLayout(`sidebar-overview-${theme}`)
  await capture(`sidebar-overview-${theme}`, 280, 760, narrowScale)
}

await page.cdp('Emulation.clearDeviceMetricsOverride', {})
await writeFile(`${OUTPUT}/swarm-ui-qa.json`, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
