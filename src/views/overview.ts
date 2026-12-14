import { createBeeSvg } from '../bees.ts'
import { element } from '../frame.ts'
import { chronologicalBoard, displayHandle, normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT } from '../protocol.ts'
import type { RosterMember, Slice } from '../protocol.ts'
import type { SwarmViewContext } from './context.ts'
import {
  ASSESSMENT_LABELS,
  beeAvatar,
  EVENT_LABELS,
  formatDateTime,
  HEALTH_LABELS,
  iconSvg,
  memberPalette,
  renderSourceNotice,
  resolveSliceReviewJudgment,
  ROLE_LABELS,
  sliceName,
  sliceStatus,
  SOURCE_LABELS,
  STAGE_LABELS,
  taskStateBadge,
  visibleSlices
} from './format.ts'

function renderGoalCard(ctx: SwarmViewContext, roster: RosterMember[]): HTMLElement {
  const card = element('section', undefined, 'surface-card goal-card')
  card.append(element('p', '目标', 'section-eyebrow'))
  const activeRun = ctx.snapshot.selectedRun ? ctx.snapshot.runs.find((r) => r.id === ctx.snapshot.selectedRun) : null
  const activeProject = ctx.snapshot.projects.find((p) => p.key === ctx.snapshot.project)
  const headline = ctx.snapshot.goal || activeRun?.label || (activeProject ? `${activeProject.label} · 并发交付与审核进展` : '并发交付总览')
  card.append(element('h2', headline, 'goal-title'))

  const reportedTasks = ctx.snapshot.tasks.filter((t) => taskStateBadge(t).kind === 'reported').length
  const failedTasks = ctx.snapshot.tasks.filter((t) => taskStateBadge(t).kind === 'blocked').length
  const slices = visibleSlices(ctx.snapshot)
  const reviewPass = slices.filter((s) => s.crossReview === 'pass').length
  const reviewFail = slices.filter((s) => s.crossReview === 'fail').length
  const activeCount = roster.filter((m) => !m.retired).length
  const taskPart = ctx.snapshot.availability === 'unavailable'
    ? '工作树清单不可用'
    : ctx.snapshot.tasks.length
      ? failedTasks
        ? `${reportedTasks} / ${ctx.snapshot.tasks.length} 项派工已回报 · ${failedTasks} 项受阻`
        : `${reportedTasks} / ${ctx.snapshot.tasks.length} 项派工已回报`
      : `${slices.length} 棵工作树`
  const summaryParts = [
    taskPart,
    reviewFail ? `${reviewFail} 棵终审待修复` : reviewPass ? `${reviewPass} 棵独立终审已通过` : ctx.snapshot.configuredReviewer ? `终审模型 ${ctx.snapshot.configuredReviewer}` : '独立终审待触发',
    `本机健康 ${HEALTH_LABELS[ctx.snapshot.health]}`,
    `编排 ${SOURCE_LABELS[ctx.snapshot.orchestration]}`,
    `指标 ${SOURCE_LABELS[ctx.snapshot.metrics]}`,
    `${activeCount} 位活跃成员`
  ]
  card.append(element('p', summaryParts.join(' · '), 'goal-subtitle'))
  return card
}

