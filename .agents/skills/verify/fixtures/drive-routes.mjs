const { writeFile } = await import('node:fs/promises')
const ensure = (condition, message) => { if (!condition) throw new Error(message) }
const focusCard = '.focus-task-card'
const routesPanel = '#inspector .routes-panel'
const kindSelect = '.routes-kind-select'
const has = (selector, text) => page.waitForFunction(({ selector, text }) =>
  document.querySelector(selector)?.textContent.includes(text), { selector, text }, { timeout: 4000 })

async function viewport(width, height) {
  const apply = (scale) => page.cdp('Emulation.setDeviceMetricsOverride', {
    width: Math.round(width * scale), height: Math.round(height * scale), deviceScaleFactor: 1, mobile: false
  })
  await apply(1)
  const scale = width / await page.evaluate(() => innerWidth)
  if (Math.abs(scale - 1) > 0.01) await apply(scale)
  return scale
}

async function capture(name, width, height, scale) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect?.getTiming().iterations < Infinity)
    .map((animation) => animation.finished.catch(() => {}))))
  const shot = await page.cdp('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: Math.round(width * scale), height: Math.round(height * scale), scale: 1 / scale }
  })
  await writeFile(OUTPUT + '/' + name + '.png', Buffer.from(shot.data, 'base64'))
}

async function assertNoOverflow(label) {
  const m = await page.evaluate(() => {
    const inner = document.querySelector('.canvas-inner')
    const insp = document.querySelector('#inspector')
    const inspVisible = insp && getComputedStyle(insp).display !== 'none'
    return {
      docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      docW: [document.documentElement.scrollWidth, document.documentElement.clientWidth],
      innerOverflow: inner ? inner.scrollWidth > inner.clientWidth + 1 : false,
      innerW: inner ? [inner.scrollWidth, inner.clientWidth] : [0, 0],
      inspOverflow: inspVisible ? insp.scrollWidth > insp.clientWidth + 1 : false,
      inspW: inspVisible ? [insp.scrollWidth, insp.clientWidth] : [0, 0],
      nestedButtons: document.querySelectorAll('button button').length,
      xss: Boolean(window.__xss) || document.querySelectorAll('.focus-task-card img, .routes-panel img').length > 0
    }
  })
  ensure(!m.docOverflow && !m.innerOverflow && !m.inspOverflow, `${label}: horizontal overflow ${JSON.stringify(m)}`)
  ensure(m.nestedButtons === 0 && !m.xss, `${label}: DOM safety violation ${JSON.stringify(m)}`)
}

const log = { journeys: [] }

async function openPendingBoard() {
  await page.waitForFunction(async () => {
    const tab = document.querySelector('#tab-board')
    if (!tab || document.querySelector('#refresh')?.disabled || !document.querySelector('#content')?.textContent || !tab.getBoundingClientRect().width) return false
    const bounds = () => {
      const { x, y, width, height } = tab.getBoundingClientRect()
      return [x, y, width, height].join(',')
    }
    const initial = bounds()
    for (let frame = 0; frame < 5; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      if (bounds() !== initial) return false
    }
    return true
  }, undefined, { timeout: 4000 })
  await page.click('#tab-board')
}

const pendingJourneys = []
for (const [prefix, width, params] of [
  ['', 240, '&pending-target=unbound'],
  ['', 280, ''],
  ['canvas', 1440, '']
]) {
  await navigate(URL + prefix + '?scenario=pending-order&theme=light' + params)
  const scale = await viewport(width, 900)
  await openPendingBoard()
  const selector = width < 900 ? '#situation-strip' : '.canvas-situation-card'
  const next = selector + ' button:has-text("另有 1 项待处理")'
  await has(selector, '自动重试已暂停')
  const card = await page.evaluate((selector) => document.querySelector(selector).innerText, selector)
  await capture('pending-order-' + width, width, 900, scale)
  ensure(card.includes('另有 1 项待处理'), `pending count at ${width}: ${card}`)
  await page.click(next)
  await has('.inspector-source-card', '待回复树是否可以继续？')
  const target = await page.evaluate(() => document.querySelector('.inspector-source-body').textContent)
  await page.click('.inspector-source-card [data-action="inspector-close"]')
  await page.click('#refresh')
  await page.waitForFunction(() => document.body.innerText.includes('刷新后应打开的新问题。'))
  await page.click(next)
  await has('.inspector-source-card', '刷新后应打开的新问题。')
  const afterRefresh = await page.evaluate(() => document.querySelector('.inspector-source-body').textContent)
  await page.click('.inspector-source-card [data-action="inspector-close"]')
  await assertNoOverflow('pending-order-' + width)
  pendingJourneys.push({ width, card, target, afterRefresh })
}

await navigate(URL + '?scenario=pending-order&pending-target=member')
await viewport(280, 900)
await openPendingBoard()
await page.click('[data-action="strip-next-pending"]')
await page.waitForFunction(() =>
  document.querySelector('#overview-worktrees-fold')?.open === true &&
  document.activeElement.closest('[data-member-key]')?.dataset.memberKey === 'second'
)

await navigate(URL + '?scenario=pending-order&pending-target=task')
await viewport(280, 900)
await openPendingBoard()
await page.click('[data-action="strip-next-pending"]')
await page.waitForFunction(() => document.activeElement.dataset.taskId === 'unbound-task' &&
  document.querySelector('#inspector').getAttribute('aria-modal') === 'true')
await page.click('.drawer-close-btn')
await page.waitForFunction(() => document.activeElement.dataset.action === 'strip-next-pending')

await navigate(URL + '?scenario=pending-order&pending-target=task-pair')
await viewport(280, 900)
await openPendingBoard()
await page.click('[data-action="strip-inspect-evidence"]')
await page.waitForFunction(() => document.activeElement.dataset.taskId === 'first-task')
await page.click('#inspector [data-action="next-pending"]')
await page.waitForFunction(() => document.activeElement.dataset.taskId === 'unbound-task')
await page.click('.drawer-close-btn')
await page.waitForFunction(() => document.activeElement.dataset.action === 'strip-inspect-evidence')

await navigate(URL + '?scenario=pending-order&pending-target=slice')
await viewport(280, 900)
await openPendingBoard()
await page.click('[data-action="strip-inspect-evidence"]')
await has('.inspector-evidence-card', '演示工作树')
await page.click('.drawer-close-btn')
await page.click('[data-action="strip-next-pending"]')
await has('.inspector-evidence-card', '验证失败树')
await page.click('.drawer-close-btn')
await page.waitForFunction(() => document.activeElement.dataset.action === 'strip-next-pending')

await navigate(URL + 'canvas?scenario=pending-order&pending-target=invalid-review')
await viewport(1440, 900)
await openPendingBoard()
await has('.canvas-situation-card', '审查未得出结论 · 损坏报告树')
const observedReview = await page.evaluate(() => {
  const first = document.querySelector('.board-thread')
  const dispatch = document.querySelector('.inspector-task-row[data-task-id="broken-worker"] .sb-badge')
  return { firstHandoff: first?.dataset.threadKey, dispatch: dispatch?.dataset.palette }
})
ensure(observedReview.firstHandoff === 'slice:slice' && observedReview.dispatch === 'danger',
  `invalid review order and dispatch: ${JSON.stringify(observedReview)}`)
log.journeys.push({ name: 'pending-order', pendingJourneys, member: 'second', task: 'unbound-task',
  worktree: '验证失败树', observedReview })

const pairedPending = []
for (const [prefix, width] of [['', 280], ['canvas', 1440]]) {
  const primary = width === 280 ? '[data-action="strip-inspect-evidence"]'
    : '[data-action="card-inspect-evidence"]'
  const more = width === 280 ? '[data-action="strip-next-pending"]'
    : '.canvas-situation-card [data-action="next-pending"]'
  for (const [variant, message] of [
    ['question-gate', '是否按既定范围放行？'],
    ['escalation-invalid', '依赖未满足，暂时无法继续。']
  ]) {
    await navigate(URL + prefix + '?scenario=pending-order&pending-target=' + variant)
    const scale = await viewport(width, 900)
    await openPendingBoard()
    await has(primary, '查看交接')
    await has(more, '另有 1 项待处理')
    await page.click(primary)
    await has('.inspector-source-card', message)
    const body = await page.evaluate(() => document.querySelector('.inspector-source-body').textContent)
    await page.click('.inspector-source-card [data-action="inspector-close"]')
    await page.waitForFunction((selector) => document.activeElement.matches(selector), primary)
    await page.click(more)
    await has('.inspector-evidence-card', '同树验审证据')
    await has('.inspector-evidence-card', variant === 'escalation-invalid' ? '审查记录异常' : '独立终审')
    const evidence = await page.evaluate(() => document.querySelector('.inspector-evidence-card').innerText)
    await capture('pending-' + variant + '-' + width, width, 900, scale)
    if (width === 280) {
      await page.click('.drawer-close-btn')
      await page.waitForFunction((selector) => document.activeElement.matches(selector), more)
    }
    pairedPending.push({ width, variant, body, evidence })
  }
}

await navigate(URL + 'canvas?scenario=pending-order&pending-target=escalation-invalid-extra')
await viewport(1440, 900)
await openPendingBoard()
await has('#inspector [data-action="next-pending"]', '另有 1 项待处理')
await page.click('#inspector [data-action="next-pending"]')
await has('.inspector-evidence-card', '另一棵待放行树')

await navigate(URL + '?scenario=pending-order&pending-target=question-only')
await viewport(280, 900)
await openPendingBoard()
await has('[data-action="strip-inspect-evidence"]', '查看交接')
await page.click('[data-action="strip-source-evidence"]')
await has('.inspector-evidence-card', '同树验审证据')
await page.click('.drawer-close-btn')
await page.waitForFunction(() => document.activeElement.dataset.action === 'strip-source-evidence')
log.journeys.push({ name: 'pending-same-worktree', pairedPending, inspectorNext: '另一棵待放行树',
  retainedEvidence: '同树验审证据' })

