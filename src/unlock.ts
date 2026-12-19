import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { circuitState, countUnlocks, parseMetrics, scopeMetrics } from './evidence.ts'
import { kitEnvironment, PROFILE, SANDBOX, trustedKit } from './kit.ts'
import type { KitProcess } from './kit.ts'
import { gitHash, json, readDispatchContext, readFile, within } from './local.ts'
import { isSwarmSurface, isUnlockAction, unlockReason } from './protocol.ts'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { UnlockAction, UnlockResult } from './protocol.ts'

const LIFETIME_MS = 60_000
const METRICS_LIMIT = 2 * 1024 * 1024
type Row = Record<string, unknown>
export type UnlockTarget = {
  key: string
  projectId: string
  projectLabel: string
  worktree: string
  primaryId: string
  primary: string
  id: string
  identity: string
  root: string
  head: string
  contextDigest?: string
}
type Outcome = 'acknowledged' | 'refused' | 'unknown'
export type UnlockRunner = {
  ready(): Promise<boolean>
  run(target: UnlockTarget, reason: string, action: UnlockAction): Promise<Outcome>
}

export function coordinatorProcess(env: NodeJS.ProcessEnv): boolean {
  return !env.ORCA_TERMINAL_HANDLE?.trim().startsWith('structworker_') &&
    !env.ORCA_DISPATCH_ID?.trim() && !env.ORCA_STRUCTURED_SESSION && !env.ORCA_SHARED_TOOL_PROCESS_PROVIDER &&
    !env.ORCA_AGENT_SESSION_TOOL_TOKEN && !env.ORCA_AGENT_SESSION_SPAWN_TOKEN &&
    !env.ORCA_REVIEW_METRICS_FILE?.trim() && !env.ORCA_REVIEW_MAX_CONSECUTIVE_FAILS?.trim() &&
    !env.ORCA_REVIEW_MAX_CIRCUIT_UNLOCKS?.trim()
}

export function createUnlockRunner(home: string, environment = process.env, execute: KitProcess = execFile): UnlockRunner {
  return {
    async ready() {
      return coordinatorProcess(environment) && !!await trustedKit(home)
    },
    async run(target, reason, action = 'premise-reset') {
      if (!coordinatorProcess(environment) || !isAbsolute(target.primary) || !isAbsolute(target.root) ||
          within(target.root, target.primary) || !gitHash(target.head) || unlockReason(reason) !== reason || !isUnlockAction(action)) {
        return 'refused'
      }
      const executable = await trustedKit(home)
      if (!executable) return 'refused'
      return new Promise((resolve) => {
        execute(SANDBOX, ['-p', PROFILE, executable, 'review', 'unlock', '--repo', target.root, '--action', action, '--reason', reason], {
          cwd: target.primary, env: kitEnvironment(home), shell: false, timeout: 15_000,
          maxBuffer: 128 * 1024, encoding: 'utf8'
        }, (error, stdout, stderr) => {
          if (error) {
            resolve(typeof error.code === 'number' && /(?:^|\n)CROSS_REVIEW_UNLOCK_(?:REFUSED|NOT_TRIPPED|CAP_REACHED)\b/.test(stderr)
              ? 'refused' : 'unknown')
            return
          }
          const prefix = `CROSS_REVIEW_UNLOCKED repo=${target.root} head=${target.head} `
          resolve(stdout.split('\n').some((line) => line.startsWith(prefix) &&
            /^prior_failures=\d+ unlocks_used=\d+\/\d+$/.test(line.slice(prefix.length))) ? 'acknowledged' : 'unknown')
        })
      })
    }
  }
}