function renderTasksCard(ctx: SwarmViewContext, roster: RosterMember[]): HTMLElement {
  const card = element('section', undefined, 'surface-card tasks-card')
  const total = ctx.snapshot.tasks.length
  const reported = ctx.snapshot.tasks.filter((t) => taskStateBadge(t).kind === 'reported').length
  const failed = ctx.snapshot.tasks.filter((t) => taskStateBadge(t).kind === 'blocked').length
  const headerBtn = element('button', undefined, 'tasks-toggle')
  headerBtn.type = 'button'
  headerBtn.setAttribute('aria-expanded', String(ctx.tasksExpanded))

  const left = element('span', undefined, 'tasks-toggle-left')
  const allReported = total > 0 && reported === total && failed === 0
  const badgeClass = failed > 0 ? 'is-fail' : allReported ? 'is-done' : 'is-active'
  const badgePath = failed > 0 ? 'M5 5 L11 11 M11 5 L5 11' : allReported ? 'M4 8.2 L6.8 11 L12 5.4' : 'M8 3.5 A4.5 4.5 0 1 1 3.5 8'
  const badge = element('span', undefined, `task-icon ${badgeClass}`)
  badge.append(iconSvg(badgePath, 13))
  const countText = element('span', undefined, 'tasks-count')
  countText.append(
    element('strong', `${reported} / ${total}`),
    document.createTextNode(failed > 0 ? ` 已回报 · ${failed} 项受阻` : ' 已回报')
  )
  left.append(badge, countText)

  const chevron = element('span', undefined, `chevron${ctx.tasksExpanded ? ' is-open' : ''}`)
  chevron.append(iconSvg('M4.5 10 L8 6.5 L11.5 10', 14))
  headerBtn.append(left, chevron)
  headerBtn.addEventListener('click', () => {
    ctx.tasksExpanded = !ctx.tasksExpanded
    ctx.renderActiveTab()
  })
  card.append(headerBtn)

  if (!ctx.tasksExpanded) return card
  const list = element('div', undefined, 'tasks-list')
  if (!ctx.snapshot.tasks.length) {
    list.append(element('p', '当前运行暂无可归属派工。', 'empty-inline'))
  } else {
    const rosterByKey = new Map(roster.map((m) => [m.key, m]))
    for (const task of ctx.snapshot.tasks) {
      const row = element('div', undefined, 'task-row')
      const state = taskStateBadge(task)
      const iconClass = state.kind === 'blocked' ? 'is-fail' : state.kind === 'active' ? 'is-active' : 'is-done'
      const stateIcon = element('span', undefined, `task-icon ${iconClass}`)
      stateIcon.dataset.taskState = state.kind
      stateIcon.append(iconSvg(
        state.kind === 'blocked' ? 'M5 5 L11 11 M11 5 L5 11' : state.kind === 'reported' ? 'M4 8.2 L6.8 11 L12 5.4' : 'M8 4.2 A3.8 3.8 0 1 1 4.2 8',
        12
      ))
      const body = element('div', undefined, 'task-body')
      body.append(element('div', task.title, 'task-title'))
      if (task.summary) body.append(element('div', task.summary, 'task-summary'))
      row.append(stateIcon, body)

      const assigneeId = task.members[0]
      const assignee = assigneeId ? rosterByKey.get(assigneeId) : undefined
      if (assignee) {
        const pill = element('span', undefined, 'assignee-pill')
        pill.append(createBeeSvg(memberPalette(assignee), { size: 16 }), element('span', displayHandle(assignee)))
        row.append(pill)
      }
      list.append(row)
    }
  }
  card.append(list)
  return card
}