// 1. Single-task tall-narrow sidebar (340 x 1380): verifying -> review transition + direct route preview
for (const theme of ['light', 'dark']) {
  await navigate(URL + '?scenario=single-lifecycle&theme=' + theme)
  const s340 = await viewport(340, 1380)
  await has(focusCard, '恢复到手动翻批前的版本')
  const verifyCheck = await page.evaluate(() => {
    const card = document.querySelector('.focus-task-card')
    const text = card?.textContent ?? ''
    const verifyRail = card?.querySelector('.tree-rail[data-stage-phase="verification"]')
    return {
      noQueue: !document.querySelector('.delivery-queue'),
      noSelect: !document.querySelector('#content select'),
      hasDeliveryTree: Boolean(card?.querySelector('.delivery-tree')) && !card?.querySelector('.stage-rail, .progress-proof-bar, .focus-checks'),
      verifyExpanded: verifyRail?.dataset.stageOpen === 'true' && verifyRail?.classList.contains('is-run') === true,
      noPrematureFuture: !card?.querySelector('.tree-rail[data-stage-phase="review"], .tree-rail[data-stage-phase="ci"], .tree-rail[data-stage-phase="release"]'),
      hasChecks: text.includes('doctor 已通过') && text.includes('drive 运行中') && text.includes('lint 检查未齐'),
      noAggregatePass: !card?.querySelector('.focus-events')?.textContent.includes('验证通过'),
      hasProvenance: text.includes('运行回报') && text.includes('启动配置有差异'),
      hasPreviewBtn: Boolean(document.querySelector('[data-action="focus-preview-review"]')),
      hasRoutesText: document.querySelector('#routes')?.textContent?.includes('模型路由') ?? false,
      noPercent: !/\d+%/.test(text),
      height: Math.round(card?.getBoundingClientRect().height ?? 0)
    }
  })
  ensure(
    verifyCheck.noQueue && verifyCheck.noSelect && verifyCheck.hasDeliveryTree &&
      verifyCheck.verifyExpanded && verifyCheck.noPrematureFuture &&
      verifyCheck.hasChecks && verifyCheck.noAggregatePass && verifyCheck.hasProvenance && verifyCheck.hasPreviewBtn &&
      verifyCheck.hasRoutesText && verifyCheck.noPercent && verifyCheck.height > 420,
    `340x1380 single verifying check failed (${theme}): ${JSON.stringify(verifyCheck)}`
  )
  await assertNoOverflow(`single-verify-340x1380-${theme}`)
  await capture(`after-single-verify-340x1380-${theme}`, 340, 1380, s340)

  if (theme === 'light') {
    // Plain refresh with identical delivery state must preserve manual tree toggle and trigger zero non-infinite WAAPI animations
    await page.click('.tree-rail[data-stage-phase="verification"] .tree-rail-bar')
    await page.evaluate(() => Promise.all(document.getAnimations()
      .filter((a) => a.effect?.getTiming().iterations < Infinity)
      .map((a) => a.finished.catch(() => {}))))
    const refreshCheck = await page.evaluate(() => {
      const bar = document.querySelector('.tree-rail[data-stage-phase="verification"] .tree-rail-bar')
      const stageId = bar?.dataset.stageId
      bar?.focus()
      window.pushStatusOnlySnapshot()
      const finiteAnims = document.getAnimations()
        .filter((a) => a.effect?.getTiming().iterations < Infinity && a.playState === 'running').length
      const afterRail = document.querySelector('.tree-rail[data-stage-phase="verification"]')
      return {
        stillCollapsed: afterRail?.dataset.stageOpen === 'false',
        focusPreserved: document.activeElement?.dataset.stageId === stageId,
        finiteAnims
      }
    })
    ensure(refreshCheck.stillCollapsed && refreshCheck.focusPreserved && refreshCheck.finiteAnims === 0,
      `plain refresh stability / zero-replay check failed: ${JSON.stringify(refreshCheck)}`)
    // Re-open verification rail before advancing
    await page.click('.tree-rail[data-stage-phase="verification"] .tree-rail-bar')

    // Parent stage mark never spins; only running twig mark spins and stops under prefers-reduced-motion
    const motionCheck = await page.evaluate(() => {
      const parentMark = document.querySelector('.tree-rail[data-stage-phase="verification"] .tree-rail-bar .tree-mark')
      const twigMark = document.querySelector('.tree-rail[data-stage-phase="verification"] .tree-twig .tree-mark.is-run[data-spin="true"]')
      return {
        parentAnim: parentMark ? getComputedStyle(parentMark).animationName : 'missing',
        twigAnim: twigMark ? getComputedStyle(twigMark).animationName : 'missing'
      }
    })
    ensure(motionCheck.parentAnim === 'none' && motionCheck.twigAnim !== 'none' && motionCheck.twigAnim !== 'missing',
      `single-spin twig motion budget failed: ${JSON.stringify(motionCheck)}`)
    await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const reducedAnim = await page.evaluate(() => {
      const mark = document.querySelector('.tree-rail[data-stage-phase="verification"] .tree-twig .tree-mark.is-run[data-spin="true"]')
      return mark ? getComputedStyle(mark).animationName : 'missing'
    })
    await page.cdp('Emulation.setEmulatedMedia', { features: [] })
    ensure(reducedAnim === 'none', `prefers-reduced-motion must stop .tree-twig .tree-mark.is-run spin, got ${reducedAnim}`)
  }

  // Transition live from verifying -> review R1
  await page.focus('[data-action="focus-open-routes"]')
  await page.evaluate(() => window.advanceToReview())
  await has(focusCard, '独立审查中')
  const reviewCheck = await page.evaluate(() => {
    const text = document.querySelector('.focus-task-card')?.textContent ?? ''
    return {
      focusPreserved: document.activeElement?.dataset.action === 'focus-open-routes',
      bothChecksPass: text.includes('doctor 已通过') && text.includes('drive 已通过'),
      hasReviewerConfigured: text.includes('antigravity') && text.includes('已配置') && text.includes('gemini-4-neon') && text.includes('xhigh'),
      hasAuthorActual: text.includes('codex') && text.includes('运行回报')
    }
  })
  ensure(reviewCheck.focusPreserved && reviewCheck.bothChecksPass && reviewCheck.hasReviewerConfigured && reviewCheck.hasAuthorActual,
    `340x1380 verifying->review transition failed (${theme}): ${JSON.stringify(reviewCheck)}`)
  await assertNoOverflow(`single-review-340x1380-${theme}`)
  await capture(`after-single-review-340x1380-${theme}`, 340, 1380, s340)
  if (theme === 'light') {
    const transitions = [
      ['returned', '审查未通过', 'exception', ['接手未确认', '快速切换批次', '终审 R1 · 审查未通过', '退回提交 612da303 → 当前 612da303'], ['返工中', '历史验证记录']],
      ['rework', '正在修改', 'exception', ['正在修改', '已接手返工', '退回提交 612da303 → 当前 612da303'], ['接手未确认', '工作树执行者 · 工作树执行者', '历史验证记录']],
      ['submitted', 'ca46e219', 'normal', ['上次提交', '历史 · 第 1 轮退回', '快速切换批次', 'doctor 当时已通过', '新版待检查'], ['doctor 已通过', '已接手返工，提交后']],
      ['reverify', 'drive 运行中', 'normal', ['上次提交', 'doctor 已通过', 'lint 检查未齐'], ['同树复用']],
      ['review-2', 'R2 复审', 'normal', ['上次提交', '快速切换批次', '第 2 轮复审中', 'doctor 已通过'], ['已验审:']],
      ['ci', '等待 CI', 'normal', ['PR #74', '已验审:ca46e219', '解决 1 项'], ['待确认事项']],
      ['gate', '是否合并 PR #74？', 'human', ['主要取舍', '未查证', '原会话'], ['已合并']],
      ['merged', 'PR #74 已合并入目标分支', 'normal', ['当时分工', '上次提交'], ['待确认事项']]
    ]
    for (const [scene, visible, attention, includes, excludes] of transitions) {
      await page.evaluate((next) => window.advanceDelivery(next), scene)
      await has(focusCard, visible)
      const state = await page.evaluate(() => {
        const card = document.querySelector('.focus-task-card')
        const icon = card?.querySelector('.focus-hero .sb-badge > svg')?.dataset.icon ?? ''
        return {
          taskId: card?.dataset.taskId, attention: card?.dataset.attention,
          summaryAttention: document.querySelector('.progress-summary-bar')?.dataset.attention,
          icon,
          hero: card?.querySelector('.focus-hero')?.innerText ?? '',
          recent: card?.querySelector('.focus-events')?.innerText ?? '',
          text: card?.textContent ?? ''
        }
      })
      const validIcon = state.icon && (attention !== 'normal' || !['circuit', 'rework', 'gate'].includes(state.icon))
      ensure(state.taskId === 't-lc' && state.attention === attention && state.summaryAttention === attention &&
        validIcon &&
        includes.every((text) => state.text.includes(text)) && excludes.every((text) => !state.text.includes(text)),
        `continuous delivery ${scene}: ${JSON.stringify(state)}`)
      if (scene === 'rework') {
        ensure(state.hero.match(/接手/g)?.length === 1 && /\d\d:\d\d · codex 已接手返工/.test(state.hero) &&
          !state.recent.includes('接手'), `rework citation: ${state.hero} / ${state.recent}`)
        await page.click('[data-action="focus-open-rework-post"]')
        await has('.inspector-source-card', '已接手本轮返工。先确认批次标题的清空时机。')
        ensure(await page.evaluate(() => document.querySelector('.inspector-head-compare')?.textContent?.includes('退回提交 612da303 → 当前 612da303') ?? false),
          'rework source panel must show head comparison strip')
        await page.click('.inspector-source-card [data-action="inspector-close"]')
      }
      if (scene === 'submitted') {
        const compact = await page.evaluate(() => {
          const card = document.querySelector('.focus-task-card')
          return {
            oldHeadMentions: (card.innerText.match(/612da303/g) ?? []).length,
            warnings: [...card.querySelectorAll('.tree-mark.is-wait')].filter((mark) => mark.getClientRects().length).length,
            banner: card.querySelector('.focus-callout')?.innerText,
            historyClosed: card.querySelector('[data-stage-phase="history"]')?.dataset.stageOpen === 'false'
          }
        })
        ensure(compact.oldHeadMentions === 1 && compact.warnings === 0 && compact.historyClosed &&
          compact.banner.includes('新版待检查，上轮 3 项检查仅适用于退回提交 612da303 → 当前 ca46e219'), JSON.stringify(compact))
        await capture('submitted-old-checks-collapsed-340x1380-light', 340, 1380, s340)
        await page.click('[data-stage-phase="history"] .tree-rail-bar')
        const history = await page.evaluate(() => {
          const node = document.querySelector('[data-stage-phase="history"]')
          return { text: node.innerText, checks: [...node.querySelectorAll('.tree-twig.is-check')].map((row) => row.innerText) }
        })
        ensure(history.checks.length === 3 && ['doctor', 'drive', 'lint'].every((name, index) =>
          history.checks[index].includes(name) && history.checks[index].includes('当时已通过')) &&
          history.text.includes('快速切换批次') && history.text.includes('已接手返工'), JSON.stringify(history))
        await page.click('[data-stage-phase="history"] [data-action="tree-open-post"]')
        await has('.inspector-source-card', '快速切换批次')
        await page.click('.inspector-source-card [data-action="inspector-close"]')
        await page.click('[data-stage-phase="history"] .tree-rail-bar')
        log.journeys.push({ name: 'submitted-check-history', compact, history })
      }
      if (scene === 'ci' || scene === 'gate') {
        ensure(!state.text.includes('已合并'), `${scene} has no merge receipt: ${state.text}`)
      }
      if (scene === 'review-2') {
        ensure(state.hero.includes('antigravity') && state.hero.match(/报告/g)?.length === 1 &&
          state.hero.includes('暂不需要你答复') && state.recent.includes('发起 R2 复审'),
          `review summary: ${state.hero} / ${state.recent}`)
      }
      log.journeys.push({ name: `delivery-${scene}`, ...state })
    }
  }
  log.journeys.push({ name: `single-lifecycle-${theme}`, verifyCheck, reviewCheck })
}