export async function unlockMetrics(home: string, path: string, target: string) {
  const [file, context] = await Promise.all([readFile(home, path, METRICS_LIMIT), readDispatchContext(target)])
  if (!context) return null
  const metrics = parseMetrics(file)
  if (metrics.state !== 'available' || metrics.rows.some((row) => !isAbsolute(String(row.repo).trim()))) return null
  const scoped = await scopeMetrics(metrics, target, context.issue)
  const state = circuitState(scoped)
  if (!state) return null
  const { rows } = scoped
  const contextDigest = digest(context.file?.text ?? null)
  return { ...state, rows, issueRef: context.issue, contextDigest, digest: digest([contextDigest, rows]), unlocksUsed: countUnlocks(rows) }
}

function digest(rows: unknown) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

const preName = /^cross-review-pre-([a-f0-9]{12})(?:-([a-f0-9]{12}))?\.json$/
const reportName = /^cross-review-report-[a-f0-9]{12}(?:-[a-f0-9]{12})?\.md$/

export async function unlockAudit(root: string): Promise<string | null> {
  const audit = join(root, '.audit')
  try {
    const directory = await lstat(audit).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!directory) return digest([])
    if (!directory.isDirectory() || await realpath(audit) !== audit) return null
    const entries = (await readdir(audit, { withFileTypes: true }))
      .filter(({ name }) => name.startsWith('cross-review-pre-') && name.endsWith('.json'))
      .sort((a, b) => a.name.localeCompare(b.name))
    if (entries.length > 240) return null
    const input = []
    for (const entry of entries) {
      const name = entry.name.match(preName)
      if (!name) return null
      const file = join(audit, entry.name)
      if (entry.isSymbolicLink()) {
        const destination = await readlink(file)
        if (name[2] || !new RegExp(`^cross-review-pre-${name[1]}-[a-f0-9]{12}\\.json$`).test(destination) ||
            !entries.some(({ name }) => name === destination)) return null
        input.push([entry.name, destination])
        continue
      }
      const baseline = await readFile(root, file)
      if (!baseline) return null
      const record = json(baseline.text)
      if (record.repo !== root || !gitHash(record.head) || record.head.slice(0, 12) !== name[1] ||
          (name[2] && record.review_id !== name[2])) return null
      const report = typeof record.report_path === 'string' && record.report_path ?
        record.report_path : join(audit, `cross-review-report-${name[1]}.md`)
      if (dirname(report) !== audit || !reportName.test(report.slice(audit.length + 1))) return null
      const reportStat = await stat(report).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (reportStat) {
        const path = await realpath(report)
        if (dirname(path) !== audit || !reportName.test(path.slice(audit.length + 1))) return null
        const contents = await readFile(root, path)
        if (!contents) return null
        input.push([report, contents.text])
      } else {
        const missing = await lstat(report).catch(() => null)
        if (missing) return null
      }
      input.push([entry.name, baseline.text])
    }
    return digest(input)
  } catch {
    return null
  }
}

type Evidence = { head: string; audit: string; metrics: NonNullable<Awaited<ReturnType<typeof unlockMetrics>>> }
type Pending = {
  owner: string
  token: string
  deadline: number
  target: UnlockTarget
  evidence: Evidence
}
type Inputs = {
  get(key: string, revision: number): UnlockTarget | undefined
  read(target: UnlockTarget, signal: AbortSignal): Promise<Evidence | null>
  observe(target: UnlockTarget): Promise<{ head: string | null; metrics: Awaited<ReturnType<typeof unlockMetrics>> }>
  run: UnlockRunner['run']
  refresh(): void
  now?: () => number
}

function unlocked(before: Row[], after: Row[], target: UnlockTarget, reason: string, action: UnlockAction): boolean {
  if (after.length <= before.length || digest(after.slice(0, before.length)) !== digest(before)) return false
  const appended = after.slice(before.length).filter((row) => row.status === 'CIRCUIT_UNLOCK')
  return appended.length === 1 && appended[0].head === target.head && appended[0].verdict === 'RESET' &&
    appended[0].tree_unchanged === true && appended[0].force_human === false &&
    appended[0].reason === reason && appended[0].action === action
}

