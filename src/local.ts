import { execFile } from 'node:child_process'
import { constants, watch } from 'node:fs'
import { lstat, open, opendir, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { asRecord } from './protocol.ts'

const ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca'
const MAX_FILE = 1024 * 1024
export const HOME = homedir()
export const CACHE = join(HOME, '.cache/orca-pstack-kit')
export const ignoreReposPath = (home: string) => join(home, '.config/orca-pstack-kit/ignore-repos.list')
const CONTRACT_LIMIT = 16 * 1024
const PSTACK_CONTRACT = /orca-kit|pstack-models\.md|orca-delivery\.md|Orca\s*\+\s*pstack/i

export function cliEnvironment(home = HOME) {
  return { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' }
}

export const INBOX_LIMIT = 200

export type CliQuery =
  | { kind: 'trees'; projectPath: string }
  | { kind: 'runs'; cursor?: string }
  | { kind: 'workers'; id?: string; cursor?: string }
  | { kind: 'worker'; dispatch: string }
  | { kind: 'gates' | 'run' | 'tasks' | 'inbox'; id: string }

export function cliArguments(query: CliQuery): string[] {
  const local = ['--environment', 'local', '--json']
  if (query.kind === 'trees') {
    if (!isAbsolute(query.projectPath) || /[\x00-\x1f]/.test(query.projectPath)) throw new Error('invalid project path')
    return ['worktree', 'list', '--repo', `path:${query.projectPath}`, '--limit', '100', ...local]
  }
  if (query.kind === 'runs') {
    if (query.cursor !== undefined && !readCursor(query.cursor)) throw new Error('invalid run cursor')
    return ['orchestration', 'run-list', '--limit', '100', ...(query.cursor ? ['--cursor', query.cursor] : []), '--full', ...local]
  }
  if (query.kind === 'worker') {
    if (!dispatchId(query.dispatch)) throw new Error('invalid dispatch id')
    return ['orchestration', 'worker-show', '--dispatch', query.dispatch, '--full', ...local]
  }
  if (query.kind === 'workers') {
    const { id, cursor } = query
    if (id !== undefined && !runId(id)) throw new Error('invalid run id')
    if (cursor !== undefined && !readCursor(cursor)) throw new Error('invalid worker cursor')
    return ['orchestration', 'worker-list', ...(id ? ['--run', id] : []), '--limit', '100',
      ...(cursor ? ['--cursor', cursor] : []), '--full', ...local]
  }
  if (!runId(query.id)) throw new Error('invalid run id')
  if (query.kind === 'run') return ['orchestration', 'run-show', '--id', query.id, '--full', ...local]
  if (query.kind === 'gates') return ['orchestration', 'gate-list', '--run', query.id, '--full', ...local]
  if (query.kind === 'tasks') return ['orchestration', 'task-list', '--run', query.id, '--full', ...local]
  return ['orchestration', 'inbox', '--run', query.id, '--limit', String(INBOX_LIMIT), '--full', ...local]

}

export function readCursor(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_+/.=-]{1,2048}$/.test(value)
}

export function listIsIncomplete(envelope: Record<string, unknown>, length: number): boolean {
  return [envelope, asRecord(envelope.page)].some((page) =>
    page.truncated === true || page.hasMore === true || Boolean(page.nextCursor) ||
    [page.count, page.total].some((count) => count != null && count !== length))
}

export function runId(value: unknown): value is string {
  return typeof value === 'string' && /^run_[a-z0-9_]{1,50}$/.test(value)
}

export function dispatchId(value: unknown): value is string {
  return typeof value === 'string' && /^ctx_[a-z0-9_]{1,64}$/.test(value)
}

export type ReadCli = (query: CliQuery, signal: AbortSignal) => Promise<Record<string, unknown>>

export function limitCli(cli: ReadCli, concurrency = 4): ReadCli {
  let active = 0
  const waiting: (() => void)[] = []
  return async (query, signal) => {
    if (active < concurrency) active++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      signal.throwIfAborted()
      return await cli(query, signal)
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

export const readCli: ReadCli = (query, signal) => new Promise((resolveResult, reject) => {
  execFile(ORCA, cliArguments(query), {
    cwd: '/', env: cliEnvironment(), signal, timeout: 3500, maxBuffer: 2 * MAX_FILE, encoding: 'utf8', shell: false
  }, (error, stdout) => {
    if (error) return reject(new Error('Orca CLI unavailable'))
    try {
      const response = asRecord(JSON.parse(stdout))
      if (response.ok !== true) throw new Error()
      resolveResult(asRecord(response.result))
    } catch {
      reject(new Error('Orca CLI unavailable'))
    }
  })
})

export function within(root: string, target: string): boolean {
  const part = relative(root, target)
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith('../'))
}

export async function canonicalDirectory(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null
  try {
    const actual = await realpath(path)
    return (await lstat(actual)).isDirectory() ? actual : null
  } catch {
    return null
  }
}

export async function readFile(root: string, path: string, limit = MAX_FILE, tail = false) {
  if (!within(root, path)) return null
  try {
    if (await realpath(dirname(path)) !== dirname(path)) return null
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1 || (!tail && stat.size > limit)) return null
      const offset = Math.max(0, stat.size - limit)
      const bytes = Buffer.alloc(stat.size - offset)
      let size = 0
      while (size < bytes.length) {
        const { bytesRead } = await handle.read(bytes, size, bytes.length - size, offset + size)
        if (!bytesRead) break
        size += bytesRead
      }
      const current = await lstat(path)
      if (size !== bytes.length || current.dev !== stat.dev || current.ino !== stat.ino ||
          current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || await realpath(path) !== path) return null
      return { bytes, text: bytes.toString('utf8'), partial: offset > 0 }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

export async function readIgnoredProjects(home: string): Promise<Set<string> | null> {
  const path = ignoreReposPath(home)
  const file = await readFile(home, path, CONTRACT_LIMIT)
  if (!file) {
    try {
      await lstat(path)
      return null
    } catch (error) {
      return asRecord(error).code === 'ENOENT' ? new Set() : null
    }
  }
  const paths = file.text.split('\n').map((line) => line.split('#', 1)[0].trim()).filter(Boolean)
  const canonical = await Promise.all(paths.map((entry) =>
    canonicalDirectory(entry === '~' || entry.startsWith('~/') ? `${home}${entry.slice(1)}` : entry)
  ))
  return new Set(canonical.filter((entry) => entry !== null))
}

export async function isPstackProject(root: string, ignored: ReadonlySet<string> | null): Promise<boolean> {
  if (!ignored || ignored.has(root) || await canonicalDirectory(root) !== root) return false
  const agents = await readFile(root, join(root, 'AGENTS.md'), CONTRACT_LIMIT)
  if (agents && PSTACK_CONTRACT.test(agents.text)) return true
  try {
    if ((await lstat(join(root, '.pstack')).catch(() => null))?.isDirectory()) return true
    const github = join(root, '.github')
    const workflows = join(github, 'workflows')
    return (await lstat(github)).isDirectory() && (await lstat(workflows)).isDirectory() &&
      (await lstat(join(workflows, 'pr-delivery-guardrail.yml'))).isFile()
  } catch {
    return false
  }
}

export function json(input: string | undefined): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(input ?? ''))
  } catch {
    return {}
  }
}