// 2. Single-task Gate 2 (waiting on me) + Ended run conclusions + Idle + Partial
await navigate(URL + '?scenario=gate2&theme=light')
const sGate = await viewport(340, 1380)
await has(focusCard, '主要取舍')
const gateAudit = await page.evaluate(() => {
  const text = document.querySelector('.focus-task-card')?.textContent ?? ''
  return {
    hasDecision: text.includes('待确认事项'),
    hasTradeoff: text.includes('主要取舍') && text.includes('沿用当前工作树归属'),
    hasNotCovered: text.includes('未查证') && text.includes('其他宿主机'),
    hasBoundary: text.includes('在原会话确认决策'),
    noMergeBtn: ![...document.querySelectorAll('button')].some((button) =>
      /合并|通过审批|改开关|余额/.test(button.textContent ?? '') &&
      !button.matches('.tree-rail[data-stage-phase="release"] .tree-rail-bar'))
  }
})
ensure(gateAudit.hasDecision && gateAudit.hasTradeoff && gateAudit.hasNotCovered && gateAudit.hasBoundary && gateAudit.noMergeBtn,
  `gate2 waiting-on-me audit failed: ${JSON.stringify(gateAudit)}`)
await assertNoOverflow('single-gate2-340x1380-light')
await capture('after-single-gate2-340x1380-light', 340, 1380, sGate)

await navigate(URL + '?scenario=single-ended&theme=light')
const sEnded = await viewport(340, 1380)
await has(focusCard, 'PR #47 已合并入目标分支')
const endedOutcomes = []
for (const [mode, expected] of [
  ['merged', 'PR #47 已合并入目标分支'],
  ['passed', '本地验证、跨家族终审与 CI 均通过，尚无合并记录'],
  ['reported', '执行者已回报，尚无适用的验审或合并记录'],
  ['archived', '已归档，未见交付完成记录']
]) {
  await page.evaluate((m) => window.showEndedOutcome(m), mode)
  await has(focusCard, expected)
  const check = await page.evaluate((mode) => {
    const text = document.querySelector('.focus-task-card')?.textContent ?? ''
    const hasHeroOriginal = Boolean(document.querySelector('.focus-task-card [data-action="focus-open-report-post"]'))
    const reportCitation = document.querySelector('.focus-task-card .focus-callout-inline')?.textContent ?? ''
    return {
      mode,
      hasHistoricalRole: text.includes('当时分工'),
      hasMergedRoles: mode !== 'merged' || (
        text.includes('baizhi-responses/gpt-6.3-astra') && text.includes('PR 监听')),
      noLiveJump: ![...document.querySelectorAll('.focus-task-card button')].some((b) => /定位终端|定位工作区/.test(b.textContent ?? '')),
      noFalseMerged: mode === 'merged' || !text.includes('已合并'),
      noDuplicateTitle: mode === 'archived' || text.split('简化交接记录的时间显示').length <= 2,
      hasHeroOriginal: mode === 'archived' || hasHeroOriginal,
      truthfulCitation: mode === 'archived' || (reportCitation.includes('执行回报') && !reportCitation.includes('合并记录'))
    }
  }, mode)
  ensure(check.hasHistoricalRole && check.hasMergedRoles && check.noLiveJump && check.noFalseMerged && check.noDuplicateTitle && check.hasHeroOriginal && check.truthfulCitation,
    `ended outcome ${mode} failed: ${JSON.stringify(check)}`)
  endedOutcomes.push(check)
  if (mode === 'merged') await capture('after-single-ended-340x1380-light', 340, 1380, sEnded)
}
await page.evaluate(() => window.showEndedOutcome('incomplete-report'))
await has(focusCard, '工作区归属不符')
const incomplete = await page.evaluate(() => {
  const card = document.querySelector('.focus-task-card')
  return {
    text: card?.textContent ?? '',
    summary: card?.querySelector('.focus-callout-body')?.innerText ?? '',
    original: Boolean(card?.querySelector('[data-action="focus-open-report-post"], .focus-events [data-action="focus-event-open"]')),
    time: card?.querySelector('.focus-report-time, .focus-event-time')?.textContent ?? ''
  }
})
ensure(incomplete.summary.startsWith('[done] 仅执行了只读核对') &&
  incomplete.text.split('仅执行了只读核对').length === 2 && incomplete.original && incomplete.time !== '' && incomplete.time !== '--:--' &&
  !incomplete.text.includes('Kickoff Bar') && !incomplete.text.includes('执行者已回报') &&
  incomplete.text.includes('未见交付完成记录') && incomplete.text.includes('暂无可归属'), `incomplete history: ${JSON.stringify(incomplete)}`)
log.journeys.push({ name: 'incomplete-history', ...incomplete })
log.journeys.push({ name: 'single-ended-outcomes', endedOutcomes })

// Idle & Partial degraded feedback
await navigate(URL + '?scenario=tree-only&theme=light')
const idleScale = await viewport(340, 900)
await has('#content', '只读协调')
await assertNoOverflow('idle-tree-only-340')
await capture('idle-340-light', 340, 900, idleScale)

await navigate(URL + '?scenario=partial&theme=light')
const partialScale = await viewport(340, 900)
await page.waitForSelector('#source-pill:not([hidden])')
const partialHeader = await page.evaluate(() => ({
  noticeHidden: document.querySelector('#source-notice')?.hidden === true,
  pillLabel: document.querySelector('#source-pill')?.getAttribute('aria-label') ?? '',
  hasWarnClass: document.querySelector('#source-pill')?.classList.contains('has-warning') === true
}))
ensure(partialHeader.noticeHidden && partialHeader.hasWarnClass && partialHeader.pillLabel.includes('数据不完整'),
  `partial header must hide #source-notice and warn via #source-pill: ${JSON.stringify(partialHeader)}`)
await page.click('#source-pill')
await has('#lg-popover', '数据不完整')
await assertNoOverflow('partial-degraded-340')
await capture('partial-340-light', 340, 900, partialScale)
await page.keyboard.press('Escape')

// 3. Long Chinese title + long model IDs + many checks across 240px, 340x1380, 1440x900
for (const [label, path, w, h] of [
  ['long-content-240', '?scenario=long-content&theme=light', 240, 860],
  ['long-content-340-dark', '?scenario=long-content&theme=dark', 340, 1380],
  ['long-content-1440-light', 'canvas?scenario=long-content&theme=light', 1440, 900]
]) {
  await navigate(URL + path)
  const sc = await viewport(w, h)
  await has(focusCard, 'custom-provider-gateway/gemini-4-neon-experimental-20261223-xhigh')
  // Drill down into collapsed passed verification stage to verify all 6 checks wrap cleanly
  await page.click('.tree-rail[data-stage-phase="verification"] .tree-rail-bar')
  const longCheck = await page.evaluate(() => {
    const modelEl = document.querySelector('.assignment-model')
    const cs = modelEl ? getComputedStyle(modelEl) : null
    const insp = document.querySelector('#inspector')
    const inspScrollable = insp && getComputedStyle(insp).display !== 'none'
      ? insp.scrollHeight >= insp.clientHeight
      : true
    const verifyRail = document.querySelector('.tree-rail[data-stage-phase="verification"]')
    const twigbox = verifyRail?.querySelector('.tree-twigbox')
    return {
      fullModelReadable: Boolean(modelEl && modelEl.textContent?.includes('custom-provider-gateway/gemini-4-neon-experimental-20261223-xhigh') && cs?.textOverflow !== 'ellipsis'),
      checksVisible: Boolean(twigbox && !twigbox.hidden && (twigbox.textContent ?? '').includes('overflow-matrix 已通过')),
      inspScrollable
    }
  })
  ensure(longCheck.fullModelReadable && longCheck.checksVisible && longCheck.inspScrollable, `${label} failed: ${JSON.stringify(longCheck)}`)
  await assertNoOverflow(label)
  await capture(w === 1440 ? 'after-canvas-long-1440-light' : label, w, h, sc)
  log.journeys.push({ name: label, ...longCheck })
}

