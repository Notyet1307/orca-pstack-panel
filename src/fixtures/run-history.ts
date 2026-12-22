import type { CliQuery } from '../local.ts'

export type HistoryFault = 'worker-page' | 'run-page' | 'run-list' | 'run-order' | 'run-detail' | 'tasks' | 'gates'

export function runHistory(count: number, project: string, otherProject: string, fault?: HistoryFault) {
  const now = Date.now() - 30_000
  const runs = Array.from({ length: count + 1 }, (_, index) => ({
    id: index === count ? 'run_other' : `run_history_${index}`,
    created_at: now + index * 1000
  }))
  const latest = runs[count - 1]
  const workers = runs.map(({ id }) => {
    const workspace = id === 'run_other' ? otherProject : project
    return {
      runId: id, dispatchId: `dispatch_${id}`, dispatchStatus: 'released',
      resource: { worktreeId: workspace },
      projection: { host: { id: 'local' }, workspace: { id: workspace } }
    }
  })
  workers.push(workers[0], { ...workers[0], dispatchId: 'dispatch_extra' })
  async function cli(query: CliQuery): Promise<Record<string, unknown>> {
    if (query.kind === 'runs') {
      if (fault === 'run-list') throw new Error('run list unavailable')
      const listed = fault === 'run-order' ? { id: latest.id } : latest
      return { runs: [...runs, listed], ...(fault === 'run-page' ? { nextCursor: '100' } : {}) }
    }
    if (query.kind === 'workers' && !query.id) {
      return { scope: { source: 'all' }, workers, page: { hasMore: fault === 'worker-page' } }
    }
    if (query.kind === 'workers') {
      return { scope: { source: 'flag', run: query.id }, workers: workers.filter((row) => row.runId === query.id) }
    }
    if (query.kind === 'run') {
      const run = runs.find(({ id }) => id === query.id)
      return { run: fault === 'run-detail' && run === latest ? runs.at(-1) : run }
    }
    if (query.kind === 'tasks') {
      if (fault === 'tasks' && query.id === latest.id) throw new Error('task list unavailable')
      return { runId: query.id, tasks: [] }
    }
    if (query.kind === 'gates') {
      return { runId: fault === 'gates' && query.id === latest.id ? 'run_other' : query.id, gates: [] }
    }
    if (query.kind === 'inbox') return { messages: [] }
    throw new Error('unexpected CLI query')
  }
  return { cli, newest: runs.slice(0, count).reverse().map(({ id }) => id) }
}

export function attentionHistory(project: string, otherProject: string, options: {
  count?: number; questionIndex?: number; oldIndex?: number; mode?: 'gate' | 'active' | 'resolved' | 'waiting'
} = {}) {
  const { count = 19, questionIndex = 4, oldIndex = 16, mode = 'gate' } = options
  const base = runHistory(count, project, otherProject)
  const [questionRun, oldRun, oldestRun] = [base.newest[questionIndex], base.newest[oldIndex], base.newest[count - 1]]
  const time = Date.now() - 10_000
  const message = (id: string, sequence: number, type: string, taskId: string, body: string) => ({
    run_id: id, sequence, type, created_at: time + sequence, body,
    from_handle: type === 'reply' ? `run:${id}` : `terminal_${id}`,
    to_handle: type === 'reply' ? `terminal_${id}` : `run:${id}`,
    thread_id: taskId, payload: { taskId }
  })
  async function cli(query: CliQuery) {
    const result = await base.cli(query)
    if (query.kind === 'workers') return {
      ...result,
      workers: (result.workers as Record<string, unknown>[]).map((row) => ({
        ...row, taskId: `task_${row.runId}`, agentTerminalHandle: `terminal_${row.runId}`,
        dispatchStatus: mode === 'waiting' ? 'waiting' : mode === 'active' && row.runId === oldRun ? 'active' : 'released'
      }))
    }
    if (query.kind === 'tasks') {
      const id = query.id
      const task = { id: `task_${id}`, workspaceId: project, status: 'pending' }
      if (id === questionRun) return { ...result, tasks: [
        ...Array.from({ length: 48 }, (_, index) => ({
          ...task, id: `task_done_${index}`, status: 'done', title: `已完成 ${index}`
        })),
        { ...task, title: '需要人工确认的验收任务' },
        { ...task, id: 'task_answered', title: '已回复的验收任务' },
        { ...task, id: 'task_finished', title: '已结束的验收任务', status: 'done' }
      ] }
      if (id === oldRun) return { ...result, tasks: [{ ...task, title: `第 ${oldIndex + 1} 次运行的验收任务`, status: mode === 'resolved' ? 'done' : task.status }] }
      if (id === oldestRun) return { ...result, tasks: [{ ...task, title: '最早运行的验收任务', status: 'done' }] }
    }
    if (query.kind === 'gates' && query.id === oldRun && (mode === 'gate' || mode === 'resolved')) {
      return { ...result, gates: [{ task_id: `task_${oldRun}`, status: 'pending', question: '[L3] Gate 1 请审批' }] }
    }
    if (query.kind === 'inbox') {
      const id = query.id
      if (id === questionRun) return { messages: [
        message(id, 1, 'question', `task_${id}`, '请确认历史待办'),
        message(id, 2, 'question', 'task_answered', '已经回复的问题'),
        message(id, 3, 'reply', 'task_answered', '已答复'),
        message(id, 4, 'question', 'task_finished', '已经结束的问题'),
        ...(mode === 'resolved' ? [message(id, 5, 'reply', `task_${id}`, '已确认历史待办')] : []),
        ...Array.from({ length: 40 }, (_, index) => message(id, index + 6, 'status', `task_${id}`, `后续进度 ${index}`))
      ] }
      if (id === oldestRun) return { messages: [message(id, 1, 'status', `task_${id}`, '最早运行的验收消息')] }
    }
    return result
  }
  return { cli, newest: base.newest, questionRun, oldRun, oldestRun }
}
