import type { CliQuery } from '../local.ts'

export function taskCoverage(project = 'demo', workspace = 'demo::/fixture/current') {
  const at = Date.now() - 10_000
  const newest = 'run_new'
  const older = 'run_old'
  const shared = 'task_shared'
  const workers = [{
    runId: newest, dispatchId: 'ctx_new', taskId: shared, agentTerminalHandle: 'tty_new'
  }, {
    runId: older, dispatchId: 'ctx_old', taskId: shared, agentTerminalHandle: 'tty_old'
  }, {
    runId: older, dispatchId: 'ctx_blocked', taskId: 'task_blocked', agentTerminalHandle: 'tty_blocked'
  }].map((row) => ({
    ...row, dispatchStatus: row.dispatchId === 'ctx_blocked' ? 'failed' : 'dispatched',
    resource: { worktreeId: workspace }, projection: { host: { id: 'local' }, workspace: { id: workspace } }
  }))
  const active = { id: shared, run_id: newest, title: '当前任务', status: 'running', dispatch_id: 'ctx_new' }
  const history = Array.from({ length: 48 }, (_, i) => ({
    id: `task_history_${i}`, run_id: newest, title: `历史任务 ${i + 1}`, status: 'succeeded', worktreeId: workspace
  }))
  const olderTasks = [
    { ...active, run_id: older, title: '另一运行待答任务', dispatch_id: 'ctx_old' },
    { id: 'task_blocked', run_id: older, title: '当前受阻任务', status: 'blocked', dispatch_id: 'ctx_blocked' },
    { id: 'task_gate', run_id: older, title: '当前待 Gate 任务', status: 'pending', worktreeId: workspace }
  ]
  const question = (run: string, dispatch: string, sender: string) => ({
    id: `message_${dispatch}`, run_id: run, sequence: 1, created_at: at, from_handle: sender, to_handle: `run:${run}`,
    type: 'question', subject: run === newest ? '当前任务提问' : '另一运行待答提问',
    body: '需要确认范围。'.repeat(90) + '正文尾部标记。', payload: { taskId: shared, dispatchId: dispatch }
  })
  const input = {
    tasks: [...history.slice(0, 47), active, history[47]],
    olderTasks, mail: [question(newest, 'ctx_new', 'tty_new')],
    olderMail: [question(older, 'ctx_old', 'tty_old')]
  }
  async function cli(query: CliQuery) {
    if (query.kind === 'workers') return { scope: { source: 'all' }, workers }
    if (query.kind === 'runs') return { runs: [{ id: newest, created_at: at }, { id: older, created_at: at - 1000 }] }
    if (query.kind === 'run') return { run: {
      id: query.id, created_at: query.id === newest ? at : at - 1000, objective: query.id === newest ? '近期运行' : '较早运行'
    } }
    if (query.kind === 'tasks') return { runId: query.id, tasks: query.id === newest ? input.tasks : input.olderTasks }
    if (query.kind === 'gates') return { runId: query.id, gates: query.id === older ? [
      { run_id: older, task_id: 'task_gate', status: 'pending', question: 'Gate 1 确认范围' }
    ] : [] }
    if (query.kind === 'inbox') return { messages: query.id === newest ? input.mail : input.olderMail }
    throw new Error('unexpected CLI query')
  }
  return { at, newest, older, history, active, shared, workers, input, cli, project, workspace }
}
