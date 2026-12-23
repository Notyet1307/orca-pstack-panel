export function transferHistory(runs: string[], successorRun: string, workspace: string, at: number) {
  const terminal = 'structworker_12345678-1111-2222-3333-1234567890ab'
  const endpoint = 'structured:12345678-1111-2222-3333-1234567890ab'
  const owner = 'ctx_after_transfer'
  const successorTask = 'task_after_transfer'
  const base = { host: { id: 'local' }, workspace: { id: workspace }, role: 'worker' }
  const prior = runs.map((_, index) => index ? `ctx_retry_${index}` : 'ctx_before_transfer')
  const resource = { worktreeId: workspace, ownerDispatchId: owner, terminalHandle: terminal,
    endpointIncarnation: endpoint, priorOwnerDispatchIds: prior }
  const successor = { runId: successorRun, dispatchId: owner, taskId: successorTask, dispatchStatus: 'dispatched',
    agentTerminalHandle: terminal, resource, projection: { ...base, dispatchId: owner, taskId: successorTask,
      runId: successorRun, stage: { activity: 'working' }, provider: { id: 'codex', model: 'gpt-6.3-astra' } } }
  const followup = { id: successorTask, run_id: successorRun, title: 'Fresh Cross-Family Read-Only Review', status: 'running' }
  const previous = runs.map((runId, index) => {
    const start = at + index * 1000
    const dispatchId = prior[index]
    const taskId = index ? `task_retry_${index}` : 'task_before_transfer'
    const projection = { ...base, dispatchId, taskId, runId, provider: null,
      stage: { worker: 'succeeded', dispatch: 'completed', activity: 'unknown' }, resource: { state: 'transferred' } }
    const row = { runId, dispatchId, taskId, dispatchStatus: 'completed', agentTerminalHandle: null, resource: null, projection }
    const settings = { model: 'gpt-6.2-sol', effort: index ? 'high' : 'ultra' }
    const detail = {
      projection, handedOnTo: prior[index + 1] ?? owner, terminalResource: structuredClone(resource),
      dispatch: { id: dispatchId, runId, taskId, status: 'completed', assigneeHandle: terminal,
        processIncarnation: endpoint, dispatchedAt: start, completedAt: start + 550 },
      worker: { dispatchId, worktreeId: workspace, stage: 'settled', agentTerminalHandle: terminal,
        startOptions: index ? { agent: null, launch: { effective: { agent: 'codex' } } }
          : { agent: 'codex', launch: { requested: { agent: 'codex', ...settings },
            effective: { agent: 'codex', ...settings } }, runtime: { ...settings, source: 'admitted' } } }
    }
    const message = {
      id: `msg_accepted_completion_${index}`, run_id: runId, sequence: index + 1, created_at: start + 500, type: 'worker_done',
      from_handle: terminal, to_handle: `run:${runId}`, subject: index ? '修复已交卷' : '执行已交卷',
      body: index ? '后续修复已完成。' : '初始实现已完成。',
      payload: { taskId, dispatchId, outcome: 'succeeded', workerSettings: {
        configured: settings, runtime: { ...settings, source: 'admitted' }
      } }
    }
    const task = {
      id: taskId, run_id: runId, title: index ? '修复问题' : '实现主功能', status: 'completed', created_at: start, completed_at: start + 550,
      result: { provenance: 'worker_report', messageId: message.id, reportedBy: terminal, completedBy: terminal,
        outcome: 'succeeded', subject: message.subject, body: message.body }
    }
    return { row, detail, task, message }
  })
  return { previous, successor, followup }
}

export function terminalTransfer(run: string, successorRun: string, workspace: string, at: number) {
  const history = transferHistory([run], successorRun, workspace, at)
  const { row: initial, detail, task, message } = history.previous[0]
  return { ...history, initial, detail, message, task }
}
