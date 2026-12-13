import type { ReadCli } from './local.ts'
import { asRecord, recordList } from './protocol.ts'
import type { AgentState, Role } from './protocol.ts'
import { safeLabel } from './evidence.ts'

export type MemberObservation = {
  workspace: string
  dispatch: string
  task: string | null
  run: string
  session: string | null
  terminal: string | null
  role: Role
  engine: string | null
  model: string | null
  state: AgentState
}

export type Orchestration = {
  state: 'available' | 'partial' | 'unknown'
  members: MemberObservation[]
  waitingGate1: Set<string>
}

export function agentState(value: unknown): AgentState {
  return value === 'working' || value === 'waiting' || value === 'blocked' || value === 'done' ? value : 'unknown'
}

function runId(value: unknown): value is string {
  return typeof value === 'string' && /^run_[a-z0-9_]{1,50}$/.test(value)
}

const idOrNull = (value: unknown) => typeof value === 'string' ? value : null

export function sessionUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.match(/^(?:(?:orca_session_id|structured):)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i)?.[1].toLowerCase() ?? null
}

export function taskRole(value: unknown): Role {
  if (typeof value !== 'string') return 'member'
  if (/^watch-pr\b/i.test(value.trim())) return 'watch-pr'
  return /^(?:实现|修复|implement(?:ation)?\b|fix\b)/i.test(value.trim()) ? 'implementer' : 'member'
}

export async function readOrchestration(cli: ReadCli, workspaceIds: Set<string>, signal: AbortSignal): Promise<Orchestration> {
  const result: Orchestration = { state: 'unknown', members: [], waitingGate1: new Set() }
  if (!workspaceIds.size) return result
  const page = await cli({ kind: 'workers' }, signal).catch(() => null)
  if (!page || !Array.isArray(page.workers) || asRecord(page.scope).source !== 'all') return result
  for (const row of recordList(page.workers)) {
    const projection = asRecord(row.projection)
    const workspace = asRecord(projection.workspace)
    const resource = asRecord(row.resource)
    const stage = asRecord(projection.stage)
    const provider = asRecord(projection.provider)
    if (asRecord(projection.host).id !== 'local' || !runId(row.runId) || typeof row.dispatchId !== 'string') continue
    const id = idOrNull(resource.worktreeId) ?? idOrNull(workspace.id)
    if (!id || !workspaceIds.has(id)) continue
    const role = projection.role === 'coordinator' ? 'main' : 'member'
    const session = sessionUuid(resource.endpointIncarnation) ?? sessionUuid(row.agentTerminalHandle)
    const done = ['completed', 'succeeded', 'failed', 'cancelled', 'stopped', 'released', 'abandoned'].includes(String(row.dispatchStatus))
    result.members.push({
      workspace: id, dispatch: row.dispatchId, task: idOrNull(row.taskId), run: row.runId, session, role,
      terminal: idOrNull(resource.terminalHandle) ?? idOrNull(row.agentTerminalHandle),
      engine: safeLabel(provider.id, '') || null, model: safeModel(provider.model),
      state: done ? 'done' : agentState(stage.activity)
    })
  }

  const runs = [...new Set(result.members.map((member) => member.run))]
  const runPage = runs.length ? await cli({ kind: 'runs' }, signal).catch(() => null) : null
  const listed = new Set(recordList(runPage?.runs).map((row) => row.id))
  const bounded = runs.filter((run) => listed.has(run)).slice(0, 4)
  let partial = Boolean(asRecord(page.page).nextCursor) || (typeof asRecord(page.page).total === 'number' &&
    Number(asRecord(page.page).total) > page.workers.length) || bounded.length !== runs.length
  await Promise.all(bounded.map(async (run) => {
    const [detail, gates, tasks] = await Promise.all([
      cli({ kind: 'run', id: run }, signal).catch(() => null),
      cli({ kind: 'gates', id: run }, signal).catch(() => null),
      cli({ kind: 'tasks', id: run }, signal).catch(() => null)
    ])
    if (asRecord(detail?.run).id !== run) {
      partial = true
      return
    }
    const members = result.members.filter((member) => member.run === run)
    if (tasks?.runId === run && Array.isArray(tasks.tasks)) {
      const titles = new Map(recordList(tasks.tasks).map((task) => [task.id, task.title]))
      for (const member of members) {
        if (member.role === 'member') member.role = taskRole(titles.get(member.task))
      }
    } else {
      partial = true
    }
    if (gates?.runId !== run || !Array.isArray(gates.gates)) {
      partial = true
      return
    }
    for (const gate of recordList(gates.gates)) {
      const question = typeof gate.question === 'string' ? gate.question : ''
      if (!['pending', 'open'].includes(String(gate.status)) ||
          !/^(?:\[L3\]\s*)?Gate\s*1\b/i.test(question.trim())) continue
      const workspaces = [...new Set(members.filter((row) => row.task === gate.task_id).map((member) => member.workspace))]
      if (workspaces.length !== 1) continue
      result.waitingGate1.add(`${workspaces[0]}\u0000${/\bL3\b/.test(question) ? 'L3' : 'unknown'}`)
    }
  }))
  result.state = partial ? 'partial' : 'available'
  return result
}

export function safeModel(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const provider = value.split('/')
  return provider.length <= 2 && provider.every((part) => safeLabel(part, '') === part) ? value : null
}

export function configuredReviewer(text: string) {
  const line = text.split('\n').find((row) => /^\s*- codex .*L3/i.test(row))
  return safeModel(line?.match(/--model\s+([\w./-]+)\s+on L3/)?.[1])
}

export function readyPr(comment: unknown, linked: unknown): number | null {
  if (typeof comment !== 'string' || typeof linked !== 'number' || !Number.isSafeInteger(linked) || linked < 1) return null
  const marker = comment.match(/^\[ready\] [\w.-]+\/[\w.-]+#([1-9]\d*) CI green; awaiting Gate 2$/)
  return marker && Number(marker[1]) === linked ? linked : null
}
