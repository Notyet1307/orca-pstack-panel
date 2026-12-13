import { CIRCUIT_LIMIT, emptySnapshot, STAGES, unlockReason } from './protocol.ts'
import type { Assessment, Member, Slice, Snapshot, UnlockChallenge } from './protocol.ts'

const assessment: Record<Assessment, string> = {
  pass: '通过', fail: '失败', pending: '待核验', unknown: '未知', stale: '旧 HEAD', invalid: '证据不一致'
}
const eventLabels = {
  commit: '提交', 'verify-pass': '验证通过', 'verify-fail': '验证失败', 'review-start': '终审派发',
  'review-pass': '终审通过', 'review-fail': '终审失败', pr: '工作树已关联 PR', 'ci-ready': 'Watch-PR 记录 CI 就绪'
}
const roles = { main: 'main', implementer: '实现者', reviewer: '终审者', 'watch-pr': 'Watch-PR', member: '成员' }
const memberStates = { working: '工作中', waiting: '等待', blocked: '阻塞', done: '完成', unknown: '未知' }
const alerts = {
  gate1: 'L3 Gate 1 待确认',
  circuit: '已记录连续三轮或以上终审失败',
  gate2: 'Watch-PR 记录待 Gate 2 放行'
}
const health = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' }
const source = { available: '已读取', partial: '仅部分可见', unknown: '未知' }
const project = document.querySelector<HTMLSelectElement>('#project')!
const refresh = document.querySelector<HTMLButtonElement>('#refresh')!
const feedback = document.querySelector<HTMLElement>('#feedback')!
const notices = document.querySelector<HTMLElement>('#alerts')!
const content = document.querySelector<HTMLElement>('main')!
const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role=tab]'))
const unlockDialog = document.querySelector<HTMLDialogElement>('#unlock-dialog')!
const unlockTarget = document.querySelector<HTMLDListElement>('#unlock-target')!
const reason = document.querySelector<HTMLInputElement>('#unlock-reason')!
const check = document.querySelector<HTMLInputElement>('#unlock-check')!
const confirm = document.querySelector<HTMLButtonElement>('#unlock-confirm')!
const cancel = document.querySelector<HTMLButtonElement>('#unlock-cancel')!
const openRows = new Set<string>()
const retiredStreams = new Set<string>()
let snapshot = emptySnapshot()
let activeTab = 'overview'
let pending = false
let requested: string | null = null
let challenge: UnlockChallenge | null = null
let submitting = false
let expires: ReturnType<typeof setTimeout> | undefined

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const child = document.createElement(tag)
  if (text !== undefined) child.textContent = text
  if (className) child.className = className
  return child
}

function status(text: string) {
  feedback.textContent = text
  feedback.hidden = !text
}

function treeName(key: string) {
  return snapshot.slices.find((slice) => slice.key === key)?.label ?? '工作树'
}

function card(key: string, heading: HTMLElement, body: HTMLElement) {
  const details = element('details', undefined, 'card')
  details.open = openRows.has(key)
  details.addEventListener('toggle', () => {
    if (details.open) openRows.add(key)
    else openRows.delete(key)
  })
  const summary = element('summary')
  summary.append(heading)
  body.classList.add('card-body')
  details.append(summary, body)
  return details
}

