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
