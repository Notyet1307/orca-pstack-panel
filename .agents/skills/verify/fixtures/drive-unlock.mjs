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
      home.cardText.includes('自动重试已暂停') && home.width === 280,
    'sidebar home must render focus-card unlock, zero queue-row unlock, and hide duplicate strip: ' + JSON.stringify(home)
  )
  // Direct confirmation unlock from focus root-cause bar
  await page.click('.focus-root-cause .unlock-offer', { label: 'open unlock dialog directly from focus card' })
  await page.waitForSelector('dialog[open]')
  await page.press('#unlock-reason', 'Escape')
  await page.waitForFunction(() => !document.querySelector('dialog').open && window.proof.cancelled === 1)
  assert((await page.evaluate(() => window.proof.submitted)) === 0, 'escape from focus-card unlock consumed no unlock')

  const evidenceAction = '.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]'
  assert(await page.evaluate(() => document.activeElement?.matches('.focus-root-cause .unlock-offer')),
    'cancelling confirmation must restore focus to the unlock control')
  await page.evaluate((target) => document.querySelector(target).scrollIntoView({ block: 'center' }), evidenceAction)
  await page.click(evidenceAction, { label: 'open evidence drawer' })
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
const lateResults = []
for (const [phase, result, change] of [
  ['prepare', 'stale', 'run'],
  ['prepare', 'reject', 'run'],
  ['prepare', 'armed', 'stream'],
  ['prepare', 'stale', 'return'],
  ['confirm', 'refused', 'project'],
  ['confirm', 'uncertain', 'run'],
  ['confirm', 'done', 'stream'],
  ['confirm', 'reject', 'return'],
  ['cancel', 'reject', 'return']
]) {
  await navigate(URL + '?scenario=quota&theme=light')
  await page.waitForSelector('.focus-root-cause .unlock-offer:not(:disabled)')
  await page.evaluate(({ phase, result }) => {
    const request = window.orca.plugin.request.bind(window.orca.plugin)
    window.recoveryReads = 0
    window.orca.plugin.request = (name, data) => {
      if (name === 'swarm.refresh') window.recoveryReads++
      if (name !== 'swarm.unlock.' + phase || window.releaseUnlock) return request(name, data)
      return new Promise((resolve, reject) => {
        window.releaseUnlock = () => {
          if (result === 'armed') listeners.get('swarm.unlock.challenge')({
            token: 'late-challenge', key: data.key, project: 'orca-pstack-panel', worktree: '演示工作树',
            head: '1e2f3a4b'.repeat(5), expiresAt: Date.now() + 60_000
          })
          if (result === 'reject') reject(new Error('late request'))
          else resolve(result)
        }
      })
    }
  }, { phase, result })
  await page.click('.focus-root-cause .unlock-offer')
  if (phase !== 'prepare') {
    await page.waitForSelector('#unlock-dialog[open]')
    if (phase === 'cancel') await page.keyboard.press('Escape')
    else {
      await page.click('#unlock-check')
      await page.fill('#unlock-reason', '演示理由已写明验证边界')
      await page.press('#unlock-confirm', 'Enter')
    }
  }
  await page.waitForFunction(() => typeof window.releaseUnlock === 'function')
  if (phase === 'prepare' && change === 'run') {
    await page.selectOption('#run', 'retired')
    await page.waitForFunction(() => snapshot.selectedRun === 'retired' && !document.querySelector('#refresh').disabled)
  } else {
    await page.evaluate((change) => {
      const next = structuredClone(snapshot)
      if (change === 'project') next.project = 'other'
      else if (change === 'stream') next.stream = 'replacement'
      else next.selectedRun = 'retired'
      window.replaySnapshot(next)
    }, change)
  }
  assert(await page.evaluate(() => !document.querySelector('#unlock-dialog').open), phase + ' dialog survived scope switch')
  if (change === 'return') {
    await page.selectOption('#run', 'active')
    await page.click('.focus-root-cause .unlock-offer')
    await page.waitForSelector('#unlock-dialog[open]')
    await page.fill('#unlock-reason', '这是本轮新的手动申请')
  }
  const after = await page.evaluate(async () => {
    const reads = window.recoveryReads
    window.releaseUnlock()
    await new Promise(requestAnimationFrame)
    return {
      open: document.querySelector('#unlock-dialog').open,
      reason: document.querySelector('#unlock-reason').value,
      feedback: document.querySelector('#feedback').textContent,
      reads: window.recoveryReads - reads
    }
  })
  assert(!after.feedback && !after.reads && after.open === (change === 'return') &&
    after.reason === (change === 'return' ? '这是本轮新的手动申请' : ''),
    `late ${phase} ${result} after ${change}: ${JSON.stringify(after)}`)
  if (after.open) await page.keyboard.press('Escape')
  await page.click('#refresh')
  await page.waitForFunction(() => !document.querySelector('#refresh').disabled)
  assert(await page.evaluate(() => !document.querySelector('#feedback').textContent), 'old unlock result survived refresh')
  lateResults.push({ phase, result, change })
}
await writeFile(OUTPUT + '/unlock-delayed.json', JSON.stringify(lateResults, null, 2) + '\n')
await page.cdp('Emulation.clearDeviceMetricsOverride', {})
await writeFile(OUTPUT + '/unlock-mock-ui.json', JSON.stringify(evidence, null, 2) + '\n')
console.log(`Unlock UI passed in ${evidence.length} themes and ${lateResults.length} delayed interactions`)
