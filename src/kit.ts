import { execFile } from 'node:child_process'
import type { ExecFileException, ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { cliEnvironment, gitHash, gitRef, json } from './local.ts'
import { asRecord } from './protocol.ts'
import { parseRoutes } from './route-query.ts'
import type { RouteAuthor, Routes } from './routes.ts'

export type KitProcess = (file: string, args: string[], options: ExecFileOptionsWithStringEncoding,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => unknown

export async function trustedKit(home: string): Promise<string | null> {
  const executable = join(home, 'ops/orca-pstack-kit/bin/orca-kit')
  try {
    if (await realpath(join(home, '.local/bin/orca-kit')) !== executable ||
        await realpath(executable) !== executable) return null
    const paths = [executable, dirname(executable), dirname(dirname(executable)), join(home, 'ops')]
    const stats = await Promise.all(paths.map((path) => lstat(path)))
    const uid = process.getuid?.()
    return stats[0].isFile() && (stats[0].mode & 0o100) !== 0 &&
      stats.slice(1).every((item) => item.isDirectory()) &&
      stats.every((item) => (item.uid === uid || item.uid === 0) && (item.mode & 0o022) === 0) ? executable : null
  } catch {
    return null
  }
}

export const SANDBOX = '/usr/bin/sandbox-exec'
export const PROFILE = '(version 1) (allow default) (deny network*)'
const CACHE_MS = 60_000

type Request = {
  root: string
  head: string
  mainHead: string | null
  fingerprint: string
  hasVerify: boolean
  hasReview: boolean
  baseRef?: string
}
type Row = Record<string, unknown> & { delivery_block?: string }
export type ReadApplicability = ((request: Request, signal: AbortSignal) => Promise<Row | null>) & {
  invalidate?: () => void
}

type CachedApplicability = { key: string; value: Promise<Row | null>; expiresAt: number }

export function authorizationBlock(gaps: unknown) {
  if (!Array.isArray(gaps)) return null
  for (const gap of gaps) {
    if (typeof gap !== 'string') continue
    const code = gap.match(/^(DISPATCH_(?:AUTHORIZATION_(?:INVALID|MISSING)|TIER_DOWNGRADE|POLICY_CHANGED|ISSUE_MISMATCH))\b/)?.[1]
    if (code) return code
  }
  return null
}

function cleanOutsideAudit(stdout: string): boolean {
  const tokens = stdout.split('\0')
  const auditPath = (path: string) => path === '.audit' || path.startsWith('.audit/')
  for (let index = 0; index < tokens.length - 1; index++) {
    const entry = tokens[index]
    if (!auditPath(entry.slice(3))) return false
    if (/[RC]/.test(entry.slice(0, 2)) && !auditPath(tokens[++index] ?? '')) return false
  }
  return tokens.at(-1) === ''
}

export function kitEnvironment(home: string) {
  return {
    ...cliEnvironment(home), GIT_ALLOW_PROTOCOL: 'file', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
    PYTHONDONTWRITEBYTECODE: '1'
  }
}

export type ReadRoutes = ((root: string, author?: RouteAuthor) => Promise<Routes | null>) & { invalidate: () => void }

export function createRouteReader(home: string, execute: KitProcess = execFile): ReadRoutes {
  type Entry = { key: string; at: number; result: Promise<Routes | null> }
  const cache = new Map<'project' | 'author', Entry>()
  let lifetime = new AbortController()
  let running = 0

  async function query(root: string, signal: AbortSignal, author?: RouteAuthor): Promise<Routes | null> {
    const kit = await trustedKit(home)
    if (!kit || signal.aborted) return null
    const args = ['-p', `${PROFILE} (deny file-write*)`, kit, 'models', 'routes', '--repo', root, '--assume-pi-gemini-enabled']
    if (author) {
      args.push('--tier', author.tier, '--author', author.cli)
      if (author.model) args.push('--author-model', author.model)
    }
    return new Promise((resolve) => {
      execute(SANDBOX, args, {
        cwd: root, env: { ...kitEnvironment(home), PYTHONNOUSERSITE: '1' }, signal, shell: false, encoding: 'utf8',
        timeout: 3000, maxBuffer: 128 * 1024, killSignal: 'SIGKILL'
      }, (error, stdout) => resolve(error || signal.aborted ? null : parseRoutes(json(stdout), author)))
    })
  }

  const read: ReadRoutes = (root, author) => {
    const slot = author ? 'author' : 'project'
    const key = JSON.stringify([root, author])
    const entry = cache.get(slot)
    if (entry?.key === key && Date.now() - entry.at < 20_000) return entry.result
    if (!isAbsolute(root) || running >= 2) return Promise.resolve(null)
    running += 1
    const result = query(root, lifetime.signal, author).catch(() => null).then((routes) => {
      running -= 1
      if (!routes && cache.get(slot)?.result === result) cache.delete(slot)
      return routes
    })
    cache.set(slot, { key, at: Date.now(), result })
    return result
  }
  read.invalidate = () => {
    lifetime.abort()
    lifetime = new AbortController()
    cache.clear()
  }
  return read
}

export function createApplicabilityReader(home: string, execute: KitProcess = execFile): ReadApplicability {
  const cache = new Map<string, CachedApplicability>()
  const environment = kitEnvironment(home)
  const processOptions = (cwd: string, signal: AbortSignal): ExecFileOptionsWithStringEncoding => ({
    cwd, shell: false, signal, timeout: 6000, maxBuffer: 512 * 1024, encoding: 'utf8', env: environment
  })

  function clean(root: string, signal: AbortSignal) {
    return new Promise<boolean | null>((resolve) => {
      execute(SANDBOX, ['-p', PROFILE, '/usr/bin/git', '-c', 'core.fsmonitor=false',
        'status', '--porcelain=v1', '-uall', '-z'], processOptions(root, signal),
      (error, stdout) => resolve(error || signal.aborted ? null : cleanOutsideAudit(stdout)))
    })
  }

  function check(executable: string, request: Request, signal: AbortSignal) {
    const { root, head, hasVerify, hasReview, baseRef } = request
    const audit = join(root, '.audit')
    const args = ['pr-check', '--repo', root, '--head', head]
    if (baseRef) args.push('--base', baseRef)
    if (hasVerify) args.push('--frozen-manifest', join(audit, 'verify-receipt.json'))
    if (hasReview) args.push('--cross-review-receipt', join(audit, 'cross-review-receipt.json'))
    args.push('--require-manifest', '--require-pass', '--require-cross-review')
    return new Promise<Row | null>((resolve) => {
      execute(SANDBOX, ['-p', PROFILE, executable, ...args], processOptions(root, signal), (error, stdout) => {
        if (signal.aborted || (error && error.code !== 1 && error.code !== 2)) return resolve(null)
        const result = json(stdout)
        const applicability = asRecord(result.applicability)
        const gaps = applicability.delivery_gaps ?? result.delivery_gaps
        if (applicability.schema_version !== 1) return resolve(null)
        const block = authorizationBlock(gaps) ?? authorizationBlock(result.errors) ??
          authorizationBlock([result.error])
        if (block) return resolve({ ...applicability, delivery_block: block })
        if (error?.code === 2 || (error && applicability.product_head === null)) {
          return resolve({ ...applicability, delivery_block: 'PR_CHECK_BLOCKED' })
        }
        if (applicability.product_head !== head) return resolve(null)
        const reviewCheck = asRecord(asRecord(result.checks).cross_review_receipt)
        resolve({ ...applicability, delivery_gaps: applicability.delivery_gaps ?? result.delivery_gaps,
          cross_review_errors: reviewCheck.errors })
      })
    })
  }

  const read: ReadApplicability = async (request, signal) => {
    const { root, head, mainHead, fingerprint, baseRef } = request
    if (signal.aborted || !isAbsolute(root) || !gitHash(head) || !gitHash(mainHead)) return null
    if (baseRef !== undefined && (!baseRef.startsWith('refs/heads/') || !gitRef(baseRef))) return null
    const executable = await trustedKit(home)
    if (!executable || signal.aborted) {
      cache.delete(root)
      return null
    }
    const worktreeClean = await clean(root, signal).catch(() => null)
    if (worktreeClean !== true) {
      cache.delete(root)
      if (worktreeClean === null) return null
      return { schema_version: 1, product_head: head, worktree_dirty: true, verify: 'diagnostic_dirty', cross_review: 'diagnostic_dirty' }
    }
    // Only a fresh empty product status can reach this cache.
    const key = JSON.stringify([head, mainHead, fingerprint, baseRef, request.hasVerify, request.hasReview])
    const cached = cache.get(root)
    if (cached?.key === key && cached.expiresAt > Date.now()) return cached.value
    const value = check(executable, request, signal).catch(() => null).then((result) => {
      if (cache.get(root) === entry && (!result || result.delivery_block ||
          result.verify === 'diagnostic_dirty' || result.cross_review === 'diagnostic_dirty')) cache.delete(root)
      return result
    })
    const entry: CachedApplicability = { key, value, expiresAt: Date.now() + CACHE_MS }
    cache.set(root, entry)
    if (cache.size > 100) {
      const oldest = cache.keys().next().value
      if (oldest) cache.delete(oldest)
    }
    return value
  }
  read.invalidate = () => cache.clear()
  return read
}