function sliceCard(slice: Slice) {
  const heading = element('span', undefined, 'row')
  heading.append(element('strong', slice.label))
  if (slice.tier) heading.append(element('span', slice.tier, `pill ${slice.tier.toLowerCase()}`))
  heading.append(element('span', slice.head ?? 'HEAD 未知', 'mono muted'))
  const summary = element('span', undefined, 'slice-summary')
  const nodes = element('span', undefined, 'stage-nodes')
  nodes.setAttribute('aria-hidden', 'true')
  for (const index of STAGES.keys()) {
    nodes.append(element('span', undefined, index === slice.stage ? 'current' : undefined))
  }
  summary.append(heading, element('span', slice.stage === null ? '当前阶段未知' : STAGES[slice.stage], 'stage-label'), nodes)
  const body = element('div')
  body.append(element('p', `实现 ${slice.implementation === null ? '?' : `R${slice.implementation}`} · 终审 ${slice.review === null ? '?' : `R${slice.review}`}/3`, 'meta'))
  body.append(element('p', slice.failures === null ? '连续 FAIL 与熔断状态未知' :
    `连续 FAIL ${slice.failures} · 距三连失败 ${Math.max(0, CIRCUIT_LIMIT - slice.failures)} 轮`, 'meta muted'))
  const list = element('ol', undefined, 'pipeline')
  for (const [index, label] of STAGES.entries()) {
    const skipped = index === 0 && (slice.tier === 'L1' || slice.tier === 'L2')
    const li = element('li', skipped ? `${label} · 跳过` : label,
      skipped ? 'skipped' : slice.stage === index ? 'active' : undefined)
    if (slice.stage === index && !skipped) li.setAttribute('aria-current', 'step')
    list.append(li)
  }
  body.append(list)
  if (slice.tier === 'L3') {
    body.append(element('p', `Blast-Radius · ${slice.report?.independent ? '终审有独立验证记录' : '独立验证未知'} · TSV ${slice.decisions} 条`, 'meta muted'))
  }
  return card(`slice:${slice.key}`, summary, body)
}

function updateConfirmation() {
  confirm.disabled = submitting || !check.checked || !unlockReason(reason.value)
}

function closeConfirmation(sendCancellation: boolean) {
  const token = challenge?.token
  challenge = null
  requested = null
  if (expires) clearTimeout(expires)
  reason.value = ''
  check.checked = false
  unlockTarget.replaceChildren()
  if (unlockDialog.open) unlockDialog.close()
  if (sendCancellation && token) void orca.plugin.request('swarm.unlock.cancel', { token }).catch(() => {})
}

function offer(key: string) {
  const button = element('button', '申请解锁', 'unlock-offer')
  button.type = 'button'
  button.setAttribute('aria-label', `申请解锁 ${treeName(key)}`)
  button.addEventListener('click', async (event) => {
    if (!event.isTrusted || submitting || challenge || requested) return
    status('')
    requested = key
    try {
      const result = await orca.plugin.request('swarm.unlock.prepare', { key, revision: snapshot.revision })
      if (result !== 'armed') {
        closeConfirmation(false)
        status(result === 'busy' ? '已有解锁确认正在处理。' : '解锁条件已变化。请刷新后查看。')
      } else if (!challenge && requested === key) {
        expires = setTimeout(() => {
          closeConfirmation(false)
          status('未收到解锁确认，请刷新后查看。')
        }, 3000)
      }
    } catch {
      closeConfirmation(false)
      status('无法核验解锁条件。')
    }
  })
  return button
}

orca.plugin.on('swarm.unlock.challenge', (value) => {
  if (requested !== value.key || challenge || !snapshot.slices.some((slice) => slice.key === value.key && slice.unlockable)) {
    void orca.plugin.request('swarm.unlock.cancel', { token: value.token }).catch(() => {})
    return
  }
  if (expires) clearTimeout(expires)
  challenge = value
  for (const [label, text] of [['项目', value.project], ['工作树', value.worktree], ['HEAD', value.head]]) {
    unlockTarget.append(element('dt', label), element('dd', text, label === 'HEAD' ? 'mono' : undefined))
  }
  reason.disabled = false
  check.disabled = false
  cancel.disabled = false
  updateConfirmation()
  unlockDialog.showModal()
  expires = setTimeout(() => {
    if (submitting) return
    closeConfirmation(true)
    status('确认已过期。')
  }, Math.max(0, value.expiresAt - Date.now()))
})

reason.addEventListener('input', updateConfirmation)
check.addEventListener('change', updateConfirmation)
cancel.addEventListener('click', () => closeConfirmation(true))
unlockDialog.addEventListener('cancel', (event) => {
  event.preventDefault()
  if (!submitting) closeConfirmation(true)
})
confirm.addEventListener('click', async (event) => {
  if (!event.isTrusted || !challenge || submitting || !check.checked) return
  const decision = unlockReason(reason.value)
  if (!decision) return
  const { token } = challenge
  submitting = true
  reason.value = ''
  reason.disabled = true
  check.disabled = true
  cancel.disabled = true
  updateConfirmation()
  try {
    const result = await orca.plugin.request('swarm.unlock.confirm', { token, reason: decision, confirmed: true })
    status(result === 'done' ? '已核实解除熔断。' : result === 'uncertain' ?
      '已重新核验指标，解锁结果仍未确认。请查看本机审计记录。' :
      result === 'refused' ? 'orca-kit 拒绝解锁，请检查额度和当前证据。' : '解锁条件已变化，确认已失效。')
  } catch {
    try { redraw(await orca.plugin.request('swarm.refresh')) } catch {}
    status('解锁结果未确认，请查看本机审计记录。')
  } finally {
    submitting = false
    closeConfirmation(false)
  }
})

