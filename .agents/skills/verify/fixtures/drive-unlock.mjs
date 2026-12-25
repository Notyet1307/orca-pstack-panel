const { writeFile } = await import('node:fs/promises')
const assert = (value, message) => { if (!value) throw new Error(message) }
const evidence = []
for (const theme of ['light', 'dark']) {
  await navigate(URL + '?scenario=early-circuit&theme=' + theme)
  const viewport = (scale) => page.cdp('Emulation.setDeviceMetricsOverride', {
    width: Math.round(280 * scale), height: Math.round(760 * scale), deviceScaleFactor: 1, mobile: false
  })
  await viewport(1)
  const scale = 280 / await page.evaluate(() => innerWidth)
  if (scale !== 1) await viewport(scale)
  await page.waitForSelector('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
  const home = await page.evaluate(() => ({
    focusUnlockVisible: [...document.querySelectorAll('.focus-root-cause .unlock-offer')].some((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }),
    queueUnlockCount: document.querySelectorAll('.delivery-queue-row .unlock-offer').length,
    stripHidden: document.querySelector('#situation-strip')?.hidden === true,
    cardText: document.querySelector('.progress-card[data-slice-key="slice"]')?.textContent ?? '',
    width: innerWidth
  }))
  assert(
    home.focusUnlockVisible && home.queueUnlockCount === 0 && home.stripHidden &&
      home.cardText.includes('熔断 · 前提冲突') && home.width === 280,
    'sidebar home must render focus-card unlock, zero queue-row unlock, and hide duplicate strip: ' + JSON.stringify(home)
  )
  // Direct confirmation unlock from focus root-cause bar
  await page.click('.focus-root-cause .unlock-offer', { label: 'open unlock dialog directly from focus card' })
  await page.waitForSelector('dialog[open]')
  await page.press('#unlock-reason', 'Escape')
  await page.waitForFunction(() => !document.querySelector('dialog').open && window.proof.cancelled === 1)
  assert((await page.evaluate(() => window.proof.submitted)) === 0, 'escape from focus-card unlock consumed no unlock')

  await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]', { label: 'open evidence drawer' })
  await page.waitForSelector('.inspector-evidence-actions .unlock-offer')
  assert(await page.evaluate(() => document.querySelector('.inspector-evidence-card')?.textContent?.includes('存在共享前提冲突，已提前熔断') ?? false),
    'evidence drawer must display early premise-conflict breaker reason')
  await page.click('.inspector-evidence-actions .unlock-offer', { label: 'open synthetic unlock dialog' })
  await page.waitForSelector('dialog[open]')
  await page.selectOption('#unlock-action', 'continue')
  await page.press('#unlock-reason', 'Escape')
  await page.waitForFunction(() => !document.querySelector('dialog').open && window.proof.cancelled === 2)
  assert((await page.evaluate(() => window.proof.submitted)) === 0, 'escape consumed no unlock')
  await page.click('.inspector-evidence-actions .unlock-offer', { label: 'reopen synthetic unlock dialog' })
  await page.waitForSelector('dialog[open]')
  assert(await page.evaluate(() => document.querySelector('#unlock-action').value === 'premise-reset'), 'reopen resets action')
  const action = theme === 'light' ? 'continue' : 'premise-reset'
  if (action === 'continue') await page.selectOption('#unlock-action', action)
  await page.click('#unlock-check', { label: 'confirm synthetic target checkbox' })
  assert(await page.evaluate(() => document.querySelector('#unlock-confirm').disabled), 'blank reason must block confirmation')
  await page.fill('#unlock-reason', '\u200B'.repeat(8))
  assert(await page.evaluate(() => document.querySelector('#unlock-confirm').disabled), '8 zero-width chars must block confirmation')
  await page.fill('#unlock-reason', '👨‍👩‍👧‍👦'.repeat(3))
  assert(await page.evaluate(() => document.querySelector('#unlock-confirm').disabled), '3 ZWJ emoji clusters must block confirmation')
  await page.fill('#unlock-reason', '演示理由已写明验证边界')
  const dialog = await page.evaluate(() => {
    const box = document.querySelector('dialog')
    return { fits: box.scrollWidth <= box.clientWidth && box.getBoundingClientRect().right <= innerWidth,
      ready: !document.querySelector('#unlock-confirm').disabled,
      evidence: document.querySelector('#unlock-target').textContent }
  })
  assert(dialog.ready && dialog.fits, 'narrow ready dialog')
  assert(dialog.evidence.includes('已用 0 / 2 次，剩余 2 次') &&
    dialog.evidence.includes('先复核工作树归属与当前 HEAD。'), 'narrow dialog presents quota and reason')
  const shot = await page.cdp('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 280 * scale, height: 760 * scale, scale: 1 / scale }
  })
  await writeFile(OUTPUT + '/unlock-mock-' + theme + '.png', Buffer.from(shot.data, 'base64'))
  await page.press('#unlock-confirm', 'Enter')
  await page.waitForFunction(() => !document.querySelector('dialog').open && window.proof.submitted === 1 &&
    document.querySelector('#feedback').textContent.includes('已核实'))
  assert(await page.evaluate((action) => window.proof.unlockAction === action &&
    document.querySelector('#unlock-action').value === 'premise-reset', action), 'submits selected action and resets')
  evidence.push({ theme, ...await page.evaluate(() => window.proof), home, dialog })
}
await navigate(URL + '?scenario=early-quota')
await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]', { label: 'inspect exhausted unlock quota' })
await page.waitForSelector('.inspector-evidence-actions .unlock-offer[disabled]')
assert(await page.evaluate(() => document.querySelector('.unlock-offer[disabled]')?.textContent === '额度已用尽'),
  'an early breaker with exhausted quota disables unlock')
await page.cdp('Emulation.clearDeviceMetricsOverride', {})
await writeFile(OUTPUT + '/unlock-mock-ui.json', JSON.stringify(evidence, null, 2) + '\n')
console.log(`Unlock UI passed in ${evidence.length} themes`)
