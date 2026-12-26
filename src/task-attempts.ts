import { taskOutcome } from './protocol.ts'
import type { RosterMember, Slice, SwarmTask } from './protocol.ts'

export type AttemptTask = Pick<SwarmTask, 'id' | 'state' | 'at' | 'completedAt' | 'dependsOn' | 'members' | 'priorTaskIds'> & {
  detail?: Pick<NonNullable<SwarmTask['detail']>, 'attemptMember' | 'runId' | 'history'>
}

export type TaskStateKind =
  | 'pending'
  | 'waiting'
  | 'active'
  | 'reported'
  | 'blocked'
  | 'superseded'
  | 'archived-failed'
  | 'cancelled'
  | 'unknown'

export function taskStateKind(task: Pick<SwarmTask, 'state'>): Exclude<TaskStateKind, 'superseded' | 'archived-failed'> {
  const state = task.state.trim().toLowerCase()
  if (/^(pending|queued)$/.test(state)) return 'pending'
  if (/^waiting$/.test(state)) return 'waiting'
  if (/^(running|working|in_progress|started|open)$/.test(state)) return 'active'
  if (/^(done|completed|complete|succeeded)$/.test(state)) return 'reported'
  if (/^(failed|fail|blocked|rejected|error|timed_out|timeout)$/.test(state)) return 'blocked'
  if (/^(cancelled|canceled|abandoned)$/.test(state)) return 'cancelled'
  return 'unknown'
}

function taskStartTime(task: Pick<SwarmTask, 'at' | 'completedAt'>): number | null {
  return task.at ?? task.completedAt
}

function taskEndTime(task: Pick<SwarmTask, 'at' | 'completedAt'>): number | null {
  return task.completedAt ?? task.at
}

export function currentTaskMemberKeys(task: AttemptTask): readonly string[] {
  const key = task.detail?.attemptMember
  // Only legacy snapshots lack this field. Null explicitly rules out every historical attempt.
  return key === undefined ? task.members : key === null ? [] : [key]
}

export function resolveTaskChildSliceKey(
  task: AttemptTask,
  rosterByKey: ReadonlyMap<string, RosterMember>,
  sliceByKey?: ReadonlyMap<string, Pick<Slice, 'main'>>
): string | null {
  for (const memberId of currentTaskMemberKeys(task)) {
    const member = rosterByKey.get(memberId)
    if (!member || !member.slice || member.role === 'main') continue
    if (sliceByKey?.get(member.slice)?.main) continue
    return member.slice
  }
  return null
}

type TaskDagContext = {
  validDepsById: Map<string, string[]>
  dependentsById: Map<string, Set<string>>
  ancestorsById: Map<string, Set<string>>
  descendantsById: Map<string, Set<string>>
}

function buildTaskDagContext(tasks: readonly AttemptTask[]): TaskDagContext {
  const taskById = new Map(tasks.map((t) => [t.id, t]))
  const validDepsById = new Map<string, string[]>()
  const dependentsById = new Map<string, Set<string>>()

  for (const task of tasks) {
    const seen = new Set<string>()
    const deps: string[] = []
    for (const depId of task.dependsOn) {
      if (depId !== task.id && taskById.has(depId) && !seen.has(depId)) {
        seen.add(depId)
        deps.push(depId)
        let set = dependentsById.get(depId)
        if (!set) {
          set = new Set()
          dependentsById.set(depId, set)
        }
        set.add(task.id)
      }
    }
    validDepsById.set(task.id, deps)
  }

  const ancestorsById = new Map<string, Set<string>>()
  const descendantsById = new Map<string, Set<string>>()

  for (const task of tasks) {
    const ancestors = new Set<string>()
    const ancestorQueue = [...(validDepsById.get(task.id) ?? [])]
    while (ancestorQueue.length > 0) {
      const id = ancestorQueue.shift()!
      if (id === task.id || ancestors.has(id)) continue
      ancestors.add(id)
      for (const nextId of validDepsById.get(id) ?? []) {
        if (!ancestors.has(nextId)) ancestorQueue.push(nextId)
      }
    }
    ancestorsById.set(task.id, ancestors)

    const descendants = new Set<string>()
    const descendantQueue = [...(dependentsById.get(task.id) ?? [])]
    while (descendantQueue.length > 0) {
      const id = descendantQueue.shift()!
      if (id === task.id || descendants.has(id)) continue
      descendants.add(id)
      for (const nextId of dependentsById.get(id) ?? []) {
        if (!descendants.has(nextId)) descendantQueue.push(nextId)
      }
    }
    descendantsById.set(task.id, descendants)
  }

  return { validDepsById, dependentsById, ancestorsById, descendantsById }
}

function areStructurallyDistinctInDag(
  prev: AttemptTask,
  curr: AttemptTask,
  dag: TaskDagContext
): boolean {
  const prevAncestors = dag.ancestorsById.get(prev.id)
  const currAncestors = dag.ancestorsById.get(curr.id)
  if (currAncestors?.has(prev.id) || prevAncestors?.has(curr.id)) return true

  const prevDescendants = dag.descendantsById.get(prev.id)
  const currDescendants = dag.descendantsById.get(curr.id)
  if (prevDescendants && currDescendants && prevDescendants.size > 0 && currDescendants.size > 0) {
    for (const downstreamId of prevDescendants) {
      if (currDescendants.has(downstreamId)) return true
    }
  }

  const currDeps = dag.validDepsById.get(curr.id) ?? []
  if (currDeps.some((depId) => !prevAncestors?.has(depId))) return true

  if (taskStateKind(prev) === 'reported') {
    const prevHasDependents = (dag.dependentsById.get(prev.id)?.size ?? 0) > 0
    const prevHasDeps = (dag.validDepsById.get(prev.id)?.length ?? 0) > 0
    if (prevHasDependents || prevHasDeps || currDeps.length > 0) return true
  }

  return false
}