function elapsed(member: Member) {
  if (member.since === null || snapshot.at === null) return '耗时未知'
  const minutes = Math.floor(Math.max(0, snapshot.at - member.since) / 60_000)
  if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  return minutes ? `${minutes} 分钟` : '不足 1 分钟'
}

function memberRow(member: Member) {
  const node = element('div', undefined, 'member')
  const heading = element('div', undefined, 'row')
  heading.append(element('strong', roles[member.role]), element('span', treeName(member.slice), 'muted'), element('span', memberStates[member.state], 'pill'))
  node.append(heading, element('div', `${member.engine ?? '引擎未知'} · ${member.model ?? '模型未知'} · ${elapsed(member)}`, 'meta muted'))
  if (!member.jump) {
    node.append(element('span', '无可定位的终端或工作区', 'meta muted'))
    return node
  }
  const button = element('button', member.jump === 'terminal' ? '定位终端' : '打开工作区 · 会话不可定位')
  const revision = snapshot.revision
  button.type = 'button'
  button.addEventListener('click', async () => {
    button.disabled = true
    try {
      const answer = await orca.plugin.request('swarm.focus', { revision, key: member.key })
      status(answer.result === 'unavailable' ? '定位失败。终端可能已关闭或授权不可用。' : '')
    } catch {
      status('定位失败。终端或工作区不可用。')
    } finally {
      button.disabled = false
    }
  })
  node.append(button)
  return node
}

function overview() {
  if (!snapshot.slices.length) content.append(element('p', '没有已确认的工作树记录。', 'muted'))
  for (const slice of snapshot.slices) content.append(sliceCard(slice))
  if (!snapshot.slices.length) return
  content.append(element('h2', '项目成员'))
  if (!snapshot.members.length) content.append(element('p', '暂无可确认的成员。', 'muted'))
  for (const member of snapshot.members) content.append(memberRow(member))
}

function formatTime(at: number | null) {
  return at === null ? '时间未知' : new Date(at).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
  })
}

function timeline() {
  if (!snapshot.timeline.length) content.append(element('p', '暂无可确认的轮次事件。', 'muted'))
  for (const event of snapshot.timeline) {
    const heading = element('span', undefined, 'row')
    heading.append(element('strong', eventLabels[event.kind]), element('span', treeName(event.slice), 'muted'))
    const body = element('p', [formatTime(event.at), event.head, event.round ? `终审 R${event.round}` : null].filter(Boolean).join(' · '), 'muted meta')
    content.append(card(`event:${event.slice}:${event.kind}:${event.at}:${event.round}`, heading, body))
  }
}

function evidence() {
  content.append(element('p', `本机健康 ${health[snapshot.health]} · 编排 ${source[snapshot.orchestration]} · 指标 ${source[snapshot.metrics]}`, 'meta'))
  if (snapshot.configuredReviewer) content.append(element('p', `L3 默认终审模型 ${snapshot.configuredReviewer}`, 'meta muted'))
  for (const slice of snapshot.slices) {
    const body = element('div')
    body.append(element('p', `HEAD ${slice.head ?? '未知'} · 验证 ${assessment[slice.verify]} · 终审 ${assessment[slice.crossReview]}`))
    if (slice.report) {
      const report = slice.report
      body.append(element('p', `报告结论 ${assessment[report.verdict]} · 独立验收${report.independent ? '有记录' : '未知'} · 隐含决策${report.decisions ? '有记录' : '未知'} · 未覆盖项${report.gaps ? '有记录' : '未知'}`, 'meta muted'))
    }
    if (slice.decisions) {
      const list = element('ul', undefined, 'list')
      for (const row of snapshot.decisions.filter((decision) => decision.slice === slice.key)) {
        list.append(element('li', `${formatTime(row.at)} · ${row.phase} · ${row.result}`, 'meta'))
      }
      body.append(list)
    } else {
      body.append(element('p', '暂无可显示的决策行。', 'meta muted'))
    }
    content.append(card(`evidence:${slice.key}`, element('strong', `${slice.label} · TSV ${slice.decisions} 条`), body))
  }
}