export function normalizeIssueRef(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/^#/, '').trim().toLowerCase() : ''
}

export type DispatchIdentity = {
  run: string | null; task: string | null; dispatch: string | null; agent?: unknown; model?: unknown; effort?: unknown
  rescue?: boolean
}

function dispatchIdentity(data: Record<string, unknown>): DispatchIdentity | null {
  const { run_id, task_id, dispatch_id } = data
  const validId = (value: unknown): value is string => typeof value === 'string' && /^[^\s\x00-\x1f\x7f]{1,512}$/.test(value)
  if ((run_id != null && run_id !== '' && !runId(run_id)) ||
      (task_id != null && task_id !== '' && !validId(task_id)) ||
      (dispatch_id != null && dispatch_id !== '' && !validId(dispatch_id))) return null
  return {
    run: runId(run_id) ? run_id : null, task: validId(task_id) ? task_id : null,
    dispatch: validId(dispatch_id) ? dispatch_id : null, agent: data.agent, model: data.model, effort: data.effort,
    ...(data.task_kind === 'rescue' && { rescue: true })
  }
}

export async function readDispatchContext(root: string) {
  const audit = join(root, '.audit')
  const path = join(audit, 'dispatch-context.json')
  const absent = { file: null, data: {} as Record<string, unknown>, issue: '', current: null, history: [] as DispatchIdentity[] }
  try {
    const directory = await lstat(audit)
    if (!directory.isDirectory() || await realpath(audit) !== audit) return null
    await lstat(path)
  } catch (error) {
    return asRecord(error).code === 'ENOENT' ? absent : null
  }
  const file = await readFile(root, path)
  if (!file) return null
  try {
    const data: Record<string, unknown> = JSON.parse(file.text)
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        (data.issue_ref != null && typeof data.issue_ref !== 'string') ||
        (data.tier != null && (typeof data.tier !== 'string' || !['', 'explore', 'L1', 'L2', 'L3'].includes(data.tier))) ||
        (Object.hasOwn(data, 'explore') && typeof data.explore !== 'boolean') ||
        (Object.hasOwn(data, 'policy_revision') && (typeof data.policy_revision !== 'number' ||
          !Number.isInteger(data.policy_revision) || data.policy_revision < 1)) ||
        (data.base_branch != null && typeof data.base_branch !== 'string') ||
        (Object.hasOwn(data, 'dispatch_history') && !Array.isArray(data.dispatch_history)) ||
        (Object.hasOwn(data, 'required_checks') &&
          (!Array.isArray(data.required_checks) || !data.required_checks.every((name) => typeof name === 'string')))) return null
    const current = dispatchIdentity(data)
    if (!current) return null
    const history = Array.isArray(data.dispatch_history) ? data.dispatch_history.flatMap((row: unknown) => {
      const identity = dispatchIdentity(asRecord(row))
      return identity?.dispatch ? [identity] : []
    }) : []
    const dispatched = current.run || current.task || current.dispatch || data.tier || data.explore === true
    return { file, data, issue: normalizeIssueRef(data.issue_ref), current: dispatched ? current : null, history }
  } catch {
    return null
  }
}