function isSequentialAttemptOrder(
  prev: AttemptTask,
  curr: AttemptTask,
  prevIndex: number,
  currIndex: number
): boolean {
  const prevStart = taskStartTime(prev)
  const prevEnd = taskEndTime(prev)
  const currStart = taskStartTime(curr)
  if (prevEnd !== null && currStart !== null) {
    if (currStart < prevEnd) return false
    if (currStart > prevEnd) return true
    if (prevStart !== null && currStart > prevStart) return true
    return currIndex > prevIndex
  }
  if (prevStart !== null && currStart !== null && currStart < prevStart) return false
  return currIndex > prevIndex
}

function followsAttempt(prev: AttemptTask, curr: AttemptTask, originalOrder: ReadonlyMap<string, number>): boolean {
  if (prev.id === curr.id || prev.detail?.history === 'unlinked' || taskOutcome(prev) === 'active') return false
  if (taskStateKind(prev) === 'blocked' && taskStateKind(curr) === 'cancelled') return false
  if (!curr.priorTaskIds?.includes(prev.id)) return false
  const prevRun = prev.detail?.runId
  const currRun = curr.detail?.runId
  if (prevRun && currRun && prevRun !== currRun) {
    return prev.completedAt !== null && curr.at !== null && curr.at > prev.completedAt
  }
  return isSequentialAttemptOrder(prev, curr, originalOrder.get(prev.id) ?? 0, originalOrder.get(curr.id) ?? 0)
}

function chronological<T extends AttemptTask>(tasks: readonly T[], originalOrder: ReadonlyMap<string, number>): T[] {
  return [...tasks].sort((a, b) =>
    (a.at ?? a.completedAt ?? Number.MAX_SAFE_INTEGER) - (b.at ?? b.completedAt ?? Number.MAX_SAFE_INTEGER) ||
    (a.completedAt ?? Number.MAX_SAFE_INTEGER) - (b.completedAt ?? Number.MAX_SAFE_INTEGER) ||
    (originalOrder.get(a.id) ?? 0) - (originalOrder.get(b.id) ?? 0)
  )
}

// With no dependency edges or overlapping attempts, folding needs only the previous task.
export function sequentialPriorTasks<T extends AttemptTask>(tasks: readonly T[]): T[] {
  const order = new Map(tasks.map((task, index) => [task.id, index]))
  const sorted = chronological(tasks, order)
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1]
    const next = sorted[i]
    if (previous.completedAt === null || next.at === null || !followsAttempt(previous, next, order)) return []
  }
  return sorted.slice(0, -1)
}

type RawTaskChain<T extends AttemptTask> = {
  key: string
  sliceKey: string | null
  tasks: T[]
  firstIndex: number
}

export function partitionTaskAttemptChains<T extends AttemptTask>(
  tasks: readonly T[],
  roster: readonly RosterMember[],
  slices?: readonly Pick<Slice, 'key' | 'main'>[]
): { chains: RawTaskChain<T>[]; priorTaskIds: Set<string> } {
  if (!tasks.length) return { chains: [], priorTaskIds: new Set() }
  const rosterByKey = new Map(roster.map((m) => [m.key, m]))
  const sliceByKey = slices ? new Map(slices.map((s) => [s.key, s])) : undefined
  const dag = buildTaskDagContext(tasks)
  const originalOrder = new Map(tasks.map((t, idx) => [t.id, idx]))

  const tasksBySlice = new Map<string, T[]>()
  const rawChains: RawTaskChain<T>[] = []

  for (const task of tasks) {
    const sliceKey = resolveTaskChildSliceKey(task, rosterByKey, sliceByKey)
    if (!sliceKey) {
      rawChains.push({
        key: `task:${task.id}`,
        sliceKey: null,
        tasks: [task],
        firstIndex: originalOrder.get(task.id) ?? 0
      })
      continue
    }
    const list = tasksBySlice.get(sliceKey)
    if (list) list.push(task)
    else tasksBySlice.set(sliceKey, [task])
  }

  for (const [sliceKey, sliceTasks] of tasksBySlice) {
    const sorted = chronological(sliceTasks, originalOrder)
    const chains: T[][] = []
    for (const curr of sorted) {
      let targetChain: T[] | null = null
      let fallbackChain: T[] | null = null
      for (let i = chains.length - 1; i >= 0; i -= 1) {
        const candidate = chains[i]!
        const tail = candidate.at(-1)!
        if (!followsAttempt(tail, curr, originalOrder) ||
            candidate.some((attempt) => areStructurallyDistinctInDag(attempt, curr, dag))) continue
        if (taskStateKind(tail) === 'blocked') {
          targetChain = candidate
          break
        }
        if (!fallbackChain) fallbackChain = candidate
      }
      const chosen = targetChain ?? fallbackChain
      if (chosen) chosen.push(curr)
      else chains.push([curr])
    }
    for (const chain of chains) {
      const key = chains.length === 1 ? `slice:${sliceKey}` : `slice:${sliceKey}:${chain[0]!.id}`
      const firstIndex = Math.min(...chain.map((t) => originalOrder.get(t.id) ?? 0))
      rawChains.push({ key, sliceKey, tasks: chain, firstIndex })
    }
  }

  rawChains.sort((a, b) => a.firstIndex - b.firstIndex)
  const priorTaskIds = new Set<string>()
  for (const chain of rawChains) {
    for (let i = 0; i < chain.tasks.length - 1; i += 1) {
      const attempt = chain.tasks[i]!
      if (taskOutcome(attempt) !== 'active') priorTaskIds.add(attempt.id)
    }
  }
  return { chains: rawChains, priorTaskIds }
}
