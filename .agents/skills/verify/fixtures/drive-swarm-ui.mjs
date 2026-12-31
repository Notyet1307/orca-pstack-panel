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
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return scale
}

async function capture(name, width, height, scale) {
  await page.evaluate(() => Promise.race([
    Promise.allSettled(document.getAnimations().map((a) => a.finished)),
    new Promise((resolve) => setTimeout(resolve, 350))
  ]))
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
    const inner = document.querySelector('.canvas-inner')
    const innerOverflowX = inner ? inner.scrollWidth > inner.clientWidth + 1 : false
    const tabs = document.querySelector('.swarm-tabs')
    const tabsOverflowX = tabs ? tabs.scrollWidth > tabs.clientWidth + 1 : false
    const ruler = document.querySelector('.lg-stage-ruler')
    const rulerOverflowX = ruler ? ruler.scrollWidth > ruler.clientWidth + 1 : false
    const rulerChain = rulerOverflowX
      ? (() => {
          const chain = []
          let cur = ruler
          while (cur && cur !== document.body && chain.length < 10) {
            const cs = getComputedStyle(cur)
            chain.push(`${cur.className || cur.tagName}:${cur.clientWidth}/${cur.scrollWidth}(${cs.display},${cs.gridTemplateColumns})`)
            cur = cur.parentElement
          }
          return chain.join(' <- ')
        })()
      : ''
    const insp = document.querySelector('#inspector')
    const inspVisible = insp && !insp.hidden && getComputedStyle(insp).display !== 'none'
    const inspOverflowX = inspVisible ? insp.scrollWidth > insp.clientWidth + 1 : false
    return {
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth || innerOverflowX || tabsOverflowX || rulerOverflowX || inspOverflowX,
      tabsOverflowX,
      rulerOverflowX,
      inspOverflowX,
      tabsScrollWidth: tabs ? tabs.scrollWidth : 0,
      tabsClientWidth: tabs ? tabs.clientWidth : 0,
      rulerScrollWidth: ruler ? ruler.scrollWidth : 0,
      rulerClientWidth: ruler ? ruler.clientWidth : 0,
      rulerChain,
      inspScrollWidth: inspVisible ? insp.scrollWidth : 0,
      inspClientWidth: inspVisible ? insp.clientWidth : 0,
      scrollWidth: Math.max(document.documentElement.scrollWidth, inner ? inner.scrollWidth : 0),
      clientWidth: document.documentElement.clientWidth,
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: document.documentElement.clientHeight,
      fontSizes: fontList,
      xssFired: Boolean(window.__xss),
      injectedImg: document.querySelectorAll('main img').length,
      injectedScript: document.querySelectorAll('main script').length,
      nestedButtons: document.querySelectorAll('button button').length,
      multiColoredRows: [
        '.progress-summary-bar',
        '.progress-title-row',
        '.tree-rail-bar',
        '.delivery-queue-head',
        '.progress-row-active',
        '.progress-row-passed',
        '.worktree-title-row',
        '.worktree-meta-row',
        '.member-top',
        '.post-head',
        '.inspector-task-row',
        '.inspector-prior-row'
      ].flatMap((rowSel) =>
        [...document.querySelectorAll(rowSel)].flatMap((row) => {
          const colored = [...row.querySelectorAll(
            '.sb-badge.is-circuit, .sb-badge.is-danger, .sb-badge.is-warn, .sb-badge.is-active, .sb-badge.is-pass, ' +
            '.proof-chip.is-circuit, .proof-chip.is-danger, .proof-chip.is-warn, .proof-chip.is-active, .proof-chip.is-pass, ' +
            '.outcome-pill.is-circuit, .outcome-pill.is-danger, .outcome-pill.is-warn, .outcome-pill.is-active, .outcome-pill.is-pass, ' +
            '.member-state.is-circuit, .member-state.is-danger, .member-state.is-warn, .member-state.is-active, .member-state.is-pass, .member-state.is-working, .member-state.is-blocked'
          )]
          return colored.length > 1
            ? [{ rowSel, count: colored.length, labels: colored.map((el) => el.textContent?.trim() ?? '') }]
            : []
        })
      )
    }
  })
  assert(!metrics.overflowX, `${label}: horizontal overflow ${metrics.scrollWidth} > ${metrics.clientWidth} (tabs ${metrics.tabsScrollWidth}/${metrics.tabsClientWidth}, ruler ${metrics.rulerScrollWidth}/${metrics.rulerClientWidth}, insp ${metrics.inspScrollWidth}/${metrics.inspClientWidth}) ${metrics.rulerChain}`)
  assert(!metrics.xssFired, `${label}: XSS fired`)
  assert(metrics.injectedImg === 0 && metrics.injectedScript === 0, `${label}: raw HTML injected`)
  assert(metrics.nestedButtons === 0, `${label}: illegal nested <button> detected (${metrics.nestedButtons})`)
  assert(metrics.multiColoredRows.length === 0, `${label}: single colored pill per row violated: ${JSON.stringify(metrics.multiColoredRows)}`)
  assert(metrics.fontSizes.length <= 6 && metrics.fontSizes.every((s) => s >= 11),
    `${label}: font size audit failed (${JSON.stringify(metrics.fontSizes)})`)
  report.checks.push({ label, ...metrics })
  return metrics
}

async function resolveColorRgba(colorStr, label) {
  const rgba = await page.evaluate((input) => {
    if (typeof input !== 'string' || !input.trim() || !CSS.supports('color', input)) return null
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const sample = (sentinel) => {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = sentinel
      ctx.fillStyle = input
      ctx.fillRect(0, 0, 1, 1)
      return [...ctx.getImageData(0, 0, 1, 1).data]
    }
    const a = sample('#010203')
    const b = sample('#fefdfc')
    if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2] || a[3] !== b[3]) return null
    return a
  }, colorStr)
  assert(
    Array.isArray(rgba) && rgba.length === 4 && rgba.every((n) => Number.isInteger(n) && n >= 0 && n <= 255),
    `${label}: failed to decode CSS color ${JSON.stringify(colorStr)}`
  )
  assert(rgba[3] === 255, `${label}: expected opaque color, got ${colorStr} (${JSON.stringify(rgba)})`)
  return rgba
}

async function assertNotGreenRgb(colorStr, label) {
  const [r, g, b] = await resolveColorRgba(colorStr, label)
  const isGreen = g > r + 25 && g > b + 20
  assert(!isGreen, `${label}: forbidden green color ${colorStr} -> rgb(${r}, ${g}, ${b})`)
}

function rgbEqual(actual, expected) {
  return actual[0] === expected[0] && actual[1] === expected[1] && actual[2] === expected[2]
}

function contrastRatio(rgb1, rgb2) {
  const lum = ([r, g, b]) => {
    const [sr, sg, sb] = [r, g, b].map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * sr + 0.7152 * sg + 0.0722 * sb
  }
  const l1 = lum(rgb1)
  const l2 = lum(rgb2)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

async function assertSearchPlaceholderContrast(label) {
  const sample = await page.evaluate(() => {
    const field = document.querySelector('.search-field')
    const input = field?.querySelector('.search-input')
    if (!field || !input) return null
    const placeholderStyle = getComputedStyle(input, '::placeholder')
    return {
      fieldBg: getComputedStyle(field).backgroundColor,
      placeholderColor: placeholderStyle.color,
      placeholderOpacity: Number(placeholderStyle.opacity)
    }
  })
  assert(sample, `${label}: expected visible .search-field .search-input`)
  assert(sample.placeholderOpacity === 1, `${label}: expected placeholder opacity 1, got ${sample.placeholderOpacity}`)
  const bgRgb = await resolveColorRgba(sample.fieldBg, `${label} .search-field bg`)
  const fgRgb = await resolveColorRgba(sample.placeholderColor, `${label} .search-input::placeholder color`)
  const ratio = contrastRatio(fgRgb, bgRgb)
  assert(ratio >= 4.5, `${label}: .search-input::placeholder contrast ${ratio.toFixed(2)} < 4.5 (${sample.placeholderColor} on ${sample.fieldBg})`)
}

async function assertTabCountContrast(label) {
  const sample = await page.evaluate(() => {
    const track = document.querySelector('.swarm-tabs')
    const lens = track?.querySelector('.glass-sliding-lens')
    const selectedCount = track?.querySelector('[role="tab"][aria-selected="true"] .tab-count')
    const unselectedCount = track?.querySelector('[role="tab"][aria-selected="false"] .tab-count')
    if (!track || !lens || !selectedCount || !unselectedCount) return null
    return {
      trackBg: getComputedStyle(track).backgroundColor,
      lensBg: getComputedStyle(lens).backgroundColor,
      selectedFg: getComputedStyle(selectedCount).color,
      unselectedFg: getComputedStyle(unselectedCount).color
    }
  })
  assert(sample, `${label}: expected visible .swarm-tabs .tab-count elements`)
  const trackBg = await resolveColorRgba(sample.trackBg, `${label} .swarm-tabs bg`)
  const lensBg = await resolveColorRgba(sample.lensBg, `${label} .glass-sliding-lens bg`)
  const selectedFg = await resolveColorRgba(sample.selectedFg, `${label} selected .tab-count fg`)
  const unselectedFg = await resolveColorRgba(sample.unselectedFg, `${label} unselected .tab-count fg`)
  const selectedRatio = contrastRatio(selectedFg, lensBg)
  const unselectedRatio = contrastRatio(unselectedFg, trackBg)
  assert(selectedRatio >= 4.5, `${label}: selected .tab-count contrast ${selectedRatio.toFixed(2)} < 4.5 (${sample.selectedFg} on ${sample.lensBg})`)
  assert(unselectedRatio >= 4.5, `${label}: unselected .tab-count contrast ${unselectedRatio.toFixed(2)} < 4.5 (${sample.unselectedFg} on ${sample.trackBg})`)
}

async function assertFourColorDashedPaletteAudit(label) {
  const sample = await page.evaluate(() => {
    const palettes = ['pass', 'submitted', 'active', 'warn', 'danger', 'circuit', 'neutral']
    const roleVariants = ['main', 'implementer', 'reviewer', 'watch']
    const host = document.createElement('div')
    host.className = 'surface-card'
    host.style.position = 'fixed'
    host.style.left = '-9999px'
    host.style.top = '0'
    const badges = {}
    let liveDot = null
    for (const palette of palettes) {
      const el = document.createElement('span')
      el.className = `sb-badge is-${palette}`
      if (palette === 'active') {
        const dot = document.createElement('span')
        dot.className = 'live-pulse-dot'
        dot.setAttribute('aria-hidden', 'true')
        const lbl = document.createElement('span')
        lbl.className = 'pill-label'
        lbl.textContent = palette
        el.append(dot, lbl)
        liveDot = dot
      } else {
        el.textContent = palette
      }
      host.appendChild(el)
      badges[palette] = el
    }
    const activeGlyph = document.createElement('span')
    activeGlyph.className = 'status-glyph is-active'
    activeGlyph.textContent = '●'
    const staticGlyph = document.createElement('span')
    staticGlyph.className = 'status-glyph is-pass'
    staticGlyph.textContent = '✓'
    host.append(activeGlyph, staticGlyph)

    const roles = {}
    for (const variant of roleVariants) {
      const el = document.createElement('span')
      el.className = `role-chip role-${variant}`
      el.textContent = variant
      host.appendChild(el)
      roles[variant] = el
    }
    document.body.appendChild(host)
    const cardBg = getComputedStyle(host).backgroundColor
    const paletteStyles = palettes.map((palette) => {
      const el = badges[palette]
      const cs = getComputedStyle(el)
      const beforeCs = getComputedStyle(el, '::before')
      const afterCs = getComputedStyle(el, '::after')
      return {
        palette,
        bg: cs.backgroundColor,
        fg: cs.color,
        border: cs.borderTopColor,
        borderStyle: cs.borderTopStyle,
        radius: parseFloat(cs.borderTopLeftRadius),
        anim: cs.animationName,
        beforeAnim: beforeCs.animationName,
        afterAnim: afterCs.animationName
      }
    })
    const pulseAudit = {
      dotAnim: liveDot ? getComputedStyle(liveDot).animationName : 'none',
      dotRippleAnim: liveDot ? getComputedStyle(liveDot, '::after').animationName : 'none',
      activeGlyphAnim: getComputedStyle(activeGlyph).animationName,
      activeGlyphRipple: getComputedStyle(activeGlyph, '::after').animationName,
      staticGlyphAnim: getComputedStyle(staticGlyph).animationName,
      activeText: badges.active.textContent.trim()
    }
    const roleStyles = roleVariants.map((variant) => {
      const cs = getComputedStyle(roles[variant])
      return {
        variant,
        bg: cs.backgroundColor,
        fg: cs.color,
        border: cs.borderTopColor,
        radius: parseFloat(cs.borderTopLeftRadius),
        fontWeight: Number(cs.fontWeight)
      }
    })
    host.remove()
    return { cardBg, paletteStyles, pulseAudit, roleStyles }
  })

  const cardRgb = await resolveColorRgba(sample.cardBg, `${label} surface-card bg`)
  const seenBgs = new Map()
  for (const item of sample.paletteStyles) {
    const bgRgb = await resolveColorRgba(item.bg, `${label} palette ${item.palette} bg`)
    const fgRgb = await resolveColorRgba(item.fg, `${label} palette ${item.palette} fg`)
    const ratio = contrastRatio(fgRgb, bgRgb)
    assert(ratio >= 4.5, `${label}: palette ${item.palette} contrast ${ratio.toFixed(2)} < 4.5 (${item.fg} on ${item.bg})`)
    assert(item.radius >= 99, `${label}: status badge ${item.palette} must stay pill-shaped, got radius ${item.radius}`)
    if (item.palette === 'submitted') {
      assert(item.borderStyle === 'dashed', `${label}: submitted badge must use dashed border, got ${item.borderStyle}`)
      await assertNotGreenRgb(item.bg, `${label} palette submitted bg`)
      await assertNotGreenRgb(item.fg, `${label} palette submitted fg`)
      assert(!rgbEqual(bgRgb, cardRgb), `${label}: submitted bg must remain distinct from surface-card bg`)
    }
    if (item.palette === 'active') {
      assert(item.beforeAnim === 'sw-live-surface', `${label}: active badge ::before must pulse with sw-live-surface, got ${item.beforeAnim}`)
    } else {
      assert(
        item.anim === 'none' && item.beforeAnim === 'none' && item.afterAnim === 'none',
        `${label}: static palette ${item.palette} must have zero CSS animation, got ${JSON.stringify(item)}`
      )
    }
    const bgKey = bgRgb.slice(0, 3).join(',')
    assert(!seenBgs.has(bgKey), `${label}: palette bg collision between ${item.palette} and ${seenBgs.get(bgKey)} (${bgKey})`)
    seenBgs.set(bgKey, item.palette)
  }

  assert(
    sample.pulseAudit.dotAnim === 'sw-live-dot' &&
      sample.pulseAudit.dotRippleAnim === 'sw-live-ripple' &&
      sample.pulseAudit.activeGlyphAnim === 'sw-live-dot' &&
      sample.pulseAudit.activeGlyphRipple === 'sw-live-ripple' &&
      sample.pulseAudit.staticGlyphAnim === 'none' &&
      sample.pulseAudit.activeText === 'active',
    `${label}: T3 live pulse audit failed: ${JSON.stringify(sample.pulseAudit)}`
  )

  let unifiedRoleBg = null
  for (const role of sample.roleStyles) {
    const bgRgb = await resolveColorRgba(role.bg, `${label} role-chip ${role.variant} bg`)
    const fgRgb = await resolveColorRgba(role.fg, `${label} role-chip ${role.variant} fg`)
    const ratio = contrastRatio(fgRgb, bgRgb)
    assert(ratio >= 4.5, `${label}: role-chip ${role.variant} contrast ${ratio.toFixed(2)} < 4.5 (${role.fg} on ${role.bg})`)
    assert(role.radius >= 4 && role.radius <= 8, `${label}: role-chip ${role.variant} must stay squared (radius 4-8px), got ${role.radius}`)
    if (!unifiedRoleBg) unifiedRoleBg = bgRgb
    else assert(rgbEqual(bgRgb, unifiedRoleBg), `${label}: role-chip ${role.variant} bg must match unified neutral surface`)
    if (role.variant === 'main') {
      assert(role.fontWeight >= 600, `${label}: role-chip.role-main must be bold (>=600), got ${role.fontWeight}`)
    } else {
      assert(role.fontWeight <= 500, `${label}: role-chip.${role.variant} must be regular/medium (<=500), got ${role.fontWeight}`)
    }
  }
}

async function auditWarmLightTheme(label, url, width, height, captureName, isSidebar = false) {
  await navigate(url)
  const scale = await setViewport(width, height)
  await page.waitForSelector('.progress-card')

  const tokens = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const bodyBg = getComputedStyle(document.body).backgroundColor
    const cardBg = getComputedStyle(document.querySelector('.progress-card')).backgroundColor
    const calloutEl = document.querySelector('.focus-callout')
    const calloutBg = isVisible(calloutEl) ? getComputedStyle(calloutEl).backgroundColor : null
    const calloutFg = isVisible(calloutEl) ? getComputedStyle(calloutEl).color : null
    const brandBg = document.querySelector('.brand-mark')
      ? getComputedStyle(document.querySelector('.brand-mark')).backgroundColor
      : null
    const neutralSelectors = [
      '.sb-badge.is-submitted',
      '.outcome-pill.is-submitted',
      '.sb-badge.is-neutral',
      '.outcome-pill.is-neutral'
    ]
    let neutralEl = null
    for (const sel of neutralSelectors) {
      const candidate = [...document.querySelectorAll(sel)].find(isVisible)
      if (candidate) { neutralEl = candidate; break }
    }
    const neutral = neutralEl
      ? {
          bg: getComputedStyle(neutralEl).backgroundColor,
          fg: getComputedStyle(neutralEl).color,
          borderStyle: getComputedStyle(neutralEl).borderTopStyle,
          isSubmitted: neutralEl.classList.contains('is-submitted')
        }
      : null
    const semanticBadges = [...document.querySelectorAll('.sb-badge.is-pass, .sb-badge.is-submitted, .sb-badge.is-danger, .sb-badge.is-circuit, .sb-badge.is-warn, .sb-badge.is-active, .proof-chip.is-pass, .proof-chip.is-submitted, .proof-chip.is-danger, .proof-chip.is-circuit, .proof-chip.is-warn, .proof-chip.is-active')]
      .filter(isVisible)
      .map((el) => ({
        cls: el.className,
        text: el.textContent?.trim() ?? '',
        bg: getComputedStyle(el).backgroundColor,
        fg: getComputedStyle(el).color
      }))
    const statusPillEl = document.querySelector('#live-pill.status-pill')
    const statusPill = statusPillEl
      ? { text: statusPillEl.textContent?.trim() ?? '', fg: getComputedStyle(statusPillEl).color }
      : null
    return { bodyBg, cardBg, calloutBg, calloutFg, brandBg, neutral, semanticBadges, statusPill }
  })

  const gruvboxBg = [251, 241, 199]
  const gruvboxCard = [242, 229, 188]
  const pureWhite = [255, 255, 255]
  const legacyWhiteMint = [236, 253, 243]
  const legacyWhiteRed = [254, 242, 242]
  const gruvboxPrimaryRed = [157, 0, 6]

  const bodyRgb = await resolveColorRgba(tokens.bodyBg, `${label} body bg`)
  assert(rgbEqual(bodyRgb, gruvboxBg) && !rgbEqual(bodyRgb, pureWhite),
    `${label}: expected body bg rgb(251,241,199), got ${tokens.bodyBg} (${JSON.stringify(bodyRgb)})`)

  const cardRgb = await resolveColorRgba(tokens.cardBg, `${label} progress-card bg`)
  assert(rgbEqual(cardRgb, gruvboxCard) && !rgbEqual(cardRgb, pureWhite),
    `${label}: expected .progress-card bg rgb(242,229,188), got ${tokens.cardBg} (${JSON.stringify(cardRgb)})`)

  assert(tokens.calloutBg && tokens.calloutFg, `${label}: expected visible .focus-callout`)
  const calloutBgRgb = await resolveColorRgba(tokens.calloutBg, `${label} focus-callout bg`)
  const calloutFgRgb = await resolveColorRgba(tokens.calloutFg, `${label} focus-callout fg`)
  assert(!rgbEqual(calloutBgRgb, gruvboxBg) && !rgbEqual(calloutBgRgb, gruvboxCard),
    `${label}: .focus-callout tinted bg must differ from both body and card surfaces, got ${JSON.stringify(calloutBgRgb)}`)
  assert(contrastRatio(calloutFgRgb, calloutBgRgb) >= 4.5,
    `${label}: .focus-callout contrast < 4.5 (${tokens.calloutFg} on ${tokens.calloutBg})`)

  assert(tokens.brandBg, `${label}: expected .brand-mark element`)
  const brandRgb = await resolveColorRgba(tokens.brandBg, `${label} brand-mark bg`)
  assert(!rgbEqual(brandRgb, gruvboxPrimaryRed),
    `${label}: .brand-mark must not adopt --orca-primary red, got ${JSON.stringify(brandRgb)}`)

  assert(tokens.semanticBadges.length >= 2, `${label}: expected >= 2 visible semantic badges`)
  const hasPass = tokens.semanticBadges.some((b) => b.cls.includes('is-pass'))
  const hasDanger = tokens.semanticBadges.some((b) => b.cls.includes('is-danger') || b.cls.includes('is-circuit'))
  assert(hasPass && hasDanger, `${label}: expected both pass and danger/circuit semantic badges`)
  for (const badge of tokens.semanticBadges) {
    const bgRgb = await resolveColorRgba(badge.bg, `${label} semantic badge bg (${badge.text})`)
    const fgRgb = await resolveColorRgba(badge.fg, `${label} semantic badge fg (${badge.text})`)
    assert(!rgbEqual(bgRgb, legacyWhiteMint) && !rgbEqual(bgRgb, legacyWhiteRed),
      `${label}: semantic badge ${badge.text} used hardcoded white-tint bg ${JSON.stringify(bgRgb)}`)
    const ratio = contrastRatio(fgRgb, bgRgb)
    assert(ratio >= 4.5, `${label}: semantic badge ${badge.text} contrast ${ratio.toFixed(2)} < 4.5 (${badge.fg} on ${badge.bg})`)
  }

  assert(tokens.statusPill, `${label}: expected #live-pill.status-pill element`)
  const pillFg = await resolveColorRgba(tokens.statusPill.fg, `${label} status-pill fg`)
  const pillRatio = contrastRatio(pillFg, bodyRgb)
  assert(pillRatio >= 4.5, `${label}: status-pill contrast ${pillRatio.toFixed(2)} < 4.5`)

  const liveMutation = await page.evaluate(() => {
    const rootStyle = document.documentElement.style
    const prev = rootStyle.getPropertyValue('--orca-background')
    rootStyle.setProperty('--orca-background', '#efe3c2')
    const updated = getComputedStyle(document.body).backgroundColor
    rootStyle.setProperty('--orca-background', prev)
    const restored = getComputedStyle(document.body).backgroundColor
    return { updated, restored }
  })
  const mutatedRgb = await resolveColorRgba(liveMutation.updated, `${label} live-mutated body bg`)
  const restoredRgb = await resolveColorRgba(liveMutation.restored, `${label} restored body bg`)
  assert(rgbEqual(mutatedRgb, [239, 227, 194]) && rgbEqual(restoredRgb, gruvboxBg),
    `${label}: live --orca-background mutation failed (${JSON.stringify({ mutatedRgb, restoredRgb })})`)

  await assertTabCountContrast(label)
  await assertFourColorDashedPaletteAudit(label)
  await assertCleanLayout(label)
  await capture(captureName, width, height, scale)

  let neutral = tokens.neutral
  if (!neutral || !neutral.isSubmitted) {
    await page.click('#tab-board', { label: 'open board tab to audit submitted dashed chip' })
    await page.waitForSelector('.board-post .outcome-pill.is-submitted')
    await assertSearchPlaceholderContrast(`${label}-board`)
    neutral = await page.evaluate(() => {
      const el = document.querySelector('.board-post .outcome-pill.is-submitted') ??
        document.querySelector('.board-post .outcome-pill.is-neutral')
      return el
        ? {
            bg: getComputedStyle(el).backgroundColor,
            fg: getComputedStyle(el).color,
            borderStyle: getComputedStyle(el).borderTopStyle,
            isSubmitted: el.classList.contains('is-submitted')
          }
        : null
    })
  }
  assert(neutral, `${label}: expected visible submitted or neutral chip`)
  const neutralBg = await resolveColorRgba(neutral.bg, `${label} neutral chip bg`)
  const neutralFg = await resolveColorRgba(neutral.fg, `${label} neutral chip fg`)
  assert(!rgbEqual(neutralBg, gruvboxBg) && !rgbEqual(neutralBg, gruvboxCard),
    `${label}: neutral chip bg must differ from both body and card surfaces, got ${JSON.stringify(neutralBg)}`)
  await assertNotGreenRgb(neutral.bg, `${label} neutral chip bg`)
  await assertNotGreenRgb(neutral.fg, `${label} neutral chip fg`)
  if (neutral.isSubmitted) {
    assert(neutral.borderStyle === 'dashed', `${label}: submitted chip must have dashed border, got ${neutral.borderStyle}`)
  }
  const neutralContrast = contrastRatio(neutralFg, neutralBg)
  assert(neutralContrast >= 4.5, `${label}: neutral chip contrast ${neutralContrast.toFixed(2)} < 4.5`)
}