function renderSliceThreadCard(ctx: SwarmViewContext, slice: Slice): HTMLElement {
  const details = element('details', undefined, 'surface-card thread-card')
  details.open = ctx.expandedSlices.has(slice.key)
  details.addEventListener('toggle', () => {
    if (details.open) ctx.expandedSlices.add(slice.key)
    else ctx.expandedSlices.delete(slice.key)
  })

  const info = sliceStatus(slice)
  const summary = element('summary', undefined, 'thread-summary')
  const left = element('span', undefined, 'thread-main')
  const titleRow = element('span', undefined, 'thread-title-row')
  titleRow.append(
    element('span', undefined, `thread-dot is-${info.tone}`),
    element('strong', slice.label, 'thread-title'),
    element('span', info.label, `thread-status is-${info.tone}`)
  )
  if (slice.tier) titleRow.append(element('span', slice.tier, `tier-pill tier-${slice.tier.toLowerCase()}`))

  const judgment = resolveSliceReviewJudgment(slice)
  const subRow = element('span', undefined, 'thread-subtitle')
  const stageText = slice.stage === null ? '当前阶段未知' : STAGE_LABELS[slice.stage]
  subRow.append(
    element('span', slice.head ?? 'HEAD 未知', slice.head ? 'mono' : undefined),
    document.createTextNode(` · 验证 ${ASSESSMENT_LABELS[slice.verify]} · 终审 ${judgment.badgeLabel} · `),
    element('span', stageText, 'stage-label')
  )
  const stageNodes = element('span', undefined, 'stage-nodes')
  stageNodes.setAttribute('aria-hidden', 'true')
  for (const idx of STAGE_LABELS.keys()) {
    const doneStep = slice.stage !== null && idx < slice.stage
    stageNodes.append(element('span', undefined, idx === slice.stage ? 'current' : doneStep ? 'done' : undefined))
  }
  left.append(titleRow, subRow, stageNodes)

  const right = element('span', undefined, 'thread-progress')
  const bar = element('span', undefined, 'mini-progress')
  const fill = element('span', undefined, `mini-progress-fill is-${info.tone}`)
  fill.style.width = `${Math.round((info.done / info.total) * 100)}%`
  bar.append(fill)
  const arrow = element('span', undefined, 'thread-arrow')
  arrow.append(iconSvg('M6 4 L10 8 L6 12', 13))
  right.append(bar, element('span', `${info.done}/${info.total}`, 'mono muted'), arrow)

  summary.append(left, right)

  const body = element('div', undefined, 'thread-detail')
  const metaLine = `实现 ${slice.implementation === null ? '未知' : `第 ${slice.implementation} 轮`} · 终审 ${slice.review === null ? '未知' : `第 ${slice.review} / 3 轮`} · ${
    slice.failures !== null ? `连续未通过 ${slice.failures} 轮（距熔断 ${Math.max(0, CIRCUIT_LIMIT - slice.failures)} 轮）`
      : slice.failuresLowerBound !== null ? `连续未通过 ≥ ${slice.failuresLowerBound} 轮` : '连续未通过状态未知'
  }`
  body.append(element('p', metaLine, 'detail-meta'))

  const pipeline = element('ol', undefined, 'pipeline')
  for (const [idx, label] of STAGE_LABELS.entries()) {
    const skipped = idx === 0 && (slice.tier === 'L1' || slice.tier === 'L2')
    const completed = !skipped && slice.stage !== null && idx < slice.stage
    const active = !skipped && slice.stage === idx
    const li = element('li', skipped ? `${label} · 跳过` : label, skipped ? 'skipped' : active ? 'active' : completed ? 'completed' : undefined)
    if (active) li.setAttribute('aria-current', 'step')
    pipeline.append(li)
  }
  body.append(pipeline)

  const evidenceBox = element('div', undefined, 'evidence-strip')
  if (slice.report) {
    const r = slice.report
    evidenceBox.append(element(
      'p',
      `终审报告 ${ASSESSMENT_LABELS[r.verdict]} · 独立验收${r.independent ? '已记录' : '未知'} · 隐含决策${r.decisions ? '已记录' : '未知'} · 未覆盖项${r.gaps ? '已记录' : '未知'}`,
      'detail-meta'
    ))
  } else if (slice.tier === 'L3') {
    evidenceBox.append(element('p', `L3 影响面独立验收待记录 · 决策记录 ${slice.decisions} 条`, 'detail-meta'))
  }
  const rows = ctx.snapshot.decisions.filter((d) => d.slice === slice.key)
  if (rows.length) {
    evidenceBox.append(element('p', `决策记录（${rows.length} 条）`, 'evidence-subhead'))
    const list = element('ul', undefined, 'tsv-list')
    for (const row of rows) {
      list.append(element('li', `${formatDateTime(row.at)} · ${row.phase} · ${row.result}`))
    }
    evidenceBox.append(list)
  }
  const sliceEvents = ctx.snapshot.timeline.filter((ev) => ev.slice === slice.key)
  if (sliceEvents.length) {
    evidenceBox.append(element('p', `轮次事件（${sliceEvents.length} 条）`, 'evidence-subhead'))
    const evList = element('ul', undefined, 'tsv-list')
    for (const ev of sliceEvents) {
      const meta = [formatDateTime(ev.at), ev.head, ev.round ? `终审 R${ev.round}` : null].filter(Boolean).join(' · ')
      evList.append(element('li', `${EVENT_LABELS[ev.kind]} · ${meta}`))
    }
    evidenceBox.append(evList)
  }
  if (evidenceBox.childNodes.length) body.append(evidenceBox)

  if (slice.unlockable) {
    const actionRow = element('div', undefined, 'thread-actions')
    actionRow.append(ctx.unlock.offer(slice.key, slice.label))
    body.append(actionRow)
  }

  details.append(summary, body)
  return details
}

