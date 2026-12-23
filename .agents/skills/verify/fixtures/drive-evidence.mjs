const { writeFile } = await import('node:fs/promises')
const assert = (condition, message) => { if (!condition) throw new Error(message) }
const setViewport = async (width, height) => {
  const apply = (scale) => page.cdp('Emulation.setDeviceMetricsOverride', {
    width: Math.round(width * scale), height: Math.round(height * scale), deviceScaleFactor: 1, mobile: false
  })
  await apply(1)
  const scale = width / await page.evaluate(() => innerWidth)
  if (Math.abs(scale - 1) > 0.01) await apply(scale)
}
const load = async (scenario, canvas = false) => {
  await navigate(URL + (canvas ? 'canvas' : '') + '?scenario=' + scenario)
  await setViewport(canvas ? 1280 : 280, 760)
  await page.waitForFunction(() => !document.querySelector('#refresh').disabled && Boolean(document.querySelector('#content').textContent))
}
const text = (selector) => page.evaluate((selector) => document.querySelector(selector)?.textContent ?? '', selector)

await load('quota')
assert(await page.evaluate(() => document.querySelector('#situation-strip')?.hidden === true), 'narrow progress with items hides duplicate situation strip')
await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
const evidence = await text('.inspector-evidence-card')
assert(evidence.includes('面板验证 · 退出码 0 · 耗时 42 ms') && evidence.includes('PR #38') &&
  evidence.includes('先复核工作树归属与当前 HEAD。') && evidence.includes('只打开当前项目报告'), 'sidebar evidence excerpts')
await page.click('.inspector-evidence-actions button:text-is("打开终审报告")')
assert(await page.evaluate(() => window.proof.reports === 1), 'report opened using slice key and revision')
await page.click('.inspector-evidence-actions .unlock-offer')
await page.waitForSelector('#unlock-dialog[open]')
const unlock = await text('#unlock-target')
assert(unlock.includes('已用 1 / 2 次，剩余 1 次') && unlock.includes('先复核工作树归属与当前 HEAD。'), 'unlock quota and failure reason')
await page.click('#unlock-cancel')
await page.click('[data-action="inspector-open-canvas"]')
await load('quota', true)
await page.waitForSelector('.inspector-evidence-card')
assert((await text('.inspector-evidence-card')).includes('演示工作树'), 'canvas consumed sidebar evidence intent')
await page.selectOption('.inspector-slice-select', 'slice-a')
const passed = await text('.inspector-evidence-card')
assert(passed.includes('隐含决策沿用当前工作树归属。') && passed.includes('未覆盖项其他宿主机') &&
  passed.includes('独立验证 · 已执行'), 'structured L3 pass evidence')

const applicabilityCases = [
  ['reuse', 'PASS', ['同树复用验证 · 11335577', '同树复用终审 · 11335577', '本地基线已核对（远端待联网确认）']],
  ['delivery-gap', 'PASS', ['交付缺口', 'ENV_BLOCKED / NOT_RUN', '浏览器环境不可用。', '生产改动 · 新增 32 行']],
  ['multi-failure', 'FAIL', ['退出码 1']],
  ['multi-running', 'RUNNING', []]
]
for (const [scenario, verifyStatus, expected] of applicabilityCases) {
  await load(scenario)
  if (scenario === 'delivery-gap') {
    await page.waitForSelector('.progress-card[data-slice-key="slice-a"]')
    const ledger = await page.evaluate(() => {
      const card = document.querySelector('.progress-card[data-slice-key="slice-a"]')
      return { text: card?.textContent ?? '', tier: card?.dataset.progressTier, tone: card?.dataset.tone,
        section: card?.closest('.progress-tier')?.dataset.tier }
    })
    assert(ledger.tier === 'pending' && ledger.section === 'pending' && ledger.tone === 'warn' && ledger.text.includes('ENV_BLOCKED') &&
      !ledger.text.includes('已验审') && !ledger.text.includes('验审已通过'), 'pre-PR delivery gap needs attention and warns')
  }
  await page.click('.progress-card[data-slice-key="slice-a"] [data-action="progress-inspect-evidence"]')
  await page.waitForSelector('.inspector-evidence-card')
  const card = await text('.inspector-evidence-card')
  assert(card.includes('doctor · PASS') && card.includes('drive · ' + verifyStatus) &&
    expected.every((part) => card.includes(part)), scenario + ' evidence details')
  if (scenario === 'reuse') {
    assert(!card.includes('旧 HEAD 曾通过'), 'the original round is applicable after amend')
    await page.click('.inspector-evidence-actions button:text-is("打开终审报告")')
    assert(await page.evaluate(() => window.proof.reports === 1), 'the original report opens after amend')
  } else {
    assert(!card.includes('证据已齐备') && !card.includes('✓ 已验审'), scenario + ' cannot appear ready')
  }
}