export type WatchTarget = { root: string; path: string; audit?: true; verifyRuns?: true }

export const WATCH_PR_RECEIPT = 'watch-pr-receipt.json'
export const VERIFY_RUNS = 'verify-runs'

export function isCheckName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9_.-]{0,127}$/.test(name)
}

function verifyRunName(name: string) {
  return name.endsWith('.json') && isCheckName(name.slice(0, -5))
}

export async function readVerifyRuns(root: string) {
  const directory = join(root, '.audit', VERIFY_RUNS)
  const names: string[] = []
  try {
    if (await canonicalDirectory(directory) !== directory) return []
    let scanned = 0
    for await (const entry of await opendir(directory)) {
      if (entry.isFile() && verifyRunName(entry.name)) names.push(entry.name)
      if (++scanned === 128) break
    }
  } catch {
    return []
  }
  const files = await Promise.all(names.sort().map((name) => readFile(root, join(directory, name), 32 * 1024)))
  return files.flatMap((file, index) => {
    const run = json(file?.text)
    return run.name === names[index].slice(0, -5) && run.status === 'RUNNING' && run.exit_code === null ? [run] : []
  })
}

export async function auditFiles(root: string): Promise<string[]> {
  const audit = join(root, '.audit')
  try {
    if (await realpath(audit) !== audit) return []
    return (await readdir(audit, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && auditName(entry.name))
      .map((entry) => entry.name).sort().slice(-240)
  } catch {
    return []
  }
}

function auditName(name: string) {
  return name === WATCH_PR_RECEIPT ||
    /^(?:verify-receipt\.json|cross-review-(?:active|receipt)\.json|dispatch-context\.json|cross-review-pre-.*\.json|cross-review-report-.*\.md|[^/]+\.tsv)$/.test(name)
}

export async function attachWatchers(targets: WatchTarget[], change: () => void, signal: AbortSignal) {
  const directories = new Map<string, Set<string>>()
  const runsDirectories = new Set<string>()
  for (const { root, path, audit, verifyRuns } of targets) {
    if (signal.aborted) return
    if (!within(root, path)) continue
    let directory = audit || verifyRuns ? path : dirname(path)
    let name = audit || verifyRuns ? '' : basename(path)
    while (within(root, directory)) {
      if (await canonicalDirectory(directory) === directory) {
        const names = directories.get(directory) ?? new Set<string>()
        names.add(name)
        directories.set(directory, names)
        if (verifyRuns && directory === path) runsDirectories.add(directory)
        break
      }
      name = basename(directory)
      directory = dirname(directory)
      if (directory === '/') break
    }
  }

  for (const [directory, names] of directories) {
    if (signal.aborted) return
    try {
      const watcher = watch(directory, { signal, persistent: false }, (event, filename) => {
        if (!filename || names.has(filename) || filename === basename(directory) ||
            (names.has('') && (event === 'rename' ||
              (runsDirectories.has(directory) ? verifyRunName(filename) : auditName(filename))))) change()
      })
      watcher.on('error', change)
    } catch {
      // The parent registration observes directory replacement.
    }
  }
}

export function gitHash(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

export function gitRef(value: string): boolean {
  return /^refs\/(?:[\w.-]+\/)+[\w.-]+$/.test(value) && !value.includes('..') &&
    value.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
}

export async function gitCheckout(projectRoot: string, root: string) {
  const dotGit = join(root, '.git')
  const common = join(projectRoot, '.git')
  if (await canonicalDirectory(common) !== common) return null
  if (root === projectRoot) return { dir: common, common, root }
  const marker = (await readFile(root, dotGit, 4096))?.text.trim().match(/^gitdir: (.+)$/)?.[1]
  if (!marker) return null
  const dir = resolve(root, marker)
  if (dirname(dir) !== join(common, 'worktrees') || await canonicalDirectory(dir) !== dir) return null
  const [link, parent] = await Promise.all([
    readFile(common, join(dir, 'gitdir'), 4096),
    readFile(common, join(dir, 'commondir'), 4096)
  ])
  if (!link || !parent || resolve(dir, link.text.trim()) !== dotGit ||
      resolve(dir, parent.text.trim()) !== common) return null
  return { dir, common, root }
}

export async function readHead(checkout: NonNullable<Awaited<ReturnType<typeof gitCheckout>>>) {
  const { dir, common, root } = checkout
  const headFile = join(dir, 'HEAD')
  const packed = join(common, 'packed-refs')
  const branches = join(common, 'refs')
  const targets: WatchTarget[] = [
    { root, path: join(root, '.git') },
    { root: common, path: headFile },
    { root: common, path: join(dir, 'index') },
    { root: common, path: join(dir, 'logs/HEAD') },
    { root: common, path: packed },
    { root: common, path: branches }
  ]
  const raw = (await readFile(common, headFile, 4096))?.text.trim() ?? ''
  let head: string | null = gitHash(raw) ? raw : null
  const ref = raw.startsWith('ref: ') ? raw.slice(5) : ''
  if (gitRef(ref)) {
    const path = join(common, ref)
    targets.push({ root: common, path }, { root: common, path: dirname(path) })
    const loose = await readFile(common, path, 4096)
    if (loose) {
      const value = loose.text.trim()
      head = gitHash(value) ? value : null
    } else {
      try {
        await lstat(path)
      } catch (error) {
        if (asRecord(error).code === 'ENOENT') {
          const value = (await readFile(common, packed))?.text.split('\n')
            .find((line) => line.split(' ')[1] === ref)?.split(' ')[0]
          head = gitHash(value) ? value : null
        }
      }
    }
  }
  return { head, ref: gitRef(ref) ? ref : null, targets }
}