export function renderOverview(ctx: SwarmViewContext) {
  const roster = normalizedRoster(ctx.snapshot)
  const posts = chronologicalBoard(ctx.snapshot)
  const notice = renderSourceNotice(ctx.snapshot)
  if (notice) ctx.contentEl.append(notice)
  ctx.contentEl.append(renderGoalCard(ctx, roster))
  ctx.contentEl.append(renderTasksCard(ctx, roster))

  const threadsSection = element('section', undefined, 'overview-group')
  threadsSection.append(element('h2', '交付工作树', 'group-heading'))
  const slices = visibleSlices(ctx.snapshot)
  if (slices.length) {
    for (const slice of slices) threadsSection.append(renderSliceThreadCard(ctx, slice))
  } else if (ctx.snapshot.threads.length) {
    for (const thread of ctx.snapshot.threads) {
      const card = element('div', undefined, 'surface-card thread-fallback')
      const left = element('div', undefined, 'thread-main')
      const row = element('div', undefined, 'thread-title-row')
      row.append(element('span', undefined, 'thread-dot is-idle'), element('strong', thread.subject, 'thread-title'), element('span', '已回报', 'thread-status'))
      left.append(row, element('p', `${thread.posts.length} 条记录`, 'thread-subtitle'))
      const right = element('div', undefined, 'thread-progress')
      right.append(element('span', `${thread.posts.length}/${thread.posts.length}`, 'mono muted'))
      card.append(left, right)
      threadsSection.append(card)
    }
  } else {
    const msg = ctx.snapshot.availability === 'unavailable'
      ? '项目工作树清单不可用，无法确认交付线程。'
      : '当前项目暂无活跃工作树或交付线程。'
    threadsSection.append(element('p', msg, 'empty-inline'))
  }
  ctx.contentEl.append(threadsSection)

  if (ctx.snapshot.timeline.length) {
    const timelineSection = element('section', undefined, 'overview-group')
    timelineSection.append(element('h2', `时间线 · ${ctx.snapshot.timeline.length}`, 'group-heading'))
    const card = element('div', undefined, 'surface-card timeline-card')
    const list = element('ul', undefined, 'timeline-list')
    for (const ev of ctx.snapshot.timeline) {
      const li = element('li', undefined, 'timeline-row')
      const left = element('div', undefined, 'timeline-main')
      left.append(element('strong', EVENT_LABELS[ev.kind]), element('span', sliceName(ctx.snapshot, ev.slice), 'muted'))
      const right = element('span', undefined, 'muted')
      const parts = [formatDateTime(ev.at), ev.head, ev.round ? `终审 R${ev.round}` : null].filter(Boolean)
      parts.forEach((p, idx) => {
        if (idx > 0) right.append(document.createTextNode(' · '))
        if (/^(?:[a-f0-9]{7,40}|\d{2}:\d{2})$/i.test(p!)) right.append(element('span', p!, 'mono'))
        else right.append(document.createTextNode(p!))
      })
      li.append(left, right)
      list.append(li)
    }
    card.append(list)
    timelineSection.append(card)
    ctx.contentEl.append(timelineSection)
  }

  const teamSection = element('section', undefined, 'overview-group')
  teamSection.append(element('h2', '成员动态', 'group-heading'))
  const teamMembers = roster.filter((m) => !m.retired).sort((a, b) => Number(b.role === 'main') - Number(a.role === 'main'))
  const shown = teamMembers.length ? teamMembers.slice(0, 4) : roster.slice(0, 2)
  if (!shown.length) {
    teamSection.append(element('p', '暂无可确认的团队成员。', 'empty-inline'))
  } else {
    for (const member of shown) {
      const card = element('div', undefined, 'surface-card team-card')
      const latestPost = [...posts].reverse().find((p) => p.member === member.key || (member.role === 'main' && !p.member && (p.from === '@main' || p.from === '@coordinator')))
      const sleeping = member.role === 'main' && member.state !== 'working'
      card.append(beeAvatar(memberPalette(member), { size: 38, sleeping, retired: member.retired, large: true }))
      const copy = element('div', undefined, 'team-copy')
      const nameRow = element('div', undefined, 'team-name-row')
      nameRow.append(
        element('strong', displayHandle(member), 'team-name'),
        element('span', [member.engine, member.model].filter(Boolean).join(' / ') || (member.role === 'main' ? ROLE_LABELS.main : '引擎未知'), 'muted')
      )
      const latestText = latestPost?.body || latestPost?.subject || `${member.label} · ${member.retired ? '已结束' : member.state === 'working' ? '执行中' : '待命中'}`
      copy.append(nameRow, element('p', latestText, 'team-summary'))
      card.append(copy)
      teamSection.append(card)
    }
  }
  ctx.contentEl.append(teamSection)
}