const checkGapCases = [
  ['check-missing', '缺失检查 · drive'],
  ['check-stale', '过期检查 · drive'],
  ['check-pr-gap', '缺失检查 · drive', 'Asset hash mismatch for [本机路径]']
]
for (const [scenario, gap, extra] of checkGapCases) {
  for (const canvas of [false, true]) {
    await load(scenario, canvas)
    const cardSelector = '.progress-card[data-slice-key="slice-a"]'
    await page.waitForSelector(cardSelector + ' .delivery-tree')
    const proof = await text(cardSelector + ' .delivery-tree')
    assert(proof.includes('未通过') && proof.includes('doctor 已通过') && proof.includes(gap) &&
      (extra === undefined || proof.includes(extra)) && !proof.includes('已验审'), scenario + ' progress tree: ' + proof)
    await page.click(cardSelector + ' [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
    const card = await text('.inspector-evidence-card')
    assert(card.includes('doctor · PASS · 退出码 0') && card.split(gap).length === 2 &&
      (extra === undefined || card.includes(extra)) && !card.includes('证据已齐备') &&
      !card.includes('MISSING_CHECKS=') && !card.includes('STALE_CHECKS=') &&
      !card.includes('Verification receipt status must be PASS') && !card.includes('cross-review receipt') &&
      !card.includes('Cross-review receipt'), scenario + ' evidence details')
  }
}

await load('long')
await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
await page.waitForSelector('[data-action="inspector-back"]')
await page.click('[data-action="inspector-back"]')
await page.waitForSelector('.inspector-task-row[data-task-id="task-1"]')
await page.click('.inspector-task-row[data-task-id="task-1"]')
await page.waitForSelector('[data-action="task-open-canvas"]')
await page.click('[data-action="task-open-canvas"]')
await load('long', true)
await page.waitForSelector('[aria-label^="清除派工筛选"]')
assert((await text('#content')).includes('交付进展账本与因果事件链'), 'canvas consumed sidebar task intent')
await page.click('button:text-is("已截断 · 查看完整内容")')
await page.waitForSelector('.post-detail-dialog[open]')
const detail = await page.evaluate(() => {
  const dialog = document.querySelector('.post-detail-dialog')
  const body = dialog.querySelector('pre').textContent
  return { body, parsed:dialog.querySelector('script, img'), xss:Boolean(window.__xss), list:body.split('\n- ').length - 1 }
})
assert(detail.body.includes('完整中文交接') && detail.body.includes('保留最后一项。') &&
  detail.list >= 2 && !detail.parsed && !detail.xss, 'complete Chinese text and list with inert markup')
await page.click('.post-detail-dialog button:text-is("关闭")')
await page.evaluate(() => { window.postDetailAvailable = false })
await page.click('button:text-is("已截断 · 查看完整内容")')
await page.waitForSelector('.post-detail-dialog[open]')
assert((await text('.post-detail-dialog')).includes('仅载入已缓存片段'), 'expired inbox detail uses the cached excerpt')

const scenarios = new Map([
  ['empty', '未聚焦本机 Git 项目'], ['non-pstack', '当前项目未启用 pstack'],
  ['tree-only', '暂无派工'], ['active', '实现中'], ['local', '本次派工'],
  ['gate1', 'Gate 1'], ['gate2', 'Gate 2'], ['failure', '终审未通过'],
  ['quota', '已熔断'], ['unknown-quota', '已熔断'], ['void', '本次派工'],
  ['old-head', '旧 HEAD'], ['shared', '本次派工'], ['external', '其他工作树'],
  ['partial', '数据不完整'], ['long', '本次派工'],
  ['open-question', '待回复'], ['ci-unconfirmed', 'CI 曾就绪，待核实']
])
for (const [scenario, expected] of scenarios) {
  await load(scenario)
  const body = await text('body')
  assert(body.includes(expected), scenario + ' missing ' + expected)
  if (scenario === 'tree-only') {
    assert(await page.evaluate(() => document.querySelector('#situation-strip')?.hidden === false),
      'tree-only empty ledger must keep #situation-strip visible')
  }
  if (scenario === 'ci-unconfirmed') {
    const proof = await text('.progress-card[data-slice-key="slice-ci-old"] .delivery-tree')
    assert(proof.includes('CI 曾就绪，待核实') && !proof.includes('✓ 已验审') && !proof.includes('CI 已就绪'),
      'ci-unconfirmed progress tree must downgrade stale ready state: ' + proof)
    await page.click('.progress-card[data-slice-key="slice-ci-old"] [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
    const card = await text('.inspector-evidence-card')
    assert(card.includes('CI 曾就绪，待核实') && !card.includes('证据已齐备'),
      'ci-unconfirmed evidence details must downgrade stale ready state: ' + card)
  }
  if (scenario === 'unknown-quota') {
    await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
    assert(await page.evaluate(() => document.querySelector('.unlock-offer')?.disabled === true &&
      document.querySelector('.inspector-evidence-card').textContent.includes('缺：阻塞项摘要')), 'unknown quota blocks unlock')
  }
}
await page.cdp('Emulation.clearDeviceMetricsOverride', {})
const report = { taskSpaceId: task.spaceId, scenarios: [...scenarios.keys()], evidence, unlock, detailListItems: detail.list,
  applicability: [...applicabilityCases, ...checkGapCases].map(([name]) => name) }
await writeFile(OUTPUT + '/evidence-ui.json', JSON.stringify(report, null, 2) + '\n')
console.log(`Evidence UI passed ${scenarios.size + report.applicability.length} scenarios`)