export function registerUnlock(orca: OrcaWorkerApi, input: Inputs) {
  const now = input.now ?? Date.now
  let pending: Pending | null = null
  let busy = false
  let generation = 0
  function invalidate() {
    generation += 1
    pending = null
  }

  const caller = (context: PanelRequestContext) =>
    !context.signal.aborted && isSwarmSurface(context.panel.surface, context.panel.contributionId) &&
    /^[A-Za-z0-9_-]{12}$/.test(context.panel.id)

  const actions = [
    orca.panels.handle('swarm.unlock.prepare', async (value, context): Promise<UnlockResult> => {
      if (!caller(context) || !value || Object.keys(value).length !== 2 ||
          typeof value.key !== 'string' || !Number.isSafeInteger(value.revision)) return 'invalid'
      if (busy || (pending && now() < pending.deadline)) return 'busy'
      const target = input.get(value.key, value.revision)
      if (!target) return 'stale'
      pending = null
      busy = true
      const at = generation
      try {
        const evidence = await input.read(target, context.signal)
        if (!evidence || !caller(context) || at !== generation) return 'stale'
        const deadline = now() + LIFETIME_MS
        const token = randomBytes(24).toString('base64url')
        pending = { owner: context.panel.id, token, deadline, target, evidence }
        orca.panels.post('swarm.unlock.challenge',
          { token, key: target.key, project: target.projectLabel, worktree: target.worktree, head: target.head, expiresAt: deadline },
          { panel: context.panel.id })
        return 'armed'
      } catch {
        invalidate()
        return 'stale'
      } finally {
        busy = false
      }
    }),
    orca.panels.handle('swarm.unlock.cancel', (value, context): UnlockResult => {
      if (!caller(context) || !value || Object.keys(value).length !== 1 || typeof value.token !== 'string') return 'invalid'
      if (pending?.owner === context.panel.id && pending.token === value.token) {
        invalidate()
        return 'cancelled'
      }
      return 'stale'
    }),
    orca.panels.handle('swarm.unlock.confirm', async (value, context): Promise<UnlockResult> => {
      if (!caller(context) || !value || !Object.hasOwn(value, 'token') || !Object.hasOwn(value, 'reason') ||
          !Object.hasOwn(value, 'confirmed') || value.confirmed !== true || typeof value.token !== 'string' ||
          Object.keys(value).some((key) => !['token', 'reason', 'confirmed', 'action'].includes(key))) return 'invalid'
      const action = Object.hasOwn(value, 'action') ? value.action : 'premise-reset'
      if (!isUnlockAction(action)) return 'invalid'
      if (busy) return 'busy'
      if (!pending || pending.owner !== context.panel.id || pending.token !== value.token) return 'stale'
      const { deadline, target, evidence } = pending
      pending = null
      const reason = unlockReason(value.reason)
      if (!reason) return 'invalid'
      if (now() >= deadline) return 'stale'
      busy = true
      const at = generation
      try {
        let checked: Evidence | null
        try {
          checked = await input.read(target, context.signal)
        } catch {
          return 'stale'
        }
        if (!checked || checked.head !== evidence.head || checked.audit !== evidence.audit ||
            checked.metrics.digest !== evidence.metrics.digest || now() >= deadline || !caller(context) || at !== generation) return 'stale'
        const outcome = await input.run(target, reason, action).catch((): Outcome => 'unknown')
        const after = await input.observe(target).catch(() => null)
        input.refresh()
        if (outcome === 'refused') return 'refused'
        return outcome === 'acknowledged' && after?.head === target.head && after.metrics?.failures === 0 &&
          after.metrics.contextDigest === checked.metrics.contextDigest &&
          unlocked(checked.metrics.rows, after.metrics.rows, target, reason, action) ? 'done' : 'uncertain'
      } finally {
        busy = false
      }
    })
  ]

  return {
    invalidate,
    dispose() {
      invalidate()
      for (const action of actions) action.dispose()
    }
  }
}