for (const theme of ['light', 'dark']) {
  await navigate(`${URL}canvas?theme=${theme}`)
  const scale1440 = await setViewport(1440, 860)
  await page.waitForSelector('.progress-card')

  const defaultTwoCol = await page.evaluate(() => ({
    inspHidden: document.querySelector('#inspector')?.hidden === true,
    closedClass: document.querySelector('#canvas-workbench')?.classList.contains('is-inspector-closed') === true,
    queueUnlockCount: document.querySelectorAll('.delivery-queue-row .unlock-offer').length,
    focusUnlockVisible: [...document.querySelectorAll('.focus-root-cause .unlock-offer')].some((el) => el.getBoundingClientRect().width > 0)
  }))
  assert(
    defaultTwoCol.inspHidden && defaultTwoCol.closedClass &&
      defaultTwoCol.queueUnlockCount === 0 && defaultTwoCol.focusUnlockVisible,
    `1440px progress must default to 2-column with focus-card unlock and zero queue-row unlock (${theme}): ${JSON.stringify(defaultTwoCol)}`
  )
  await page.click('.focus-task-card [data-action="progress-inspect-evidence"]', { label: 'open on-demand evidence third column' })
  await page.waitForSelector('.inspector-evidence-card')

  const wideAudit = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('.swarm-tabs [role="tab"]')].map((b) => ({
      tab: b.getAttribute('data-tab'),
      selected: b.getAttribute('aria-selected')
    }))
    const tabsNav = document.querySelector('.swarm-tabs')
    const tabLens = tabsNav?.querySelector('.glass-sliding-lens')
    const progressGroups = document.querySelectorAll('.progress-card-actions.glass-btn-group').length
    const mainRect = document.querySelector('#content')?.getBoundingClientRect()
    const inspEl = document.querySelector('#inspector')
    const inspRect = inspEl?.getBoundingClientRect()
    const inspDisplay = inspEl ? getComputedStyle(inspEl).display : 'none'
    const stripEl = document.querySelector('#situation-strip')
    const stripDisplay = stripEl ? getComputedStyle(stripEl).display : 'none'
    const filterPills = [...document.querySelectorAll('.progress-filter-pill')].map((el) => ({
      key: el.getAttribute('data-progress-filter') ?? '',
      text: el.textContent?.trim() ?? '',
      pressed: el.getAttribute('aria-pressed') ?? ''
    }))
    const shellText = [
      document.querySelector('.brand-name')?.textContent ?? '',
      document.querySelector('.breadcrumb-actions')?.textContent ?? '',
      document.querySelector('#live-pill')?.textContent ?? '',
      document.querySelector('.swarm-tabs')?.textContent ?? '',
      ...[...document.querySelectorAll('.inspector-heading, .inspector-count, .inspector-dl dt, .inspector-primary-btn, .progress-tier-title')].map((el) => el.textContent ?? '')
    ].join(' ')
    const allow = new Set(['Gate', 'HEAD', 'PR', 'CI', 'L1', 'L2', 'L3', 'SVG', 'Pstack', 'Swarm'])
    const badEnglish = [...shellText.matchAll(/\b[A-Za-z]{3,}\b/g)].map((m) => m[0]).filter((w) => !allow.has(w))
    return {
      tabs,
      tabLensReady: tabsNav?.getAttribute('data-lens-ready') === 'true',
      tabLensPresent: Boolean(tabLens),
      tabLensX: tabsNav?.style.getPropertyValue('--lens-x') ?? '',
      tabLensW: parseFloat(tabsNav?.style.getPropertyValue('--lens-w') || '0'),
      progressGroups,
      countProgress: document.querySelector('#count-progress')?.textContent?.trim() ?? '',
      hasBrandBee: Boolean(document.querySelector('#brand-bee, .bee-avatar, .graph-svg')),
      filterPills,
      mainIndicatorText: document.querySelector('.progress-main-indicator')?.textContent?.trim() ?? '',
      tierCountBubbles: document.querySelectorAll('.progress-tier-count').length,
      pendingRows: document.querySelectorAll('.progress-tier-pending .delivery-queue-row').length,
      pendingRowSelected: document.querySelector('.delivery-queue-row[data-slice-key="slice"]')?.classList.contains('is-selected') ?? false,
      pendingCardText: document.querySelector('.focus-task-card[data-slice-key="slice"]')?.textContent ?? '',
      passedRows: document.querySelectorAll('.progress-tier-passed .progress-row-passed').length,
      passedRowText: document.querySelector('.progress-row-passed')?.textContent ?? '',
      treeText: document.querySelector('.delivery-tree')?.textContent ?? '',
      evidenceTitle: document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent?.trim() ?? '',
      evidenceText: document.querySelector('.inspector-evidence-card')?.textContent ?? '',
      mainWidth: Math.round(mainRect?.width ?? 0),
      inspectorWidth: Math.round(inspRect?.width ?? 0),
      inspDisplay,
      stripDisplay,
      badEnglish
    }
  })
  assert(
    JSON.stringify(wideAudit.tabs) === JSON.stringify([
      { tab: 'progress', selected: 'true' },
      { tab: 'board', selected: 'false' }
    ]),
    `canvas 2-tab structure mismatch (${theme}): ${JSON.stringify(wideAudit.tabs)}`
  )
  assert(wideAudit.tabLensPresent && wideAudit.tabLensReady && wideAudit.tabLensW > 30,
    `canvas tab sliding glass lens failed (${theme}): ${JSON.stringify(wideAudit)}`)
  assert(wideAudit.progressGroups >= 1, `expected .progress-card-actions.glass-btn-group (${theme})`)
  assert(!wideAudit.hasBrandBee, `bees or graph-svg must not appear in DOM (${theme})`)
  assert(
    wideAudit.countProgress === '2' &&
      JSON.stringify(wideAudit.filterPills) === JSON.stringify([
        { key: 'all', text: '全部2', pressed: 'true' },
        { key: 'pending', text: '待处理1', pressed: 'false' },
        { key: 'active', text: '进行中0', pressed: 'false' },
        { key: 'passed', text: '已通过 / 执行者已回报1', pressed: 'false' }
      ]) &&
      wideAudit.mainIndicatorText === 'main 主控会话可识别' &&
      wideAudit.tierCountBubbles === 0 &&
      wideAudit.pendingRows === 1 && wideAudit.pendingRowSelected &&
      wideAudit.pendingCardText.includes('PR #38') && wideAudit.pendingCardText.includes('（共 2 项阻塞）') &&
      wideAudit.passedRows === 1 &&
      wideAudit.passedRowText.includes('issue-1a') && wideAudit.passedRowText.includes('PR #37') &&
      wideAudit.passedRowText.includes('已验审') && wideAudit.passedRowText.includes('90a43bc1') &&
      wideAudit.treeText.includes('面板验证') && wideAudit.treeText.includes('PR #38') &&
      wideAudit.evidenceTitle === '演示工作树' && wideAudit.evidenceText.includes('PR #38'),
    `canvas Master-Detail Progress Ledger check failed (${theme}): ${JSON.stringify(wideAudit)}`
  )
  assert(wideAudit.inspDisplay !== 'none' && Math.abs(wideAudit.inspectorWidth - 360) <= 2,
    `1440px inspector must be 360px visible when opened, got ${wideAudit.inspectorWidth}px (${wideAudit.inspDisplay})`)
  assert(wideAudit.mainWidth >= 640, `1440px main column must be >= 640px, got ${wideAudit.mainWidth}px`)
  assert(wideAudit.stripDisplay === 'none', `1440px situation strip must be hidden`)
  assert(wideAudit.badEnglish.length === 0, `canvas shell English leak (${theme}): ${wideAudit.badEnglish.join(', ')}`)

  await page.click('.progress-row-passed[data-slice-key="slice-a"] [data-action="select-progress-slice"]', { label: 'select passed row in Master-Detail' })
  assert(await page.evaluate(() => document.querySelector('#inspector')?.hidden === true),
    `switching branch must auto-close stale evidence third column (${theme})`)
  await page.click('.focus-task-card[data-slice-key="slice-a"] [data-action="progress-inspect-evidence"]', { label: 'open evidence for passed row' })
  await page.waitForSelector('.inspector-evidence-card')
  const syncPassedAudit = await page.evaluate(() => ({
    passedSelected: document.querySelector('.progress-row-passed[data-slice-key="slice-a"]')?.classList.contains('is-selected') ?? false,
    pendingSelected: document.querySelector('.delivery-queue-row[data-slice-key="slice"]')?.classList.contains('is-selected') ?? false,
    focusSlice: document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') ?? '',
    evidenceTitle: document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent?.trim() ?? '',
    evidenceText: document.querySelector('.inspector-evidence-card')?.textContent ?? ''
  }))
  assert(
    syncPassedAudit.passedSelected && !syncPassedAudit.pendingSelected && syncPassedAudit.focusSlice === 'slice-a' &&
      syncPassedAudit.evidenceTitle === 'issue-1a' && syncPassedAudit.evidenceText.includes('PR #37'),
    `Master-Detail click sync to passed row failed (${theme}): ${JSON.stringify(syncPassedAudit)}`
  )

  await page.evaluate(() => {
    document.querySelector('.delivery-queue-row[data-slice-key="slice"] [data-action="select-progress-slice"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('.delivery-queue-row[data-slice-key="slice"] [data-action="select-progress-slice"]', { label: 'select pending row back in Master-Detail' })
  await page.click('.focus-task-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]', { label: 'reopen evidence for pending slice' })
  await page.waitForSelector('.inspector-evidence-card')
  assert(
    await page.evaluate(() =>
      document.querySelector('.delivery-queue-row[data-slice-key="slice"]')?.classList.contains('is-selected') === true &&
      document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') === 'slice' &&
      document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent?.trim() === '演示工作树'
    ),
    `Master-Detail click sync back to pending row failed (${theme})`
  )

  await page.evaluate(() => {
    document.querySelector('[data-action="inspector-back"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('[data-action="inspector-back"]', { label: 'switch wide progress inspector back to dispatch list' })
  await page.waitForSelector('.inspector-task-row')
  const dispatchAudit = await page.evaluate(() => ({
    inspectorCount: document.querySelector('.inspector-tasks .inspector-count')?.textContent?.trim() ?? '',
    dispatchRows: [...document.querySelectorAll('.inspector-task-row')].map((row) => {
      const badge = row.querySelector('.sb-badge')
      return {
        taskId: row.getAttribute('data-task-id') ?? '',
        sub: row.querySelector('.inspector-task-sub')?.textContent?.trim() ?? '',
        badgeText: badge?.textContent?.trim() ?? '',
        palette: badge?.getAttribute('data-palette') ?? ''
      }
    })
  }))
  assert(
    dispatchAudit.inspectorCount === '2 / 3 完成 · 1 需处理' &&
      dispatchAudit.dispatchRows.length === 3 &&
      dispatchAudit.dispatchRows[0]?.palette === 'pass' &&
      dispatchAudit.dispatchRows[0]?.sub.includes('执行：执行者已回报') &&
      dispatchAudit.dispatchRows[1]?.palette === 'pass' &&
      dispatchAudit.dispatchRows[2]?.palette === 'circuit' &&
      dispatchAudit.dispatchRows[2]?.badgeText === '自动重试已暂停',
    `inspector dispatch groups audit failed (${theme}): ${JSON.stringify(dispatchAudit)}`
  )
  if (theme === 'light') {
    const rescueAudit = await page.evaluate(() => {
      const saved = structuredClone(snapshot)
      const rescue = structuredClone(snapshot)
      rescue.revision += 1
      rescue.slices = [
        rescue.slices[0],
        { ...rescue.slices[1], stage: 1, failures: 0, circuitOpen: false, crossReview: 'unknown', verify: 'unknown', lastRound: null, report: null, unlockable: false }
      ]
      rescue.alerts = []
      rescue.roster = [
        { key: 'm-try-1', slice: 'slice', label: 'issue-20', role: 'implementer', engine: 'antigravity', model: 'gemini-4-neon', state: 'done', since: base, retired: true, jump: null },
        { key: 'm-try-2', slice: 'slice', label: 'issue-20', role: 'implementer', engine: 'codex', model: 'gpt-6.3-astra', state: 'working', since: base + 20_000, retired: false, jump: 'terminal' }
      ]
      rescue.tasks = [
        { id: 't-try-1', title: '首次尝试', summary: '熔断退出', state: 'failed', members: ['m-try-1'], dependsOn: [], at: base, completedAt: base + 10_000 },
        { id: 't-try-2', priorTaskIds: ['t-try-1'], title: '救援尝试', summary: '执行中', state: 'running', members: ['m-try-2'], dependsOn: [], at: base + 20_000, completedAt: null }
      ]
      snapshot.revision = rescue.revision
      listeners.get('swarm.snapshot')(rescue)
      const countText = document.querySelector('.inspector-tasks .inspector-count')?.textContent?.trim() ?? ''
      const mainRow = document.querySelector('.inspector-task-row[data-task-id="t-try-2"]')
      const subText = mainRow?.querySelector('.inspector-task-sub')?.textContent?.trim() ?? ''
      const activeBadge = mainRow?.querySelector('.sb-badge')
      const activeIcon = activeBadge?.querySelector('svg')
      const details = document.querySelector('.inspector-prior-attempts')
      const summaryText = details?.querySelector('.inspector-prior-summary')?.textContent?.trim() ?? ''
      if (details) details.open = true
      const priorBadge = details?.querySelector('.inspector-prior-row .sb-badge')
      const res = {
        countText,
        subText,
        mainBadge: activeBadge?.textContent?.trim() ?? '',
        runningIcon: activeIcon?.dataset.icon,
        activePalette: activeBadge?.dataset.palette,
        badgeAnim: activeBadge ? getComputedStyle(activeBadge, '::before').animationName : 'none',
        summaryText,
        priorBadgeText: priorBadge?.textContent?.trim() ?? '',
        priorBadgePalette: priorBadge?.getAttribute('data-palette') ?? ''
      }
      saved.revision = snapshot.revision + 1
      snapshot.revision = saved.revision
      listeners.get('swarm.snapshot')(saved)
      return res
    })
    assert(
      rescueAudit.countText === '0 / 1 完成 · 含 1 次接替' &&
        rescueAudit.subText.includes('第 2 次尝试 · 接替第 1 次（前序失败）') &&
        rescueAudit.mainBadge === '执行中' &&
        rescueAudit.runningIcon === 'running' &&
        rescueAudit.activePalette === 'active' &&
        rescueAudit.badgeAnim === 'none' &&
        rescueAudit.summaryText === '▸ 1 次前序尝试' &&
        rescueAudit.priorBadgeText === '前序失败' &&
        rescueAudit.priorBadgePalette === 'neutral',
      `2-attempt rescue inspector audit failed: ${JSON.stringify(rescueAudit)}`
    )
  }
  await page.click('.focus-task-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]', { label: 'restore Master-Detail evidence view before progress screenshot' })
  await page.waitForSelector('.inspector-evidence-card')
  await page.click('.focus-task-card [data-action="toggle-causal-chain"]', { label: 'expand causal event chain' })
  await page.waitForSelector('.causal-chain')
  const chainAudit = await page.evaluate(() => ({
    nodes: document.querySelectorAll('.causal-node').length,
    latestDot: document.querySelector('.causal-node.is-latest .causal-dot')?.textContent ?? '',
    hasBlocking: Boolean(document.querySelector('.causal-blocking')?.textContent?.includes('先复核工作树归属')),
    hasFoldedCommits: document.querySelector('.causal-chain')?.textContent?.includes('2 次提交（已折叠）') ?? false
  }))
  assert(chainAudit.nodes >= 4 && chainAudit.latestDot === '●' && chainAudit.hasBlocking && chainAudit.hasFoldedCommits,
    `causal event chain audit failed (${theme}): ${JSON.stringify(chainAudit)}`)
  if (theme === 'light') {
    const nonTruncDetailCheck = await page.evaluate(async () => {
      const beforeDetails = window.proof.details
      const handoffNode = [...document.querySelectorAll('.causal-node[data-chain-kind="handoff"]')]
        .find((el) => el.textContent?.includes('载荷安全自检'))
      const btn = [...(handoffNode?.querySelectorAll('button') ?? [])].find((b) => b.textContent === '查看完整交接')
      btn?.click()
      await Promise.resolve()
      const card = document.querySelector('.inspector-source-card')
      const text = card?.textContent ?? ''
      const open = Boolean(card && !document.querySelector('#inspector')?.hidden)
      const afterDetails = window.proof.details
      card?.querySelector('[data-action="inspector-close"]')?.click()
      return { open, beforeDetails, afterDetails, text }
    })
    assert(
      nonTruncDetailCheck.open &&
        nonTruncDetailCheck.afterDetails === nonTruncDetailCheck.beforeDetails &&
        nonTruncDetailCheck.text.includes('载荷安全自检') &&
        !nonTruncDetailCheck.text.includes('仅载入已缓存片段'),
      `Progress non-truncated post detail check failed: ${JSON.stringify(nonTruncDetailCheck)}`
    )
  }
  await page.evaluate(() => {
    document.querySelector('.progress-row-passed[data-slice-key="slice-a"] [data-action="select-progress-slice"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('.progress-row-passed[data-slice-key="slice-a"] [data-action="select-progress-slice"]', { label: 'select passed row into focus card' })
  const expandedPassedCheck = await page.evaluate(() => ({
    focused: Boolean(document.querySelector('.focus-task-card[data-slice-key="slice-a"]')),
    hasGreenChip: Boolean(document.querySelector('.focus-task-card[data-slice-key="slice-a"] .proof-chip.is-pass')?.textContent?.includes('已验审:90a43bc1')),
    hasPrTag: Boolean(document.querySelector('.focus-task-card[data-slice-key="slice-a"]')?.textContent?.includes('PR #37'))
  }))
  assert(expandedPassedCheck.focused && expandedPassedCheck.hasGreenChip && expandedPassedCheck.hasPrTag,
    `passed row focus check failed (${theme}): ${JSON.stringify(expandedPassedCheck)}`)
  await page.evaluate(() => {
    document.querySelector('.delivery-queue-row[data-slice-key="slice"] [data-action="select-progress-slice"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('.delivery-queue-row[data-slice-key="slice"] [data-action="select-progress-slice"]', { label: 'select primary pending slice back before capture' })
  await assertTabCountContrast(`canvas-progress-1440-${theme}`)
  await assertFourColorDashedPaletteAudit(`canvas-1440-${theme}`)
  await assertCleanLayout(`canvas-progress-1440-${theme}`)
  await capture(`canvas-progress-1440-${theme}`, 1440, 860, scale1440)

  await page.click('#tab-board', { label: 'open Board tab' })
  await page.waitForSelector('.canvas-situation-card')
  await assertSearchPlaceholderContrast(`canvas-board-1440-${theme}`)
  const boardGlassCheck = await page.evaluate(() => {
    const tabsNav = document.querySelector('.swarm-tabs')
    const seg = document.querySelector('.board-mode-seg')
    const segLens = seg?.querySelector('.glass-sliding-lens')
    const searchField = document.querySelector('.board-toolbar .search-field')
    const filterBtn = document.querySelector('.board-toolbar .icon-btn')
    const heights = [seg, searchField, filterBtn].map((el) => Math.round(el?.getBoundingClientRect().height ?? 0))
    return {
      tabLensXAfterBoard: parseFloat(tabsNav?.style.getPropertyValue('--lens-x') || '0'),
      segLensPresent: Boolean(segLens),
      segLensReady: seg?.getAttribute('data-lens-ready') === 'true',
      segLensXKey: parseFloat(seg?.style.getPropertyValue('--lens-x') || '0'),
      segLensWKey: parseFloat(seg?.style.getPropertyValue('--lens-w') || '0'),
      heights,
      heightDelta: Math.max(...heights) - Math.min(...heights)
    }
  })
  assert(
    boardGlassCheck.tabLensXAfterBoard > parseFloat(wideAudit.tabLensX || '0') &&
      boardGlassCheck.segLensPresent && boardGlassCheck.segLensReady && boardGlassCheck.segLensWKey > 30 &&
      boardGlassCheck.heights.every((h) => h >= 32) && boardGlassCheck.heightDelta <= 2,
    `board Liquid Glass lens & toolbar height check failed (${theme}): ${JSON.stringify(boardGlassCheck)}`
  )
  const keyPostCount = await page.evaluate(() => document.querySelectorAll('.board-post').length)
  assert(keyPostCount >= 2 && keyPostCount < 5, `expected key handoffs subset on board, got ${keyPostCount}`)
  await assertCleanLayout(`canvas-board-1440-${theme}`)
  await capture(`canvas-board-1440-${theme}`, 1440, 860, scale1440)

  await page.click('.board-mode-seg .seg-btn[data-mode="all"]', { label: 'switch to all handoffs' })
  const allBoardChecks = await page.evaluate(() => {
    const posts = [...document.querySelectorAll('.board-post')]
    const threads = [...document.querySelectorAll('.board-thread')].map((section) => ({
      key: section.getAttribute('data-thread-key'),
      hasTrunk: Boolean(section.querySelector('.board-thread-trunk[data-depth="0"]')),
      posts: [...section.querySelectorAll('.board-post')].map((el) => ({
        id: el.getAttribute('data-post-id'),
        depth: el.getAttribute('data-depth'),
        left: Math.round(el.getBoundingClientRect().left),
        palette: el.querySelector('.outcome-pill')?.getAttribute('data-palette') ?? ''
      }))
    }))
    const seg = document.querySelector('.board-mode-seg')
    const p1 = document.querySelector('.board-post[data-post-id="p-1"]')
    const p2 = document.querySelector('.board-post[data-post-id="p-2"]')
    return {
      count: posts.length,
      threadCount: threads.length,
      threads,
      p1Left: Math.round(p1?.getBoundingClientRect().left ?? 0),
      p2Left: Math.round(p2?.getBoundingClientRect().left ?? 0),
      segLensXAll: parseFloat(seg?.style.getPropertyValue('--lens-x') || '0'),
      codePills: document.querySelectorAll('.inline-code').length,
      hasRawXssText: document.querySelector('#content')?.textContent?.includes('<img src=x onerror="window.__xss=1">') ?? false,
      hasTruncatedTag: [...document.querySelectorAll('button')]
        .some((button) => button.textContent === '已截断 · 查看完整内容')
    }
  })
  assert(
    allBoardChecks.count === 5 && allBoardChecks.threadCount === 3 &&
      allBoardChecks.segLensXAll > boardGlassCheck.segLensXKey &&
      allBoardChecks.threads[0]?.hasTrunk &&
      JSON.stringify(allBoardChecks.threads[0]?.posts.map((p) => [p.id, p.depth])) === JSON.stringify([['p-4', '1'], ['p-5', '1']]) &&
      allBoardChecks.threads[0]?.posts[0]?.palette === 'submitted' &&
      allBoardChecks.threads[0]?.posts[1]?.palette === 'circuit' &&
      !allBoardChecks.threads[1]?.hasTrunk &&
      JSON.stringify(allBoardChecks.threads[1]?.posts.map((p) => [p.id, p.depth])) === JSON.stringify([['p-3', '0']]) &&
      !allBoardChecks.threads[2]?.hasTrunk &&
      JSON.stringify(allBoardChecks.threads[2]?.posts.map((p) => [p.id, p.depth])) === JSON.stringify([['p-1', '0'], ['p-2', '1']]) &&
      allBoardChecks.p2Left > allBoardChecks.p1Left + 10 &&
      allBoardChecks.codePills >= 3 && allBoardChecks.hasRawXssText && allBoardChecks.hasTruncatedTag,
    `all-board causal tree checks failed (${theme}): ${JSON.stringify(allBoardChecks)}`
  )
  await assertCleanLayout(`canvas-board-all-1440-${theme}`)
  await capture(`canvas-board-all-1440-${theme}`, 1440, 860, scale1440)
  if (theme === 'light') {
    const searchSetup = await page.evaluate(() => {
      const input = document.querySelector('.board-toolbar .search-input')
      const clearBtn = document.querySelector('.board-toolbar .search-clear-btn')
      const hiddenBefore = Boolean(clearBtn?.hidden)
      input.focus()
      input.value = '安全自检'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      const visibleAfterType = Boolean(clearBtn && !clearBtn.hidden)
      const filteredCount = document.querySelectorAll('.board-post').length
      clearBtn?.focus()
      return { hiddenBefore, visibleAfterType, filteredCount }
    })
    await page.keyboard.down('Space')
    const pressedPinch = await page.evaluate(async () => {
      const clearBtn = document.querySelector('.board-toolbar .search-clear-btn')
      if (!clearBtn) return null
      const anims = clearBtn.getAnimations().map((a) => a.transitionProperty || a.id || 'anim')
      await Promise.race([
        Promise.allSettled(clearBtn.getAnimations().map((a) => a.finished)),
        new Promise((resolve) => setTimeout(resolve, 250))
      ])
      const transform = getComputedStyle(clearBtn).transform
      const match = transform.match(/^matrix\(([0-9.-]+),/)
      const scaleX = match ? Number(match[1]) : 1
      return {
        isActive: clearBtn.matches(':active'),
        anims,
        transform,
        scaleX
      }
    })
    await page.keyboard.up('Space')
    const searchAfterClear = await page.evaluate(() => {
      const input = document.querySelector('.board-toolbar .search-input')
      const clearBtn = document.querySelector('.board-toolbar .search-clear-btn')
      return {
        valueAfterClear: input.value,
        hiddenAfterClear: Boolean(clearBtn?.hidden),
        restoredCount: document.querySelectorAll('.board-post').length,
        focusKeptAfterClear: document.activeElement === input
      }
    })
    assert(
      searchSetup.hiddenBefore && searchSetup.visibleAfterType && searchSetup.filteredCount === 1 &&
        pressedPinch?.isActive && pressedPinch.scaleX < 0.95 &&
        searchAfterClear.valueAfterClear === '' && searchAfterClear.hiddenAfterClear &&
        searchAfterClear.restoredCount === 5 && searchAfterClear.focusKeptAfterClear,
      `board .search-clear-btn pinch & clear audit failed: ${JSON.stringify({ searchSetup, pressedPinch, searchAfterClear })}`
    )
  }

  await page.click('.inspector-task-row[data-task-id="task-1"]', { label: 'filter board by inspector task' })
  const taskFilterCheck = await page.evaluate(() => ({
    posts: document.querySelectorAll('.board-post').length,
    selected: document.querySelector('.inspector-task-row[data-task-id="task-1"]')?.classList.contains('is-selected') ?? false,
    hasBackToBlocker: document.querySelector('[data-action="clear-task-filter"]')?.textContent?.includes('回到当前阻塞') ?? false
  }))
  assert(taskFilterCheck.posts === 2 && taskFilterCheck.selected && taskFilterCheck.hasBackToBlocker,
    `inspector task filter check failed (${theme}): ${JSON.stringify(taskFilterCheck)}`)
  if (theme === 'light') {
    await page.click('.inspector-task-row[data-task-id="task-3"]', { label: 'filter board by running task' })
    const summaryUpdated = await page.evaluate(() => {
      const next = structuredClone(snapshot)
      next.revision += 1
      const target = next.tasks.find((t) => t.id === 'task-3')
      target.summary = '最新运行进度：已完成 840px 抽屉焦点回归'
      snapshot.revision = next.revision
      listeners.get('swarm.snapshot')(next)
      const bodyText = document.querySelector('.canvas-situation-card .canvas-situation-body')?.textContent ?? ''
      const restore = structuredClone(snapshot)
      restore.revision += 1
      snapshot.revision = restore.revision
      listeners.get('swarm.snapshot')(restore)
      return bodyText
    })
    assert(summaryUpdated.includes('最新运行进度：已完成 840px 抽屉焦点回归'),
      `filtered running task summary did not refresh: ${summaryUpdated}`)
    await page.click('.inspector-task-row[data-task-id="task-3"]', { label: 'clear running task filter' })
  } else {
    await page.click('.inspector-task-row[data-task-id="task-1"]', { label: 'clear inspector task filter' })
  }
  assert((await page.evaluate(() => document.querySelectorAll('.board-post').length)) === 5,
    `re-clicking task should clear filter (${theme})`)

  await page.click('[data-action="inspector-open-evidence"]', { label: 'switch inspector to evidence mode' })
  await page.waitForSelector('.inspector-evidence-card')
  const evidenceCheck = await page.evaluate(() => ({
    hasBack: Boolean(document.querySelector('[data-action="inspector-back"]')),
    hasUnlock: Boolean(document.querySelector('.inspector-evidence-actions .unlock-offer')),
    rounds: document.querySelectorAll('.inspector-round-item').length,
    decisions: document.querySelectorAll('.inspector-evidence-card .tsv-list li').length
  }))
  assert(evidenceCheck.hasBack && evidenceCheck.hasUnlock && evidenceCheck.rounds >= 1 && evidenceCheck.decisions >= 5,
    `inspector evidence checks failed (${theme}): ${JSON.stringify(evidenceCheck)}`)
  await assertCleanLayout(`canvas-evidence-1440-${theme}`)
  await capture(`canvas-evidence-1440-${theme}`, 1440, 860, scale1440)
  await page.click('[data-action="inspector-back"]', { label: 'return inspector to task list' })
  await page.waitForSelector('.inspector-task-row')

  if (theme === 'light') {
    await page.evaluate(() => {
      window.seedBulkPosts(12)
      const scroller = document.querySelector('.canvas-inner')
      scroller.scrollTop = 260
      const input = document.querySelector('.search-input')
      input.focus()
      window.__scrollBefore = scroller.scrollTop
      window.__focusBefore = document.activeElement
      window.__firstVisibleRef = document.querySelector('.board-post[data-post-id="p-4"]')
      window.__anchorTopBefore = Math.round(window.__firstVisibleRef.getBoundingClientRect().top)
      window.pushNewPosts(2)
      window.pushStatusOnlySnapshot()
    })
    const scrollPreserve = await page.evaluate(() => {
      const scroller = document.querySelector('.canvas-inner')
      const banner = document.querySelector('.new-posts-banner')
      const anchor = document.querySelector('.board-post[data-post-id="p-4"]')
      return {
        before: window.__scrollBefore,
        after: scroller.scrollTop,
        anchorBefore: window.__anchorTopBefore,
        anchorAfter: Math.round(anchor?.getBoundingClientRect().top ?? -1),
        focusKept: document.activeElement === window.__focusBefore,
        domReused: anchor === window.__firstVisibleRef,
        bannerVisible: Boolean(banner && !banner.hidden),
        bannerText: banner?.textContent ?? ''
      }
    })
    assert(
      scrollPreserve.before > 100 && Math.abs(scrollPreserve.after - scrollPreserve.before) <= 1 &&
        Math.abs(scrollPreserve.anchorAfter - scrollPreserve.anchorBefore) <= 1 &&
        scrollPreserve.focusKept && scrollPreserve.domReused &&
        scrollPreserve.bannerVisible && scrollPreserve.bannerText.includes('2 条新消息'),
      `incremental scroll preservation failed: ${JSON.stringify(scrollPreserve)}`
    )
    await page.click('.new-posts-banner', { label: 'flush new posts and scroll to top' })
    await page.waitForFunction(() => {
      const banner = document.querySelector('.new-posts-banner')
      const scroller = document.querySelector('.canvas-inner')
      return Boolean(banner?.hidden) && (scroller?.scrollTop ?? 999) <= 40
    })
    const afterFlushFirst = await page.evaluate(() => {
      const topThread = document.querySelector('.board-thread')
      const topPosts = [...(topThread?.querySelectorAll('.board-post') ?? [])]
      const livePost = topPosts.find((el) => el.dataset.postId?.startsWith('p-live-'))
      const p5 = topThread?.querySelector('.board-post[data-post-id="p-5"]')
      return {
        hasLive: Boolean(livePost),
        liveDepth: livePost?.getAttribute('data-depth') ?? '',
        liveLeft: Math.round(livePost?.getBoundingClientRect().left ?? 0),
        p5Left: Math.round(p5?.getBoundingClientRect().left ?? 0)
      }
    })
    assert(
      afterFlushFirst.hasLive && afterFlushFirst.liveDepth === '2' && afterFlushFirst.liveLeft > afterFlushFirst.p5Left + 10,
      `new posts should appear inside top thread nested at level 2 after banner click, got ${JSON.stringify(afterFlushFirst)}`
    )
    await page.evaluate(() => window.resetSnapshot())

    await page.evaluate(() => window.seedBulkPosts(12))
    await page.click('.inspector-task-row[data-task-id="task-3"]', { label: 'select task-3 with 13 posts' })
    await page.evaluate(() => {
      document.querySelector('.canvas-inner').scrollTop = 230
    })
    await page.click('.inspector-task-row[data-task-id="task-1"]', { label: 'switch to task-1 while scrolled away' })
    const switchTaskWhileScrolled = await page.evaluate(() => {
      const ids = [...document.querySelectorAll('.board-post')].map((el) => el.getAttribute('data-post-id'))
      const banner = document.querySelector('.new-posts-banner')
      return { ids, bannerHidden: Boolean(banner?.hidden) }
    })
    assert(
      JSON.stringify(switchTaskWhileScrolled.ids) === JSON.stringify(['p-1', 'p-2']) && switchTaskWhileScrolled.bannerHidden,
      `switching task while scrolled away showed stale posts: ${JSON.stringify(switchTaskWhileScrolled)}`
    )
    await page.click('.inspector-task-row[data-task-id="task-1"]', { label: 'clear task-1 filter' })
    await page.evaluate(() => window.resetSnapshot())

    await page.click('.board-mode-seg .seg-btn[data-mode="key"]', { label: 'test key-mode causal pruning, 6-thread cap, and scroll freeze' })
    const keyFreeze = await page.evaluate(() => {
      const saved = structuredClone(snapshot)
      const next = structuredClone(snapshot)
      next.revision += 1
      for (let i = 1; i <= 7; i += 1) {
        const longLines = i === 1
          ? ['第 1 行：关键交卷正文', '第 2 行：检查因果剪枝与滚动冻结', '第 3 行：展开按钮只更新当前条目', '第 4 行：不得清空待展示集合', '第 5 行：不得挤掉末条记录', '第 6 行：保持阅读位置稳定', '第 7 行：验证结束'].join('\n')
          : '关键交卷正文 #' + i + '：验证因果剪枝后离顶阅读不被新交卷挤出导致跳位。'
        next.board.push({
          ...postDefaults,
          id: 'p-key-' + i,
          sequence: 200 + i,
          at: base + 70_000 + i * 1000,
          type: 'worker_done',
          subject: '关键交卷 #' + i,
          body: longLines,
          from: '@implementer',
          to: '@main',
          member: null,
          recipient: 'm-main',
          taskId: 'task-k-' + i,
          dispatchId: 'd-k-' + i,
          outcome: 'succeeded'
        })
      }
      snapshot.revision = next.revision
      snapshot.board = next.board
      listeners.get('swarm.snapshot')(next)
      const keyThreadsBefore = document.querySelectorAll('.board-thread').length
      const moreBtnText = document.querySelector('[data-action="board-show-all-threads"]')?.textContent?.trim() ?? ''
      const scroller = document.querySelector('.canvas-inner')
      scroller.scrollTop = 260
      const beforePosts = [...document.querySelectorAll('.board-post')]
      const anchorEl = document.querySelector('.board-post[data-post-id="p-key-4"]') ?? beforePosts.at(-1)
      const anchorId = anchorEl?.getAttribute('data-post-id')
      const anchorTopBefore = Math.round(anchorEl?.getBoundingClientRect().top ?? -1)
      const arrival = structuredClone(snapshot)
      arrival.revision += 1
      arrival.board.push({
        ...postDefaults,
        id: 'p-key-8',
        sequence: 208,
        at: base + 90_000,
        type: 'worker_done',
        subject: '第 8 条关键交卷',
        body: '新到达的第 8 条独立派工交卷。',
        from: '@implementer',
        to: '@main',
        member: 'member',
        recipient: 'm-main',
        taskId: 'task-k-8',
        dispatchId: 'd-k-8',
        outcome: 'succeeded'
      })
      snapshot.revision = arrival.revision
      snapshot.board = arrival.board
      listeners.get('swarm.snapshot')(arrival)
      window.pushStatusOnlySnapshot()
      const afterPosts = [...document.querySelectorAll('.board-post')]
      const anchorAfter = document.querySelector(`.board-post[data-post-id="${anchorId}"]`)
      const banner = document.querySelector('.new-posts-banner')
      const res = {
        keyThreadsBefore,
        moreBtnText,
        beforeCount: beforePosts.length,
        afterCount: afterPosts.length,
        anchorPreserved: Boolean(anchorAfter),
        anchorTopBefore,
        anchorTopAfter: Math.round(anchorAfter?.getBoundingClientRect().top ?? -1),
        bannerVisible: Boolean(banner && !banner.hidden),
        bannerText: banner?.textContent ?? ''
      }
      saved.revision = snapshot.revision + 1
      snapshot.revision = saved.revision
      snapshot.board = saved.board
      listeners.get('swarm.snapshot')(saved)
      scroller.scrollTop = 0
      return res
    })
    assert(
      keyFreeze.keyThreadsBefore === 6 &&
        keyFreeze.moreBtnText === '另有 3 个已完成线程 · 查看全部' &&
        keyFreeze.afterCount === keyFreeze.beforeCount &&
        keyFreeze.anchorPreserved &&
        Math.abs(keyFreeze.anchorTopAfter - keyFreeze.anchorTopBefore) <= 1 &&
        keyFreeze.bannerVisible && keyFreeze.bannerText.includes('1 条新消息'),
      `key-mode 6-thread cap or scroll freeze failed: ${JSON.stringify(keyFreeze)}`
    )
    await page.click('.board-mode-seg .seg-btn[data-mode="all"]', { label: 'restore all mode' })
  }

  await page.click('#tab-progress', { label: 'open Project Overview for bottom worktrees fold' })
  await page.waitForSelector('#overview-worktrees-fold > summary')
  const foldClosed = await page.evaluate(() => document.querySelector('#overview-worktrees-fold')?.open === false)
  if (foldClosed) await page.click('#overview-worktrees-fold > summary', { label: 'expand overview worktrees fold' })
  await page.waitForSelector('.tree-root-card')
  await page.click('[data-action="toggle-retired"]', { label: 'expand retired members' })
  const memberChecks = await page.evaluate(() => {
    const mainRoot = document.querySelector('.tree-root-card')
    const mainText = mainRoot?.textContent ?? ''
    return {
      hasMainRoot: Boolean(mainRoot),
      mainReadOnly: mainText.includes('main 主控') && mainText.includes('只读协调') && mainText.includes('antigravity'),
      mainNoUnknownBadges: !mainText.includes('验证 未知') && !mainText.includes('终审 未知') && !mainText.includes('阶段未知'),
      childBranches: document.querySelectorAll('.tree-children .tree-branch').length,
      totalRows: document.querySelectorAll('.member-row').length,
      retiredRows: document.querySelectorAll('.member-row.is-retired').length,
      stateBadges: document.querySelectorAll('.member-row .member-state').length,
      memberActionGroups: document.querySelectorAll('.member-actions.glass-btn-group').length,
      hasBees: document.querySelectorAll('.bee-avatar').length > 0
    }
  })
  assert(
    memberChecks.hasMainRoot && memberChecks.mainReadOnly && memberChecks.mainNoUnknownBadges &&
      memberChecks.childBranches === 2 && memberChecks.totalRows === 5 &&
      memberChecks.retiredRows === 3 && memberChecks.stateBadges === 5 &&
      memberChecks.memberActionGroups === 5 && !memberChecks.hasBees,
    `members hierarchy tree check failed (${theme}): ${JSON.stringify(memberChecks)}`
  )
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
      const dot = pill?.querySelector('.live-pulse-dot')
      return {
        label: pill?.textContent?.trim() ?? '',
        tone: pill?.getAttribute('data-member-state') ?? '',
        borderStyle: pill ? getComputedStyle(pill).borderTopStyle : '',
        dotAnim: dot ? getComputedStyle(dot).animationName : 'none',
        pillAnim: pill ? getComputedStyle(pill).animationName : 'none',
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
      JSON.stringify([['工作中', 'working'], ['阻塞', 'blocked'], ['等待中', 'waiting'], ['执行者已回报', 'done']]) &&
      canvasTransitions[0]?.dotAnim === 'sw-live-dot' &&
      canvasTransitions[3]?.borderStyle === 'dashed' &&
      canvasTransitions[3]?.pillAnim === 'none' &&
      canvasTransitions.every((x) => x.hasPostBody && x.hasFocusBtn),
    `canvas member state transitions failed (${theme}): ${JSON.stringify(canvasTransitions)}`
  )
  await page.click('.worktree-card[data-slice-key="slice-a"] [data-action="worktree-inspect-evidence"]', { label: 'link worktree card to inspector' })
  const linkedSlice = await page.evaluate(() => document.querySelector('.inspector-evidence-card .inspector-slice-title')?.textContent ?? '')
  assert(linkedSlice === 'issue-1a', `worktree card should switch inspector to issue-1a, got ${linkedSlice}`)
  await assertCleanLayout(`canvas-members-1440-${theme}`)
  await capture(`canvas-members-1440-${theme}`, 1440, 860, scale1440)
  await page.click('[data-action="inspector-close"]', { label: 'close inspector after worktree link check' })

  if (theme === 'light') {
    await page.click('#tab-board', { label: 'check search input focus retention under snapshot push' })
    await page.waitForSelector('.search-input')
    const searchFocusKept = await page.evaluate(() => {
      const input = document.querySelector('.search-input')
      input.focus()
      window.pushStatusOnlySnapshot()
      const kept = document.activeElement === input
      const postElBefore = document.querySelector('.board-post[data-post-id="p-4"]')
      const next = structuredClone(snapshot)
      next.revision += 1
      next.roster.find((m) => m.key === 'member').engine = 'codex'
      snapshot.revision = next.revision
      listeners.get('swarm.snapshot')(next)
      const postElAfter = document.querySelector('.board-post[data-post-id="p-4"]')
      const chipAfter = postElAfter?.querySelector('.role-chip')?.textContent ?? ''
      const restore = structuredClone(snapshot)
      restore.revision += 1
      snapshot.revision = restore.revision
      listeners.get('swarm.snapshot')(restore)
      return { kept, reused: postElAfter === postElBefore, chipAfter }
    })
    assert(searchFocusKept.kept, 'Board search input lost focus on background snapshot push')
    assert(searchFocusKept.reused && searchFocusKept.chipAfter === '执行 · codex',
      `Board incremental role-chip update failed: ${JSON.stringify(searchFocusKept)}`)
  }

  await page.click('#tab-progress', { label: 'return to progress for 1024px check' })
  await setViewport(1024, 860)
  assert(await page.evaluate(() => document.querySelector('#inspector')?.hidden === true),
    `1024px progress tab defaults inspector closed (${theme})`)
  await page.click('.focus-task-card [data-action="progress-inspect-evidence"]', { label: 'open 1024px evidence third column' })
  await page.waitForSelector('.inspector-evidence-card')
  const midAudit = await page.evaluate(() => {
    const inspRect = document.querySelector('#inspector')?.getBoundingClientRect()
    return {
      inspectorWidth: Math.round(inspRect?.width ?? 0)
    }
  })
  assert(
    Math.abs(midAudit.inspectorWidth - 320) <= 2,
    `1024px tier check failed (${theme}): ${JSON.stringify(midAudit)}`
  )
  await assertCleanLayout(`canvas-1024-${theme}`)

  await page.click('#tab-board', { label: 'return to board for 840px strip + drawer check' })
  const scale840 = await setViewport(840, 860)
  const stripAudit = await page.evaluate(() => {
    const strip = document.querySelector('#situation-strip')
    const stripRect = strip?.getBoundingClientRect()
    const inspDisplay = getComputedStyle(document.querySelector('#inspector')).display
    return {
      stripDisplay: strip ? getComputedStyle(strip).display : 'none',
      stripHeight: Math.round(stripRect?.height ?? 0),
      inspDisplay
    }
  })
  assert(
    stripAudit.stripDisplay !== 'none' && stripAudit.stripHeight >= 44 && stripAudit.stripHeight <= 60 && stripAudit.inspDisplay === 'none',
    `840px situation strip check failed (${theme}): ${JSON.stringify(stripAudit)}`
  )
  await assertCleanLayout(`canvas-strip-840-${theme}`)
  await capture(`canvas-strip-840-${theme}`, 840, 860, scale840)

  await page.click('[data-action="strip-inspect-evidence"]', { label: 'open 840px inspector drawer' })
  const drawerOpenAudit = await page.evaluate(() => {
    const insp = document.querySelector('#inspector')
    return {
      openClass: document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') ?? false,
      inspDisplay: insp ? getComputedStyle(insp).display : 'none',
      inspWidth: Math.round(insp?.getBoundingClientRect().width ?? 0)
    }
  })
  assert(
    drawerOpenAudit.openClass && drawerOpenAudit.inspDisplay !== 'none' && Math.abs(drawerOpenAudit.inspWidth - 360) <= 2,
    `840px slide-over drawer check failed (${theme}): ${JSON.stringify(drawerOpenAudit)}`
  )
  await capture(`canvas-drawer-840-${theme}`, 840, 860, scale840)

  await page.press('body', 'Escape')
  const drawerClosedAudit = await page.evaluate(() => ({
    openClass: document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') ?? false,
    focusRestored: document.activeElement === document.querySelector('[data-action="strip-inspect-evidence"]')
  }))
  assert(
    !drawerClosedAudit.openClass && drawerClosedAudit.focusRestored,
    `840px Esc close & focus restoration failed (${theme}): ${JSON.stringify(drawerClosedAudit)}`
  )

  if (theme === 'light') {
    await page.click('#tab-progress', { label: 'test 840px worktrees fold drawer Esc focus restore after status snapshot' })
    const closed840 = await page.evaluate(() => document.querySelector('#overview-worktrees-fold')?.open === false)
    if (closed840) await page.click('#overview-worktrees-fold > summary')
    await page.waitForSelector('.worktree-card[data-slice-key="slice-a"] [data-action="worktree-inspect-evidence"]')
    await page.click('.worktree-card[data-slice-key="slice-a"] [data-action="worktree-inspect-evidence"]', { label: 'open drawer from worktree card' })
    await page.evaluate(() => window.pushStatusOnlySnapshot())
    await page.press('body', 'Escape')
    const memberFocusAfterPush = await page.evaluate(() => {
      const expected = document.querySelector('.worktree-card[data-slice-key="slice-a"] [data-action="worktree-inspect-evidence"]')
      return {
        openClass: document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') ?? false,
        focusRestored: document.activeElement === expected,
        activeTag: document.activeElement?.tagName ?? ''
      }
    })
    assert(
      !memberFocusAfterPush.openClass && memberFocusAfterPush.focusRestored,
      `840px worktrees fold drawer focus lost after status snapshot: ${JSON.stringify(memberFocusAfterPush)}`
    )

    const nonPstackCanvasNotice = await page.evaluate(() => {
      const saved = structuredClone(snapshot)
      const nonPstack = structuredClone(snapshot)
      nonPstack.revision += 1
      nonPstack.availability = 'non-pstack'
      nonPstack.orchestration = 'unknown'
      nonPstack.metrics = 'unknown'
      nonPstack.runs = []
      nonPstack.selectedRun = null
      nonPstack.slices = []
      snapshot.revision = nonPstack.revision
      listeners.get('swarm.snapshot')(nonPstack)
      const notice = document.querySelector('#source-notice')
      const res = { hidden: Boolean(notice?.hidden), text: notice?.textContent ?? '' }
      saved.revision = snapshot.revision + 1
      snapshot.revision = saved.revision
      listeners.get('swarm.snapshot')(saved)
      return res
    })
    assert(nonPstackCanvasNotice.hidden && !nonPstackCanvasNotice.text,
      `canvas non-pstack must not show source warning: ${JSON.stringify(nonPstackCanvasNotice)}`)

    const retiredNoSliceDrawer = await page.evaluate(() => {
      const saved = structuredClone(snapshot)
      const retiredNoSlice = structuredClone(snapshot)
      retiredNoSlice.revision += 1
      retiredNoSlice.selectedRun = 'retired'
      retiredNoSlice.slices = retiredNoSlice.slices.map((s) => ({ ...s, runScope: 'other' }))
      retiredNoSlice.alerts = []
      retiredNoSlice.externalAlerts = [{ slice: 'slice', kind: 'circuit', label: '演示工作树', reason: 'other-run' }]
      snapshot.revision = retiredNoSlice.revision
      listeners.get('swarm.snapshot')(retiredNoSlice)
      document.querySelector('#tab-progress')?.click()
      const progressExtBtn = document.querySelector('#content [data-action="toggle-external-alerts"]')
      const progressExtText = progressExtBtn?.textContent?.trim() ?? ''
      progressExtBtn?.click()
      const progressExtPanel = document.querySelector('.progress-external-panel')?.textContent ?? ''
      document.querySelector('#content [data-action="close-external-alerts"]')?.click()
      const btn = document.querySelector('[data-action="strip-inspect-evidence"]')
      const btnText = btn?.textContent ?? ''
      const btnDisabled = Boolean(btn?.disabled)
      btn?.click()
      const open = document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') ?? false
      const taskCount = document.querySelectorAll('#inspector .inspector-task-row').length
      const hasEmptyFocus = document.querySelector('#inspector')?.textContent?.includes('当前运行暂无可核对工作树') ?? false
      const hasForeignUnlock = Boolean(document.querySelector('#inspector .unlock-offer'))
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      const closed = !(document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') ?? false)
      const restored = document.activeElement === btn
      saved.revision = snapshot.revision + 1
      snapshot.revision = saved.revision
      listeners.get('swarm.snapshot')(saved)
      return { progressExtText, progressExtPanel, btnText, btnDisabled, open, taskCount, hasEmptyFocus, hasForeignUnlock, closed, restored }
    })
    assert(
      retiredNoSliceDrawer.progressExtText === '! 外部提醒 1' &&
        retiredNoSliceDrawer.progressExtPanel.includes('演示工作树') &&
        retiredNoSliceDrawer.btnText === '查看派工' && !retiredNoSliceDrawer.btnDisabled &&
        retiredNoSliceDrawer.open && retiredNoSliceDrawer.taskCount === 3 &&
        retiredNoSliceDrawer.hasEmptyFocus && !retiredNoSliceDrawer.hasForeignUnlock &&
        retiredNoSliceDrawer.closed && retiredNoSliceDrawer.restored,
      `840px retired run without current slice drawer check failed: ${JSON.stringify(retiredNoSliceDrawer)}`
    )
  }

  await setViewport(700, 860)
  await assertCleanLayout(`canvas-700-${theme}`)

  await navigate(`${URL}?theme=${theme}`)
  const narrowScale = await setViewport(280, 760)
  await page.waitForSelector('.progress-card')
  await assertCleanLayout(`sidebar-progress-280-${theme}`)

  const sidebarAudit = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('.swarm-tabs [role="tab"]')].map((b) => ({
      tab: b.getAttribute('data-tab'),
      selected: b.getAttribute('aria-selected')
    }))
    const stripEl = document.querySelector('#situation-strip')
    const stripDisplay = stripEl ? getComputedStyle(stripEl).display : 'none'
    const inspEl = document.querySelector('#inspector')
    const inspDisplay = inspEl ? getComputedStyle(inspEl).display : 'none'
    const openCanvasBtn = document.querySelector('#open-canvas')
    const focusUnlockVisible = [...document.querySelectorAll('.focus-root-cause .unlock-offer')].some((el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    })
    const queueUnlockCount = document.querySelectorAll('.delivery-queue-row .unlock-offer').length
    const shellText = [
      document.querySelector('.breadcrumb-actions')?.textContent ?? '',
      document.querySelector('#live-pill')?.textContent ?? '',
      document.querySelector('.swarm-tabs')?.textContent ?? ''
    ].join(' ')
    const allow = new Set(['Gate', 'HEAD', 'PR', 'CI', 'L1', 'L2', 'L3', 'SVG', 'Pstack', 'Swarm'])
    const badEnglish = [...shellText.matchAll(/\b[A-Za-z]{3,}\b/g)].map((m) => m[0]).filter((w) => !allow.has(w))
    return {
      tabs,
      stripHidden: stripEl?.hidden === true,
      stripDisplay,
      inspDisplay,
      hasOpenCanvas: Boolean(openCanvasBtn && !openCanvasBtn.disabled),
      hasHeaderActionGroup: Boolean(document.querySelector('.header-action-group.glass-btn-group')),
      focusUnlockVisible,
      queueUnlockCount,
      progressCards: document.querySelectorAll('.progress-card').length,
      passedRows: document.querySelectorAll('.progress-row-passed').length,
      badEnglish
    }
  })
  assert(
    JSON.stringify(sidebarAudit.tabs) === JSON.stringify([
      { tab: 'progress', selected: 'true' },
      { tab: 'board', selected: 'false' }
    ]),
    `sidebar 2-tab structure mismatch (${theme}): ${JSON.stringify(sidebarAudit.tabs)}`
  )
  assert(sidebarAudit.stripHidden && sidebarAudit.stripDisplay === 'none' && sidebarAudit.inspDisplay === 'none',
    `280px sidebar progress tab with items must hide duplicate situation strip and keep inspector collapsed (${theme}): ${JSON.stringify(sidebarAudit)}`)
  assert(sidebarAudit.hasOpenCanvas && sidebarAudit.hasHeaderActionGroup,
    `sidebar must expose enabled #open-canvas inside .header-action-group.glass-btn-group (${theme})`)
  assert(sidebarAudit.focusUnlockVisible && sidebarAudit.queueUnlockCount === 0,
    `focus card must show direct unlock while queue rows have zero unlock buttons (${theme}): ${JSON.stringify(sidebarAudit)}`)
  assert(sidebarAudit.progressCards >= 1 && sidebarAudit.passedRows >= 1,
    `sidebar progress ledger check failed (${theme}): ${JSON.stringify(sidebarAudit)}`)
  assert(sidebarAudit.badEnglish.length === 0, `sidebar shell English leak (${theme}): ${sidebarAudit.badEnglish.join(', ')}`)
  await page.click('.progress-card [data-action="toggle-causal-chain"]', { label: 'expand 280px sidebar causal chain' })
  await page.waitForSelector('.causal-chain')
  await assertCleanLayout(`sidebar-progress-chain-280-${theme}`)
  await capture(`sidebar-progress-280-${theme}`, 280, 760, narrowScale)

  for (const w of [240, 272, 320, 400, 480]) {
    await setViewport(w, 760)
    await assertCleanLayout(`sidebar-w${w}-${theme}`)
  }

  if (theme === 'light') {
    await page.evaluate(() => {
      const saved = structuredClone(snapshot)
      window.__savedDoubleDigitSnap = saved
      const dense = structuredClone(snapshot)
      dense.revision += 1
      for (let i = 1; i <= 8; i += 1) {
        dense.slices.push({
          ...dense.slices[2],
          key: 'slice-dense-' + i,
          label: 'issue-d' + i,
          head: '90a43b0' + i
        })
      }
      for (let i = 1; i <= 15; i += 1) {
        dense.board.push({
          ...postDefaults,
          id: 'p-dense-' + i,
          sequence: 300 + i,
          at: base - i * 1000,
          type: 'message',
          subject: '双位数计数测试 #' + i,
          body: '验证窄侧栏双位数计数不裁切。',
          from: '@implementer',
          to: '@main',
          member: 'member',
          recipient: 'm-main',
          taskId: 'task-3',
          dispatchId: 'd-3',
          outcome: null
        })
      }
      snapshot.revision = dense.revision
      listeners.get('swarm.snapshot')(dense)
    })
    for (const w of [240, 272]) {
      await setViewport(w, 760)
      const tabFit = await page.evaluate(() => {
        const tabs = document.querySelector('.swarm-tabs')
        const boardCount = document.querySelector('#count-board')
        const tabsRect = tabs?.getBoundingClientRect()
        const countRect = boardCount?.getBoundingClientRect()
        return {
          progress: document.querySelector('#count-progress')?.textContent ?? '',
          board: boardCount?.textContent ?? '',
          scrollWidth: tabs?.scrollWidth ?? 0,
          clientWidth: tabs?.clientWidth ?? 0,
          rightDelta: countRect && tabsRect ? Math.round((countRect.right - tabsRect.right) * 10) / 10 : 999
        }
      })
      assert(
        tabFit.progress === '10' && tabFit.board === '20' && tabFit.scrollWidth <= tabFit.clientWidth + 1 && tabFit.rightDelta <= 0,
        `narrow ${w}px double-digit tab bar clipped: ${JSON.stringify(tabFit)}`
      )
      await assertCleanLayout(`sidebar-dense-tabs-w${w}-${theme}`)
    }
    await page.evaluate(() => {
      const saved = window.__savedDoubleDigitSnap
      delete window.__savedDoubleDigitSnap
      saved.revision = snapshot.revision + 1
      snapshot.revision = saved.revision
      listeners.get('swarm.snapshot')(saved)
    })
  }

  await setViewport(1024, 760)
  await page.evaluate(() => {
    document.querySelector('.focus-task-card [data-action="progress-inspect-evidence"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('.focus-task-card [data-action="progress-inspect-evidence"]', { label: 'open 1024px sidebar evidence third column' })
  await page.waitForSelector('.inspector-evidence-card')
  const wideSidebarCheck = await page.evaluate(() => {
    const inspEl = document.querySelector('#inspector')
    return {
      inspDisplay: inspEl ? getComputedStyle(inspEl).display : 'none',
      inspWidth: Math.round(inspEl?.getBoundingClientRect().width ?? 0)
    }
  })
  assert(wideSidebarCheck.inspDisplay !== 'none' && Math.abs(wideSidebarCheck.inspWidth - 320) <= 2,
    `dragging sidebar wide to 1024px must expand on-demand 320px inspector (${theme}): ${JSON.stringify(wideSidebarCheck)}`)
  await assertCleanLayout(`sidebar-w1024-${theme}`)
  await page.click('[data-action="inspector-close"]', { label: 'close 1024px inspector before returning to 280px' })

  await setViewport(280, 760)
  await page.evaluate(() => {
    document.querySelector('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]', { label: 'open 280px sidebar evidence drawer from pending card' })
  await page.waitForSelector('.inspector-evidence-card')
  const sidebarDrawerAudit = await page.evaluate(() => {
    const insp = document.querySelector('#inspector')
    return {
      openClass: document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') ?? false,
      inspWidth: Math.round(insp?.getBoundingClientRect().width ?? 0),
      rows: document.querySelectorAll('.inspector-evidence-card .inspector-dl dt').length,
      hasUnlock: Boolean(document.querySelector('.inspector-evidence-actions .unlock-offer')),
      hasOpenCanvasLink: Boolean(document.querySelector('[data-action="inspector-open-canvas"]')),
      hasBack: Boolean(document.querySelector('[data-action="inspector-back"]'))
    }
  })
  assert(
    sidebarDrawerAudit.openClass && sidebarDrawerAudit.inspWidth <= 280 &&
      sidebarDrawerAudit.rows === 5 && sidebarDrawerAudit.hasUnlock &&
      sidebarDrawerAudit.hasOpenCanvasLink && sidebarDrawerAudit.hasBack,
    `280px sidebar evidence drawer check failed (${theme}): ${JSON.stringify(sidebarDrawerAudit)}`
  )
  await assertCleanLayout(`sidebar-drawer-280-${theme}`)
  await capture(`sidebar-drawer-280-${theme}`, 280, 760, narrowScale)

  await page.click('[data-action="inspector-back"]', { label: 'view task list inside 280px sidebar drawer' })
  await page.waitForSelector('.inspector-task-row')
  const sidebarTaskAudit = await page.evaluate(() => ({
    count: document.querySelector('.inspector-tasks .inspector-count')?.textContent?.trim() ?? '',
    badges: [...document.querySelectorAll('.inspector-task-row .sb-badge')].map((el) => ({
      text: el.textContent?.trim() ?? '',
      palette: el.getAttribute('data-palette') ?? ''
    }))
  }))
  assert(
    sidebarTaskAudit.count === '2 / 3 完成 · 1 需处理' &&
      sidebarTaskAudit.badges.length === 3 &&
      sidebarTaskAudit.badges[0]?.palette === 'pass' &&
      sidebarTaskAudit.badges[2]?.palette === 'circuit',
    `280px sidebar drawer task groups check failed (${theme}): ${JSON.stringify(sidebarTaskAudit)}`
  )

  await page.press('body', 'Escape')
  const sidebarEscAudit = await page.evaluate(() => ({
    openClass: document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') ?? false,
    focusRestored: document.activeElement === document.querySelector('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
  }))
  assert(!sidebarEscAudit.openClass && sidebarEscAudit.focusRestored,
    `280px sidebar drawer Esc close & focus restore failed (${theme}): ${JSON.stringify(sidebarEscAudit)}`)

  await page.waitForSelector('#overview-worktrees-fold > summary')
  if (await page.evaluate(() => document.querySelector('#overview-worktrees-fold')?.open === false)) {
    await page.click('#overview-worktrees-fold > summary', { label: 'expand 280px sidebar overview worktrees fold' })
  }
  await page.waitForSelector('.tree-root-card')
  if (theme === 'light') {
    await setViewport(240, 760)
    const mainSearchAudit = await page.evaluate(async () => {
      const input = document.querySelector('.members-view .search-input')
      const results = []
      for (const q of ['主控', '只读协调', 'ea9317a0']) {
        input.value = q
        input.dispatchEvent(new Event('input', { bubbles: true }))
        const root = document.querySelector('.tree-root-card')
        const text = root?.textContent ?? ''
        const jumpBtn = root?.querySelector('.worktree-jump-btn')
        const beforeFocus = window.proof.focused
        jumpBtn?.click()
        await Promise.resolve()
        const inner = document.querySelector('.canvas-inner')
        const overflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth ||
          (inner ? inner.scrollWidth > inner.clientWidth + 1 : false)
        results.push({
          q,
          hasAntigravity: text.includes('主管 · antigravity') && text.includes('等待中'),
          noUnattached: !text.includes('主控会话未附着'),
          jumpFocused: window.proof.focused === beforeFocus + 1,
          overflowX
        })
      }
      input.value = ''
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return results
    })
    assert(
      mainSearchAudit.every((r) => r.hasAntigravity && r.noUnattached && r.jumpFocused && !r.overflowX),
      `240px sidebar main search coordinator attachment check failed: ${JSON.stringify(mainSearchAudit)}`
    )
    await setViewport(280, 760)
  }
  await assertCleanLayout(`sidebar-members-280-${theme}`)
  await capture(`sidebar-members-280-${theme}`, 280, 760, narrowScale)

  await page.click('#tab-board', { label: 'open 280px sidebar Board tab' })
  await page.waitForSelector('.board-post')
  assert(
    await page.evaluate(() => {
      const strip = document.querySelector('#situation-strip')
      return Boolean(strip && !strip.hidden && getComputedStyle(strip).display !== 'none')
    }),
    `280px sidebar board tab must display #situation-strip (${theme})`
  )
  const sidebarBoardCheck = await page.evaluate(() => ({
    keyPostCount: document.querySelectorAll('.board-post').length,
    hasTruncatedTag: [...document.querySelectorAll('.board-post button')]
      .some((button) => button.textContent === '已截断 · 查看完整内容'),
    submittedOutcomes: [...document.querySelectorAll('.board-post .outcome-pill.is-submitted')].map((el) => ({
      text: el.textContent?.trim() ?? '',
      icon: el.querySelector('svg')?.dataset.icon,
      bg: getComputedStyle(el).backgroundColor,
      fg: getComputedStyle(el).color,
      borderStyle: getComputedStyle(el).borderTopStyle,
      anim: getComputedStyle(el).animationName
    })),
    neutralOutcomes: [...document.querySelectorAll('.board-post .outcome-pill.is-neutral')].map((el) => ({
      bg: getComputedStyle(el).backgroundColor,
      fg: getComputedStyle(el).color
    }))
  }))
  assert(
    sidebarBoardCheck.keyPostCount >= 2 && sidebarBoardCheck.hasTruncatedTag && sidebarBoardCheck.submittedOutcomes.length >= 1,
    `sidebar board handoffs check failed (${theme}): ${JSON.stringify(sidebarBoardCheck)}`
  )
  for (const c of sidebarBoardCheck.submittedOutcomes) {
    assert(c.text === '执行者已回报' && c.icon === 'reported', `expected a reported SVG badge, got ${JSON.stringify(c)}`)
    assert(c.borderStyle === 'dashed', `expected dashed border on submitted outcome pill, got ${c.borderStyle}`)
    assert(c.anim === 'none', `expected static submitted outcome pill, got anim ${c.anim}`)
    await assertNotGreenRgb(c.bg, `sidebar submitted outcome bg (${theme})`)
    await assertNotGreenRgb(c.fg, `sidebar submitted outcome fg (${theme})`)
    const bgRgb = await resolveColorRgba(c.bg, `sidebar submitted outcome bg (${theme})`)
    const fgRgb = await resolveColorRgba(c.fg, `sidebar submitted outcome fg (${theme})`)
    assert(contrastRatio(fgRgb, bgRgb) >= 4.5, `sidebar submitted outcome contrast < 4.5 (${theme})`)
  }
  for (const c of sidebarBoardCheck.neutralOutcomes) {
    await assertNotGreenRgb(c.bg, `sidebar neutral outcome bg (${theme})`)
    await assertNotGreenRgb(c.fg, `sidebar neutral outcome fg (${theme})`)
  }
  await assertCleanLayout(`sidebar-board-280-${theme}`)
  await capture(`sidebar-board-280-${theme}`, 280, 760, narrowScale)
  await page.click('.board-mode-seg .seg-btn[data-mode="all"]', { label: 'switch sidebar board to all handoffs' })
  const allCount = await page.evaluate(() => document.querySelectorAll('.board-post').length)
  assert(allCount === 5, `expected 5 total handoffs in sidebar, got ${allCount}`)
  await assertCleanLayout(`sidebar-board-all-280-${theme}`)
  await setViewport(240, 760)
  await assertCleanLayout(`sidebar-board-all-240-${theme}`)
  await setViewport(280, 760)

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

await auditWarmLightTheme('canvas-progress-1440-light-warm', `${URL}canvas?theme=light-warm`, 1440, 860, 'canvas-progress-1440-light-warm')
await auditWarmLightTheme('sidebar-progress-280-light-warm', `${URL}?theme=light-warm`, 280, 760, 'sidebar-progress-280-light-warm', true)

async function assertSummaryBarContrast(label) {
  const sample = await page.evaluate(() => {
    const bar = document.querySelector('.progress-summary-bar')
    if (!bar) return null
    const barBg = getComputedStyle(bar).backgroundColor
    const items = []
    for (const pill of bar.querySelectorAll('.progress-filter-pill')) {
      const pressed = pill.getAttribute('aria-pressed') === 'true'
      const bg = pressed ? getComputedStyle(pill).backgroundColor : barBg
      for (const el of pill.querySelectorAll('.progress-summary-label, .progress-summary-num')) {
        items.push({ cls: el.className, text: el.textContent?.trim() ?? '', fg: getComputedStyle(el).color, bg })
      }
    }
    const mainLabel = bar.querySelector('.progress-main-indicator .progress-main-label')
    if (mainLabel) {
      items.push({ cls: 'progress-main-label', text: mainLabel.textContent?.trim() ?? '', fg: getComputedStyle(mainLabel).color, bg: barBg })
    }
    const extBtn = bar.querySelector('.progress-external-btn')
    if (extBtn) {
      items.push({ cls: 'progress-external-btn', text: extBtn.textContent?.trim() ?? '', fg: getComputedStyle(extBtn).color, bg: getComputedStyle(extBtn).backgroundColor })
    }
    return { items }
  })
  assert(sample && sample.items.length >= 8, `${label}: expected .progress-summary-bar filter pills and indicators`)
  for (const item of sample.items) {
    const bgRgb = await resolveColorRgba(item.bg, `${label} ${item.cls} (${item.text}) bg`)
    const fgRgb = await resolveColorRgba(item.fg, `${label} ${item.cls} (${item.text}) fg`)
    const ratio = contrastRatio(fgRgb, bgRgb)
    assert(ratio >= 4.5, `${label}: ${item.cls} (${item.text}) contrast ${ratio.toFixed(2)} < 4.5 (${item.fg} on ${item.bg})`)
  }
}

await navigate(`${URL}?scenario=open-question&theme=light`)
await setViewport(280, 760)
await page.waitForSelector('.focus-task-card')
const openQuestionAudit = await page.evaluate(() => ({
  pillText: document.querySelector('#live-pill')?.textContent?.trim() ?? '',
  pillTone: document.querySelector('#live-pill')?.getAttribute('data-tone') ?? '',
  stripHidden: document.querySelector('#situation-strip')?.hidden === true,
  contextText: document.querySelector('.progress-summary-bar')?.textContent?.trim() ?? '',
  hasQueue: Boolean(document.querySelector('.delivery-queue')),
  cardText: document.querySelector('.focus-task-card')?.textContent ?? '',
  hasQuoteSummary: Boolean(document.querySelector('.focus-task-card .progress-summary.is-quote')),
  jumpLabel: document.querySelector('.focus-task-card [data-action="open-intervention-board"]')?.textContent?.trim() ?? ''
}))
assert(
  openQuestionAudit.pillText === '待回复' && openQuestionAudit.pillTone === 'warn' &&
    openQuestionAudit.stripHidden && !openQuestionAudit.hasQueue &&
    openQuestionAudit.contextText.includes('等你决定 · 1 项') &&
    openQuestionAudit.cardText.includes('请确认旧版回调字段是否继续保留？') &&
    openQuestionAudit.hasQuoteSummary &&
    openQuestionAudit.jumpLabel === '查看提问',
  `open-question triage check failed: ${JSON.stringify(openQuestionAudit)}`
)
await page.click('.focus-task-card [data-action="open-intervention-board"]', { label: 'jump from open question focus card to board' })
await page.waitForSelector('.board-post[data-post-id="p-ask-open"]')
const questionJumpAudit = await page.evaluate(() => ({
  boardSelected: document.querySelector('#tab-board')?.getAttribute('aria-selected') === 'true',
  stripVisible: document.querySelector('#situation-strip')?.hidden === false,
  filterText: document.querySelector('.filter-active-row')?.textContent ?? '',
  postVisible: Boolean(document.querySelector('.board-post[data-post-id="p-ask-open"]'))
}))
assert(
  questionJumpAudit.boardSelected && questionJumpAudit.stripVisible && questionJumpAudit.filterText.includes('核对旧版回调字段兼容') && questionJumpAudit.postVisible,
  `open-question board jump failed: ${JSON.stringify(questionJumpAudit)}`
)
await assertCleanLayout('sidebar-open-question-board-280-light')

for (const theme of ['light', 'dark', 'light-warm']) {
  await navigate(`${URL}canvas?scenario=layered&theme=${theme}`)
  const scale1440 = await setViewport(1440, 1040)
  await page.waitForSelector('.progress-summary-bar')
  await page.waitForSelector('.progress-row-active')

  const layeredWide = await page.evaluate(() => {
    const filterPills = [...document.querySelectorAll('.progress-filter-pill')].map((el) => ({
      key: el.getAttribute('data-progress-filter') ?? '',
      text: el.textContent?.trim() ?? '',
      pressed: el.getAttribute('aria-pressed') ?? ''
    }))
    const pendingRows = [...document.querySelectorAll('.progress-tier-pending .delivery-queue-row')]
    const activeRows = [...document.querySelectorAll('.progress-tier-active .progress-row-active')]
    const passedRow = document.querySelector('.progress-tier-passed .progress-row-passed')
    const focusCard = document.querySelector('.focus-task-card')
    return {
      filterPills,
      mainIndicator: document.querySelector('.progress-main-indicator')?.textContent?.trim() ?? '',
      externalBtn: document.querySelector('.progress-external-btn')?.textContent?.trim() ?? '',
      tierCountBubbles: document.querySelectorAll('.progress-tier-count').length,
      pendingCount: pendingRows.length,
      activeCount: activeRows.length,
      passedCount: document.querySelectorAll('.progress-tier-passed .progress-row-passed').length,
      passedText: passedRow?.textContent?.trim() ?? '',
      archivedToggle: document.querySelector('.progress-archived-toggle')?.textContent?.trim() ?? '',
      activeTexts: activeRows.map((el) => el.textContent?.trim() ?? ''),
      activeJumpCount: document.querySelectorAll('.progress-tier-active [data-action="progress-row-jump"]').length,
      activeHasTree: Boolean(document.querySelector('.progress-tier-active .delivery-tree')),
      focusCount: document.querySelectorAll('.focus-task-card').length,
      unbound: focusCard?.dataset.postId === 'p-layered-esc' && document.querySelector('#inspector')?.hidden === true,
      focusText: focusCard?.textContent ?? ''
    }
  })
  assert(
    JSON.stringify(layeredWide.filterPills) === JSON.stringify([
      { key: 'all', text: '全部8', pressed: 'true' },
      { key: 'pending', text: '待处理3', pressed: 'false' },
      { key: 'active', text: '进行中3', pressed: 'false' },
      { key: 'passed', text: '已通过 / 执行者已回报1', pressed: 'false' }
    ]) &&
      layeredWide.mainIndicator === 'main 主控会话可识别' &&
      layeredWide.externalBtn === '! 外部提醒 2' &&
      layeredWide.tierCountBubbles === 0 &&
      layeredWide.pendingCount === 3 && layeredWide.activeCount === 3 && layeredWide.passedCount === 1 &&
      layeredWide.focusCount === 1 && layeredWide.unbound &&
      layeredWide.passedText.includes('PR #34') &&
      layeredWide.archivedToggle.includes('已归档 / 历史') && layeredWide.archivedToggle.includes('1') &&
      layeredWide.activeJumpCount === 2 &&
      !layeredWide.activeHasTree &&
      layeredWide.activeTexts.some((t) => t.includes('issue-35-ui') && t.includes('首页分层布局与窄栏适配') && t.includes('实现中 (antigravity · 第2次) · 提交 ee55ff66 · 最近进展 3 分钟前')) &&
      layeredWide.activeTexts.some((t) => t.includes('issue-35-rev') && t.includes('跨家族终审核验') && t.includes('第 2 轮复审中 (codex) · 验证通过 1122aabb · 已等待 18 分钟')) &&
      layeredWide.activeTexts.some((t) => t.includes('issue-35-wait') && t.includes('等待 CI · PR #36 · 提交 3344ccdd · 已等待 26 分钟')),
    `layered canvas audit failed (${theme}): ${JSON.stringify(layeredWide)}`
  )
  await page.click('.delivery-queue-row[data-slice-key="slice-ci-old"] [data-action="select-progress-slice"]', { label: 'inspect ci-unconfirmed pending item in focus card' })
  await page.click('.focus-task-card[data-slice-key="slice-ci-old"] [data-action="progress-inspect-evidence"]', { label: 'open ci-unconfirmed evidence' })
  await page.waitForSelector('.inspector-evidence-card')
  const ciCheck = await page.evaluate(() => {
    const card = document.querySelector('.focus-task-card[data-slice-key="slice-ci-old"]')
    const tree = card?.querySelector('.delivery-tree')?.textContent ?? ''
    const evidence = document.querySelector('.inspector-evidence-card')?.textContent ?? ''
    return { text: card?.textContent ?? '', tree, evidence }
  })
  assert(
    ciCheck.text.includes('CI 结果待确认') && ciCheck.text.includes('PR #35') &&
      ciCheck.text.includes('主要取舍') && ciCheck.text.includes('未查证') &&
      ciCheck.tree.includes('CI 结果待确认') && !ciCheck.tree.includes('✓ 已验审') && !ciCheck.tree.includes('CI 已就绪') &&
      ciCheck.evidence.includes('issue-35-ci'),
    `layered ci-unconfirmed focus sync failed (${theme}): ${JSON.stringify(ciCheck)}`
  )
  await page.evaluate(() => {
    document.querySelector('.delivery-queue-row[data-slice-key="slice-q"] [data-action="select-progress-slice"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('.delivery-queue-row[data-slice-key="slice-q"] [data-action="select-progress-slice"]', { label: 'select question item into focus card' })
  assert(
    await page.evaluate(() =>
      Boolean(document.querySelector('.focus-task-card[data-slice-key="slice-q"] .progress-summary.is-quote')) &&
      !document.querySelector('.focus-task-card[data-slice-key="slice-q"] .pr-tag')
    ),
    `layered question focus card check failed (${theme})`
  )
  await assertSummaryBarContrast(`canvas-layered-1440-${theme}`)
  await assertCleanLayout(`canvas-layered-1440-${theme}`)
  await capture(`canvas-layered-1440-${theme}`, 1440, 1040, scale1440)

  if (theme === 'light') {
    await page.click('.progress-external-btn', { label: 'expand external alerts panel from baseline indicator' })
    const extPanelText = await page.evaluate(() => document.querySelector('.progress-external-panel')?.textContent ?? '')
    assert(extPanelText.includes('issue-39-ext') && extPanelText.includes('不属于本运行') &&
      extPanelText.includes('独立验收工作树') && extPanelText.includes('自动重试已暂停（未关联运行）'),
      `external alerts panel failed to expand: ${extPanelText}`)
    await page.click('[data-action="close-external-alerts"]', { label: 'collapse external alerts panel' })
    assert(await page.evaluate(() => !document.querySelector('.progress-external-panel')), 'external alerts panel should collapse')

    await page.click('.progress-filter-pill[data-progress-filter="active"]', { label: 'filter progress to active tier only' })
    const activeFilterAudit = await page.evaluate(() => ({
      pressed: document.querySelector('.progress-filter-pill[data-progress-filter="active"]')?.getAttribute('aria-pressed'),
      pending: document.querySelectorAll('.progress-tier-pending').length,
      active: document.querySelectorAll('.progress-tier-active .progress-row-active').length,
      passed: document.querySelectorAll('.progress-tier-passed').length
    }))
    assert(
      activeFilterAudit.pressed === 'true' && activeFilterAudit.pending === 0 &&
        activeFilterAudit.active === 3 && activeFilterAudit.passed === 0,
      `clickable progress filter failed: ${JSON.stringify(activeFilterAudit)}`
    )
    await page.click('.progress-filter-pill[data-progress-filter="all"]', { label: 'reset progress filter to all' })

    const beforeJumpFocus = await page.evaluate(() => window.proof.focused)
    await page.click('.progress-row-active[data-slice-key="slice-impl"] [data-action="progress-row-jump"]', { label: 'click >_ terminal shortcut without changing focus card' })
    const afterJumpAudit = await page.evaluate((prev) => ({
      focusedDelta: window.proof.focused - prev,
      stillCompact: Boolean(document.querySelector('.progress-row-active[data-slice-key="slice-impl"]'))
    }), beforeJumpFocus)
    assert(
      afterJumpAudit.focusedDelta === 1 && afterJumpAudit.stillCompact,
      `>_ terminal shortcut check failed: ${JSON.stringify(afterJumpAudit)}`
    )

    await page.click('.progress-row-active[data-slice-key="slice-impl"] [data-action="select-progress-slice"]', { label: 'inspect an implementation before its checks start' })
    await page.click('.focus-task-card[data-slice-key="slice-impl"] [data-action="progress-inspect-evidence"]', { label: 'open initial evidence card' })
    await page.waitForSelector('.inspector-evidence-card')
    const initialEvidence = await page.evaluate(() => ({
      tree: document.querySelector('.focus-task-card[data-slice-key="slice-impl"] .focus-tree-section')?.textContent ?? '',
      hasFutureReview: Boolean(document.querySelector('.focus-task-card[data-slice-key="slice-impl"] .tree-rail[data-stage-phase="review"]')),
      inspector: document.querySelector('.inspector-evidence-card')?.textContent ?? ''
    }))
    assert(
      initialEvidence.tree.includes('实现') && initialEvidence.tree.includes('提交后运行本地验证') &&
        !initialEvidence.hasFutureReview &&
        initialEvidence.inspector.includes('提交后检查') && initialEvidence.inspector.includes('本版尚未送审'),
      `initial evidence labels: ${JSON.stringify(initialEvidence)}`
    )

    const beforeRefresh = await page.evaluate(() => ({
      snapTime: document.querySelector('#snapshot-time')?.textContent?.trim() ?? '',
      activeMeta: [...document.querySelectorAll('.progress-row-active .delivery-queue-meta')].map((el) => el.textContent?.trim() ?? ''),
      selectedId: document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') ?? ''
    }))
    await page.click('#refresh', { label: 'refresh panel to prove real progress times and manual selection stay unchanged' })
    await page.waitForFunction((prev) => !document.querySelector('#refresh').disabled &&
      (document.querySelector('#snapshot-time')?.textContent?.trim() ?? '') !== prev, beforeRefresh.snapTime)
    const afterRefresh = await page.evaluate(() => ({
      snapTime: document.querySelector('#snapshot-time')?.textContent?.trim() ?? '',
      activeMeta: [...document.querySelectorAll('.progress-row-active .delivery-queue-meta')].map((el) => el.textContent?.trim() ?? ''),
      selectedId: document.querySelector('.focus-task-card')?.getAttribute('data-slice-key') ?? ''
    }))
    assert(
      afterRefresh.snapTime !== beforeRefresh.snapTime &&
        afterRefresh.selectedId === 'slice-impl' &&
        JSON.stringify(afterRefresh.activeMeta) === JSON.stringify(beforeRefresh.activeMeta) &&
        !afterRefresh.activeMeta.some((t) => t.includes('刚刚')),
      `panel refresh altered task progress times or manual selection: ${JSON.stringify({ beforeRefresh, afterRefresh })}`
    )

    await page.evaluate(() => {
      document.querySelector('.progress-row-active[data-slice-key="slice-ci-wait"] [data-action="select-progress-slice"]')?.scrollIntoView({ block: 'center' })
    })
    await page.click('.progress-row-active[data-slice-key="slice-ci-wait"] [data-action="select-progress-slice"]', { label: 'select compact active row into focus card' })
    const focusedActive = await page.evaluate(() => {
      const card = document.querySelector('.focus-task-card[data-slice-key="slice-ci-wait"]')
      const tree = card?.querySelector('.delivery-tree')?.textContent ?? ''
      const collapse = card?.querySelector('[data-action="collapse-task-detail"]')?.textContent?.trim() ?? ''
      return { focused: Boolean(card), tree, collapse }
    })
    assert(
      focusedActive.focused && focusedActive.tree.includes('等待 CI') && focusedActive.tree.includes('PR #36') && focusedActive.collapse === '收起详情',
      `focusing active row failed: ${JSON.stringify(focusedActive)}`
    )
    await page.evaluate(() => window.pushStatusOnlySnapshot())
    assert(
      await page.evaluate(() => Boolean(document.querySelector('.focus-task-card[data-slice-key="slice-ci-wait"]'))),
      'selected active focus card must stay selected across incremental snapshot push'
    )
    await page.click('.focus-task-card [data-action="collapse-task-detail"]', { label: 'collapse focus card detail' })
    assert(
      await page.evaluate(() => !document.querySelector('.focus-task-card') && Boolean(document.querySelector('.focus-collapsed-bar'))),
      'collapsing focus card must show restore bar'
    )
    await page.evaluate(() => window.pushStatusOnlySnapshot())
    assert(
      await page.evaluate(() => !document.querySelector('.focus-task-card') && Boolean(document.querySelector('.focus-collapsed-bar'))),
      'collapsed focus card must stay collapsed across incremental snapshot push'
    )
    await page.click('[data-action="expand-task-detail"]', { label: 'restore collapsed focus card' })
    await page.click('.progress-filter-pill[data-progress-filter="active"]', { label: 'set filter before switching run' })
    await page.selectOption('#run', 'retired')
    await page.selectOption('#run', 'active')
    assert(
      await page.evaluate(() =>
        document.querySelector('.progress-filter-pill[data-progress-filter="all"]')?.getAttribute('aria-pressed') === 'true' &&
        Boolean(document.querySelector('.focus-task-card'))
      ),
      'switching run must reset progress filter and task selection'
    )

    for (const w of [1024, 840, 700]) {
      await setViewport(w, 860)
      await assertCleanLayout(`canvas-layered-w${w}-${theme}`)
    }
  }

  await navigate(`${URL}?scenario=layered&theme=${theme}`)
  const scale280 = await setViewport(280, 760)
  await page.waitForSelector('.delivery-queue-compact-bar')
  const sidebarQueue = await page.evaluate(() => {
    const toggle = document.querySelector('[data-action="toggle-queue-collapse"]')
    if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click()
    const body = document.querySelector('.delivery-queue-body')
    return { hidden: body?.hidden, active: body?.querySelectorAll('.progress-row-active').length }
  })
  assert(sidebarQueue.hidden === false && sidebarQueue.active === 3, `sidebar queue did not expand: ${JSON.stringify(sidebarQueue)}`)
  await assertSummaryBarContrast(`sidebar-layered-280-${theme}`)
  await assertCleanLayout(`sidebar-layered-280-${theme}`)
  await capture(`sidebar-layered-280-${theme}`, 280, 760, scale280)

  if (theme === 'light') {
    await page.waitForSelector('#overview-worktrees-fold > summary')
    if (await page.evaluate(() => document.querySelector('#overview-worktrees-fold')?.open === false)) {
      await page.click('#overview-worktrees-fold > summary', { label: 'open sidebar worktrees fold' })
    }
    await page.click('.external-alerts-section [data-action="toggle-external-alerts"]', { label: 'open sidebar external alerts' })
    const rows = await page.evaluate(() => [...document.querySelectorAll('.external-alert-row')].map((row) => row.textContent))
    assert(rows.some((text) => text.includes('issue-39-ext') && text.includes('不属于本运行')) &&
      rows.some((text) => text.includes('独立验收工作树') && text.includes('未关联运行')),
      `sidebar external alert origins missing: ${JSON.stringify(rows)}`)
    await page.click('#overview-worktrees-fold > summary', { label: 'collapse sidebar worktrees fold' })
    await page.evaluate(() => {
      document.querySelector('.focus-task-card')?.scrollIntoView({ block: 'start' })
    })
    await capture('sidebar-layered-tiers-280-light', 280, 760, scale280)
    await page.evaluate(() => {
      const inner = document.querySelector('.canvas-inner')
      if (inner) inner.scrollTop = 0
    })
    const scale240 = await setViewport(240, 760)
    await assertCleanLayout('sidebar-layered-240-light')
    await capture('sidebar-layered-240-light', 240, 760, scale240)
    for (const w of [272, 320, 400, 480]) {
      await setViewport(w, 760)
      await assertCleanLayout(`sidebar-layered-w${w}-light`)
    }
    await setViewport(240, 760)
    await page.click('.delivery-queue-row[data-post-id="p-layered-esc"] [data-action="select-progress-slice"]', { label: 'select unmapped escalation in 240px sidebar' })
    await page.click('.focus-task-card[data-post-id="p-layered-esc"] [data-action="open-intervention-board"]', { label: 'jump from unmapped escalation focus card in 240px sidebar' })
    await page.waitForSelector('.board-post[data-post-id="p-layered-esc"]')
    const unmappedJump = await page.evaluate(() => ({
      boardSelected: document.querySelector('#tab-board')?.getAttribute('aria-selected') === 'true',
      postVisible: Boolean(document.querySelector('.board-post[data-post-id="p-layered-esc"]')),
      filterText: document.querySelector('.filter-active-row')?.textContent ?? ''
    }))
    assert(
      unmappedJump.boardSelected && unmappedJump.postVisible && unmappedJump.filterText.includes('预发镜像容器拉取受阻'),
      `240px unmapped escalation jump failed: ${JSON.stringify(unmappedJump)}`
    )
    await assertCleanLayout('sidebar-layered-escalation-board-240-light')
  }
}

report.runCoverage = []
for (const [surface, width] of [['sidebar', 240], ['canvas', 1440]]) {
  await navigate(surface === 'sidebar' ? URL : `${URL}canvas`)
  const scale = await setViewport(width, 760)
  await page.waitForFunction(() => document.querySelector('#run')?.value === 'active')
  for (const [scenario, expectedRatio, expectedLine, warning] of [
    ['16', '16/16', '已展开最近 16 次运行 · 项目已识别 16 次', ''],
    ['17', '16/17', '已展开最近 16 次运行 · 项目已识别 17 次', ''],
    ['18', '16/18', '已展开最近 16 次运行 · 项目已识别 18 次', ''],
    ['fault', '16/18', '待办范围未核全', '1 次运行任务读取不全'],
    ['paged', '最近 16', '识别范围待核对', '待办范围未核全'],
    ['missing-list', '最近 16', '识别范围待核对', '待办范围未核全'],
    ['worker-page', '最近 16', '识别范围待核对', '待办范围未核全'],
    ['sources', '16/18', '已展开最近 16 次运行 · 项目已识别 18 次', '工作树清单已截断'],
    ['all', '16/18', '已展开最近 16 次运行 · 项目已识别 18 次', '运行消息 · 4/18 次运行'],
    ['old-decision', '16/17', '已展开最近 16 次运行 · 项目已识别 17 次', ''],
    ['other', null, '', ''],
    ['18', '16/18', '已展开最近 16 次运行 · 项目已识别 18 次', ''],
    ['16', '16/16', '', '']
  ]) {
    const result = await page.evaluate((name) => {
      window.showRunHistory(name)
      const pill = document.getElementById('source-pill')
      const notice = document.getElementById('source-notice')
      return {
        hasLegacyCoverage: Boolean(document.getElementById('run-coverage')),
        noticeHidden: Boolean(notice?.hidden),
        noticeText: notice?.textContent ?? '',
        pillHidden: Boolean(pill?.hidden),
        pillText: pill?.textContent ?? '',
        pillRatio: pill?.querySelector('.source-pill-ratio')?.textContent ?? '',
        pillWarn: Boolean(pill?.classList.contains('has-warning')),
        pillAria: pill?.getAttribute('aria-label') ?? '',
        decision: document.querySelector('#personal-decisions:not([hidden])')?.textContent ?? ''
      }
    }, scenario)
    const label = `${surface}-run-history-${scenario}`
    assert(!result.hasLegacyCoverage && result.noticeHidden && !result.noticeText,
      `${label}: #run-coverage must be removed and #source-notice must stay hidden in ready state: ${JSON.stringify(result)}`)
    assert(!result.pillHidden && (expectedRatio ? result.pillRatio === '近 16 次' : /^近 \d+ 次$/.test(result.pillRatio)) &&
      result.pillWarn === ['fault', 'paged', 'missing-list', 'worker-page', 'sources'].includes(scenario) &&
      result.pillText.includes('待办范围待核') === ['fault', 'paged', 'missing-list', 'worker-page'].includes(scenario) &&
      (!expectedRatio || result.pillAria.includes(expectedRatio)),
      `${label}: unexpected #source-pill state ${JSON.stringify(result)}`)
    assert(!result.pillText.includes('需要我处理') &&
      result.decision === (scenario === 'old-decision' ? '需要我处理 1' : ''), `${label}: decision highlight`)
    if (expectedLine) assert(result.pillAria.includes(expectedLine), `${label}: aria missing ${expectedLine}: ${result.pillAria}`)
    if (warning) assert(result.pillAria.includes(warning), `${label}: aria missing ${warning}: ${result.pillAria}`)
    if (['18', 'missing-list', 'sources', 'all', 'old-decision'].includes(scenario)) {
      await page.click('#source-pill')
      await page.waitForSelector('#lg-popover:not([hidden])')
      const popText = await page.evaluate(() => document.querySelector('#lg-popover')?.textContent ?? '')
      if (expectedLine) assert(popText.includes(expectedLine), `${label}: popover missing ${expectedLine}: ${popText}`)
      if (warning) assert(popText.includes(warning), `${label}: popover missing ${warning}: ${popText}`)
      if (['18', 'missing-list', 'sources'].includes(scenario)) await capture(label, width, 760, scale)
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => document.querySelector('#lg-popover')?.hidden === true)
    }
    if (scenario === 'old-decision') {
      await page.click('#personal-decisions')
      await page.waitForFunction(() => {
        const text = document.querySelector('#lg-popover:not([hidden])')?.textContent ?? ''
        return text.includes('待 Gate 1 · 历史工作树') && text.includes('旧运行等待确认')
      })
      await page.keyboard.press('Escape')
    }
    if (scenario === '18') {
      await page.selectOption('#run', 'run_history_16')
      await page.waitForFunction(() => {
        const run = document.querySelector('#run')
        return run?.value === 'run_history_16' && !run.disabled
      })
      assert(await page.evaluate((line) => document.querySelector('#source-pill')?.getAttribute('aria-label')?.includes(line), expectedLine),
        `${label}: run selection changed the project total`)
    }
    await assertCleanLayout(label)
    report.runCoverage.push({ surface, width, scenario, ...result })
  }
}

report.taskCoverage = []
for (const [surface, width] of [['sidebar', 240], ['canvas', 1440]]) {
  const entry = surface === 'canvas' ? `${URL}canvas` : URL
  for (const scenario of ['task-coverage', 'task-overflow']) {
    await navigate(`${entry}?scenario=${scenario}`)
    const scale = await setViewport(width, 760)
    await page.waitForFunction(() => document.querySelector('#source-pill')?.getAttribute('aria-label')?.includes('48 / 49'))
    await page.waitForFunction(() => {
      const pill = document.querySelector('#source-pill')
      const rect = pill.getBoundingClientRect()
      return !pill.hidden && document.querySelector('#source-notice')?.hidden === true && rect.top >= 0 && rect.bottom <= innerHeight
    })
    await page.click('#tab-board')
    if (scenario === 'task-overflow') await page.click('button:text-is("全部 1 条")')
    await page.waitForFunction(() => [...document.querySelectorAll('.board-post')]
      .some((post) => post.textContent.includes('当前任务提问')))
    const state = await page.evaluate(() => {
      const pill = document.querySelector('#source-pill')
      const post = [...document.querySelectorAll('.board-post')].find((row) => row.textContent.includes('当前任务提问'))
      return {
        aria: pill?.getAttribute('aria-label') ?? '',
        ratio: pill?.querySelector('.source-pill-ratio')?.textContent ?? '',
        pending: post.textContent.includes('待回复')
      }
    })
    assert(state.aria.includes('当前运行任务 48 / 49（上限 48）') && /^近 \d+ 次$/.test(state.ratio), JSON.stringify(state))
    assert(state.pending === (scenario === 'task-coverage'), JSON.stringify(state))
    await page.click('.board-post button:text-is("已截断 · 查看完整内容")')
    await page.waitForFunction(() => document.querySelector('.inspector-source-card .inspector-source-body')?.textContent.endsWith('正文尾部标记。'))
    await page.click('.inspector-source-card [data-action="inspector-close"]')
    await assertCleanLayout(`${surface}-${scenario}`)
    await capture(`${surface}-${scenario}`, width, 760, scale)
    if (scenario === 'task-coverage') {
      await page.selectOption('#run', '')
      await page.waitForFunction(() =>
        document.querySelector('#source-pill')?.getAttribute('aria-label')?.includes('全部运行任务 48 / 52（上限 48）') &&
        document.querySelector('#run')?.disabled === false)
      await page.waitForFunction(() => [...document.querySelectorAll('.board-post')]
        .some((post) => post.textContent.includes('另一运行待答提问')))
      await assertCleanLayout(`${surface}-task-coverage-all`)
      await capture(`${surface}-task-coverage-all`, width, 760, scale)
    }
    report.taskCoverage.push({ surface, scenario, ...state, expanded: true })
  }
}

report.deliveryCatalog = []
for (const [surface, width] of [['sidebar', 320], ['canvas', 1440]]) {
  await navigate(`${URL}${surface === 'canvas' ? 'canvas' : ''}?scenario=delivery-catalog`)
  const scale = await setViewport(width, 850)
  const search = 'input[aria-label="搜索交付"]'
  await page.click('#delivery-switcher-btn')
  await page.waitForSelector(search)
  const original = await page.evaluate(() => document.querySelector('.focus-title')?.textContent)
  await page.click('button:text-is("下一页")', { label: 'advance the delivery page' })
  await page.waitForFunction(() => document.querySelector('.delivery-switcher-footer [role="status"]')?.textContent.includes('第 2 / 7 页'))
  assert(original === await page.evaluate(() => document.querySelector('.focus-title')?.textContent), 'paging changed the selected delivery')
  await page.fill(search, 'fa71db451004')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('.focus-title')?.textContent.includes('边界交付候选'))
  const conclusion = await page.evaluate(() => document.querySelector('.focus-task-card').textContent)
  assert(conclusion.includes('#101 已合并') && !conclusion.includes('未见交付完成记录'), 'archived card lost the confirmed merge')
  await page.click('.focus-task-card [data-action="progress-inspect-evidence"]', { label: 'open archived delivery evidence' })
  await page.waitForFunction(() => {
    const check = document.querySelector('#inspector:not([hidden])')
    return check?.textContent.includes('#101 已合并') && check.querySelector('[data-review-id="fa71db451004"]')?.textContent.includes('R1 · 通过')
  })
  await assertCleanLayout(`${surface}-delivery-catalog`)
  await capture(`${surface}-delivery-catalog`, width, 850, scale)
  await page.keyboard.press('Escape')
  await page.click('#delivery-switcher-btn')
  await page.fill(search, '普通归档记录')
  await page.keyboard.press('Escape')
  if (!await page.evaluate(() => document.querySelector('#overview-worktrees-fold')?.open)) {
    await page.click('#worktrees-toggle', { label: 'open worktrees and members' })
  }
  const retired = '#overview-worktrees-fold [data-action="toggle-retired"]'
  if (!await page.evaluate((selector) => document.querySelector(selector)?.getAttribute('aria-expanded') === 'true', retired)) {
    await page.click(retired, { label: 'show retired delivery members' })
  }
  await page.evaluate(() => document.querySelector(
    '#overview-worktrees-fold [data-action="locate-delivery"][data-review-id="fa71db451004"]').focus())
  await page.keyboard.press('Enter')
  await page.waitForSelector('button:text-is("清除冲突筛选并定位")')
  await page.click('button:text-is("清除冲突筛选并定位")', { label: 'clear filter and locate' })
  await page.waitForSelector('#inspector:not([hidden]) [data-review-id="fa71db451004"][aria-current="true"]')
  await page.waitForFunction(() => document.activeElement?.closest('#inspector [data-review-id="fa71db451004"]'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => {
    const box = document.activeElement?.getBoundingClientRect()
    return document.activeElement?.id === 'delivery-switcher-btn' && box?.top >= 0 && box.bottom <= innerHeight &&
      document.querySelector('.delivery-queue-row.is-selected [aria-pressed="true"]')
  })
  await navigate(`${URL}${surface === 'canvas' ? 'canvas' : ''}?scenario=delivery-ci`)
  await page.waitForFunction(() => document.querySelector('.focus-task-card')?.textContent.includes('build failed'))
  await page.click('.focus-task-card [data-action="progress-inspect-evidence"]', { label: 'open blocked delivery evidence' })
  await page.click('#inspector button:text-is("查看 CI 交接原文")', { label: 'read the CI handoff' })
  await page.waitForFunction(() => document.querySelector('.inspector-source-body')?.textContent.includes('build failed'))
  await assertCleanLayout(`${surface}-delivery-ci`)
  report.deliveryCatalog.push({ surface, width, selectedAfterPaging: true, idSearch: true, archivedEvidence: true,
    filterConflict: true, ciHandoff: true })
}

await navigate(`${URL}canvas?scenario=delivery-navigation`)
await setViewport(1440, 850)
const deliverySearch = 'input[aria-label="搜索交付"]'
await page.click('#delivery-switcher-btn')
await page.fill(deliverySearch, '查无此项')
await page.click('[data-action="reset-progress-filter"]', { label: 'clear empty delivery search' })
await page.waitForFunction(() => document.querySelector('input[aria-label="搜索交付"]')?.value === '' &&
  !document.querySelector('.progress-filter-empty') && Boolean(document.querySelector('.focus-task-card')))
await page.fill(deliverySearch, '边界交付候选')
await page.keyboard.press('Escape')
await page.waitForFunction(() => document.querySelector('.focus-title')?.textContent.includes('边界交付候选'))
await page.click('.other-active-pill', { label: 'switch to concurrent delivery' })
await page.waitForFunction(() => document.querySelector('.focus-title')?.textContent.includes('同时执行的交付'))
report.deliveryNavigation = { emptyReset: true, otherActiveSwitch: true }

report.modelHistory = []
for (const [surface, width] of [['sidebar', 240], ['canvas', 1440]]) {
  await navigate(`${URL}${surface === 'canvas' ? 'canvas' : ''}?scenario=model-evidence`)
  const scale = await setViewport(width, 850)
  await page.waitForSelector('#worktrees-toggle')
  if (await page.evaluate(() => document.querySelector('#overview-worktrees-fold')?.open === false)) {
    await page.click('#worktrees-toggle', { label: 'expand overview worktrees fold for model records' })
  }
  await page.waitForSelector('.member-model-evidence')
  const live = await page.evaluate(() => document.querySelector('.members-view').textContent)
  assert(live.includes('运行记录 · codex / gpt-6.2-sol · ultra') &&
    live.includes('启动配置有差异 · codex / gpt-6.2-sol · high') &&
    live.includes('未确认 · antigravity') &&
    live.includes('已配置 · antigravity / gemini-4-neon · xhigh') && !live.includes('gemini-4-neon-xhigh'),
  `${surface}: model sources or normalized Antigravity settings missing`)
  await assertCleanLayout(`${surface}-model-evidence-live`)
  await capture(`${surface}-model-evidence-live`, width, 850, scale)
  const rerouted = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.member-row')].find((item) =>
      item.textContent.includes('运行回报 · antigravity / gemini-4-neon · xhigh'))
    row?.scrollIntoView({ block: 'center', inline: 'nearest' })
    return [...row?.querySelectorAll('.member-model-setting') ?? []].map((line) => line.textContent)
  })
  await capture(`${surface}-request-cli`, width, 850, scale)
  assert(rerouted[0]?.startsWith('运行回报 · antigravity / gemini-4-neon · xhigh') &&
    rerouted[1]?.startsWith('仅请求 · codex / gpt-6.2-sol · ultra'),
  `${surface}: request and runtime CLI attribution: ${JSON.stringify(rerouted)}`)

  await page.selectOption('#run', { label: '历史模型分工 · 已结束' })
  await page.waitForFunction(() => document.querySelector('#run')?.disabled === false)
  await page.waitForSelector('#worktrees-toggle')
  if (await page.evaluate(() => document.querySelector('#overview-worktrees-fold')?.open === false)) {
    await page.click('#worktrees-toggle', { label: 'expand retired run worktrees fold' })
  }
  await page.click('[data-action="toggle-retired"]', { label: 'expand retired model records' })
  const retired = await page.evaluate(() => ({
    text: document.querySelector('.retired-list').textContent,
    liveMain: Boolean(document.querySelector('.worktree-card[data-tree-role="main-root"] .member-row')),
    retiredJump: [...document.querySelectorAll('.retired-list button')]
      .some((button) => /定位终端|定位工作区/.test(button.textContent))
  }))
  assert(retired.text.includes('运行回报 · pi / google-ai-ultra/gemini-4-carbon · max') &&
    retired.text.includes('已配置 · claude-opus-5-5 · high') && !retired.text.includes('仅请求 · claude-opus-5-5-high') &&
    retired.text.includes('归属检查完成。') && retired.text.includes('回报成功') &&
    retired.text.includes('未确认 · codex') && !retired.liveMain && !retired.retiredJump &&
    !retired.text.includes('已合并') && !retired.text.includes('启动配置有差异'),
  `${surface}: history did not preserve sourced records: ${JSON.stringify(retired)}`)
  await assertCleanLayout(`${surface}-model-evidence-retired`)
  await capture(`${surface}-model-evidence-retired`, width, 850, scale)
  const history = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.retired-list .member-row')].filter((item) =>
      item.textContent.includes('运行回报 · codex / gpt-6.2-sol'))
    rows.at(-1)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    return rows.map((item) => ({ settings: item.querySelector('.member-model-setting')?.textContent,
      summary: item.querySelector('.member-summary')?.textContent }))
  })
  assert(history.length === 2 && [['ultra', '初始实现已完成。'], ['high', '后续修复已完成。']].every(([effort, body]) =>
    history.some(({ settings, summary }) => settings.includes(` · ${effort} · `) && settings.includes('回报成功') && summary === body)),
  `${surface}: wrong historical owner: ${JSON.stringify(history)}`)
  await capture(`${surface}-terminal-history`, width, 850, scale)
  report.modelHistory.push({ surface, width, rerouted, history })
  await page.evaluate(() => document.querySelector('#tab-board').scrollIntoView({ block: 'center' }))
  await page.click('#tab-board', { label: 'open retired run handoffs' })
  await page.click('.board-mode-seg .seg-btn[data-mode="all"]', { label: 'show retired review events' })
  const events = await page.evaluate(() => document.querySelector('.board-feed')?.textContent ?? '')
  assert(events.includes('历史回报') && events.includes('执行已交卷初始实现已完成。') &&
    events.includes('修复已交卷后续修复已完成。') && events.includes('执行者已回报') &&
    events.includes('终审派发') && events.includes('已送审，等待审查结果。') &&
    events.includes('历史 · 已解除暂停') && events.includes('隔离复核完成'),
    `${surface}: unexpected retired handoffs: ${events}`)
}

// LG-FUSION automated geometry, anti-overlap, morph popover, stall & unavailable audits
report.lgFusionGeometry = []

async function auditLgFusionGeometry(label, width, height) {
  const geo = await page.evaluate(() => {
    const rectObj = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
    }
    const intersects = (a, b) => !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1)

    const tabsNav = document.querySelector('.swarm-tabs')
    const tabLens = rectObj(tabsNav?.querySelector('.glass-sliding-lens'))
    const activeTabLabel = rectObj(tabsNav?.querySelector('[role="tab"][aria-selected="true"]'))
    const tabLensFits = Boolean(tabLens && activeTabLabel &&
      tabLens.left <= activeTabLabel.left + 2 && tabLens.right >= activeTabLabel.right - 2)

    const ruler = document.querySelector('.lg-stage-ruler')
    const segs = [...(ruler?.querySelectorAll('.lg-stage-seg') ?? [])]
    const segRects = segs.map((s) => rectObj(s))
    const selectedSeg = ruler?.querySelector('.lg-stage-seg[aria-selected="true"]')
    const selectedStyle = getComputedStyle(selectedSeg)
    const bareRuler = !ruler.querySelector('.glass-sliding-lens') &&
      selectedStyle.backgroundColor === 'rgba(0, 0, 0, 0)' && selectedStyle.boxShadow === 'none' &&
      selectedStyle.borderTopWidth === '0px'
    const points = segs.map((seg) => rectObj(seg.querySelector('.stage-point')))
    const connected = points.every((point, index) => {
      const x = (point.left + point.right) / 2
      const y = (point.top + point.bottom) / 2
      const label = rectObj(segs[index].querySelector('.lg-stage-label'))
      const centered = Math.abs(y - (points[0].top + points[0].bottom) / 2) <= 1 &&
        Math.abs(x - (label.left + label.right) / 2) <= 1 && label.top > point.bottom - 5
      if (index === points.length - 1) return centered
      const rail = rectObj(segs[index].querySelector('.lg-stage-bar'))
      const next = points[index + 1]
      return centered && Math.abs(rail.left - x) <= 1 && Math.abs(rail.top - y) <= 1 &&
        Math.abs(rail.right - (next.left + next.right) / 2) <= 1
    })
    const activePulse = [...ruler.querySelectorAll('.pulse-ring')].every((pulse) => {
      const svg = pulse.closest('svg')
      return svg.getAttribute('viewBox') === '0 0 36 36' && svg.getAttribute('width') === '34' &&
        svg.closest('.lg-stage-seg.is-glow') &&
        [...svg.querySelectorAll('circle')].length === 3 &&
        [...svg.querySelectorAll('circle')].every((circle) =>
          circle.getAttribute('cx') === '18' && circle.getAttribute('cy') === '18')
    })
    let segOverlap = false
    for (let i = 1; i < segRects.length; i += 1) {
      if (segRects[i - 1] && segRects[i] && segRects[i - 1].right > segRects[i].left + 1.5) {
        segOverlap = true
      }
    }

    // 2. Unified left reading axis & single-row ownership capsules on focus card
    const capsules = [...document.querySelectorAll('.focus-task-card .ownership-capsule')]
      .map((el) => rectObj(el))
      .filter((r) => r && r.width > 0)
    const capsuleTopSpread = capsules.length >= 2
      ? Math.round((Math.max(...capsules.map((r) => r.top)) - Math.min(...capsules.map((r) => r.top))) * 10) / 10
      : 0
    const axisEls = ['.focus-title', '.ownership-capsule-bar', '.lg-stage-ruler', '.focus-callout', '.delivery-tree']
      .map((sel) => [sel, rectObj(document.querySelector(`.focus-task-card ${sel}`))])
      .filter(([, r]) => r && r.width > 0)
    const axisLefts = axisEls.map(([, r]) => r.left)
    const axisSpread = axisLefts.length >= 2 ? Math.round((Math.max(...axisLefts) - Math.min(...axisLefts)) * 10) / 10 : 0

    // 3. Curved-elbow tree first-line circle anchoring & twig label/status zero overlap
    const firstLineCenterY = (el) => {
      if (!el || !el.firstChild) return null
      const range = document.createRange()
      range.selectNodeContents(el)
      const rects = range.getClientRects()
      const first = rects[0]
      return first ? first.top + first.height / 2 : el.getBoundingClientRect().top + 9
    }
    const stageMarkDrifts = [...document.querySelectorAll('.tree-rail-bar')].map((bar) => {
      const mark = rectObj(bar.querySelector('.tree-mark'))
      const lbl = bar.querySelector('.tree-rail-label')
      const lineY = firstLineCenterY(lbl)
      return mark && lineY !== null ? Math.round(Math.abs((mark.top + mark.height / 2) - lineY) * 10) / 10 : 0
    })
    const twigChecks = [...document.querySelectorAll('.tree-twig')].filter((tw) => tw.getBoundingClientRect().height > 0).map((tw) => {
      const mark = rectObj(tw.querySelector('.tree-mark'))
      const labelEl = tw.querySelector('.tree-twig-label')
      const statusEl = tw.querySelector('.tree-twig-status')
      const lineY = firstLineCenterY(labelEl)
      const markDrift = mark && lineY !== null ? Math.round(Math.abs((mark.top + mark.height / 2) - lineY) * 10) / 10 : 0
      const labelRect = rectObj(labelEl)
      const statusRect = rectObj(statusEl)
      const textOverlap = Boolean(labelRect && statusRect && intersects(labelRect, statusRect))
      return { markDrift, textOverlap }
    })

    return {
      vw: innerWidth,
      vh: innerHeight,
      tabLensFits,
      rulerSegCount: segs.length,
      bareRuler,
      connected,
      activePulse,
      segOverlap,
      axisSpread,
      capsuleCount: capsules.length,
      capsuleTopSpread,
      axisLefts: Object.fromEntries(axisEls.map(([sel, r]) => [sel, Math.round(r.left * 10) / 10])),
      maxStageMarkDrift: stageMarkDrifts.length ? Math.max(...stageMarkDrifts) : 0,
      maxTwigMarkDrift: twigChecks.length ? Math.max(...twigChecks.map((t) => t.markDrift)) : 0,
      twigOverlapCount: twigChecks.filter((t) => t.textOverlap).length
    }
  })
  assert(geo.tabLensFits, `${label}: tab sliding lens clipped active tab: ${JSON.stringify(geo)}`)
  assert(geo.rulerSegCount === 6 && geo.bareRuler && geo.connected && geo.activePulse && !geo.segOverlap,
    `${label}: six-node ruler alignment or overlap failed: ${JSON.stringify(geo)}`)
  assert(geo.axisSpread <= 2.5, `${label}: focus card left reading axis drifted (${geo.axisSpread}px): ${JSON.stringify(geo.axisLefts)}`)
  assert(geo.capsuleTopSpread <= 1.5, `${label}: ownership capsules wrapped onto multiple rows (topSpread=${geo.capsuleTopSpread}px, count=${geo.capsuleCount})`)
  assert(geo.maxStageMarkDrift <= 6.5 && geo.maxTwigMarkDrift <= 6.5 && geo.twigOverlapCount === 0,
    `${label}: curved-elbow tree first-line anchoring or overlap failed: ${JSON.stringify(geo)}`)
  await assertCleanLayout(label)
  report.lgFusionGeometry.push({ label, width, height, ...geo })
  return geo
}

async function auditPopoverSafe(label, triggerSelector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (el && !el.closest('.canvas-header')) el.scrollIntoView({ block: 'center' })
  }, triggerSelector)
  await page.click(triggerSelector)
  await page.waitForSelector('#lg-popover:not([hidden])')
  const pop = await page.evaluate(() => {
    const shell = document.querySelector('#lg-popover')
    const r = shell.getBoundingClientRect()
    const intersects = (a, b) => !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1)
    const unlocks = [...document.querySelectorAll('.unlock-offer')]
      .map((el) => el.getBoundingClientRect())
      .filter((u) => u.width > 0 && u.height > 0)
    const coversUnlock = unlocks.some((u) => intersects(r, u))
    const inViewport = r.left >= 4 && r.top >= 4 && r.right <= innerWidth - 4 && r.bottom <= innerHeight - 4
    const hasDrawerOverlap = document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') === true
    const hasDialogOverlap = Boolean(document.querySelector('dialog[open]'))
    return {
      rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
      vw: innerWidth, vh: innerHeight, inViewport, coversUnlock, hasDrawerOverlap, hasDialogOverlap
    }
  })
  assert(pop.inViewport && !pop.coversUnlock && !pop.hasDrawerOverlap && !pop.hasDialogOverlap,
    `${label} (${triggerSelector}) popover placement/avoidance failed: ${JSON.stringify(pop)}`)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('#lg-popover')?.hidden === true)
  return pop
}

// Matrix across 240/280/340/960/1440 and light/light-warm/dark with long wrapped Chinese+English text
for (const [w, h, themes, useCanvas] of [
  [240, 800, ['light', 'dark'], false],
  [280, 800, ['light', 'dark'], false],
  [340, 800, ['light', 'light-warm', 'dark'], false],
  [960, 860, ['light'], true],
  [1440, 900, ['light', 'light-warm', 'dark'], true]
]) {
  for (const theme of themes) {
    await navigate(`${URL}${useCanvas ? 'canvas' : ''}?scenario=long-content&theme=${theme}`)
    const sc = await setViewport(w, h)
    await page.waitForSelector('.lg-stage-ruler')
    await page.click('.tree-rail[data-stage-phase="verification"] .tree-rail-bar')
    await page.waitForFunction(() => document.querySelector('.tree-rail[data-stage-phase="verification"]')?.dataset.stageOpen === 'true')
    await auditLgFusionGeometry(`lg-geo-long-${w}-${theme}`, w, h)
    await auditPopoverSafe(`lg-pop-source-${w}-${theme}`, '#source-pill')
    await auditPopoverSafe(`lg-pop-owner-${w}-${theme}`, '.ownership-capsule[data-role="implementer"]')
    if (w < 960) {
      await auditPopoverSafe(`lg-pop-stage-${w}-${theme}`, '.lg-stage-seg[data-stage-key="verification"]')
    } else if (theme === 'light' && w === 1440) {
      // Wide click inspects another stage in place and provides 返回当前阶段
      await page.click('.lg-stage-seg[data-stage-key="dispatch"]')
      await page.waitForSelector('.lg-stage-inspect-bar')
      const inspectCheck = await page.evaluate(() => ({
        selectedKey: document.querySelector('.lg-stage-seg[aria-selected="true"]')?.dataset.stageKey ?? '',
        currentKey: document.querySelector('.lg-stage-seg[data-current-stage="true"]')?.dataset.stageKey ?? '',
        hasResetBtn: Boolean(document.querySelector('[data-action="reset-inspected-stage"]:not([hidden])'))
      }))
      assert(inspectCheck.selectedKey === 'dispatch' && inspectCheck.currentKey !== 'dispatch' && inspectCheck.hasResetBtn,
        `wide stage ruler in-place inspection failed: ${JSON.stringify(inspectCheck)}`)
      // Wide stage ruler supports repeated ArrowLeft keyboard navigation without losing focus
      await page.focus('.lg-stage-seg[data-stage-key="merge"]')
      await page.keyboard.press('ArrowLeft')
      await page.keyboard.press('ArrowLeft')
      const arrowCheck = await page.evaluate(() => ({
        focusedKey: document.activeElement?.dataset?.stageKey ?? '',
        selectedKey: document.querySelector('.lg-stage-seg[aria-selected="true"]')?.dataset.stageKey ?? ''
      }))
      assert(arrowCheck.focusedKey === 'review' && arrowCheck.selectedKey === 'review',
        `wide stage ruler repeated ArrowLeft failed: ${JSON.stringify(arrowCheck)}`)
      await page.click('[data-action="reset-inspected-stage"]')
      await page.waitForFunction(() => !document.querySelector('[data-action="reset-inspected-stage"]:not([hidden])'))
    }
    if (theme === 'light' || theme === 'dark') {
      if (w === 240 || w === 280 || w === 340 || w === 1440) {
        await capture(`lg-fusion-${w}-${theme}`, w, h, sc)
      }
    }
  }
}

// Popover avoids visible .unlock-offer, dismisses on scroll, and enforces mutual exclusion with 3rd column / dialog
await navigate(`${URL}canvas?scenario=early-circuit&theme=light`)
await setViewport(1440, 900)
await page.waitForSelector('.focus-root-cause .unlock-offer')
await auditPopoverSafe('lg-pop-circuit-source', '#source-pill')
await auditPopoverSafe('lg-pop-circuit-owner', '.ownership-capsule[data-role="implementer"]')
await page.click('.ownership-capsule[data-role="implementer"]')
await page.waitForSelector('#lg-popover:not([hidden])')
await page.evaluate(() => {
  const inner = document.querySelector('.canvas-inner')
  if (inner) {
    inner.scrollTop = 48
    inner.dispatchEvent(new Event('scroll'))
  }
})
await page.waitForFunction(() => document.querySelector('#lg-popover')?.hidden === true)
assert(await page.evaluate(async () => {
  const inner = document.querySelector('.canvas-inner')
  const pill = document.querySelector('#source-pill')
  if (!inner.scrollTop) return false
  inner.scrollTop = 0
  pill.focus()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  return document.activeElement === pill && !document.querySelector('#lg-popover').hidden
}), 'a queued scroll from before keyboard focus must not dismiss the new source popover')
await page.keyboard.press('Escape')
await page.click('.ownership-capsule[data-role="implementer"]')
await page.waitForSelector('#lg-popover:not([hidden])')
await page.click('.focus-root-cause .unlock-offer')
await page.waitForSelector('#unlock-dialog[open]')
assert(await page.evaluate(() => document.querySelector('#lg-popover')?.hidden === true),
  'opening #unlock-dialog must close #lg-popover')
await page.keyboard.press('Escape')
await page.waitForFunction(() => !document.querySelector('#unlock-dialog')?.open)

// 1440px multi-task overview: defaults 2-col, open-source 3rd column closes automatically on queue branch switch
await navigate(`${URL}canvas?theme=light`)
await setViewport(1440, 900)
await page.waitForSelector('.focus-task-card')
assert(await page.evaluate(() => document.querySelector('#inspector')?.hidden === true),
  '1440px multi-task overview must default to 2 columns')
await page.click('[data-action="focus-event-open"][data-post-id="p-4"]')
await page.waitForSelector('.inspector-source-card')
assert(await page.evaluate(() => document.querySelector('#inspector')?.hidden === false),
  'clicking 查看原文 must open third-column source inspector')
await page.evaluate(() => {
  document.querySelector('.progress-row-passed[data-slice-key="slice-a"] [data-action="select-progress-slice"]')?.scrollIntoView({ block: 'center' })
})
await page.click('.progress-row-passed[data-slice-key="slice-a"] [data-action="select-progress-slice"]')
await page.waitForFunction(() =>
  document.querySelector('.focus-task-card')?.dataset.sliceKey === 'slice-a' &&
  document.querySelector('#inspector')?.hidden === true
)

// Stall (>= 20m) renders static amber clock, 28m, disclaimer, and 定位终端
await navigate(`${URL}?scenario=single-lifecycle&theme=light`)
await setViewport(340, 800)
await page.waitForSelector('.focus-task-card')
const stallAudit = await page.evaluate(() => {
  const stalled = structuredClone(snapshot)
  stalled.revision += 1
  const lastAt = Math.max(
    ...stalled.timeline.map((e) => e.at),
    ...stalled.roster.map((m) => m.since),
    ...stalled.slices.flatMap((s) => s.verifyChecks.map((c) => c.startedAt ?? 0))
  )
  stalled.at = lastAt + 28 * 60_000
  snapshot.revision = stalled.revision
  listeners.get('swarm.snapshot')(stalled)
  const card = document.querySelector('.focus-root-cause[data-cause-kind="stall"]')
  const clock = card?.querySelector('.stall-clock-icon')
  const infiniteAnimations = document.getAnimations()
    .filter((a) => a.effect?.getTiming().iterations === Infinity && a.playState === 'running')
    .map((a) => a.animationName || a.id || 'infinite')
  return {
    present: Boolean(card),
    text: card?.textContent ?? '',
    clockAnim: clock ? getComputedStyle(clock).animationName : 'missing',
    hasLocateBtn: Boolean(card?.querySelector('[data-action="stall-locate-terminal"]')),
    infiniteAnimations
  }
})
assert(
  stallAudit.present && stallAudit.text.includes('28m') &&
    stallAudit.text.includes('尚无失败退出码，长耗时不等同于失败') &&
    stallAudit.clockAnim === 'none' && stallAudit.hasLocateBtn &&
    stallAudit.infiniteAnimations.length === 0,
  `stall state audit failed: ${JSON.stringify(stallAudit)}`
)

// Round 1 review regression checks:
// 1. Exclusive popover after evidence -> routes -> source-pill on 1440px canvas
await navigate(`${URL}canvas?theme=light`)
await setViewport(1440, 900)
await page.waitForSelector('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-evidence-card')
await page.click('#routes')
await page.waitForSelector('.routes-panel')
await page.click('#source-pill')
await page.waitForSelector('#lg-popover:not([hidden])')
assert(await page.evaluate(() =>
  document.querySelector('#lg-popover')?.hidden === false &&
  document.querySelector('#inspector')?.hidden === true
), 'locked popover after evidence -> routes -> source-pill must keep #inspector closed')
await page.keyboard.press('Escape')

// 2. 960px & 1024px keep 3 columns side-by-side when inspector is open
for (const w of [960, 1024]) {
  await setViewport(w, 900)
  await page.evaluate(() => {
    document.querySelector('.focus-task-card [data-action="progress-inspect-evidence"]')?.scrollIntoView({ block: 'center' })
  })
  await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
  await page.waitForSelector('.inspector-evidence-card')
  const cols = await page.evaluate(() => {
    const q = document.querySelector('.progress-queue-column')?.getBoundingClientRect()
    const d = document.querySelector('.progress-detail-column')?.getBoundingClientRect()
    const i = document.querySelector('#inspector')?.getBoundingClientRect()
    return {
      qLeft: Math.round(q?.left ?? -1), dLeft: Math.round(d?.left ?? -1), iLeft: Math.round(i?.left ?? -1),
      qRight: Math.round(q?.right ?? -1), dRight: Math.round(d?.right ?? -1)
    }
  })
  assert(cols.qLeft >= 0 && cols.dLeft > cols.qLeft + 100 && cols.iLeft > cols.dLeft + 100 &&
    cols.qRight <= cols.dLeft + 2 && cols.dRight <= cols.iLeft + 2,
    `${w}px 3-column layout stacked unexpectedly: ${JSON.stringify(cols)}`)
  await assertCleanLayout(`lg-3col-${w}-light`)
  await page.click('[data-action="inspector-close"]')
}

// 3. Legacy { tab: 'members' } canvas intent lands on progress and opens #overview-worktrees-fold
await page.click('#tab-board')
await page.evaluate(() => window.orca.plugin.request('swarm.openCanvas', { tab: 'members' }))
await page.waitForFunction(() =>
  document.querySelector('#tab-progress')?.getAttribute('aria-selected') === 'true' &&
  document.querySelector('#overview-worktrees-fold')?.open === true
)

// 4. Narrow 340px evidence slice-select keeps drawer open, preserves popover after close, and stays closed at 1440px
await navigate(`${URL}canvas?theme=light`)
await setViewport(340, 800)
await page.waitForSelector('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.click('.focus-task-card [data-action="progress-inspect-evidence"]')
await page.waitForSelector('.inspector-slice-select')
await page.selectOption('.inspector-slice-select', 'slice-a')
const narrowSwitch = await page.evaluate(() => ({
  openClass: document.querySelector('#canvas-workbench')?.classList.contains('is-drawer-open') === true,
  modal: document.querySelector('#inspector')?.getAttribute('aria-modal') === 'true',
  title: document.querySelector('.inspector-slice-title')?.textContent?.trim() ?? '',
  focusInside: document.querySelector('#inspector')?.contains(document.activeElement) === true
}))
assert(narrowSwitch.openClass && narrowSwitch.modal && narrowSwitch.title === 'issue-1a' && narrowSwitch.focusInside,
  `narrow 340px slice switch broke drawer state: ${JSON.stringify(narrowSwitch)}`)

// 5. Reduced transparency makes narrow drawer backdrop opaque with zero backdrop-filter; normal uses 24-28px blur
const normalBackdrop = await page.evaluate(() => {
  const b = getComputedStyle(document.querySelector('.inspector-backdrop'))
  const i = getComputedStyle(document.querySelector('#inspector'))
  return { backdropBlur: b.backdropFilter, inspectorBlur: i.backdropFilter }
})
assert(normalBackdrop.backdropBlur.includes('24px') && normalBackdrop.inspectorBlur.includes('26px'),
  `normal drawer glass blur mismatch: ${JSON.stringify(normalBackdrop)}`)
await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] })
const reducedBackdrop = await page.evaluate(() => {
  const b = getComputedStyle(document.querySelector('.inspector-backdrop'))
  return { bg: b.backgroundColor, filter: b.backdropFilter }
})
await page.cdp('Emulation.setEmulatedMedia', { features: [] })
assert(reducedBackdrop.filter === 'none', `reduced-transparency backdrop must disable blur: ${JSON.stringify(reducedBackdrop)}`)
await resolveColorRgba(reducedBackdrop.bg, 'reduced-transparency .inspector-backdrop opaque bg')

await page.click('.drawer-close-btn')
await page.focus('#source-pill')
await page.waitForSelector('#lg-popover:not([hidden])')
await page.keyboard.press('Escape')
await setViewport(1440, 900)
assert(await page.evaluate(() => document.querySelector('#inspector')?.hidden === true),
  'closing narrow drawer then resizing to 1440px must keep #inspector closed')

// 6. Locked ownership popover refreshes live on same-run snapshot update
await navigate(`${URL}canvas?scenario=single-lifecycle&theme=light`)
await setViewport(1440, 900)
await page.waitForSelector('.ownership-capsule[data-role="reviewer"]')
await page.click('.ownership-capsule[data-role="reviewer"]')
await page.waitForSelector('#lg-popover:not([hidden])')
assert(await page.evaluate(() => document.querySelector('#lg-popover')?.textContent?.includes('预览预计终审') === true),
  'initial reviewer popover must show preview action')
await page.evaluate(() => window.advanceToReview())
await page.waitForFunction(() => {
  const pop = document.querySelector('#lg-popover')
  return pop && !pop.hidden && pop.textContent.includes('gemini-4-neon') && !pop.textContent.includes('预览预计终审')
})
await page.keyboard.press('Escape')

// 7. Narrow 340px source drawer retains focus when full post arrives; wide temporary #routes preserves in-flight detail
await navigate(`${URL}canvas?scenario=long&theme=light`)
await setViewport(340, 800)
await page.click('#tab-board')
await page.click('.board-mode-seg .seg-btn[data-mode="all"]')
await page.click('.board-post button:text-is("已截断 · 查看完整内容")')
await page.waitForFunction(() => document.querySelector('.inspector-source-body')?.textContent?.includes('保留最后一项。'))
const narrowSourceFocus = await page.evaluate(() => ({
  inside: document.querySelector('#inspector')?.contains(document.activeElement) === true,
  tag: document.activeElement?.tagName ?? ''
}))
assert(narrowSourceFocus.inside && narrowSourceFocus.tag !== 'BODY',
  `340px source drawer lost focus on full detail arrival: ${JSON.stringify(narrowSourceFocus)}`)
await page.click('.inspector-source-topbar [data-action="inspector-close"]')

await setViewport(1440, 900)
await page.evaluate(() => {
  const orig = window.orca.plugin.request.bind(window.orca.plugin)
  window.__releaseDetail = null
  window.orca.plugin.request = (name, data) => {
    if (name === 'swarm.post.detail') {
      return new Promise((resolve) => {
        window.__releaseDetail = () => orig(name, data).then(resolve)
      })
    }
    return orig(name, data)
  }
})
await page.click('.board-post button:text-is("已截断 · 查看完整内容")')
await page.waitForFunction(() => document.querySelector('.inspector-source-card')?.textContent?.includes('正在读取完整原文'))
await page.click('#routes')
await page.waitForSelector('.routes-panel')
await page.evaluate(async () => { await window.__releaseDetail?.() })
await page.keyboard.press('Escape')
await page.waitForFunction(() => {
  const card = document.querySelector('.inspector-source-card')
  return card && card.textContent.includes('保留最后一项。') && !card.textContent.includes('正在读取完整原文')
})
await page.click('.inspector-source-card [data-action="inspector-close"]')

// Unavailable state shows #source-notice, hides #source-pill, freezes motion & disables controls
const unavailAudit = await page.evaluate(() => {
  const broken = structuredClone(snapshot)
  broken.revision += 1
  broken.availability = 'unavailable'
  snapshot.revision = broken.revision
  listeners.get('swarm.snapshot')(broken)
  return {
    noticeVisible: document.querySelector('#source-notice')?.hidden === false,
    noticeError: document.querySelector('#source-notice')?.classList.contains('is-error') === true,
    pillHidden: document.querySelector('#source-pill')?.hidden === true,
    bodyFrozen: document.body.classList.contains('is-source-frozen'),
    routesDisabled: document.querySelector('#routes')?.disabled === true
  }
})
assert(
  unavailAudit.noticeVisible && unavailAudit.noticeError && unavailAudit.pillHidden &&
    unavailAudit.bodyFrozen && unavailAudit.routesDisabled,
  `unavailable source freeze audit failed: ${JSON.stringify(unavailAudit)}`
)

await navigate(URL + 'canvas?scenario=single-lifecycle&theme=light')
await setViewport(1440, 900)
await page.waitForSelector('.focus-task-card')
const historyButton = '[data-stage-phase="history"] [data-action="tree-open-post"]'
const historyAudit = await page.evaluate((selector) => {
  for (const step of ['review-1', 'returned', 'rework', 'submitted']) window.advanceDelivery(step)
  document.querySelector('[data-stage-phase="history"] .tree-rail-bar').click()
  const button = document.querySelector(selector)
  const before = document.querySelector('.focus-callout').textContent
  const next = structuredClone(snapshot)
  next.slices.find((slice) => slice.key === 'slice-lc').head = 'cb123456'
  next.at += 60_000
  next.timeline.push({ slice: 'slice-lc', at: next.at, kind: 'commit', head: 'cb123456', round: null })
  window.replaySnapshot(next)
  return {
    reused: Boolean(button && document.querySelector(selector) === button),
    updated: before.includes('ca46e219') && document.querySelector('.focus-callout').textContent.includes('cb123456')
  }
}, historyButton)
await page.click(historyButton)
await page.waitForSelector('.inspector-source-card')
historyAudit.comparison = await page.evaluate(() => document.querySelector('.inspector-head-compare')?.textContent)
assert(historyAudit.reused && historyAudit.updated && historyAudit.comparison?.includes('612da303 → 当前 cb123456'),
  'retained history link must use the latest submission: ' + JSON.stringify(historyAudit))

// Journey A: Four sets of 20 pushes per viewport
const hoverStabilityAudit = []
for (const [label, path, width] of [
  ['wide-sidebar', '?scenario=parallel-branches&theme=light', 960],
  ['full-canvas', 'canvas?scenario=parallel-branches&theme=light', 1440],
  ['narrow-drawer', '?scenario=parallel-branches&theme=light', 340]
]) {
  await navigate(`${URL}${path}`)
  await setViewport(width, 900)
  await page.waitForSelector('.progress-filter-pill')
  if (width < 960) {
    const collapsed = await page.evaluate(() => document.querySelector('.delivery-queue-body')?.hidden === true)
    if (collapsed) await page.click('[data-action="toggle-queue-collapse"]')
  }
  await page.waitForSelector('.delivery-queue-row[data-focus-entry-id]')
  // Expand worktrees fold and open a locked source popover to verify both stay stable across pushes
  await page.click('#overview-worktrees-fold summary')
  await page.waitForFunction(() => document.querySelector('#overview-worktrees-fold')?.open === true)
  // Set a non-zero scroll offset first so we can verify scroll retention AND locked popover stability together
  await page.evaluate(() => {
    const inner = document.querySelector('.canvas-inner')
    if (inner) inner.scrollTop = 24
  })
  const expectedScrollTop = await page.evaluate(() => document.querySelector('.canvas-inner')?.scrollTop ?? 0)
  // Lock source popover on wide viewports and check it stays open without flickering across pushes
  if (width >= 960) {
    await page.click('#source-pill')
    await page.waitForSelector('#lg-popover:not([hidden])')
  }
  const hoverTargetBox = await page.evaluate(() => {
    const row = document.querySelector('.delivery-queue-row[data-focus-entry-id]')
    const r = row.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  await page.mouse.move(hoverTargetBox.x, hoverTargetBox.y)
  await page.evaluate(async () => {
    const row = document.querySelector('.delivery-queue-row[data-focus-entry-id]')
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    await Promise.all(row.getAnimations().map((a) => a.finished.catch(() => {})))
  })
  await page.evaluate(() => {
    const row = document.querySelector('.delivery-queue-row[data-focus-entry-id]')
    const filterBtn = document.querySelector('.progress-filter-pill[data-progress-filter="all"]')
    const stageSeg = document.querySelector('.lg-stage-seg[data-stage-key="dispatch"]')
    const inspectBtn = document.querySelector('[data-action="progress-inspect-evidence"]')
    const tabBtn = document.querySelector('#tab-progress')
    const statusSpan = document.querySelector('#live-pill span')
    const sourceSpan = document.querySelector('#source-pill .source-pill-main')
    const runOpt = document.querySelector('#run option')
    const foldTitle = document.querySelector('#overview-worktrees-fold summary .worktrees-fold-title')
    window.__r2HoverRefs = { row, filterBtn, stageSeg, inspectBtn, tabBtn, statusSpan, sourceSpan, runOpt, foldTitle }
    window.__r2HoverStyleBefore = getComputedStyle(row).backgroundColor
    window.__r2Transitions = 0
    window.__r2RowRemovals = 0
    const obs = new MutationObserver((records) => {
      for (const rec of records) {
        for (const n of rec.removedNodes) {
          if (n === row || n === filterBtn || n === stageSeg || n === inspectBtn) {
            window.__r2RowRemovals += 1
          }
        }
      }
    })
    obs.observe(document.querySelector('#content'), { childList: true, subtree: true })
    row.addEventListener('transitionstart', () => { window.__r2Transitions += 1 })
  })
  await page.evaluate(async () => {
    const baseSnap = await window.orca.plugin.request('swarm.get')
    let rev = baseSnap.revision
    const baseAt = baseSnap.at ?? Date.now()
    for (let i = 0; i < 20; i += 1) {
      listeners.get('swarm.snapshot')?.(structuredClone(baseSnap))
      await new Promise((r) => requestAnimationFrame(() => r()))
    }
    for (let i = 1; i <= 20; i += 1) {
      const next = structuredClone(baseSnap)
      next.revision = ++rev
      next.at = baseAt + i * 60_000
      window.replaySnapshot(next)
      await new Promise((r) => requestAnimationFrame(() => r()))
    }
    for (let i = 1; i <= 20; i += 1) {
      const next = structuredClone(baseSnap)
      next.revision = ++rev
      next.at = baseAt + (20 + i) * 60_000
      const other = next.slices.find((s) => s.key === 'slice-par-a')
      if (other) other.decisions = (other.decisions ?? 0) + i
      window.replaySnapshot(next)
      await new Promise((r) => requestAnimationFrame(() => r()))
    }
    for (let i = 1; i <= 20; i += 1) {
      const next = structuredClone(baseSnap)
      next.revision = ++rev
      next.at = baseAt + (40 + i) * 60_000
      const focusKey = document.querySelector('.focus-task-card')?.dataset.sliceKey
      const cur = next.slices.find((s) => s.key === focusKey)
      if (cur) cur.diffScope = { added: 39 + i, files: 3 }
      window.replaySnapshot(next)
      await new Promise((r) => requestAnimationFrame(() => r()))
    }
  })
  const audit = await page.evaluate(({ wide, expectedScrollTop }) => {
    const refs = window.__r2HoverRefs
    const row = document.querySelector('.delivery-queue-row[data-focus-entry-id]')
    const pop = document.querySelector('#lg-popover')
    const inner = document.querySelector('.canvas-inner')
    return {
      rowSame: refs.row === row,
      filterSame: refs.filterBtn === document.querySelector('.progress-filter-pill[data-progress-filter="all"]'),
      stageSegSame: refs.stageSeg === document.querySelector('.lg-stage-seg[data-stage-key="dispatch"]'),
      inspectSame: refs.inspectBtn === document.querySelector('[data-action="progress-inspect-evidence"]'),
      tabSame: refs.tabBtn === document.querySelector('#tab-progress'),
      statusSpanSame: refs.statusSpan === document.querySelector('#live-pill span'),
      sourceSpanSame: refs.sourceSpan === document.querySelector('#source-pill .source-pill-main'),
      runOptSame: refs.runOpt === document.querySelector('#run option'),
      foldTitleSame: refs.foldTitle === document.querySelector('#overview-worktrees-fold summary .worktrees-fold-title'),
      foldStillOpen: document.querySelector('#overview-worktrees-fold')?.open === true,
      scrollPreserved: !inner || inner.scrollTop === expectedScrollTop,
      hoverStyleStable: getComputedStyle(row).backgroundColor === window.__r2HoverStyleBefore,
      rowRemovals: window.__r2RowRemovals,
      transitions: window.__r2Transitions,
      popoverStillOpen: !wide || (pop && !pop.hidden && pop.classList.contains('is-locked')),
      bodyUpdated: document.querySelector('.focus-task-card')?.textContent?.includes('新增 59 行') ?? false
    }
  }, { wide: width >= 960, expectedScrollTop })
  assert(
    audit.rowSame && audit.filterSame && audit.stageSegSame && audit.inspectSame && audit.tabSame &&
      audit.statusSpanSame && audit.sourceSpanSame && audit.runOptSame && audit.foldTitleSame &&
      audit.foldStillOpen && audit.scrollPreserved && audit.hoverStyleStable && audit.rowRemovals === 0 && audit.transitions === 0 &&
      audit.popoverStillOpen && audit.bodyUpdated,
    `hover stability failed for ${label}: ${JSON.stringify(audit)}`
  )
  hoverStabilityAudit.push({ label, width, ...audit })
}

// Journey B: Inspector native worktree <select> stability, 20 body pushes, real mouse/keyboard/Esc/option mutations/scope
const selectAudit = []
for (const [label, path, width] of [
  ['wide-sidebar', '?scenario=quota&theme=light', 960],
  ['full-canvas', 'canvas?scenario=quota&theme=light', 1440],
  ['narrow-drawer', '?scenario=quota&theme=light', 340]
]) {
  await navigate(`${URL}${path}`)
  await setViewport(width, 900)
  await page.waitForSelector('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
  await page.click('.progress-card[data-slice-key="slice"] [data-action="progress-inspect-evidence"]')
  await page.waitForSelector('.inspector-slice-select')

  await page.evaluate(() => {
    const sel = document.querySelector('.inspector-slice-select')
    window.__r2Sel = sel
    window.__r2Opts = Array.from(sel.querySelectorAll('option'))
    window.__r2SelRemovals = 0
    const obs = new MutationObserver((records) => {
      for (const rec of records) {
        for (const n of rec.removedNodes) {
          if (n === sel || (n instanceof Element && n.contains(sel))) window.__r2SelRemovals += 1
        }
      }
    })
    obs.observe(document.querySelector('#inspector'), { childList: true, subtree: true })
  })

  // Open native select via real mouse click and push 20 snapshots mutating decisions, baselineStatus, and durationMs
  const selPos = await page.evaluate(() => {
    const r = document.querySelector('.inspector-slice-select').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  await page.mouse.click(selPos.x, selPos.y)
  const openedBeforePushes = await page.evaluate(() => document.querySelector('.inspector-slice-select')?.matches(':open') ?? false)
  assert(openedBeforePushes, `${label}: clicking native <select> must open its picker`)
  await page.evaluate(async () => {
    const baseSnap = await window.orca.plugin.request('swarm.get')
    for (let i = 1; i <= 20; i += 1) {
      const next = structuredClone(baseSnap)
      next.revision = baseSnap.revision + i
      const target = next.slices.find((s) => s.key === 'slice')
      if (target) {
        target.decisions = 5 + i
        target.baselineStatus = i % 2 === 0 ? 'remote_unverified' : null
        if (target.verifySummary) target.verifySummary.durationMs = 42 + i
      }
      window.replaySnapshot(next)
      await new Promise((r) => requestAnimationFrame(() => r()))
    }
  })
  const afterPushes = await page.evaluate(() => {
    const sel = document.querySelector('.inspector-slice-select')
    const opts = Array.from(sel.querySelectorAll('option'))
    const bodyText = document.querySelector('.inspector-evidence-card')?.textContent ?? ''
    return {
      sameSelect: sel === window.__r2Sel,
      sameOptions: opts.length === window.__r2Opts.length && opts.every((o, i) => o === window.__r2Opts[i]),
      removals: window.__r2SelRemovals,
      stillOpen: sel.matches(':open'),
      bodyUpdated: bodyText.includes('决策记录（25 条）') && bodyText.includes('耗时 62 ms')
    }
  })
  assert(
    afterPushes.sameSelect && afterPushes.sameOptions && afterPushes.removals === 0 &&
      afterPushes.stillOpen && afterPushes.bodyUpdated,
    `inspector select unstable on 20 pushes (${label}): ${JSON.stringify(afterPushes)}`
  )
  // Escape cancels dropdown without closing inspector or changing slice
  await page.keyboard.press('Escape')
  const afterEsc = await page.evaluate(() => {
    const sel = document.querySelector('.inspector-slice-select')
    return {
      closed: sel ? !sel.matches(':open') : false,
      inspectorStillOpen: !document.querySelector('#inspector')?.hidden,
      value: sel?.value ?? null
    }
  })
  assert(
    afterEsc.closed && afterEsc.inspectorStillOpen && afterEsc.value === 'slice',
    `${label}: Escape should close only select and keep current slice: ${JSON.stringify(afterEsc)}`
  )

  // Real mouse selection: open dropdown -> click option[value="slice-a"] -> verify all 3 views align
  const selPos2 = await page.evaluate(() => {
    const r = document.querySelector('.inspector-slice-select').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  await page.mouse.click(selPos2.x, selPos2.y)
  const optPos = await page.evaluate(() => {
    const opt = document.querySelector('.inspector-slice-select option[value="slice-a"]')
    const r = opt?.getBoundingClientRect()
    return r && r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
  })
  assert(optPos, `${label}: opened picker must expose clickable option[value="slice-a"] geometry`)
  await page.mouse.click(optPos.x, optPos.y)
  await page.waitForFunction(() =>
    document.querySelector('.inspector-slice-select')?.value === 'slice-a' &&
    document.querySelector('.focus-task-card')?.dataset.sliceKey === 'slice-a' &&
    document.querySelector('.delivery-queue-row.is-selected')?.dataset.sliceKey === 'slice-a' &&
    document.querySelector('.inspector-evidence-card')?.textContent?.includes('issue-1a')
  )

  // Real keyboard selection round-trip: Space -> ArrowUp -> Enter (slice-a -> slice), then Space -> ArrowDown -> Enter -> Space -> ArrowUp -> Enter
  await page.focus('.inspector-slice-select')
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() =>
    document.querySelector('.inspector-slice-select')?.value === 'slice' &&
    document.querySelector('.focus-task-card')?.dataset.sliceKey === 'slice' &&
    document.querySelector('.delivery-queue-row.is-selected')?.dataset.sliceKey === 'slice' &&
    document.querySelector('.inspector-evidence-card')?.textContent?.includes('演示工作树')
  )
  await page.focus('.inspector-slice-select')
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() =>
    document.querySelector('.inspector-slice-select')?.value === 'slice-a' &&
    document.querySelector('.focus-task-card')?.dataset.sliceKey === 'slice-a' &&
    document.querySelector('.delivery-queue-row.is-selected')?.dataset.sliceKey === 'slice-a'
  )
  await page.focus('.inspector-slice-select')
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() =>
    document.querySelector('.inspector-slice-select')?.value === 'slice' &&
    document.querySelector('.focus-task-card')?.dataset.sliceKey === 'slice' &&
    document.querySelector('.delivery-queue-row.is-selected')?.dataset.sliceKey === 'slice'
  )
  const sameAfterSwitch = await page.evaluate(() => document.querySelector('.inspector-slice-select') === window.__r2Sel)
  assert(sameAfterSwitch, `${label}: <select> node must remain mounted across worktree switches`)

  // Focus & scroll preservation inside evidence body on live decision-count updates
  const reportFocusAudit = await page.evaluate(async () => {
    const insp = document.querySelector('#inspector')
    const reportBtn = insp?.querySelector('[data-action="inspector-open-report"]')
    if (!insp || !reportBtn) return { skipped: true }
    reportBtn.scrollIntoView({ block: 'center' })
    reportBtn.focus()
    const scrollBefore = insp.scrollTop
    const baseSnap = await window.orca.plugin.request('swarm.get')
    const next = structuredClone(baseSnap)
    next.revision += 30
    const target = next.slices.find((s) => s.key === 'slice')
    if (target) target.decisions = 41
    window.replaySnapshot(next)
    return {
      skipped: false,
      focusKept: document.activeElement?.dataset?.action === 'inspector-open-report',
      scrollKept: scrollBefore === 0 || Math.abs(insp.scrollTop - scrollBefore) <= 4
    }
  })
  assert(
    reportFocusAudit.skipped || (reportFocusAudit.focusKept && reportFocusAudit.scrollKept),
    `${label}: inspector report button focus/scroll lost on decision update: ${JSON.stringify(reportFocusAudit)}`
  )

  await page.evaluate(() => { window.__r2BaseSnap = structuredClone(snapshot) })
  const mutations = []
  for (const key of ['Escape', 'Enter']) {
    await page.focus('.inspector-slice-select')
    await page.keyboard.press('Space')
    await page.keyboard.press('ArrowDown')
    const changes = await page.evaluate(() => {
      const select = document.querySelector('.inspector-slice-select')
      const highlighted = document.activeElement
      const order = () => select.matches(':open') && highlighted === document.activeElement &&
        highlighted.tagName === 'OPTION' && highlighted.value === 'slice-a'
        ? Array.from(select.options, (option) => option.value).join(',') : null
      const before = order()
      const next = structuredClone(snapshot)
      const sibling = next.slices.find((slice) => slice.key === 'slice-a')
      next.slices.push({ ...sibling, key: 'slice-c', label: 'issue-1c' })
      window.replaySnapshot(next)
      const added = order()
      next.at += 60_000
      next.timeline.push({ slice: 'slice-c', at: next.at, kind: 'commit', head: sibling.head, round: null })
      window.replaySnapshot(next)
      return { before, added, reordered: order() }
    })
    assert(changes.before === 'slice,slice-a' && changes.added === 'slice,slice-a,slice-c' &&
      changes.reordered === 'slice,slice-c,slice-a', `${label} ${key}: open picker mutations: ${JSON.stringify(changes)}`)
    await page.keyboard.press(key)
    const expected = key === 'Enter' ? 'slice-a' : 'slice'
    await page.waitForFunction((value) => {
      const select = document.querySelector('.inspector-slice-select')
      return select === window.__r2Sel && !select.matches(':open') && select.value === value &&
        document.querySelector('.delivery-queue-row.is-selected')?.dataset.sliceKey === value &&
        document.querySelector('.focus-task-card')?.dataset.sliceKey === value &&
        document.querySelector('.inspector-slice-title')?.textContent === select.selectedOptions[0].textContent
    }, expected)
    mutations.push({ key, ...changes, expected })
    if (key === 'Escape') await page.evaluate(() => window.replaySnapshot(window.__r2BaseSnap))
  }

  await page.focus('.inspector-slice-select')
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowUp')
  assert(await page.evaluate(() => document.activeElement.tagName === 'OPTION' &&
    document.activeElement.value === 'slice-c' && document.querySelector('.inspector-slice-select').matches(':open')),
    `${label}: expected slice-c to have keyboard focus before removal`)

  const afterRemoveFocused = await page.evaluate(() => {
    const sel = document.querySelector('.inspector-slice-select')
    const removed = structuredClone(window.__r2BaseSnap)
    removed.revision += 41
    window.replaySnapshot(removed)
    const keysAfterRemove = Array.from(sel.querySelectorAll('option')).map((o) => o.value)
    return {
      sameSelect: document.querySelector('.inspector-slice-select') === sel,
      removedCleanly: !keysAfterRemove.includes('slice-c') && sel.value === 'slice-a',
      activeTag: document.activeElement?.tagName ?? null,
      activeInsideSelect: Boolean(document.activeElement && (document.activeElement === sel || sel.contains(document.activeElement))),
      stillOpen: sel.matches(':open')
    }
  })
  assert(
    afterRemoveFocused.sameSelect && afterRemoveFocused.removedCleanly && afterRemoveFocused.activeInsideSelect && afterRemoveFocused.stillOpen,
    `${label}: removing keyboard-focused option dropped focus: ${JSON.stringify(afterRemoveFocused)}`
  )
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() =>
    document.querySelector('.inspector-slice-select')?.value === 'slice' &&
    document.querySelector('.focus-task-card')?.dataset.sliceKey === 'slice'
  )

  const handoffs = []
  for (const open of [false, true]) {
    await page.focus('.inspector-slice-select')
    if (open) {
      await page.keyboard.press('Space')
      await page.keyboard.press('ArrowDown')
    }
    const handoff = await page.evaluate(() => {
      const inspector = document.querySelector('#inspector')
      const select = inspector.querySelector('.inspector-slice-select')
      const before = document.activeElement
      const opened = select.matches(':open')
      const back = inspector.querySelector('[data-action="inspector-back"]')
      let beforeRemoval = false
      back.addEventListener('focus', () => { beforeRemoval = select.isConnected }, { once: true })
      const next = structuredClone(snapshot)
      next.slices = next.slices.filter((slice) => slice.key !== 'slice-a')
      window.replaySnapshot(next)
      return {
        from: before.tagName, highlighted: before.value, opened, beforeRemoval,
        kept: !select.isConnected && document.activeElement === back && !inspector.hidden,
        modal: inspector.getAttribute('aria-modal') === 'true' && document.querySelector('#content').inert
      }
    })
    assert(handoff.opened === open && (open ? handoff.from === 'OPTION' && handoff.highlighted === 'slice-a' : handoff.from === 'SELECT') &&
      handoff.beforeRemoval && handoff.kept && handoff.modal === (width < 960),
      `${label}: picker downgrade lost inspector focus: ${JSON.stringify(handoff)}`)
    handoffs.push(handoff)
    await page.evaluate(() => window.replaySnapshot(window.__r2BaseSnap))
  }

  // Cross-run switch while open closes stale evidence panel and invalidates stale interaction
  const selPos3 = await page.evaluate(() => {
    const r = document.querySelector('.inspector-slice-select').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  await page.mouse.click(selPos3.x, selPos3.y)
  const crossRunAudit = await page.evaluate(() => {
    const sel = document.querySelector('.inspector-slice-select')
    const wasOpen = sel.matches(':open')
    const crossRun = structuredClone(window.__r2BaseSnap)
    crossRun.selectedRun = 'retired-scope-check'
    crossRun.revision += 42
    window.replaySnapshot(crossRun)
    const closedOnRunSwitch = !sel.matches(':open')
    const inspectorClosedOnRunSwitch = Boolean(document.querySelector('#inspector')?.hidden)
    sel.value = 'slice-a'
    sel.dispatchEvent(new Event('change'))
    const staleRejected = Boolean(document.querySelector('#inspector')?.hidden) &&
      document.querySelector('.focus-task-card')?.dataset.sliceKey !== 'slice-a'
    return { wasOpen, closedOnRunSwitch, inspectorClosedOnRunSwitch, staleRejected }
  })
  assert(
    crossRunAudit.wasOpen && crossRunAudit.closedOnRunSwitch &&
      crossRunAudit.inspectorClosedOnRunSwitch && crossRunAudit.staleRejected,
    `${label}: cross-run invalidation failed: ${JSON.stringify(crossRunAudit)}`
  )
  selectAudit.push({ label, width, afterPushes, afterEsc, sameAfterSwitch, reportFocusAudit, mutations, afterRemoveFocused, handoffs, crossRunAudit })
}

// Journey C: Scoped fetch error recovery (all 6 scenarios in real Chromium)
await navigate(`${URL}?scenario=partial&theme=light`)
await setViewport(340, 800)
await page.waitForSelector('#refresh:not(:disabled)')
const errorRecoveryAudit = await page.evaluate(async () => {
  const origReq = window.orca.plugin.request.bind(window.orca.plugin)
  let refreshMode = 'ok'
  let deferredReject = null
  let deferredSuccess = null
  let softCalls = 0
  let reportMode = 'ok'
  let canvasMode = 'ok'
  let resolveDeferredCanvas = null
  let resolveDeferredReport = null
  window.orca.plugin.request = async (name, data) => {
    if (name === 'swarm.refresh') {
      if (data?.force === false) softCalls += 1
      if (refreshMode === 'fail') throw new Error('simulated fetch failure')
      if (refreshMode === 'defer-ok') {
        const old = structuredClone(snapshot)
        return new Promise((resolve) => {
          deferredSuccess = () => resolve({ ...old, revision: snapshot.revision })
        })
      }
      if (refreshMode === 'defer-fail') {
        return new Promise((_resolve, reject) => {
          deferredReject = () => reject(new Error('late stale failure'))
        })
      }
      return origReq(name, data)
    }
    if (name === 'swarm.openReport') {
      if (reportMode === 'fail') return { opened: false }
      if (reportMode === 'defer-fail') {
        return new Promise((resolve) => {
          resolveDeferredReport = () => resolve({ opened: false })
        })
      }
    }
    if (name === 'swarm.openCanvas') {
      if (canvasMode === 'fail') return { opened: false }
      if (canvasMode === 'defer-ok') {
        return new Promise((resolve) => {
          resolveDeferredCanvas = () => resolve({ opened: true })
        })
      }
    }
    return origReq(name, data)
  }

  const fb = () => {
    const el = document.querySelector('#feedback')
    return { hidden: el.hidden, text: el.textContent }
  }
  const waitMicro = () => new Promise((r) => setTimeout(r, 40))

  // Scenario 1: fetch fails -> push snapshot clears error automatically
  refreshMode = 'fail'
  document.querySelector('#refresh').click()
  await waitMicro()
  const s1Before = fb()
  refreshMode = 'ok'
  window.pushStatusOnlySnapshot()
  await waitMicro()
  const s1After = fb()

  // Scenario 2: fetch fails -> auto soft refresh (refreshWhileVisible) succeeds -> clears error
  const agedSnap = structuredClone(snapshot)
  agedSnap.revision = snapshot.revision + 1
  agedSnap.at = Date.now() - 60_000
  window.replaySnapshot(agedSnap)
  await waitMicro()
  refreshMode = 'fail'
  document.querySelector('#refresh').click()
  await waitMicro()
  const s2Before = fb()
  refreshMode = 'ok'
  const beforeSoftCalls = softCalls
  document.dispatchEvent(new Event('visibilitychange'))
  await waitMicro()
  const s2After = fb()
  const s2TriggeredSoft = softCalls > beforeSoftCalls

  // Scenario 3: fetch fails -> manual retry succeeds -> clears error
  refreshMode = 'fail'
  document.querySelector('#refresh').click()
  await waitMicro()
  const s3Before = fb()
  refreshMode = 'ok'
  document.querySelector('#refresh').click()
  await waitMicro()
  const s3After = fb()

  // Scenario 4a/4b: out-of-order old revision & loading snapshot cannot falsely clear error
  refreshMode = 'fail'
  document.querySelector('#refresh').click()
  await waitMicro()
  const staleSnap = structuredClone(snapshot)
  staleSnap.revision = Math.max(0, snapshot.revision - 5)
  listeners.get('swarm.snapshot')?.(staleSnap)
  await waitMicro()
  const s4Stale = fb()
  const loadingSnap = structuredClone(snapshot)
  loadingSnap.revision = snapshot.revision + 1
  loadingSnap.availability = 'loading'
  listeners.get('swarm.snapshot')?.(loadingSnap)
  await waitMicro()
  const s4Loading = fb()
  const unavailableSnap = structuredClone(snapshot)
  unavailableSnap.revision = snapshot.revision + 2
  unavailableSnap.availability = 'unavailable'
  listeners.get('swarm.snapshot')?.(unavailableSnap)
  await waitMicro()
  const s4Unavailable = fb()
  // Recover via push
  refreshMode = 'ok'
  snapshot.revision += 3
  window.pushStatusOnlySnapshot()
  await waitMicro()

  // Scenario 4c: late rejection from older refresh cannot overwrite newer pushed render
  refreshMode = 'defer-fail'
  document.querySelector('#refresh').click()
  await waitMicro()
  window.pushStatusOnlySnapshot()
  await waitMicro()
  deferredReject?.()
  await waitMicro()
  const s4LateReject = fb()

  refreshMode = 'defer-ok'
  document.querySelector('#refresh').click()
  await waitMicro()
  window.replaySnapshot({ ...snapshot, selectedRun: 'retired' })
  deferredSuccess()
  await waitMicro()
  const lateSuccessRun = document.querySelector('#run').value
  window.replaySnapshot({ ...snapshot, selectedRun: 'active' })
  await waitMicro()

  // Scenario 5: continued failure keeps error visible
  refreshMode = 'fail'
  document.querySelector('#refresh').click()
  await waitMicro()
  document.querySelector('#refresh').click()
  await waitMicro()
  const s5Continued = fb()

  // Scenario 6: switching run clears previous scope fetch error; independent errors survive pushes
  refreshMode = 'ok'
  const runSel = document.querySelector('#run')
  runSel.value = 'retired'
  runSel.dispatchEvent(new Event('change'))
  await waitMicro()
  const s6SwitchedRun = fb()

  // Switch back to active and verify partial source pill, independent errors, and delayed cross-run canvas/report fencing
  runSel.value = 'active'
  runSel.dispatchEvent(new Event('change'))
  await waitMicro()
  canvasMode = 'defer-ok'
  document.querySelector('#open-canvas')?.click()
  await waitMicro()
  reportMode = 'defer-fail'
  document.querySelector('[data-action="progress-open-report"]')?.click()
  await waitMicro()
  runSel.value = 'retired'
  runSel.dispatchEvent(new Event('change'))
  await waitMicro()
  canvasMode = 'fail'
  document.querySelector('#open-canvas')?.click()
  await waitMicro()
  resolveDeferredCanvas?.()
  await waitMicro()
  const s6StaleCanvasKeptNewError = fb()
  resolveDeferredReport?.()
  await waitMicro()
  const s6StaleReportIgnored = fb()
  canvasMode = 'ok'
  reportMode = 'ok'

  runSel.value = 'active'
  runSel.dispatchEvent(new Event('change'))
  await waitMicro()
  canvasMode = 'fail'
  document.querySelector('#open-canvas')?.click()
  await waitMicro()
  window.pushStatusOnlySnapshot()
  await waitMicro()
  const s6CanvasKept = fb()
  const s6PartialPillKept = document.querySelector('#source-pill')?.textContent?.includes('不完整') ?? false
  canvasMode = 'ok'

  reportMode = 'fail'
  document.querySelector('[data-action="progress-open-report"]')?.click()
  await waitMicro()
  window.pushStatusOnlySnapshot()
  await waitMicro()
  const s6ReportKept = fb()
  reportMode = 'ok'

  window.orca.plugin.request = origReq
  return {
    s1Before, s1After,
    s2Before, s2After, s2TriggeredSoft,
    s3Before, s3After,
    s4Stale, s4Loading, s4Unavailable, s4LateReject, lateSuccessRun,
    s5Continued,
    s6SwitchedRun, s6StaleCanvasKeptNewError, s6StaleReportIgnored,
    s6CanvasKept, s6PartialPillKept, s6ReportKept
  }
})
// Verify independent unlock error also survives background snapshot push (use quota scenario where unlock is enabled)
await navigate(`${URL}?scenario=quota&theme=light`)
await setViewport(340, 800)
await page.waitForSelector('.focus-root-cause .unlock-offer:not(:disabled)')
await page.evaluate(() => {
  const orig = window.orca.plugin.request.bind(window.orca.plugin)
  window.__origReqUnlock = orig
  window.orca.plugin.request = async (name, data) => {
    if (name === 'swarm.unlock.prepare') throw new Error('simulated unlock failure')
    return orig(name, data)
  }
})
await page.click('.focus-root-cause .unlock-offer')
await page.waitForFunction(() => document.querySelector('#feedback')?.textContent?.includes('无法核验解锁条件'))
await page.evaluate(() => {
  window.pushStatusOnlySnapshot()
  if (window.__origReqUnlock) window.orca.plugin.request = window.__origReqUnlock
})
await page.evaluate(() => new Promise((r) => setTimeout(r, 40)))
const s6UnlockKept = await page.evaluate(() => ({
  hidden: document.querySelector('#feedback').hidden,
  text: document.querySelector('#feedback').textContent
}))
assert(
  !errorRecoveryAudit.s1Before.hidden && errorRecoveryAudit.s1Before.text.includes('无法读取项目进度') &&
    errorRecoveryAudit.s1After.hidden && errorRecoveryAudit.s1After.text === '' &&
    !errorRecoveryAudit.s2Before.hidden && errorRecoveryAudit.s2TriggeredSoft && errorRecoveryAudit.s2After.hidden &&
    !errorRecoveryAudit.s3Before.hidden && errorRecoveryAudit.s3After.hidden &&
    !errorRecoveryAudit.s4Stale.hidden && !errorRecoveryAudit.s4Loading.hidden &&
    !errorRecoveryAudit.s4Unavailable.hidden && errorRecoveryAudit.s4LateReject.hidden && errorRecoveryAudit.lateSuccessRun === 'retired' &&
    !errorRecoveryAudit.s5Continued.hidden && errorRecoveryAudit.s6SwitchedRun.hidden &&
    !errorRecoveryAudit.s6StaleCanvasKeptNewError.hidden &&
    errorRecoveryAudit.s6StaleCanvasKeptNewError.text.includes('无法打开全宽画布') &&
    !errorRecoveryAudit.s6StaleReportIgnored.hidden &&
    errorRecoveryAudit.s6StaleReportIgnored.text.includes('无法打开全宽画布') &&
    !errorRecoveryAudit.s6CanvasKept.hidden && errorRecoveryAudit.s6CanvasKept.text.includes('无法打开全宽画布') &&
    errorRecoveryAudit.s6PartialPillKept &&
    !errorRecoveryAudit.s6ReportKept.hidden && errorRecoveryAudit.s6ReportKept.text.includes('终审报告暂时无法打开') &&
    !s6UnlockKept.hidden && s6UnlockKept.text.includes('无法核验解锁条件'),
  `error recovery 6-scenario audit failed: ${JSON.stringify({ ...errorRecoveryAudit, s6UnlockKept })}`
)

// Journey D: Slice 2 execution view ("正在查看" vs "正在执行", one-click switch, no focus steal, states, prior attempts, recycled)
await navigate(`${URL}canvas?scenario=slice2-execution&theme=light`)
const s2Scale = await setViewport(1440, 900)
await page.waitForSelector('.other-active-strip')
await assertCleanLayout('slice2-view-slice1-1440-light')
await capture('slice2-viewing-slice1-1440-light', 1440, 900, s2Scale)

const slice2Initial = await page.evaluate(() => {
  const strip = document.querySelector('.other-active-strip')
  const card = document.querySelector('.focus-task-card')
  const pill = document.querySelector('.other-active-pill')
  window.__s2PillRef = pill
  return {
    viewingSlice1: card?.dataset.taskId === 't-s1',
    stripText: strip?.textContent ?? '',
    pillExists: Boolean(pill)
  }
})
assert(
  slice2Initial.viewingSlice1 && slice2Initial.pillExists &&
    slice2Initial.stripText.includes('正在查看') && slice2Initial.stripText.includes('Slice 1') &&
    slice2Initial.stripText.includes('同运行正在执行（1）') && slice2Initial.stripText.includes('Slice 2') &&
    slice2Initial.stripText.includes('执行者工作中') && slice2Initial.stripText.includes('43 分钟没有新的推进记录'),
  `Slice 2 initial strip failed: ${JSON.stringify(slice2Initial)}`
)

// Background pushes must NOT steal focus away from Slice 1 and must keep .other-active-pill DOM node stable
await page.evaluate(async () => {
  const baseSnap = await window.orca.plugin.request('swarm.get')
  for (let i = 1; i <= 10; i += 1) {
    const next = structuredClone(baseSnap)
    next.revision = baseSnap.revision + i
    next.at = (baseSnap.at ?? Date.now()) + i * 1000
    window.replaySnapshot(next)
    await new Promise((r) => requestAnimationFrame(() => r()))
  }
})
const afterBgPush = await page.evaluate(() => ({
  stillViewingSlice1: document.querySelector('.focus-task-card')?.dataset.taskId === 't-s1',
  pillSameNode: document.querySelector('.other-active-pill') === window.__s2PillRef
}))
assert(afterBgPush.stillViewingSlice1 && afterBgPush.pillSameNode,
  `Slice 2 background push stole focus or replaced pill: ${JSON.stringify(afterBgPush)}`)

// Collapse Slice 1 detail -> background push must keep it collapsed AND keep .other-active-strip visible
await page.click('[data-action="collapse-task-detail"]')
await page.waitForSelector('.focus-collapsed-bar')
await page.evaluate(() => { window.pushStatusOnlySnapshot() })
assert(
  await page.evaluate(() => Boolean(document.querySelector('.focus-collapsed-bar') && document.querySelector('.other-active-strip'))),
  'collapsed detail state must stay collapsed across refresh while other-active strip stays visible'
)

// One-click switch from .other-active-pill to Slice 2
await page.click('.other-active-pill')
await page.waitForFunction(() => document.querySelector('.focus-task-card')?.dataset.taskId === 't-s2')
await assertCleanLayout('slice2-active-1440-light')
await capture('slice2-active-1440-light', 1440, 900, s2Scale)

const slice2Focused = await page.evaluate(() => {
  const card = document.querySelector('.focus-task-card')
  const execStrip = card?.querySelector('.focus-execution-strip')
  const prior = card?.querySelector('.focus-prior-attempts')
  return {
    execState: execStrip?.querySelector('.focus-exec-state')?.textContent ?? '',
    execRecent: execStrip?.querySelector('.focus-exec-recent')?.textContent ?? '',
    cardText: card?.textContent ?? '',
    priorText: prior?.textContent ?? ''
  }
})
assert(
  slice2Focused.execState.includes('执行者工作中') &&
    slice2Focused.execRecent.includes('最近记录') && slice2Focused.execRecent.includes('已派工，尚无新提交') &&
    slice2Focused.cardText.includes('43 分钟没有新的推进记录') &&
    slice2Focused.cardText.includes('未见本次派工的新提交、检查、审查或执行回报。') &&
    slice2Focused.priorText.includes('同工作树前序尝试（1）') &&
    slice2Focused.priorText.includes('初版交互稳定尝试') && slice2Focused.priorText.includes('前序失败'),
  `Slice 2 focus card content incomplete: ${JSON.stringify(slice2Focused)}`
)

// Verify all remaining Slice 2 executor states & recycled worktree visibility in live DOM
const slice2States = await page.evaluate(async () => {
  const baseSnap = await window.orca.plugin.request('swarm.get')
  const readExec = () => document.querySelector('.focus-execution-strip .focus-exec-state')?.textContent ?? ''
  const observed = {}
  let rev = baseSnap.revision + 20
  for (const [state, label] of [['waiting', 'waiting'], ['blocked', 'blocked'], ['offline', 'offline']]) {
    const next = structuredClone(baseSnap)
    next.revision = ++rev
    const m = next.roster.find((r) => r.key === 'm-s2')
    if (m) m.state = state
    window.replaySnapshot(next)
    observed[label] = readExec()
  }
  const unknownSnap = structuredClone(baseSnap)
  unknownSnap.revision = ++rev
  unknownSnap.roster = unknownSnap.roster.filter((r) => r.key !== 'm-s2')
  const t2Unknown = unknownSnap.tasks.find((t) => t.id === 't-s2')
  if (t2Unknown?.detail) {
    t2Unknown.detail.attemptMember = null
    delete t2Unknown.detail.attempt
  }
  window.replaySnapshot(unknownSnap)
  observed.unknown = readExec()

  const recycledSnap = structuredClone(baseSnap)
  recycledSnap.revision = ++rev
  recycledSnap.slices = recycledSnap.slices.filter((s) => s.key !== 'slice-s2')
  const t2 = recycledSnap.tasks.find((t) => t.id === 't-s2')
  if (t2?.detail) {
    t2.detail.sliceKey = null
    if (t2.detail.attempt) t2.detail.attempt.worktreeRecycled = true
  }
  window.replaySnapshot(recycledSnap)
  observed.recycled = document.querySelector('.focus-worktree-visibility')?.textContent ?? ''

  const crossRunSnap = structuredClone(baseSnap)
  crossRunSnap.revision = ++rev
  crossRunSnap.selectedRun = null
  const c1 = crossRunSnap.tasks.find((t) => t.id === 't-s1')
  const c2 = crossRunSnap.tasks.find((t) => t.id === 't-s2')
  if (c1?.detail) c1.detail.runId = 'run-1'
  if (c2?.detail) c2.detail.runId = 'run-2'
  window.replaySnapshot(crossRunSnap)
  document.querySelector('.delivery-queue-row[data-task-id="t-s1"] [data-action="select-progress-slice"]')?.click()
  observed.crossRunStripHidden = !document.querySelector('.other-active-strip')
  return observed
})
assert(
  slice2States.waiting.includes('等待中') &&
    slice2States.blocked.includes('已阻塞') &&
    slice2States.offline.includes('已离线') &&
    slice2States.unknown.includes('状态无法确认') &&
    slice2States.crossRunStripHidden &&
    slice2States.recycled.includes('工作树已回收'),
  `Slice 2 executor states/recycled visibility mismatch: ${JSON.stringify(slice2States)}`
)

// Narrow 240px & dark theme Slice 2 clean layout & visual capture
await navigate(`${URL}?scenario=slice2-execution&theme=dark`)
const s2NarrowScale = await setViewport(280, 900)
await page.waitForSelector('.other-active-strip')
await assertCleanLayout('slice2-280-dark')
await capture('slice2-viewing-slice1-280-dark', 280, 900, s2NarrowScale)
await setViewport(240, 900)
await assertCleanLayout('slice2-240-dark')
await page.click('.other-active-pill')
await page.waitForFunction(() => document.querySelector('.focus-task-card')?.dataset.taskId === 't-s2')
await assertCleanLayout('slice2-active-240-dark')

report.r2Slice2 = { historyAudit, hoverStabilityAudit, selectAudit, errorRecoveryAudit, slice2Initial, slice2Focused }

await page.cdp('Emulation.clearDeviceMetricsOverride', {})
await writeFile(`${OUTPUT}/swarm-ui-qa.json`, JSON.stringify(report, null, 2) + '\n')
console.log(`Swarm UI passed ${report.checks.length} checks and ${report.lgFusionGeometry.length} LG-FUSION geometry audits`)
