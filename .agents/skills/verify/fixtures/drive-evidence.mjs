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

const explicitBaseProof = {}
for (const [scenario, verify, review, label] of [
  ['reviewing', true, 'is-run', '独立审查中'],
  ['complete', true, 'is-pass', '通过'],
  ['old-review', true, 'is-wait', '原记录与本版目标分支不符'],
  ['unresolved', false, 'is-wait', '无法核验目标基线'],
  ['changed', false, 'is-wait', '旧 HEAD'],
  ['remote', true, 'is-pass', '通过'],
  ['missing-pr', false, 'is-wait', '关联 PR 的目标基线待核验'],
  ['standalone-review', false, 'is-pass', '检查未齐'],
  ['conflicting-review', true, 'is-wait', '需要复核终审回执的目标基线']
]) {
  await load('explicit-base-' + scenario, true)
  const selector = '.progress-card[data-slice-key="slice-a"] .delivery-tree'
  await page.waitForSelector(selector)
  const proof = await page.evaluate((selector) => {
    const tree = document.querySelector(selector)
    return Object.fromEntries(['verification', 'review'].map((phase) => {
      const row = tree.querySelector('[data-stage-phase="' + phase + '"]')
      return [phase, { text: row?.textContent ?? '', mark: row?.classList[1] ?? '' }]
    }))
  }, selector)
  assert((proof.verification.mark === 'is-pass') === verify && proof.review.mark === review,
    scenario + ' verification and review rows: ' + JSON.stringify(proof))
  assert(!label || Object.values(proof).some((row) => row.text.includes(label)),
    scenario + ' expected ' + label + ': ' + JSON.stringify(proof))
  if (scenario === 'unresolved' || scenario === 'missing-pr' || scenario === 'old-review') {
    assert(Object.values(proof).every((row) => !row.text.includes('旧 HEAD')), scenario + ' mislabels the same HEAD')
  }
  if (scenario === 'complete' || scenario === 'reviewing') {
    await page.screenshot({ path: OUTPUT + '/explicit-base-' + scenario + '.png' })
  }
  explicitBaseProof[scenario] = proof
}
for (const [scenario, label] of [
  ['old-review', '原记录与本版目标分支不符'],
  ['advanced', '目标分支有更新'],
  ['behind', '待同步目标分支'],
  ['changed', '旧 HEAD']
]) {
  await load('explicit-base-' + scenario)
  await page.click('.progress-card[data-slice-key="slice-a"] [data-action="progress-inspect-evidence"]')
  await page.waitForSelector('.inspector-evidence-card')
  const drawer = await text('.inspector-evidence-card')
  assert(drawer.includes(label) && (scenario === 'changed' || !drawer.includes('旧 HEAD')), scenario + ' drawer: ' + drawer)
  explicitBaseProof[scenario] = { ...explicitBaseProof[scenario], drawer }
}
for (const scenario of ['running', 'running-rejected', 'running-reused']) {
  await load('explicit-base-' + scenario, true)
  const selector = '.progress-card[data-slice-key="slice-a"] .delivery-tree [data-stage-phase="verification"]'
  await page.waitForSelector(selector + '.is-run')
  const verification = await text(selector)
  assert(verification.includes('drive 运行中') && !verification.includes('目标基线'),
    scenario + ' live check: ' + verification)
  explicitBaseProof[scenario] = { verification }
}
await writeFile(OUTPUT + '/explicit-base-rendering.json', JSON.stringify(explicitBaseProof, null, 2) + '\n')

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
  ['delivery-gap', 'PASS', ['交付条件未齐', 'ENV_BLOCKED / NOT_RUN', '浏览器环境不可用。', '生产改动 · 新增 32 行']],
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
    assert(!card.includes('历史 · 审查通过'), 'the original round is applicable after amend')
    await page.click('.inspector-evidence-actions button:text-is("打开终审报告")')
    assert(await page.evaluate(() => window.proof.reports === 1), 'the original report opens after amend')
  } else {
    assert(!card.includes('本版检查、审查和交付条件均已满足') && !card.includes('✓ 已验审'), scenario + ' cannot appear ready')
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
    assert(proof.includes('检查未齐') && proof.includes('doctor 已通过') && proof.includes(gap) &&
      (extra === undefined || proof.includes(extra)) && !proof.includes('已验审'), scenario + ' progress tree: ' + proof)
    await page.click(cardSelector + ' [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
    const card = await text('.inspector-evidence-card')
    assert(card.includes('doctor · PASS · 退出码 0') && card.split(gap).length === 2 &&
      (extra === undefined || card.includes(extra)) && !card.includes('本版检查、审查和交付条件均已满足') &&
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
await page.waitForSelector('.inspector-source-card .inspector-source-body')
const detail = await page.evaluate(() => {
  const card = document.querySelector('.inspector-source-card')
  const body = card.querySelector('.inspector-source-body').textContent
  return {
    body,
    hasHeader: Boolean(card.querySelector('.inspector-source-type') && card.querySelector('.inspector-source-route')),
    parsed: card.querySelector('script, img'),
    xss: Boolean(window.__xss),
    list: body.split('\n- ').length - 1
  }
})
assert(detail.hasHeader && detail.body.includes('完整中文交接') && detail.body.includes('保留最后一项。') &&
  detail.list >= 2 && !detail.parsed && !detail.xss, 'complete Chinese text and list with inert markup')
await page.click('.inspector-source-card [data-action="inspector-close"]')
await page.evaluate(() => { window.postDetailAvailable = false })
await page.click('button:text-is("已截断 · 查看完整内容")')
await page.waitForSelector('.inspector-source-card .inspector-source-body')
assert((await text('.inspector-source-card')).includes('仅载入已缓存片段'), 'expired inbox detail uses the cached excerpt')
await page.click('.inspector-source-card [data-action="inspector-close"]')

await page.evaluate(() => {
  window.postDetailAvailable = true
  const request = window.orca.plugin.request.bind(window.orca.plugin)
  window.orca.plugin.request = async (name, data) => {
    const result = await request(name, data)
    if (name !== 'swarm.post.detail') return result
    return new Promise((resolve) => { window.releasePostDetail = () => resolve(result) })
  }
})
await page.click('button:text-is("已截断 · 查看完整内容")')
await page.waitForFunction(() => typeof window.releasePostDetail === 'function')
await page.evaluate(() => {
  window.pushStatusOnlySnapshot()
  window.releasePostDetail()
})
await page.waitForFunction(() => document.querySelector('.inspector-source-card')?.textContent.includes('仅载入已缓存片段'))
assert(!(await text('.inspector-source-body')).includes('保留最后一项。'), 'late detail from a previous revision must stay out of the current source panel')
await page.click('.inspector-source-card [data-action="inspector-close"]')
assert(await page.evaluate(() => document.activeElement.dataset.action === 'open-post-detail'),
  'closing source after a snapshot update restores focus to its source button')

const scenarios = new Map([
  ['empty', '未聚焦本机 Git 项目'], ['non-pstack', '当前项目未启用 pstack'],
  ['tree-only', '只读协调'], ['active', '实现中'], ['local', '等你确认合并'],
  ['gate1', 'Gate 1'], ['gate2', '等你确认合并'], ['failure', '退回'],
  ['quota', '自动重试已暂停'], ['unknown-quota', '自动重试已暂停'], ['void', '演示工作树'],
  ['old-head', '旧 HEAD'], ['shared', 'issue-1a'], ['external', '外部提醒'],
  ['partial', '不完整'], ['long', '演示工作树'],
  ['open-question', '待回复'], ['ci-unconfirmed', 'CI 结果待确认']
])
for (const [scenario, expected] of scenarios) {
  await load(scenario)
  const body = await text('body')
  assert(body.includes(expected), scenario + ' missing ' + expected + ': ' + body.slice(0, 1600))
  if (scenario === 'partial') {
    assert(await page.evaluate(() => document.querySelector('#source-notice')?.hidden === true),
      'partial scenario must keep #source-notice hidden and use compact #source-pill')
    const pillLabel = await page.evaluate(() => document.querySelector('#source-pill')?.getAttribute('aria-label') ?? '')
    assert(pillLabel.includes('数据不完整'), 'partial #source-pill aria-label must mention 数据不完整: ' + pillLabel)
    await page.click('#source-pill')
    await page.waitForSelector('#lg-popover:not([hidden])')
    assert((await text('#lg-popover')).includes('数据不完整'), 'partial #lg-popover must display 数据不完整')
    await page.keyboard.press('Escape')
  }
  if (scenario === 'tree-only') {
    assert(await page.evaluate(() => document.querySelector('#situation-strip')?.hidden === false),
      'tree-only empty ledger must keep #situation-strip visible')
  }
  if (scenario === 'ci-unconfirmed') {
    const proof = await text('.progress-card[data-slice-key="slice-ci-old"] .delivery-tree')
    assert(proof.includes('CI 结果待确认') && !proof.includes('✓ 已验审') && !proof.includes('CI 已就绪'),
      'ci-unconfirmed progress tree must downgrade stale ready state: ' + proof)
    await page.click('.progress-card[data-slice-key="slice-ci-old"] [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
    const card = await text('.inspector-evidence-card')
    assert(card.includes('CI 结果待确认') && !card.includes('本版检查、审查和交付条件均已满足'),
      'ci-unconfirmed evidence details must downgrade stale ready state: ' + card)
  }
  if (scenario === 'unknown-quota') {
    await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
    assert(await page.evaluate(() => document.querySelector('.inspector-evidence-actions .unlock-offer')?.disabled === true &&
      document.querySelector('.inspector-evidence-card').textContent.includes('缺：阻塞项摘要')), 'unknown quota blocks unlock')
  }
}
await page.cdp('Emulation.clearDeviceMetricsOverride', {})
const report = { taskSpaceId: task.spaceId, scenarios: [...scenarios.keys()], evidence, unlock, detailListItems: detail.list,
  applicability: [...applicabilityCases, ...checkGapCases].map(([name]) => name) }
await writeFile(OUTPUT + '/evidence-ui.json', JSON.stringify(report, null, 2) + '\n')
console.log(`Evidence UI passed ${scenarios.size + report.applicability.length} scenarios`)
