export function projectDeliveryReplay(snapshot, scene, postDefaults) {
  const [main, work] = snapshot.slices
  const task = snapshot.tasks[0]
  const runId = snapshot.selectedRun
  const now = snapshot.at
  const dispatch = 'dispatch-lead'
  const complete = scene === 'merged'
  const working = scene === 'dispatched' || scene === 'developing' || scene === 'rework' || scene === 'submitted'
  snapshot.roster[0].state = working ? 'working' : 'done'
  snapshot.roster[0].workspaceJumpKey = 'replay-lead-workspace'
  task.detail.runId = runId
  task.detail.attempt = {
    dispatchId: dispatch, worktreeKey: work.key, dispatchedAt: task.at,
    events: [
      ...snapshot.timeline.filter(({ slice }) => slice === work.key).slice().reverse(),
      { kind: 'dispatch', at: task.at }
    ],
    previous: []
  }
  if (scene === 'dispatched' || scene === 'developing') {
    work.stage = 1
    work.head = null
    work.verify = 'unknown'
    work.verifyChecks = []
    work.verifyHead = null
    work.deliveryGaps = []
    task.detail.attempt.events = [{ kind: 'dispatch', at: task.at }]
  }
  const record = {
    id: 'replay-lead', taskId: task.id, runId, kind: 'implementation',
    attempts: [{
      taskId: task.id, title: task.title, dispatchId: dispatch, member: task.detail.attemptMember,
      startedAt: task.at, completedAt: task.completedAt, ended: complete,
      version: { reported: complete ? work.head : null, commits: work.head ? [work.head] : [] },
      outcome: complete ? 'succeeded' : 'unknown', report: { state: 'pending' }
    }],
    currentAttemptId: dispatch, reviews: [], currentHead: work.head, pr: work.pr,
    acceptance: complete ? {
      method: 'merge', pr: work.pr, target: 'main', sourceHead: work.head, acceptedHead: work.head,
      targetHead: 'dca11e01', at: now
    } : null,
    gaps: []
  }
  const byRound = new Map()
  for (const post of snapshot.board.filter((post) => post.kind === 'review')) {
    const id = 'replay-review-' + post.round
    const taskId = 'task-' + id
    Object.assign(post, { reviewId: id, deliveryId: record.id, taskId })
    byRound.set(post.round, {
      id, taskId, dispatchId: post.dispatchId, member: post.member, attemptId: dispatch,
      head: post.head, round: post.round, at: post.at, applicability: post.head === work.head ? 'current' : 'historical',
      status: post.type === 'STARTED' ? 'pending' : post.outcome === 'PASS' ? 'pass' : 'fail',
      reason: null, postId: null
    })
  }
  record.reviews = [...byRound.values()].reverse()
  for (const round of record.reviews) {
    if (round.status === 'pending' && scene !== 'reported') continue
    if (scene === 'reported' && round.status === 'pending') {
      round.status = 'unconfirmed'
      const reviewer = snapshot.roster.find(({ key }) => key === round.member)
      if (reviewer) reviewer.state = 'done'
    }
    round.postId = 'report-' + round.id
    round.reportSummary = round.status === 'fail' ? '切换批次后仍显示旧标题。'
      : round.status === 'pass' ? 'L2 独审通过，已核对批次标题。' : '已交回审查记录。'
    snapshot.board.push({ ...postDefaults, id: round.postId, at: round.at, type: 'worker_done', outcome: 'succeeded',
      subject: '独审回报', body: round.reportSummary, taskId: round.taskId, dispatchId: round.dispatchId,
      reviewId: round.id, deliveryId: record.id, member: round.member, head: round.head,
      from: '@reviewer', to: '@main', recipient: 'm-main', sequence: 30 + round.round })
  }

  const siblingEnded = ['reverify', 'review-2', 'ci', 'gate', 'merged'].includes(scene)
  const siblingHead = scene === 'returned' ? 'bb02f9c1' : 'bb01f9c1'
  const parallelKey = 'slice-replay-sibling'
  const parallelDispatch = 'dispatch-sibling'
  const sibling = {
    id: 'replay-sibling', taskId: 't-replay-sibling', runId, kind: 'implementation',
    attempts: [{ taskId: 't-replay-sibling', title: '校正独立任务的缓存索引', dispatchId: parallelDispatch,
      member: 'm-replay-sibling', startedAt: task.at, completedAt: siblingEnded ? now : null, ended: siblingEnded,
      version: { reported: null, commits: [siblingHead] }, outcome: siblingEnded ? 'succeeded' : 'unknown', report: { state: 'pending' } }],
    currentAttemptId: parallelDispatch, currentHead: siblingHead, reviews: [],
    pr: siblingEnded ? 75 : null, acceptance: siblingEnded ? {
      method: 'merge', pr: 75, target: 'main', sourceHead: siblingHead, acceptedHead: siblingHead,
      targetHead: 'b73d114e', at: now
    } : null,
    gaps: []
  }
  const parallelTask = {
    id: sibling.taskId, title: '校正独立任务的缓存索引并保留既有冷启动回退路径', summary: '并行更新索引',
    state: siblingEnded ? 'done' : 'running', members: ['m-replay-sibling'], dependsOn: [],
    at: task.at + 1_000, completedAt: siblingEnded ? now : null,
    detail: { sliceKey: parallelKey, attemptMember: 'm-replay-sibling', runId, goal: '并行更新索引',
      report: null, gateQuestion: null, recentPosts: [], canPreviewReview: false,
      attempt: { dispatchId: parallelDispatch, worktreeKey: parallelKey, dispatchedAt: task.at, previous: [],
        events: [{ kind: 'dispatch', at: task.at }] } }
  }
  snapshot.slices = [main, work, {
    ...work, key: parallelKey, label: '索引工作树', head: siblingHead, stage: 1, pr: sibling.pr,
    verify: 'unknown', verifyChecks: [], verifyHead: null, crossReview: 'unknown', lastRound: null, receiptHead: null,
    ci: null, verifiedAt: null, deliveryGaps: [], blockingFindings: []
  }]
  snapshot.roster.push({ ...snapshot.roster[0], key: 'm-replay-sibling', slice: parallelKey, label: '索引执行者',
    state: siblingEnded ? 'done' : 'working', jump: null, workspaceJumpKey: undefined })
  snapshot.tasks.push(parallelTask)
  snapshot.deliveryCatalog = { records: [record, sibling], extraTasks: [],
    scope: { known: true, limited: false, raw: snapshot.tasks.length + record.reviews.length } }
  snapshot.runCoverage = { recent: 2, identified: 2, identifiedComplete: true, gatesChecked: 2, gatesComplete: true }
  snapshot.projectDecisions = scene === 'gate'
    ? [{ id: 'replay-gate', kind: 'gate2', runId, taskId: task.id, sliceKey: work.key,
      label: task.title, question: '是否放行已核对的当前提交？' }] : []
}