// 4. Parallel tasks + Narrow Drawer Model Routing (280px & 340px) + Focus Preservation across Refresh + Stale/Switch Guards
await navigate(URL + '?scenario=task-details&theme=dark')
const sRouteNarrow = await viewport(340, 900)
await has(focusCard, '是否保留旧版回调字段？')
ensure(
  await page.evaluate(() =>
    document.querySelector('.delivery-queue-row[data-slice-key="slice-a"]')?.classList.contains('is-selected') === true &&
    document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice-a'
  ),
  'open approval takes priority in parallel queue and focus card'
)
await page.click('.delivery-queue-row[data-slice-key="slice"] [data-action="select-progress-slice"]')
await has(focusCard, '核对模型来源')
await page.click('#refresh')
await has(focusCard, '核对模型来源')
ensure(await page.evaluate(() => document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice'),
  'manual task selection survives refresh')

// Direct jump from task assignment -> task-specific projected review drawer
await page.click('[data-action="focus-preview-review"]')
await has(routesPanel, 'baizhi-responses/gpt-6.3-astra')
const taskRouteCheck = await page.evaluate(() => ({
  drawerDialog: document.querySelector('#inspector')?.getAttribute('role') === 'dialog' &&
    document.querySelector('#inspector')?.getAttribute('aria-modal') === 'true',
  noKindSelect: !document.querySelector('.routes-controls-block:not([hidden]) .routes-kind-select'),
  routesExpanded: document.querySelector('#routes')?.getAttribute('aria-expanded') === 'true'
}))
ensure(taskRouteCheck.drawerDialog && taskRouteCheck.noKindSelect && taskRouteCheck.routesExpanded,
  `narrow task route drawer check failed: ${JSON.stringify(taskRouteCheck)}`)
await assertNoOverflow('routes-task-drawer-340-dark')

// Escape closes drawer and restores focus to trigger button
await page.press('body', 'Escape')
await page.waitForFunction(() => !document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open'))
ensure(await page.evaluate(() => document.activeElement?.getAttribute('data-action') === 'focus-preview-review'),
  'Escape from task route drawer must restore keyboard focus to trigger button')

// Open Model Routing from both primary tabs in narrow drawer, check priority-first order, focus retention across refresh, simulation diff & zero extra worker calls
for (const [tabId, expectedBack] of [
  ['#tab-board', '← 返回交接与审计'],
  ['#tab-progress', '← 返回项目总览']
]) {
  await page.click(tabId)
  await page.click('#routes')
  await has(routesPanel, '按当前规则预计')
  ensure(await page.evaluate((b) => document.querySelector('[data-action="routes-back"]')?.textContent?.trim() === b, expectedBack),
    `wrong back label on ${tabId}`)
  if (tabId === '#tab-board') {
    const orderAndFocus = await page.evaluate(() => {
      const sel = document.querySelector('.routes-kind-select')
      const policy = document.querySelector('.routes-policy-card')
      const selTop = sel?.getBoundingClientRect().top ?? 9999
      const policyTop = policy?.getBoundingClientRect().top ?? 0
      window.__routeSelectRef = sel
      sel?.focus()
      return {
        priorityFirst: selTop < policyTop,
        focusedBefore: document.activeElement === sel
      }
    })
    ensure(orderAndFocus.priorityFirst && orderAndFocus.focusedBefore, `priority-first & focus setup failed: ${JSON.stringify(orderAndFocus)}`)

    // Trigger same-project background refresh while <select> AND disclosure <summary> have focus
    for (const focusSel of ['.routes-kind-select', '[data-routes-section="coordinator"] summary']) {
      const callsBeforeBg = await page.evaluate((sel) => {
        const el = document.querySelector(sel)
        window.__routeFocusRef = el
        el?.focus()
        const calls = window.routesCalls
        window.pushStatusOnlySnapshot()
        return { calls, focusedBefore: document.activeElement === el }
      }, focusSel)
      await page.waitForFunction((n) => window.routesCalls > n, callsBeforeBg.calls)
      const afterBgRefresh = await page.evaluate((sel) => ({
        sameNode: document.querySelector(sel) === window.__routeFocusRef,
        focusKept: document.activeElement === window.__routeFocusRef,
        connected: Boolean(window.__routeFocusRef?.isConnected)
      }), focusSel)
      ensure(callsBeforeBg.focusedBefore && afterBgRefresh.sameNode && afterBgRefresh.focusKept && afterBgRefresh.connected,
        `background refresh lost focus on ${focusSel}: ${JSON.stringify(afterBgRefresh)}`)
      log.journeys.push({ name: 'same-scope-refresh', focusSel, ...afterBgRefresh })
    }

    // Keyboard select + tier button + simulate Pi Gemini recovery (must make zero extra worker calls)
    const callsBeforePreview = await page.evaluate(() => window.routesCalls)
    await page.selectOption(kindSelect, 'mixed')
    await has(routesPanel, '建议拆分为 复杂前端状态 → 视觉与布局')
    await page.selectOption(kindSelect, 'stateful-frontend')
    await page.click('.routes-tier-btn[data-tier="L2"]')
    await page.click('.routes-sim-checkbox')
    await has(routesPanel, '模拟预览 · 假设恢复 Pi Gemini')
    await has(routesPanel, 'google-ai-ultra/gemini-4-carbon')
    await has(routesPanel, '与真实规则对照（有变化）')
    const simAudit = await page.evaluate((beforeCalls) => {
      const text = document.querySelector('.routes-panel')?.textContent ?? ''
      return {
        hasOnlyPreview: text.includes('仅预览'),
        hasPoolBoundary: text.includes('未检查 CLI 启动可用性、认证状态或账号余额'),
        noForbiddenButtons: ![...document.querySelectorAll('.routes-panel button')].some((b) => /余额|改开关|派工|合并/.test(b.textContent ?? '')),
        zeroExtraWorkerCalls: window.routesCalls === beforeCalls
      }
    }, callsBeforePreview)
    ensure(simAudit.hasOnlyPreview && simAudit.hasPoolBoundary && simAudit.noForbiddenButtons && simAudit.zeroExtraWorkerCalls,
      `simulation audit failed: ${JSON.stringify(simAudit)}`)
    log.journeys.push({ name: 'simulated-recovery', ...simAudit })
    await assertNoOverflow('routes-drawer-340-dark')
    await capture('after-routes-narrow-340-dark', 340, 900, sRouteNarrow)
    // Also verify at 240px width
    await viewport(240, 860)
    await assertNoOverflow('routes-drawer-240-dark')
    await viewport(340, 900)
  }
  await page.press('body', 'Escape')
  await page.waitForFunction(() => !document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open'))
  const restored = await page.evaluate(() => document.activeElement?.id)
  ensure(restored === 'routes', `Escape from ${tabId} routes drawer must restore focus to #routes`)
  log.journeys.push({ name: 'narrow-return', tabId, restored })
}

// Verify manual selection survived 3-tab + routes navigation
ensure(await page.evaluate(() => document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice'),
  'tab and route navigation preserve manual task selection')

// Collapse focus card and verify persistence across refresh
await page.click('[data-action="collapse-task-detail"]')
await page.click('#refresh')
ensure(await page.evaluate(() => !document.querySelector('.focus-task-card') && Boolean(document.querySelector('.focus-collapsed-bar'))),
  'manual collapse survives refresh')

// Late stale reply & routes-unavailable fallback (keeps progress intact)
await page.evaluate(() => { window.deferRoutes = true })
await page.click('#routes')
await has(routesPanel, '正在读取本机路由')
await page.evaluate(() => { window.deferRoutes = false; window.routesUnavailable = true })
await page.click('[data-action="routes-reload"]')
await has(routesPanel, '项目路由暂不可用')
await page.evaluate(() => window.routeReplies.shift()())
await new Promise((resolve) => setTimeout(resolve, 60))
ensure(await page.evaluate(() =>
  document.querySelector('.routes-panel')?.textContent?.includes('项目路由暂不可用') &&
  Boolean(document.querySelector('.delivery-queue'))
), 'late older reply must not overwrite unavailable state and progress stays intact')
await capture('routes-unavailable-340-dark', 340, 900, sRouteNarrow)
await page.click('[data-action="routes-back"]')

// Project switch while route request in flight immediately closes and clears old project
await page.evaluate(() => { window.deferRoutes = true; window.routesUnavailable = false })
await page.click('#routes')
await has(routesPanel, '正在读取本机路由')
await page.evaluate(() => {
  window.switchTaskProject()
  window.routeReplies.forEach((complete) => complete())
})
await page.waitForFunction(() => !document.querySelector('.routes-panel'))
const projectChange = await page.evaluate(() => ({
  previousTask: Boolean(document.querySelector('.focus-task-card')),
  previousRoutes: Boolean(document.querySelector('.routes-panel')),
  inert: Boolean(document.querySelector('.canvas-inner [inert]'))
}))
ensure(!projectChange.previousTask && !projectChange.previousRoutes && !projectChange.inert,
  'project switch clears previous project selection and releases the drawer')
log.journeys.push({ name: 'project-switch', ...projectChange })

// 5. Full-width canvas (1440 x 900, light & dark): 2+1 on-demand inspector, temporary routes inspector, Esc restore, CI block
for (const theme of ['dark', 'light']) {
  await navigate(URL + 'canvas?scenario=task-details&theme=' + theme)
  const s1440 = await viewport(1440, 900)
  await has(focusCard, '是否保留旧版回调字段？')
  ensure(await page.evaluate(() =>
    document.querySelector('#inspector')?.hidden === true &&
    document.querySelector('#canvas-workbench')?.classList.contains('is-inspector-closed') === true
  ), `wide progress tab must default #inspector closed (${theme})`)
  await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
  await page.waitForSelector('.inspector-evidence-card')
  const syncedInit = await page.evaluate(() => ({
    leftSlice: document.querySelector('.focus-task-card')?.getAttribute('data-slice-key'),
    rightTitle: document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent?.trim(),
    noDuplicateSelect: !document.querySelector('#content select')
  }))
  ensure(syncedInit.leftSlice === 'slice-a' && syncedInit.rightTitle === 'issue-1a' && syncedInit.noDuplicateSelect,
    `wide initial 1:1 left-right sync failed (${theme}): ${JSON.stringify(syncedInit)}`)
  await assertNoOverflow(`canvas-task-details-1440-${theme}`)
  await capture(`after-canvas-taskdetails-1440-${theme}`, 1440, 900, s1440)

  if (theme === 'dark') {
    await page.evaluate(() => { document.querySelector('[data-progress-filter="active"]')?.scrollIntoView({ block: 'center' }) })
    await page.click('[data-progress-filter="active"]')
    await has(focusCard, '核对模型来源')
    ensure(await page.evaluate(() =>
      document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice' &&
      document.querySelector('#inspector')?.hidden === true
    ), 'switching active focus via filter must auto-close stale third-column evidence')
    await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
    ensure(await page.evaluate(() =>
      document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent?.trim() === '演示工作树'
    ), 're-opening evidence shows active slice 演示工作树')

    // Selecting an out-of-filter slice from the right slice switcher clears filter and syncs both sides without bounce
    await page.selectOption('.inspector-slice-select', 'slice-a')
    await has(focusCard, '是否保留旧版回调字段？')
    ensure(await page.evaluate(() =>
      document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice-a' &&
      document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent?.trim() === 'issue-1a' &&
      document.querySelector('[data-progress-filter="all"]')?.getAttribute('aria-pressed') === 'true'
    ), 'inspector slice switcher selecting out-of-filter slice updates left focus, right evidence, and filter without bounce')

    // Opening wide routes on slice-a, clicking slice on the left, then pressing Escape closes stale slice-a evidence cleanly
    await page.click('#routes')
    await has(routesPanel, '按当前规则预计')
    await page.click('.delivery-queue-row[data-slice-key="slice"] [data-action="select-progress-slice"]')
    await has(focusCard, '核对模型来源')
    await page.press('body', 'Escape')
    await page.waitForFunction(() => !document.querySelector('.routes-panel'))
    ensure(await page.evaluate(() =>
      document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice' &&
      document.querySelector('#inspector')?.hidden === true
    ), 'closing wide routes after changing left task must not restore stale slice-a evidence')

    // Wide temporary routes inspector from both primary tabs + Esc focus restore
    for (const tab of ['#tab-progress', '#tab-board']) {
      await page.click(tab)
      await page.click('#routes')
      await has(routesPanel, '按当前规则预计')
      ensure(await page.evaluate(() => !document.querySelector('#inspector')?.hasAttribute('role')),
        'wide inline routes inspector must not set modal dialog role')
      if (tab === '#tab-progress') {
        await page.click('.routes-sim-checkbox')
        await has(routesPanel, '模拟预览 · 假设恢复 Pi Gemini')
        await capture('after-canvas-routes-1440-dark', 1440, 900, s1440)
      }
      await page.press('body', 'Escape')
      await page.waitForFunction(() => !document.querySelector('.routes-panel'))
      const restored = await page.evaluate(() => document.activeElement?.id)
      ensure(restored === 'routes', `wide Esc from routes on ${tab} must restore focus to #routes`)
      log.journeys.push({ name: 'wide-return', tab, restored })
    }
    await page.click('#tab-progress')
    ensure(await page.evaluate(() =>
      document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice'
    ), 'returning from wide routes preserves original task selection')

    // CI blocked transition: blocker headline, owner, original post link, preserved stage
    await page.evaluate(() => window.showTaskCiBlock())
    await page.click('[data-progress-filter="all"]')
    await has(focusCard, 'Doctor 检查失败')
    const ciBlockCheck = await page.evaluate(() => {
      const card = document.querySelector('.focus-task-card')
      const text = card?.textContent ?? ''
      const ciRail = card?.querySelector('.tree-rail[data-stage-phase="ci"]')
      return {
        hasReason: text.includes('CI 阻塞原因') && text.includes('Doctor 检查失败'),
        hasStage: Boolean(ciRail) && (ciRail?.textContent ?? '').includes('PR #42') && (ciRail?.textContent ?? '').includes('CI 受阻'),
        hasOwner: text.includes('下一步 · '),
        hasSourceLink: Boolean(document.querySelector('[data-action="focus-open-post-detail"]'))
      }
    })
    ensure(ciBlockCheck.hasReason && ciBlockCheck.hasStage && ciBlockCheck.hasOwner && ciBlockCheck.hasSourceLink,
      `CI block check failed: ${JSON.stringify(ciBlockCheck)}`)
    await capture('ci-blocked-1440-dark', 1440, 900, s1440)
    log.journeys.push({ name: 'ci-blocked', ...ciBlockCheck })
    await page.click('[data-action="focus-open-post-detail"]')
    await has('.inspector-source-card', 'Doctor 检查失败')
    await page.press('body', 'Escape')
    await page.waitForFunction(() => document.querySelector('#inspector')?.hidden === true)
  }
}

// Assignment history is still visible on the worktree, never on a new, unconfirmed dispatch.
await navigate(URL + 'canvas?scenario=single-lifecycle&theme=light')
const wide = await viewport(1440, 900)
await has(focusCard, '运行回报')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
await page.evaluate(() => {
  Object.assign(snapshot.tasks[0].detail, { attemptMember: null, sliceKey: null, canPreviewReview: false, recentPosts: [] })
  window.pushStatusOnlySnapshot()
})
await page.click('.delivery-queue-row[data-task-id="t-lc"] .delivery-queue-main')
const retry = await page.evaluate(() => ({
  text: document.querySelector('.focus-task-card')?.innerText,
  inspectorHidden: document.querySelector('#inspector')?.hidden === true
}))
ensure(retry.text?.includes('归属未确认') && !/运行回报|gpt-6.2-sol|doctor/.test(retry.text) &&
  retry.inspectorHidden, `previous attempt leaked: ${JSON.stringify(retry)}`)
await capture('retry-no-evidence-1440-light', 1440, 900, wide)
await page.click('.delivery-queue-row[data-slice-key="slice-lc"] .delivery-queue-main')
await has(focusCard, '运行回报')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
ensure(await page.evaluate(() => !document.querySelector('.focus-task-card')?.dataset.taskId &&
  document.querySelector('.inspector-evidence-card')?.textContent.includes('doctor')), 'original worktree remains accessible separately')
log.journeys.push({ name: 'retry-without-owner', ...retry })

// Archive selection and the empty evidence state must agree without a second snapshot.
await navigate(URL + 'canvas?scenario=layered&theme=light')
const layeredScale = await viewport(1440, 900)
await has(focusCard, '预发镜像')
const evidenceStates = []
async function checkPair(step, key, title, expectOpen = Boolean(key)) {
  const pair = await page.evaluate(() => ({
    left: document.querySelector('.focus-task-card')?.dataset.sliceKey ?? '',
    title: document.querySelector('.focus-title')?.textContent,
    inspHidden: document.querySelector('#inspector')?.hidden === true,
    selected: document.querySelector('.inspector-slice-select')?.value ?? '',
    right: document.querySelector('.inspector-slice-title')?.textContent ?? '',
    noTree: document.querySelector('.focus-task-card')?.innerText.includes('暂无可归属') ?? false,
    hasDetails: !document.querySelector('#inspector')?.hidden &&
      Boolean(document.querySelector('#inspector .inspector-dl, #inspector .inspector-actions, #inspector .unlock-offer'))
  }))
  evidenceStates.push({ step, ...pair })
  ensure(pair.title && pair.left === key && pair.inspHidden === !expectOpen &&
    (expectOpen ? pair.selected === key && pair.right === title && pair.hasDetails
      : (!key ? pair.title.includes('预发镜像') && pair.noTree : true) && !pair.hasDetails), `${step}: ${JSON.stringify(pair)}`)
}
await checkPair('initial', '', '', false)
await page.click('[data-action="toggle-archived-progress"]')
await page.click('.delivery-queue-row[data-slice-key="slice-arch"] [data-action="select-progress-slice"]')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await checkPair('archive', 'slice-arch', 'issue-34-old', true)
await page.click('[data-action="toggle-archived-progress"]')
await checkPair('collapse', '', '', false)
await capture('archive-collapsed-1440-light', 1440, 900, layeredScale)
await page.evaluate(() => window.pushStatusOnlySnapshot())
await checkPair('refresh', '', '', false)
await page.evaluate(() => { const inner = document.querySelector('.canvas-inner'); if (inner) inner.scrollTop = 0 })
await page.click('[data-progress-filter="active"]')
await page.click('.progress-row-active[data-slice-key="slice-review"] [data-action="select-progress-slice"]')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await checkPair('review', 'slice-review', 'issue-35-rev', true)
const reviewRows = await page.evaluate(() => [...document.querySelectorAll('.assignment-row')].map((row) => row.innerText))
ensure(reviewRows.length === 2 && /执行\s+归属未确认/.test(reviewRows[0]) && /终审[\s\S]*gpt-6.3-astra/.test(reviewRows[1]),
  `reviewer shown as executor: ${JSON.stringify(reviewRows)}`)
await page.evaluate(() => { const inner = document.querySelector('.canvas-inner'); if (inner) inner.scrollTop = 0 })
await page.click('[data-progress-filter="pending"]')
await checkPair('filter', '', '', false)
await page.click('#routes')
await has(routesPanel, '按当前规则预计')
await page.keyboard.press('Escape')
await checkPair('route return', '', '', false)
await page.click('#overview-worktrees-fold > summary')
await page.click('.worktree-card[data-slice-key="slice-review"] [data-action="worktree-inspect-evidence"]')
await has('.inspector-evidence-card', 'issue-35-rev')
await page.evaluate(() => { const inner = document.querySelector('.canvas-inner'); if (inner) inner.scrollTop = 0 })
await page.click('#tab-board')
await page.click('#tab-progress')
await checkPair('tab return', 'slice-review', 'issue-35-rev', false)
log.journeys.push({ name: 'evidence-targets', evidenceStates, reviewRows })

// The retired run uses the recorded results even when a task has no worktree.
await navigate(URL + 'canvas?scenario=single-ended&theme=light')
await has(focusCard, '简化交接记录')
await page.evaluate(async () => {
  const snap = await window.orca.plugin.request('swarm.get')
  const [sample] = snap.tasks
  const tree = snap.slices.find((slice) => !slice.main)
  const unbound = { ...sample.detail, sliceKey: null, attemptMember: null, report: null }
  const tasks = [
    { ...sample, id: 't-report-a', title: '历史交卷甲', members: [], detail: unbound },
    { ...sample, id: 't-report-b', title: '历史交卷乙', members: [], detail: unbound }
  ]
  const slices = snap.slices.filter((slice) => slice.main)
  const base = { ...snap, tasks, slices, board: [], timeline: [], roster: [], threads: [] }
  window.replaySnapshot(base)
  window.showMixedHistory = () => window.replaySnapshot({
    ...base,
    tasks: [...tasks.slice(0, 2),
      { ...sample, id: 't-ended-fail', title: '历史未完成', state: 'failed', members: [], detail: unbound },
      { ...sample, id: 't-ended-unknown', title: '历史无证据', state: 'running', members: [], completedAt: null, detail: unbound }],
    slices: [...slices, tree, { ...tree, key: 'slice-verified', label: 'verified-tree', ci: null, pr: null }]
  })
  window.toggleRunRetired = (retired) => window.replaySnapshot({
    ...base,
    runs: base.runs.map((run) => ({ ...run, retired })),
    roster: [{ ...snap.roster[0], retired: true }],
    tasks: [
      { ...tasks[0], state: retired ? 'completed' : 'running', completedAt: retired ? sample.completedAt : null },
      tasks[1],
      { ...sample, id: 't-archive', title: '已归档的旧尝试', state: 'failed',
        detail: { ...unbound, attemptMember: snap.roster[0].key, gateQuestion: '旧问题' } }
    ]
  })
})
const historyState = () => page.evaluate(() => ({
  pills: [...document.querySelectorAll('.progress-filter-pill')].map((p) => p.innerText.replace(/\s/g, '')),
  pressed: document.querySelector('.progress-filter-pill[aria-pressed="true"]')?.dataset.progressFilter,
  rows: [...document.querySelectorAll('.delivery-queue-row')].map((row) => row.innerText),
  task: document.querySelector('.focus-task-card')?.dataset.taskId,
  slice: document.querySelector('.focus-task-card')?.dataset.sliceKey,
  cardText: document.querySelector('.focus-task-card')?.innerText ?? '',
  inspectorHidden: document.querySelector('#inspector')?.hidden === true,
  evidence: document.querySelector('#inspector')?.innerText ?? ''
}))
await page.click('[data-progress-filter="reported"]')
const reports = await historyState()
ensure(reports.pills.includes('执行者已回报2') && reports.rows.length === 2 &&
  reports.rows.every((row) => row.includes('执行者已回报')), JSON.stringify(reports))
await page.click('.delivery-queue-row[data-task-id="t-report-b"] button[data-action="select-progress-slice"]')
await page.evaluate(() => window.pushStatusOnlySnapshot())
await has(focusCard, '历史交卷乙')
ensure((await historyState()).cardText.includes('暂无可归属') && (await historyState()).inspectorHidden,
  'unbound history must show no-worktree note and keep inspector closed')

await page.evaluate(() => window.showMixedHistory())
await page.click('[data-progress-filter="all"]')
const mixed = await historyState()
ensure(mixed.task === 't-report-b' && mixed.rows.length === 6 &&
  ['执行者已回报2', '验审通过1', '已合并1', '已归档·未完成1', '无交付证据1'].every((label) => mixed.pills.includes(label)),
  JSON.stringify(mixed))
for (const [filter, key, label] of [
  ['verified', 'slice-verified', '验审通过'], ['merged', 'slice-end', 'PR #47 已合并入目标分支'],
  ['unfinished', undefined, '已归档·未完成'], ['unconfirmed', undefined, '无交付证据']
]) {
  await page.evaluate(() => { const inner = document.querySelector('.canvas-inner'); if (inner) inner.scrollTop = 0 })
  await page.click(`[data-progress-filter="${filter}"]`)
  await has(focusCard, label)
  if (key) {
    await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
  }
  const view = await historyState()
  ensure(view.pressed === filter && view.slice === key &&
    (key ? view.evidence.includes(key === 'slice-end' ? 'time-display' : 'verified-tree')
      : view.cardText.includes('暂无可归属') && view.inspectorHidden), JSON.stringify(view))
}
await page.evaluate(() => { const inner = document.querySelector('.canvas-inner'); if (inner) inner.scrollTop = 0 })
await page.evaluate(() => window.toggleRunRetired(false))
await page.click('[data-progress-filter="active"]')
await has(focusCard, '历史交卷甲')
await page.evaluate(() => window.pushStatusOnlySnapshot())
const active = await historyState()
ensure(active.pressed === 'active' && active.task === 't-report-a' &&
  active.pills.includes('待处理0') && active.pills.includes('进行中1') &&
  active.pills.includes('已通过/执行者已回报1'), JSON.stringify(active))
await page.evaluate(() => window.toggleRunRetired(true))
const retired = await historyState()
ensure(retired.pressed === 'all' && retired.task === 't-report-a' &&
  retired.pills.includes('执行者已回报2') && retired.pills.includes('已归档·未完成1') &&
  retired.cardText.includes('暂无可归属') && retired.inspectorHidden, JSON.stringify(retired))
log.journeys.push({ name: 'run-outcomes', reports, mixed, active, retired })

// Ended and pending decisions use the same guidance on both sides.
await navigate(URL + 'canvas?scenario=single-ended&theme=light')
await has(focusCard, 'PR #47 已合并入目标分支')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
const merged = await page.evaluate(() => document.querySelector('#inspector')?.innerText)
ensure(merged.includes('已合并') && !/待合并|Gate 2|已关闭或合并/.test(merged), `merged guidance: ${merged}`)
await capture('merged-1440-light', 1440, 900, wide)

for (const [prefix, width, height] of [['', 340, 1380], ['canvas', 1440, 900]]) {
  await navigate(URL + prefix + '?scenario=post-merge-base-behind&theme=light')
  const completedScale = await viewport(width, height)
  await has(focusCard, 'PR #47 已合并入目标分支')
  await has('#live-pill', '空闲')
  if (prefix === 'canvas') {
    await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
  }
  const progress = await page.evaluate(() => document.querySelector('.focus-task-card').innerText +
    (document.querySelector('.inspector-evidence-card')?.innerText ?? ''))
  await page.evaluate(() => { const inner = document.querySelector('.canvas-inner'); if (inner) inner.scrollTop = 0 })
  await page.click('#tab-board', { label: '核对合并后的派工与提醒' })
  await has('#situation-strip', '1 项派工均已完成')
  if (prefix === 'canvas') {
    await has('.inspector-task-row', '已合并')
    await has('.inspector-count', '1 / 1 完成')
    await has('.inspector-focus', '历史审查记录')
  }
  const focus = await page.evaluate(() => document.querySelector('.inspector-focus')?.innerText ?? '')
  ensure(progress.includes('待同步目标分支') && !/需(?:更新后|同步后)?重新|待重验|旧 HEAD/.test(progress + focus),
    `post-merge stale guidance ${width}: ${progress} ${focus}`)
  await capture(`post-merge-base-behind-${width}`, width, height, completedScale)

  await navigate(URL + prefix + '?scenario=historical-pr-merge&theme=light')
  const scale = await viewport(width, height)
  await has(focusCard, '自动重试已暂停')
  const ci = '.focus-task-card .tree-rail[data-stage-phase="ci"]'
  await has(ci, '合并范围待确认')
  await page.click(ci + ' .tree-rail-bar')
  if (prefix === 'canvas') {
    await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
  }
  const state = await page.evaluate(() => {
    const card = document.querySelector('.focus-task-card')
    return {
      lane: card?.dataset.progressTier,
      card: card?.innerText ?? '',
      inspector: document.querySelector('#inspector')?.innerText ?? ''
    }
  })
  ensure(state.lane === 'pending' && /3\s*\/\s*3/.test(state.card) &&
    state.card.includes('核对是否包含本版') &&
    !/已完成|已验审|可合并|Gate 2/.test(state.card) &&
    (!prefix || (state.inspector.includes('核对是否包含本版') && state.inspector.includes('自动重试已暂停'))),
    `historical PR merge ${width}: ${JSON.stringify(state)}`)
  await capture(`historical-pr-merge-${width}`, width, height, scale)
  log.journeys.push({ name: `historical-pr-merge-${width}`, ...state })
  if (prefix === 'canvas') {
    await page.evaluate(() => window.showHistoricalMerge(false))
    await page.waitForFunction(() =>
      !document.querySelector('#inspector').innerText.includes('核对是否包含本版'), undefined, { timeout: 4000 })
    await page.evaluate(() => window.showHistoricalMerge(true))
    await has('#inspector', '核对是否包含本版')
    await has('#inspector', '自动重试已暂停')
  }
}

await navigate(URL + 'canvas?scenario=task-details&theme=dark')
await has(focusCard, '是否保留旧版回调字段？')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
const decision = await page.evaluate(() => document.querySelector('#inspector')?.innerText)
ensure(decision.includes('待决定') && decision.includes('原会话') && !decision.includes('继续当前阶段推进'), `decision guidance: ${decision}`)
log.journeys.push({ name: 'guidance', merged, decision })

// Modal keyboard traversal in both directions, including after refresh and breakpoint changes.
await navigate(URL + '?scenario=task-details&theme=dark')
const drawerScale = await viewport(340, 900)
await has(focusCard, '是否保留旧版回调字段？')
await page.click('#routes')
await has(routesPanel, '按当前规则预计')
const focusTrail = []
async function drawerFocus(step) {
  const focus = await page.evaluate(() => {
    const el = document.activeElement
    const inspector = document.querySelector('#inspector')
    return { inside: inspector.contains(el), modal: inspector.getAttribute('aria-modal'),
      name: el.dataset.action || el.dataset.tier || el.closest('details')?.dataset.routesSection || el.className }
  })
  focusTrail.push({ step, ...focus })
  ensure(focus.inside && focus.modal === 'true', `${step}: focus escaped to ${JSON.stringify(focus)}`)
  return focus.name
}
ensure(await drawerFocus('opened') === 'routes-back', 'initial drawer focus')
for (const key of ['Shift+Tab', 'Tab']) {
  const visited = new Set()
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press(key)
    const current = await drawerFocus(key)
    if (i === 0 && key === 'Shift+Tab') {
      await capture('routes-backward-340-dark', 340, 900, drawerScale)
      await page.evaluate(() => window.pushStatusOnlySnapshot())
      ensure(await drawerFocus('refresh') === current, 'refresh must keep the last control focused')
    }
    visited.add(current)
    if (current === 'routes-back') break
  }
  ensure(['routes-back', 'routes-kind-select', 'L2', 'coordinator'].every((name) => visited.has(name)),
    `incomplete ${key} cycle: ${JSON.stringify([...visited])}`)
}
await page.evaluate(() => { document.querySelector('#tab-board').focus(); document.querySelector('#refresh').focus() })
await drawerFocus('background focus refused')
await page.focus('.routes-tier-btn[data-tier="L2"]')
await page.keyboard.press('Enter')
await page.selectOption(kindSelect, 'mixed')
await page.focus(kindSelect)
const revisionCalls = await page.evaluate(() => { const before = window.routesCalls; window.pushStatusOnlySnapshot(); return before })
await page.waitForFunction((before) => window.routesCalls > before, revisionCalls)
ensure(await drawerFocus('select after refresh') === 'routes-kind-select' && await page.evaluate(() =>
  document.activeElement.value === 'mixed' && document.querySelector('.routes-tier-btn[aria-pressed="true"]')?.dataset.tier === 'L2'
), 'valid kind and tier must survive background refresh')
await page.keyboard.press('Tab')
ensure(await drawerFocus('keyboard continues') === 'L1', 'Tab must continue from the retained select')
await viewport(1440, 900)
await page.waitForFunction(() => !document.querySelector('#inspector').hasAttribute('aria-modal'))
await page.click('.delivery-queue-row[data-slice-key="slice"] .delivery-queue-main')
await has(focusCard, '核对模型来源')
await viewport(340, 900)
await page.waitForFunction(() => document.querySelector('#inspector').getAttribute('aria-modal') === 'true')
await drawerFocus('narrow again')
await page.keyboard.press('Escape')
for (const close of ['.routes-topbar .drawer-close-btn', '[data-action="routes-back"]']) {
  ensure(await page.evaluate(() => document.activeElement.id === 'routes'), `trigger before ${close}`)
  await page.keyboard.press('Enter')
  await has(routesPanel, '按当前规则预计')
  await page.click(close)
}
ensure(await page.evaluate(() => document.activeElement.id === 'routes' && document.querySelector('.focus-task-card')?.dataset.sliceKey === 'slice'),
  'close and back restore trigger and preserve the wide selection')
log.journeys.push({ name: 'drawer-focus', focusTrail })

const inspectEvidence = `${focusCard} [data-action="progress-inspect-evidence"]`
const inspectorBack = '#inspector [data-action="inspector-back"]'
const dispatchList = '#inspector .inspector-tasks'

for (const width of [1440, 340]) {
  await navigate(URL + 'canvas?theme=light')
  await viewport(width, 800)
  await page.click(inspectEvidence)
  await page.click(inspectorBack)
  await has(dispatchList, '本次派工')
  if (width === 340) {
    ensure(await page.evaluate(() =>
      document.activeElement.matches('#inspector .drawer-close-btn, #inspector .inspector-task-row') &&
      document.querySelector('#content').inert
    ), 'return-list: narrow dispatch list must retain focus inside the drawer')
    await page.keyboard.press('Escape')
    ensure(await page.evaluate(() =>
      document.activeElement.matches('.focus-task-card [data-action="progress-inspect-evidence"]')
    ), 'return-list: closing the list returns to the evidence trigger')
  } else {
    await page.click('#routes')
    await has('[data-action="routes-back"]', '返回派工列表')
    await page.keyboard.press('Escape')
    await has(dispatchList, '本次派工')
    ensure(await page.evaluate(() => !document.querySelector('.inspector-evidence-card')),
      'return-list: routes must return to the dispatch list')
  }
}
log.journeys.push({ name: 'return-list', widths: [1440, 340] })

async function assertInlineBoardList(label) {
  await has(dispatchList, '本次派工')
  const state = await page.evaluate(() => {
    const inspector = document.querySelector('#inspector')
    return {
      visible: !inspector.hidden,
      modal: inspector.hasAttribute('aria-modal'),
      inert: document.querySelector('#content').inert,
      barVisible: getComputedStyle(inspector.querySelector('.inspector-drawer-bar')).display !== 'none',
      closeVisible: getComputedStyle(inspector.querySelector('.inspector-drawer-bar .drawer-close-btn')).display !== 'none'
    }
  })
  ensure(state.visible && !state.modal && !state.inert && !state.barVisible && !state.closeVisible,
    `${label}: incorrect resting board list ${JSON.stringify(state)}`)
}

await navigate(URL + 'canvas?theme=light')
await viewport(1440, 900)
await page.click('#tab-board')
await page.click('#inspector [data-action="inspector-open-evidence"]')
await page.click(inspectorBack)
await assertInlineBoardList('board-back-open')
await page.focus('#source-pill')
await page.waitForSelector('#lg-popover:not([hidden])')
await page.keyboard.press('Escape')
await page.click('#routes')
await has('[data-action="routes-back"]', '返回派工列表')
await page.keyboard.press('Escape')
await assertInlineBoardList('board routes return')
await viewport(340, 800)
await page.waitForSelector('#inspector', { state: 'hidden' })
ensure(await page.evaluate(() => !document.querySelector('#content').inert &&
  !document.querySelector('#inspector').hasAttribute('aria-modal')), 'board-back-open: shrinking must leave the drawer closed')
log.journeys.push({ name: 'board-back-open', widths: [1440, 340] })

await navigate(URL + 'canvas?theme=light')
await viewport(1440, 900)
await page.click(inspectEvidence)
await page.click(inspectorBack)
await page.waitForSelector('#inspector .inspector-drawer-bar .drawer-close-btn')
await page.click('#inspector .inspector-task-row >> nth=0')
await page.waitForSelector('#tab-board[aria-selected="true"]')
await assertInlineBoardList('default-bar-stale after tab switch')

await navigate(URL + 'canvas?theme=light')
await viewport(340, 800)
await page.click('#tab-board')
await page.click('#situation-strip [data-action="strip-inspect-evidence"]')
await page.click(inspectorBack)
await page.waitForSelector('#inspector[aria-modal="true"] .inspector-drawer-bar .drawer-close-btn')
await viewport(1440, 900)
await page.waitForFunction(() => !document.querySelector('#inspector').hasAttribute('aria-modal'))
await assertInlineBoardList('default-bar-stale after widening')
ensure(await page.evaluate(() => document.activeElement.matches('#inspector .inspector-task-row')),
  'default-bar-stale: widening moves focus from the drawer close button to the dispatch list')
await viewport(340, 800)
await page.waitForSelector('#inspector', { state: 'hidden' })
log.journeys.push({ name: 'default-bar-stale', widths: [1440, 340, 1440, 340] })

for (const [path, surface] of [['', 'sidebar'], ['canvas', 'canvas']]) {
  await navigate(URL + path + '?theme=light')
  await viewport(340, 800)
  await page.click('#tab-board')
  const trigger = '#situation-strip [data-action="strip-inspect-evidence"]'
  await page.click(trigger)
  await page.click(inspectorBack)
  const picker = '#inspector .inspector-slice-select'
  await page.focus(picker)
  await page.selectOption(picker, 'slice-a')
  for (const step of ['selection', 'snapshot']) {
    if (step === 'snapshot') await page.evaluate(() => window.pushStatusOnlySnapshot())
    const state = await page.evaluate((selector) => {
      const inspector = document.querySelector('#inspector')
      const select = document.querySelector(selector)
      return {
        modal: !inspector.hidden && inspector.getAttribute('aria-modal') === 'true',
        backgroundInert: document.querySelector('#content').inert,
        selection: select?.value,
        focused: Boolean(select && document.activeElement === select)
      }
    }, picker)
    ensure(state.modal && state.backgroundInert && state.selection === 'slice-a' && state.focused,
      `board-default-select-snapshot ${surface} after ${step}: ${JSON.stringify(state)}`)
  }
  await page.keyboard.press('Escape')
  await page.waitForSelector('#inspector', { state: 'hidden' })
  ensure(await page.evaluate((selector) => document.activeElement.matches(selector), trigger),
    `board-default-select-snapshot ${surface}: Escape must return focus to the trigger`)
}
log.journeys.push({ name: 'board-default-select-snapshot', width: 340, surfaces: ['sidebar', 'canvas'] })

await navigate(URL + 'canvas?theme=light')
await viewport(1440, 900)
await page.click(inspectEvidence)
await page.click('#routes')
await page.waitForSelector(routesPanel)
await viewport(340, 800)
await page.waitForFunction(() => document.querySelector('#inspector').getAttribute('aria-modal') === 'true')
await page.keyboard.press('Escape')
await page.waitForSelector('.inspector-evidence-card')
ensure(await page.evaluate(() => {
  const inspector = document.querySelector('#inspector')
  return !inspector.hidden && inspector.getAttribute('aria-modal') === 'true' &&
    document.querySelector('#content').inert && inspector.contains(document.activeElement)
}), 'responsive-return: evidence reopened at 340px must be a focused modal drawer')
await page.keyboard.press('Escape')
await page.waitForSelector('#inspector', { state: 'hidden' })
await page.focus('#source-pill')
await page.waitForSelector('#lg-popover:not([hidden])')
await viewport(1440, 900)
ensure(await page.evaluate(() => document.querySelector('#inspector').hidden && !document.querySelector('#content').inert),
  'responsive-return: closed evidence must stay closed after widening')
log.journeys.push({ name: 'responsive-return', widths: [1440, 340, 1440] })

await navigate(URL + 'canvas?scenario=single-lifecycle&theme=light')
await viewport(340, 800)
await page.click('.ownership-capsule[data-role="reviewer"]')
await page.click('#lg-popover [data-action="popover-open-routes"]')
await page.waitForSelector(routesPanel)
const ownershipUpdatedInPlace = await page.evaluate(() => {
  const reviewer = document.querySelector('.ownership-capsule[data-role="reviewer"]')
  const beforeText = reviewer?.textContent ?? ''
  window.advanceDelivery('review-1')
  const afterReviewer = document.querySelector('.ownership-capsule[data-role="reviewer"]')
  return {
    sameNode: reviewer === afterReviewer,
    changed: (afterReviewer?.textContent ?? '') !== beforeText
  }
})
ensure(ownershipUpdatedInPlace.sameNode && ownershipUpdatedInPlace.changed,
  'return-role: live update must preserve the ownership control in place while updating its provenance')
await page.keyboard.press('Escape')
ensure(await page.evaluate(() => document.activeElement.matches('.ownership-capsule[data-role="reviewer"]')),
  'return-role: routes return must disambiguate the reviewer from the implementer after live update')
log.journeys.push({ name: 'return-role', width: 340 })

await navigate(URL + 'canvas?theme=light')
await viewport(340, 800)
await page.click(inspectEvidence)
await page.selectOption('.inspector-slice-select', 'slice-a')
await page.waitForFunction(() =>
  document.querySelector('.focus-task-card').dataset.sliceKey === 'slice-a' &&
  document.querySelector('.inspector-slice-select').value === 'slice-a'
)
await page.keyboard.press('Escape')
ensure(await page.evaluate(() =>
  document.querySelector('#inspector').hidden &&
  document.activeElement.matches('.focus-task-card[data-slice-key="slice-a"] [data-action="progress-inspect-evidence"]')
), 'return-switch: closing evidence after changing worktree must focus the new card’s evidence control')
log.journeys.push({ name: 'return-switch', width: 340 })

await navigate(URL + 'canvas?theme=light')
await viewport(900, 1800)
const reviewSegment = '.lg-stage-seg[data-stage-key="review"]'
await page.click(reviewSegment)
const reportAction = '#lg-popover [data-action="popover-open-report"]'
await page.waitForSelector(reportAction)
await page.keyboard.press('Tab')
ensure(await page.evaluate((selector) => document.activeElement.matches(selector), reportAction),
  'dismiss-keyboard: Tab must reach the report action')
await page.keyboard.press('Escape')
ensure(await page.evaluate((selector) =>
  document.activeElement.matches(selector) && document.querySelector('#lg-popover').hidden, reviewSegment),
  'dismiss-keyboard: Escape must restore the review segment without reopening its popover')
await page.keyboard.press('Enter')
await page.waitForSelector('#lg-popover:not([hidden])')
await page.keyboard.press('Escape')
log.journeys.push({ name: 'dismiss-keyboard', width: 900, height: 1800 })

// 6. Unlock dialog coexistence: opening unlock dialog disables #routes and Esc closes unlock dialog first
await navigate(URL + '?scenario=early-circuit&theme=dark')
await viewport(340, 860)
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-actions .unlock-offer')
await page.click('.inspector-evidence-actions .unlock-offer')
await page.waitForSelector('#unlock-dialog[open]')
ensure(await page.evaluate(() => document.querySelector('#routes')?.disabled === true),
  '#routes must be disabled while confirmation unlock dialog is open')
await page.keyboard.press('Tab')
ensure(await page.evaluate(() => document.querySelector('#unlock-dialog').contains(document.activeElement)),
  'drawer must defer keyboard navigation to confirmation')
await page.press('#unlock-reason', 'Escape')
await page.waitForFunction(() => !document.querySelector('#unlock-dialog')?.open)
ensure(await page.evaluate(() => document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') === true),
  'Escape on unlock dialog must close only the dialog and respect the underlying drawer')
await page.keyboard.press('Escape')
ensure(await page.evaluate(() => !document.querySelector('.canvas-inner [inert]') &&
  !document.querySelector('#inspector').hasAttribute('aria-modal') && window.proof.submitted === 0 &&
  document.activeElement.dataset.action === 'progress-inspect-evidence'), 'second Escape restores evidence trigger without submitting')

// 7. Parallel branches, narrow collapsible queue, 3-column wide layout, and dirty-worktree re-dispatch counterexample
const sParShort = await viewport(340, 900)
await navigate(URL + '?scenario=parallel-branches&theme=light')
await has(focusCard, '确认 Gate 2 放行范围')
const compactGeometry = () => page.evaluate(() => {
  const box = (selector) => {
    const { top, bottom } = document.querySelector(selector).getBoundingClientRect()
    return [Math.round(top), Math.round(bottom)]
  }
  return {
    width: innerWidth, height: innerHeight, selected: document.querySelector('.focus-task-card')?.dataset.taskId,
    detail: box('.focus-task-card'), action: box('.focus-callout'), urgent: box('[data-action="queue-jump-urgent"]'),
    collapsed: document.querySelector('.delivery-queue-body')?.hidden
  }
})
const assertCompact = (geometry, width, height) => ensure(geometry.width === width && geometry.height === height &&
  geometry.collapsed && geometry.detail[0] >= 0 && [geometry.action, geometry.urgent]
    .every(([top, bottom]) => top >= 0 && bottom <= height), JSON.stringify(geometry))
const shortInitial = await compactGeometry()
assertCompact(shortInitial, 340, 900)
for (let i = 0; i < 9; i++) {
  if (await page.evaluate(() => document.querySelector('.focus-task-card')?.dataset.taskId === 't-par-a')) break
  await page.click('[data-action="queue-next"]')
}
await has('.focus-callout', '正在运行 drive')
const shortSelected = await compactGeometry()
ensure(shortSelected.selected === 't-par-a', JSON.stringify(shortSelected))
assertCompact(shortSelected, 340, 900)
const shortRefresh = await page.evaluate(() => {
  const scrollHost = document.querySelector('.canvas-inner')
  scrollHost.scrollTop = 24
  const before = scrollHost.scrollTop
  window.pushStatusOnlySnapshot()
  return { before, after: scrollHost.scrollTop, focus: document.activeElement?.dataset.action,
    task: document.querySelector('.focus-task-card')?.dataset.taskId }
})
ensure(shortRefresh.before > 0 && shortRefresh.before === shortRefresh.after && shortRefresh.focus === 'queue-next' &&
  shortRefresh.task === 't-par-a', `short sidebar refresh: ${JSON.stringify(shortRefresh)}`)
await page.evaluate(() => { document.querySelector('.canvas-inner').scrollTop = 0 })
await assertNoOverflow('parallel-collapsed-340x900-light')
await capture('parallel-compact-340x900-light', 340, 900, sParShort)

const sParNarrow = await viewport(340, 1380)
await navigate(URL + '?scenario=parallel-branches&theme=light')
await has(focusCard, '确认 Gate 2 放行范围')
const tallInitial = await compactGeometry()
assertCompact(tallInitial, 340, 1380)
await page.click('[data-action="toggle-queue-collapse"]')
await page.evaluate(() => window.pushStatusOnlySnapshot())
ensure(await page.evaluate(() => document.querySelector('.delivery-queue-body')?.hidden === false &&
  document.activeElement?.dataset.action === 'toggle-queue-collapse'), 'manual expand must survive refresh')
const forkAudit = await page.evaluate(() => {
  const forks = [...document.querySelectorAll('.queue-fork-group')]
  const forkTaskIds = forks.flatMap((g) => [...g.querySelectorAll('.delivery-queue-row')].map((r) => r.dataset.taskId))
  const seqMeta = document.querySelector('.delivery-queue-row[data-task-id="t-seq"]')?.textContent ?? ''
  const succRow = document.querySelector('.delivery-queue-row[data-task-id="t-succ-2"]')
  const succRel = succRow?.dataset.relationKind ?? ''
  const succText = succRow?.textContent ?? ''
  const unc1Rel = document.querySelector('.delivery-queue-row[data-task-id="t-unc-1"]')?.dataset.relationKind ?? ''
  const unc2Rel = document.querySelector('.delivery-queue-row[data-task-id="t-unc-2"]')?.dataset.relationKind ?? ''
  const partialRel = document.querySelector('.delivery-queue-row[data-task-id="t-partial"]')?.dataset.relationKind ?? ''
  return { forkCount: forks.length, forkTaskIds, seqMeta, succRel, succText, unc1Rel, unc2Rel, partialRel }
})
ensure(
  forkAudit.forkCount === 1 &&
    JSON.stringify(forkAudit.forkTaskIds.sort()) === JSON.stringify(['t-par-a', 't-par-b']) &&
    forkAudit.seqMeta.includes('依赖 纵向执行树样式与交互') &&
    forkAudit.succRel === 'succession' && forkAudit.succText.includes('第 2 次尝试') &&
    forkAudit.unc1Rel === '' && forkAudit.unc2Rel === '' &&
    forkAudit.partialRel === 'sequential',
  `parallel-branches relation grouping failed: ${JSON.stringify(forkAudit)}`
)
// Collapse queue in narrow 340px sidebar, switch via quick pager, verify urgent reminder and refresh survival
await page.click('[data-action="toggle-queue-collapse"]')
const collapsedAudit = await page.evaluate(() => ({
  collapsed: document.querySelector('.delivery-queue')?.classList.contains('is-collapsed') === true,
  bodyHidden: document.querySelector('.delivery-queue-body')?.hidden === true,
  urgentText: document.querySelector('[data-action="queue-jump-urgent"]')?.textContent?.trim() ?? '',
  hasPager: Boolean(document.querySelector('[data-action="queue-next"]'))
}))
ensure(collapsedAudit.collapsed && collapsedAudit.bodyHidden && collapsedAudit.urgentText === '等你决定 1' && collapsedAudit.hasPager,
  `narrow collapsed queue failed: ${JSON.stringify(collapsedAudit)}`)
await page.click('[data-action="queue-next"]')
await page.evaluate(() => window.pushStatusOnlySnapshot())
const afterCollapsedNext = await page.evaluate(() => ({
  stillCollapsed: document.querySelector('.delivery-queue-body')?.hidden === true,
  activeTaskId: document.querySelector('.focus-task-card')?.dataset.taskId ?? ''
}))
ensure(afterCollapsedNext.stillCollapsed && afterCollapsedNext.activeTaskId !== 't-gate',
  `collapsed queue pager / refresh survival failed: ${JSON.stringify(afterCollapsedNext)}`)
await page.click('[data-action="queue-jump-urgent"]')
await has(focusCard, '确认 Gate 2 放行范围')
// Cross-filter urgent jump from active filter while collapsed must switch filter cleanly and select Gate 2
await page.click('.progress-filter-pill[data-progress-filter="active"]')
await page.waitForFunction(() => document.querySelector('.focus-task-card')?.dataset.taskId !== 't-gate')
await page.click('[data-action="queue-jump-urgent"]')
await has(focusCard, '确认 Gate 2 放行范围')
ensure(await page.evaluate(() =>
  document.querySelector('.progress-filter-pill[data-progress-filter="all"]')?.getAttribute('aria-pressed') === 'true' &&
  document.querySelector('.focus-task-card')?.dataset.taskId === 't-gate'
), 'cross-filter urgent jump from collapsed active queue must select Gate 2')
await assertNoOverflow('parallel-collapsed-340-light')
await capture('after-parallel-collapsed-340-light', 340, 1380, sParNarrow)
await page.click('[data-action="toggle-queue-collapse"]')

// Full-width 1440px 2+1 canvas (default 2-col Queue | Selected Progress, on-demand 3rd column Evidence) + branch switch + unbound partial task
const sParWide = await viewport(1440, 900)
await navigate(URL + 'canvas?scenario=parallel-branches&theme=light')
await has(focusCard, '确认 Gate 2 放行范围')
const twoColDefault = await page.evaluate(() => {
  const q = document.querySelector('.progress-queue-column')?.getBoundingClientRect()
  const d = document.querySelector('.progress-detail-column')?.getBoundingClientRect()
  const i = document.querySelector('#inspector')
  return {
    qWidth: Math.round(q?.width ?? 0), dWidth: Math.round(d?.width ?? 0),
    qRight: Math.round(q?.right ?? 0), dLeft: Math.round(d?.left ?? 0),
    inspectorHidden: i?.hidden === true
  }
})
ensure(twoColDefault.inspectorHidden && twoColDefault.qWidth >= 260 && twoColDefault.dWidth >= 460 &&
  twoColDefault.qRight <= twoColDefault.dLeft,
  `1440px default 2-column layout failed: ${JSON.stringify(twoColDefault)}`)
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
const threeCol = await page.evaluate(() => {
  const q = document.querySelector('.progress-queue-column')?.getBoundingClientRect()
  const d = document.querySelector('.progress-detail-column')?.getBoundingClientRect()
  const i = document.querySelector('#inspector')?.getBoundingClientRect()
  return {
    qRight: Math.round(q?.right ?? 0), dLeft: Math.round(d?.left ?? 0),
    dRight: Math.round(d?.right ?? 0), iLeft: Math.round(i?.left ?? 0),
    qWidth: Math.round(q?.width ?? 0), dWidth: Math.round(d?.width ?? 0), iWidth: Math.round(i?.width ?? 0)
  }
})
ensure(threeCol.qWidth >= 260 && threeCol.dWidth >= 340 && Math.abs(threeCol.iWidth - 360) <= 2 &&
  threeCol.qRight <= threeCol.dLeft && threeCol.dRight <= threeCol.iLeft,
  `1440px on-demand 3-column layout failed: ${JSON.stringify(threeCol)}`)
await page.evaluate(() => {
  document.querySelector('.delivery-queue-row[data-task-id="t-par-b"] [data-action="select-progress-slice"]')?.scrollIntoView({ block: 'center' })
})
await page.click('.delivery-queue-row[data-task-id="t-par-b"] [data-action="select-progress-slice"]')
await has(focusCard, '局部过渡动画与减弱动效')
ensure(await page.evaluate(() =>
  document.querySelector('#inspector')?.hidden === true &&
  document.activeElement?.closest('.delivery-queue-row')?.dataset.taskId === 't-par-b'
), 'switching parallel branch must auto-close stale third-column inspector and retain queue focus')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
ensure(await page.evaluate(() =>
  document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent?.trim() === 'issue-42-motion'
), 'opening evidence on switched branch must display issue-42-motion')
await assertNoOverflow('parallel-wide-1440-light')
await capture('after-parallel-wide-1440-light', 1440, 900, sParWide)
await page.click('.delivery-queue-row[data-task-id="t-partial"] [data-action="select-progress-slice"]')
await has(focusCard, '待补齐工作树归属任务')
ensure(await page.evaluate(() =>
  document.querySelector('#inspector')?.hidden === true &&
  document.querySelector('.focus-task-card')?.textContent?.includes('暂无可归属') === true
), 'selecting unbound partial task must auto-close stale worktree evidence')
log.journeys.push({ name: 'parallel-branches', shortInitial, shortSelected, shortRefresh, tallInitial, forkAudit, collapsedAudit, twoColDefault, threeCol })

// Dirty-worktree re-dispatch counterexample (phase B active development with uncommitted changes)
for (const [label, path, w, h] of [
  ['dirty-redispatch-340', '?scenario=dirty-redispatch&theme=light', 340, 1380],
  ['dirty-redispatch-1440', 'canvas?scenario=dirty-redispatch&theme=light', 1440, 900]
]) {
  await navigate(URL + path)
  const sc = await viewport(w, h)
  await has(focusCard, '交付进展改版 · 第二阶段')
  if (w >= 960) {
    await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
    await page.waitForSelector('.inspector-evidence-card')
  }
  const dirtyAudit = await page.evaluate(() => {
    const card = document.querySelector('.focus-task-card')
    const cardText = card?.textContent ?? ''
    const inspText = document.querySelector('#inspector')?.textContent ?? ''
    return {
      pill: document.querySelector('#live-pill')?.textContent?.trim() ?? '',
      attention: card?.dataset.attention ?? '',
      summaryAttention: document.querySelector('.progress-summary-bar')?.dataset.attention ?? '',
      cardText,
      inspText
    }
  })
  ensure(
    dirtyAudit.pill === '进行中' && dirtyAudit.attention === 'normal' && dirtyAudit.summaryAttention === 'normal' &&
      dirtyAudit.cardText.includes('开发中') && dirtyAudit.cardText.includes('有未提交改动') && dirtyAudit.cardText.includes('提交验证后需重新终审') &&
      !/未通过|审查记录异常|检查记录异常|检查报错/.test(dirtyAudit.cardText) &&
      !dirtyAudit.cardText.includes('修复失败项') && !dirtyAudit.cardText.includes('Kickoff Bar') &&
      (w < 960 || (dirtyAudit.inspText.includes('有未提交改动') && !/审查记录异常|检查记录异常|检查报错/.test(dirtyAudit.inspText))),
    `${label} dirty-redispatch audit failed: ${JSON.stringify(dirtyAudit)}`
  )
  await assertNoOverflow(label)
  await capture(label, w, h, sc)
  log.journeys.push({ name: label, pill: dirtyAudit.pill, attention: dirtyAudit.attention })
}

await navigate(URL + 'canvas?scenario=single-lifecycle&theme=light')
const editingScale = await viewport(1440, 900)
await has(focusCard, 'drive 运行中')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
await page.evaluate(() => window.editDuringVerification())
await has('#inspector', '有未提交改动')
const editing = await page.evaluate(() => ({
  card: document.querySelector('.focus-task-card')?.innerText ?? '',
  drive: [...document.querySelectorAll('.tree-twig.is-check')].find((row) => row.innerText.startsWith('drive'))?.innerText ?? '',
  inspector: document.querySelector('#inspector')?.innerText ?? ''
}))
ensure(/doctor\s*上版检查通过/.test(editing.card) && editing.drive.includes('运行中') && !editing.drive.includes('通过') &&
  editing.inspector.includes('drive · RUNNING') && !/drive · RUNNING.*已通过/.test(editing.inspector) &&
  !/验证通过|通过记录|已验审/.test(editing.card), `editing during verification: ${JSON.stringify(editing)}`)
await assertNoOverflow('editing-during-verification')
await capture('editing-during-verification', 1440, 900, editingScale)
log.journeys.push({ name: 'editing-during-verification', ...editing })

// 8. Empty project hides and disables #routes
await navigate(URL + '?scenario=empty')
await page.waitForSelector('#routes', { state: 'hidden' })
ensure(await page.evaluate(() => document.querySelector('#routes')?.disabled === true),
  'empty project excludes routes from keyboard navigation')

await page.cdp('Emulation.clearDeviceMetricsOverride', {})
await writeFile(OUTPUT + '/routes-and-progress-qa.json', JSON.stringify(log, null, 2) + '\n')
console.log('Task detail focus, parallel queue, route drawer/inspector, focus preservation and project switching passed')
