import { element } from '../frame.ts'
import { normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT } from '../protocol.ts'
import type { BoardPost, RosterMember, Slice } from '../protocol.ts'
import { appendFormattedText } from '../safe-text.ts'
import type { SwarmViewContext } from './context.ts'
import {
  ASSESSMENT_LABELS,
  assessmentTone,
  describeReviewState,
  formatClock,
  formatDecision,
  formatHandleLabel,
  formatOutcome,
  formatUnlockQuota,
  nextStepSuggestion,
  pickKeyHandoffs,
  pickPrimarySituation,
  postDetailControl,
  renderReviewExcerpts,
  renderSourceNotice,
  renderVerifySummary,
  resolveSliceReviewJudgment,
  sliceName,
  taskStateBadge,
  visibleSlices
} from './format.ts'
import type { SwarmSurfaceConfig } from './surface.ts'

export const SIDEBAR_SURFACE: SwarmSurfaceConfig = {
  id: 'panel',
  defaultTab: 'overview',
  noProjectMessage: '未聚焦本机 Git 项目，可从上方选择项目。'
}

function appendRefAndClock(container: HTMLElement, post: Pick<BoardPost, 'sequence' | 'round' | 'kind' | 'at'>) {
  if (post.kind === 'inbox' && post.sequence !== null) {
    container.append(element('span', `#${post.sequence}`, 'mono'))
  } else if (post.kind === 'unlock') {
    container.append(element('span', '熔断解锁'))
  } else if (post.round !== null) {
    container.append(document.createTextNode('终审 '), element('span', `R${post.round}`, 'mono'))
  }
  if (container.childNodes.length > 0) container.append(document.createTextNode(' · '))
  container.append(element('span', formatClock(post.at), 'mono'))
}