function renderContent() {
  content.replaceChildren()
  content.setAttribute('aria-labelledby', activeTab)
  if (snapshot.availability === 'loading') {
    content.append(element('p', '正在读取项目进度…', 'muted'))
    return
  }
  if (snapshot.availability === 'no-project') {
    content.append(element('p', '未聚焦本机 Git 项目。可从上方选择项目。', 'muted'))
    return
  }
  if (snapshot.availability === 'unavailable') {
    content.append(element('p', '项目来源不可用或清单不完整。', 'muted'))
  }
  if (activeTab === 'overview') overview()
  if (activeTab === 'timeline') timeline()
  if (activeTab === 'evidence') evidence()
}

function redraw(next: Snapshot) {
  if (next.stream === snapshot.stream && next.revision < snapshot.revision) return
  if (retiredStreams.has(next.stream)) return
  if (snapshot.stream && next.stream !== snapshot.stream) {
    retiredStreams.add(snapshot.stream)
    if (!submitting) closeConfirmation(false)
  }
  if (next.project !== snapshot.project && next.availability !== 'loading') openRows.clear()
  snapshot = next
  if (!submitting && challenge && !next.slices.some((slice) => slice.key === challenge?.key && slice.unlockable)) {
    closeConfirmation(true)
    status('解锁目标已变化，确认已取消。')
  }
  const current = next.projects.find((item) => item.key === next.project)
  const follow = element('option', current && !next.pinned ? `跟随 · ${current.label}` : '跟随聚焦项目')
  follow.value = ''
  const options = next.projects.map((item) => {
    const option = element('option', item.label)
    option.value = item.key
    return option
  })
  if (next.pinned && !options.some((option) => option.value === next.pinned)) {
    const unavailable = element('option', '固定项目不可用')
    unavailable.value = next.pinned
    unavailable.disabled = true
    options.push(unavailable)
  }
  project.replaceChildren(follow, ...options)
  project.value = next.pinned ?? ''
  notices.replaceChildren(...next.alerts.map((alert) => {
    const node = element('div', `${treeName(alert.slice)} · ${alerts[alert.kind]}`, `alert ${alert.kind}`)
    if (alert.kind === 'circuit' && next.slices.some((slice) => slice.key === alert.slice && slice.unlockable)) {
      node.append(offer(alert.slice))
    }
    return node
  }))
  notices.hidden = !next.alerts.length
  renderContent()
}

function selectTab(tab: HTMLButtonElement) {
  activeTab = tab.id
  for (const button of tabs) {
    button.setAttribute('aria-selected', String(button === tab))
    button.tabIndex = button === tab ? 0 : -1
  }
  renderContent()
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab))
  tab.addEventListener('keydown', (event) => {
    const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) :
      offset ? tabs[(index + offset + tabs.length) % tabs.length] : undefined
    if (!next) return
    event.preventDefault()
    selectTab(next)
    next.focus()
  })
}

async function request(run: () => Promise<Snapshot>) {
  if (pending) return
  pending = true
  refresh.disabled = true
  project.disabled = true
  try {
    status('')
    redraw(await run())
  } catch {
    status('无法读取项目进度。可以重试刷新。')
    project.value = snapshot.pinned ?? ''
  } finally {
    pending = false
    refresh.disabled = false
    project.disabled = false
  }
}

refresh.addEventListener('click', () => void request(() => orca.plugin.request('swarm.refresh')))
project.addEventListener('change', () => {
  const key = project.value || null
  void request(() => orca.plugin.request('swarm.select', { key }))
})
orca.plugin.on('swarm.snapshot', redraw)
redraw(snapshot)
void request(() => orca.plugin.request('swarm.get'))
