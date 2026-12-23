export function terminalTransfer(run: string, successorRun: string, workspace: string, at: number) {
  const terminal = 'structworker_12345678-1111-2222-3333-1234567890ab'
  const endpoint = 'structured:12345678-1111-2222-3333-1234567890ab'
  const dispatch = 'ctx_before_transfer'
  const taskId = 'task_before_transfer'
  const owner = 'ctx_after_transfer'
  const successorTask = 'task_after_transfer'
  const baseProjection = { host: { id: 'local' }, workspace: { id: workspace }, role: 'worker' }
  const projection = { ...baseProjection, dispatchId: dispatch, taskId, runId: run, provider: null,
    stage: { worker: 'succeeded', dispatch: 'completed', activity: 'unknown' }, resource: { state: 'transferred' } }
  const resource = { worktreeId: workspace, ownerDispatchId: owner, terminalHandle: terminal,
    endpointIncarnation: endpoint, priorOwnerDispatchIds: [dispatch] }
  const initial = { runId: run, dispatchId: dispatch, taskId, dispatchStatus: 'completed',
    agentTerminalHandle: null, resource: null, projection }
  const successor = { runId: successorRun, dispatchId: owner, taskId: successorTask, dispatchStatus: 'dispatched',
    agentTerminalHandle: terminal, resource, projection: { ...baseProjection, dispatchId: owner, taskId: successorTask,
      runId: successorRun, stage: { activity: 'working' }, provider: { id: 'codex', model: 'gpt-6.3-astra' } } }
  const settings = { model: 'gpt-6.2-sol', effort: 'ultra' }
  const detail = {
    projection, handedOnTo: owner, terminalResource: resource,
    dispatch: { id: dispatch, runId: run, taskId, status: 'completed', assigneeHandle: terminal,
      processIncarnation: endpoint, dispatchedAt: at, completedAt: at + 550 },
    worker: { dispatchId: dispatch, worktreeId: workspace, stage: 'settled', agentTerminalHandle: terminal,
      startOptions: { agent: 'codex', launch: { requested: { agent: 'codex', ...settings },
        effective: { agent: 'codex', ...settings } }, runtime: { ...settings, source: 'admitted' } } }
  }
  const message = {
    id: 'msg_accepted_completion', run_id: run, sequence: 1, created_at: at + 500, type: 'worker_done',
    from_handle: terminal, to_handle: `run:${run}`, subject: '执行已交卷', body: '初始实现已完成。',
    payload: { taskId, dispatchId: dispatch, outcome: 'succeeded', workerSettings: {
      configured: settings, runtime: { ...settings, source: 'admitted' }
    } }
  }
  const task = {
    id: taskId, run_id: run, title: '实现主功能', status: 'completed', completed_at: at + 550,
    result: { provenance: 'worker_report', messageId: message.id, reportedBy: terminal, completedBy: terminal,
      outcome: 'succeeded', subject: message.subject, body: message.body }
  }
  const followup = { id: successorTask, run_id: successorRun, title: 'Fresh Cross-Family Read-Only Review', status: 'running' }
  return { initial, successor, detail, message, task, followup }
}