function appendSourceTokens(container: HTMLElement, line: string) {
  const parts = line.split(' · ')
  parts.forEach((part, idx) => {
    if (idx > 0) container.append(document.createTextNode(' · '))
    if (/^(?:[a-f0-9]{7,40}|#\d+|\d{2}:\d{2}|R\d+)$/i.test(part)) {
      container.append(element('span', part, 'mono'))
    } else if (/^终审\s+(R\d+)$/.test(part)) {
      const match = part.match(/^终审\s+(R\d+)$/)!
      container.append(document.createTextNode('终审 '), element('span', match[1], 'mono'))
    } else if (/^(\d+月\d+日)\s+(\d{2}:\d{2})$/.test(part)) {
      const match = part.match(/^(\d+月\d+日)\s+(\d{2}:\d{2})$/)!
      container.append(document.createTextNode(`${match[1]} `), element('span', match[2], 'mono'))
    } else if (/^(?:快照|运行时间)\s+(.+)$/.test(part)) {
      const match = part.match(/^(快照|运行时间)\s+(.+)$/)!
      container.append(document.createTextNode(`${match[1]} `), element('span', match[2], 'mono'))
    } else {
      container.append(document.createTextNode(part))
    }
  })
}

function postSummaryLine(post: BoardPost): string {
  if (post.kind === 'review' || post.kind === 'unlock') {
    const desc = describeReviewState({
      status: post.type,
      verdict: post.outcome,
      reasonCode: post.reasonCode,
      round: post.round,
      head: post.head,
      tamperKind: post.tamperKind,
      unlock: post.unlock
    })
    return `${desc.label} · ${desc.detail}`
  }
  const text = (post.body || post.subject).replace(/\s+/g, ' ').trim()
  return text || '无正文内容'
}

function taskMetaLine(
  ctx: SwarmViewContext,
  members: string[],
  rosterByKey: Map<string, RosterMember>
): string {
  const first = members[0] ? rosterByKey.get(members[0]) : undefined
  if (!first) return '引擎未知'
  const tree = first.label || sliceName(ctx.snapshot, first.slice)
  const parts = [tree, first.engine].filter(Boolean)
  return parts.length ? parts.join(' · ') : '引擎未知'
}

function renderSidebarNow(ctx: SwarmViewContext) {
  const notice = renderSourceNotice(ctx.snapshot, true)
  if (notice) ctx.contentEl.append(notice)

  const situation = pickPrimarySituation(ctx.snapshot)
  const card = element('section', undefined, `situation-card is-${situation.tone}`)
  card.dataset.situationKind = situation.kind
  card.dataset.tone = situation.tone

  card.append(element('h2', situation.title, 'situation-title'))
  card.append(element('p', situation.body, 'situation-body'))

  if (situation.sourceLine) {
    const source = element('p', undefined, 'situation-source')
    appendSourceTokens(source, situation.sourceLine)
    card.append(source)
  }

  const actions = element('div', undefined, 'situation-actions')
  const strictOwnership = situation.kind !== 'idle' && situation.kind !== 'retired'
  const targetSliceKey = strictOwnership
    ? (situation.slice?.key ?? null)
    : (situation.slice?.key ?? visibleSlices(ctx.snapshot)[0]?.key ?? null)
  const inspectBtn = element('button', '核对证据', 'situation-btn')
  inspectBtn.type = 'button'
  inspectBtn.dataset.action = 'inspect-evidence'
  inspectBtn.disabled = targetSliceKey === null
  inspectBtn.addEventListener('click', () => {
    if (!targetSliceKey) return
    ctx.sidebarEvidenceSlice = targetSliceKey
    ctx.renderActiveTab()
  })
  actions.append(inspectBtn)
  if (targetSliceKey) {
    const full = element('button', '在全宽画布中核对', 'sb-inline-link')
    full.type = 'button'
    full.addEventListener('click', () => void ctx.openCanvas({ sliceKey: targetSliceKey, tab: 'board', detail: true }))
    actions.append(full)
  }
  card.append(actions)

  if (situation.otherCount > 0 || situation.externalAlertCount > 0) {
    const footer = element('div', undefined, 'situation-footer')
    if (situation.otherCount > 0) {
      const moreBtn = element('button', `另有 ${situation.otherCount} 项待处理 →`, 'sb-inline-link')
      moreBtn.type = 'button'
      moreBtn.addEventListener('click', () => {
        if (situation.nextPendingSliceKey) {
          ctx.sidebarEvidenceSlice = situation.nextPendingSliceKey
          ctx.renderActiveTab()
        } else {
          void ctx.openCanvas()
        }
      })
      footer.append(moreBtn)
    }
    if (situation.externalAlertCount > 0) {
      const extBtn = element('button', `其他工作树 ${situation.externalAlertCount} 项提醒`, 'sb-inline-link')
      extBtn.type = 'button'
      extBtn.addEventListener('click', () => void ctx.openCanvas())
      footer.append(extBtn)
    }
    card.append(footer)
  }

  ctx.contentEl.append(card)

  const roster = normalizedRoster(ctx.snapshot)
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const tasks = ctx.snapshot.tasks
  const reportedCount = tasks.filter((t) => taskStateBadge(t).kind === 'reported').length

  const tasksSection = element('section', undefined, 'sb-section sb-tasks')
  const tasksHead = element('div', undefined, 'sb-section-head')
  tasksHead.append(
    element('h3', '本次派工', 'sb-heading'),
    element('span', tasks.length ? `${reportedCount} / ${tasks.length} 已回报` : '暂无派工', 'sb-count')
  )
  tasksSection.append(tasksHead)

  if (!tasks.length) {
    tasksSection.append(element('p', '当前运行暂无派工记录。', 'sb-empty'))
  } else {
    const shown = ctx.sidebarTasksExpanded ? tasks : tasks.slice(0, 3)
    const list = element('div', undefined, 'sb-task-list')
    for (const task of shown) {
      const badge = taskStateBadge(task)
      const row = element('button', undefined, 'sb-task-row')
      row.type = 'button'
      row.dataset.taskId = task.id
      const member = task.members.map((id) => rosterByKey.get(id)).find((item) =>
        item && ctx.snapshot.slices.some((slice) => slice.key === item.slice))
      row.addEventListener('click', () => void ctx.openCanvas({
        taskId: task.id, sliceKey: member?.slice ?? null, tab: 'board', detail: false
      }))
      const main = element('span', undefined, 'sb-task-main')
      main.append(
        element('span', task.title, 'sb-task-title'),
        element('span', taskMetaLine(ctx, task.members, rosterByKey), 'sb-task-sub')
      )
      const pill = element('span', badge.label, `sb-badge is-${badge.tone}`)
      pill.dataset.taskState = badge.kind
      pill.dataset.tone = badge.tone
      row.append(main, pill)
      list.append(row)
    }
    tasksSection.append(list)

    if (tasks.length > 3) {
      const toggle = element('button', ctx.sidebarTasksExpanded ? '收起派工列表' : `全部 ${tasks.length} 项 →`, 'sb-more-link')
      toggle.type = 'button'
      toggle.addEventListener('click', () => {
        ctx.sidebarTasksExpanded = !ctx.sidebarTasksExpanded
        ctx.renderActiveTab()
      })
      tasksSection.append(toggle)
    }
  }
  ctx.contentEl.append(tasksSection)

  const handoffsSection = element('section', undefined, 'sb-section sb-handoffs')
  const handoffsHead = element('div', undefined, 'sb-section-head')
  handoffsHead.append(element('h3', '最近交接', 'sb-heading'))
  if (ctx.snapshot.board.length > 2) {
    const viewAll = element('button', '查看交接', 'sb-inline-link')
    viewAll.type = 'button'
    viewAll.addEventListener('click', () => ctx.dispatch({ type: 'switchTab', tab: 'board' }))
    handoffsHead.append(viewAll)
  }
  handoffsSection.append(handoffsHead)

  const keyTwo = pickKeyHandoffs(ctx.snapshot, 2)
  const newestTwo = [...ctx.snapshot.board]
    .sort((a, b) => b.at - a.at || (b.sequence ?? -1) - (a.sequence ?? -1))
  const recent: BoardPost[] = [...keyTwo]
  for (const post of newestTwo) {
    if (recent.length >= 2) break
    if (!recent.some((item) => item.id === post.id)) recent.push(post)
  }

  if (!recent.length) {
    handoffsSection.append(element('p', '当前运行暂无交接记录。', 'sb-empty'))
  } else {
    const list = element('div', undefined, 'sb-handoff-list')
    for (const post of recent) {
      const row = element('div', undefined, 'sb-handoff-row')
      const head = element('div', undefined, 'sb-handoff-head')
      const fromLabel = formatHandleLabel(post.from, post.member, roster)
      const toLabel = formatHandleLabel(post.to, post.recipient, roster)
      head.append(element('span', `${fromLabel} → ${toLabel}`, 'sb-handoff-route'))
      const meta = element('span', undefined, 'sb-handoff-meta')
      appendRefAndClock(meta, post)
      head.append(meta)
      row.append(head, element('p', postSummaryLine(post), 'sb-handoff-summary'))
      if (post.truncated) row.append(postDetailControl(post, ctx.openPostDetail))
      list.append(row)
    }
    handoffsSection.append(list)
  }

  const canvasBtn = element('button', '打开全宽交接与证据 →', 'sb-canvas-btn')
  canvasBtn.type = 'button'
  canvasBtn.disabled = ctx.snapshot.availability !== 'ready'
  canvasBtn.addEventListener('click', () => void ctx.openCanvas())
  handoffsSection.append(canvasBtn)

  ctx.contentEl.append(handoffsSection)
}

function renderEvidenceRow(dl: HTMLDListElement, label: string, build: (dd: HTMLElement) => void) {
  dl.append(element('dt', label))
  const dd = element('dd')
  build(dd)
  dl.append(dd)
}

function renderSidebarEvidence(ctx: SwarmViewContext) {
  const slices = visibleSlices(ctx.snapshot)
  const slice: Slice | undefined = slices.find((s) => s.key === ctx.sidebarEvidenceSlice) ??
    ctx.snapshot.slices.find((s) => s.key === ctx.sidebarEvidenceSlice) ??
    slices[0]
  if (!slice) {
    ctx.sidebarEvidenceSlice = null
    renderSidebarNow(ctx)
    return
  }

  const notice = renderSourceNotice(ctx.snapshot, true)
  if (notice) ctx.contentEl.append(notice)

  const topbar = element('div', undefined, 'evidence-topbar')
  const backBtn = element('button', '← 返回现况', 'back-btn')
  backBtn.type = 'button'
  backBtn.addEventListener('click', () => {
    ctx.sidebarEvidenceSlice = null
    ctx.renderActiveTab()
  })
  topbar.append(backBtn)

  const pickerSlices = slices.some((s) => s.key === slice.key) ? slices : [slice, ...slices]
  if (pickerSlices.length > 1) {
    const picker = element('select', undefined, 'evidence-slice-select')
    picker.setAttribute('aria-label', '选择工作树')
    for (const item of pickerSlices) {
      const opt = element('option', item.label)
      opt.value = item.key
      picker.append(opt)
    }
    picker.value = slice.key
    picker.addEventListener('change', () => {
      ctx.sidebarEvidenceSlice = picker.value
      ctx.renderActiveTab()
    })
    topbar.append(picker)
  } else {
    topbar.append(element('span', slice.label, 'evidence-slice-name'))
  }
  ctx.contentEl.append(topbar)

  const card = element('section', undefined, 'evidence-card')
  const dl = element('dl', undefined, 'evidence-dl')

  renderEvidenceRow(dl, '当前提交', (dd) => {
    dd.append(element('span', slice.head ?? '未知', 'mono'))
    if (slice.tier) {
      dd.append(document.createTextNode(' '), element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))
    }
  })

  renderEvidenceRow(dl, '本地验证', (dd) => {
    const vTone = assessmentTone(slice.verify)
    const pill = element('span', ASSESSMENT_LABELS[slice.verify], `sb-badge is-${vTone}`)
    pill.dataset.tone = vTone
    dd.append(pill)
    renderVerifySummary(dd, slice)
  })

  renderEvidenceRow(dl, '独立终审', (dd) => {
    const judgment = resolveSliceReviewJudgment(slice)
    const pill = element('span', judgment.badgeLabel, `sb-badge is-${judgment.tone}`)
    pill.dataset.tone = judgment.tone
    dd.append(pill)
    if (judgment.note) {
      dd.append(element('p', judgment.note, 'evidence-note'))
    }
    renderReviewExcerpts(dd, ctx.snapshot, slice)
  })

  renderEvidenceRow(dl, '熔断与额度', (dd) => {
    const failPart = slice.failures !== null
      ? `连续失败 ${slice.failures} / ${CIRCUIT_LIMIT} 轮`
      : slice.failuresLowerBound !== null
        ? `连续失败 ≥ ${slice.failuresLowerBound} 轮`
        : '失败计数未知'
    dd.textContent = `${failPart} · ${formatUnlockQuota(slice)}`
  })

  renderEvidenceRow(dl, '下一步', (dd) => {
    dd.textContent = nextStepSuggestion(slice)
  })

  card.append(dl)

  const decisions = ctx.snapshot.decisions.filter((row) => row.slice === slice.key).slice(0, 5)
  if (decisions.length) {
    const list = element('ul', undefined, 'tsv-list')
    for (const row of decisions) list.append(element('li', formatDecision(row)))
    card.append(element('h3', '决策记录', 'sb-heading'), list)
  }
  const actions = element('div', undefined, 'evidence-actions')
  const unlock = ctx.unlock.offer(slice)
  if (unlock) actions.append(unlock)
  if (slice.reportRef) {
    const report = element('button', '打开终审报告', 'situation-btn')
    report.type = 'button'
    report.addEventListener('click', () => void ctx.openReport(slice.key))
    actions.append(report)
  }
  const fullBtn = element('button', '在全宽画布中核对 →', 'sb-canvas-btn')
  fullBtn.type = 'button'
  fullBtn.disabled = ctx.snapshot.availability !== 'ready'
  fullBtn.addEventListener('click', () => void ctx.openCanvas({ sliceKey: slice.key, tab: 'board', detail: true }))
  actions.append(fullBtn)
  card.append(actions)

  ctx.contentEl.append(card)
}

function renderSidebarHandoffs(ctx: SwarmViewContext) {
  const notice = renderSourceNotice(ctx.snapshot, true)
  if (notice) ctx.contentEl.append(notice)

  const roster = normalizedRoster(ctx.snapshot)
  const allNewest = [...ctx.snapshot.board]
    .sort((a, b) => b.at - a.at || (b.sequence ?? -1) - (a.sequence ?? -1) || a.id.localeCompare(b.id))
  const keyPosts = pickKeyHandoffs(ctx.snapshot, 8)

  const bar = element('div', undefined, 'handoff-mode-bar')
  const modeGroup = element('div', undefined, 'segmented')
  modeGroup.setAttribute('role', 'group')
  modeGroup.setAttribute('aria-label', '交接筛选')

  const keyBtn = element('button', '关键交接', `seg-btn${ctx.sidebarHandoffMode === 'key' ? ' is-active' : ''}`)
  keyBtn.type = 'button'
  keyBtn.setAttribute('aria-pressed', String(ctx.sidebarHandoffMode === 'key'))
  keyBtn.addEventListener('click', () => {
    ctx.sidebarHandoffMode = 'key'
    ctx.renderActiveTab()
  })

  const allBtn = element('button', `全部 ${allNewest.length} 条`, `seg-btn${ctx.sidebarHandoffMode === 'all' ? ' is-active' : ''}`)
  allBtn.type = 'button'
  allBtn.setAttribute('aria-pressed', String(ctx.sidebarHandoffMode === 'all'))
  allBtn.addEventListener('click', () => {
    ctx.sidebarHandoffMode = 'all'
    ctx.renderActiveTab()
  })

  modeGroup.append(keyBtn, allBtn)
  bar.append(modeGroup)
  ctx.contentEl.append(bar)

  const shown = ctx.sidebarHandoffMode === 'key' ? keyPosts : allNewest
  if (!shown.length) {
    const emptyMsg = allNewest.length
      ? '暂无关键交接，可切换到全部记录查看。'
      : '当前运行暂无交接或终审记录。'
    ctx.contentEl.append(element('p', emptyMsg, 'empty-inline'))
    return
  }

  const feed = element('div', undefined, 'sb-feed')
  for (const post of shown) {
    const article = element('article', undefined, 'sb-post')
    const head = element('div', undefined, 'sb-post-head')
    const route = element('div', undefined, 'sb-post-route')
    const fromLabel = formatHandleLabel(post.from, post.member, roster)
    const toLabel = formatHandleLabel(post.to, post.recipient, roster)
    route.append(element('strong', fromLabel), element('span', ' → ', 'muted'), element('span', toLabel, 'muted'))

    const reviewDesc = (post.kind === 'review' || post.kind === 'unlock')
      ? describeReviewState({
          status: post.type,
          verdict: post.outcome,
          reasonCode: post.reasonCode,
          round: post.round,
          head: post.head,
          tamperKind: post.tamperKind,
          unlock: post.unlock
        })
      : null

    if (reviewDesc) {
      const pill = element('span', reviewDesc.label, `sb-badge is-${reviewDesc.tone}`)
      pill.dataset.tone = reviewDesc.tone
      route.append(pill)
    } else {
      const out = formatOutcome(post.outcome, post)
      if (out) {
        const pill = element('span', out.label, `sb-badge is-${out.tone}`)
        pill.dataset.tone = out.tone
        route.append(pill)
      }
    }

    const meta = element('span', undefined, 'sb-handoff-meta')
    appendRefAndClock(meta, post)
    head.append(route, meta)
    article.append(head)

    if (reviewDesc) {
      article.append(element('p', reviewDesc.detail, 'sb-post-detail'))
      if (post.body && !reviewDesc.detail.includes(post.body)) {
        const bodyWrap = element('div', undefined, 'post-body-wrap')
        appendFormattedText(bodyWrap, post.body)
        article.append(bodyWrap)
      }
    } else {
      const fullText = post.body || post.subject
      const isLong = !post.truncated && (fullText.length > 200 || fullText.split('\n').length > 4)
      const expanded = ctx.expandedPosts.has(post.id)
      const bodyWrap = element('div', undefined, `post-body-wrap${isLong && !expanded ? ' is-clamped' : ''}`)
      if (post.subject && post.body && post.subject !== post.type && !post.body.startsWith(post.subject)) {
        bodyWrap.append(element('p', post.subject, 'post-subject'))
      }
      appendFormattedText(bodyWrap, fullText)
      article.append(bodyWrap)

      if (isLong) {
        const toggle = element('button', expanded ? '收起' : '展开', 'link-btn')
        toggle.type = 'button'
        toggle.addEventListener('click', () => {
          if (ctx.expandedPosts.has(post.id)) ctx.expandedPosts.delete(post.id)
          else ctx.expandedPosts.add(post.id)
          ctx.renderActiveTab()
        })
        article.append(toggle)
      }
    }

    if (post.truncated) {
      article.append(postDetailControl(post, ctx.openPostDetail))
    }

    feed.append(article)
  }

  ctx.contentEl.append(feed)
}

export function renderSidebarContent(ctx: SwarmViewContext) {
  ctx.contentEl.replaceChildren()
  if (ctx.ui.tab === 'board') {
    renderSidebarHandoffs(ctx)
    return
  }
  if (ctx.sidebarEvidenceSlice !== null) {
    renderSidebarEvidence(ctx)
    return
  }
  renderSidebarNow(ctx)
}
