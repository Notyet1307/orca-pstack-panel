import { execFile } from 'node:child_process'
import type { ExecFileException, ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { cliEnvironment, gitHash, json } from './local.ts'
import { asRecord } from './protocol.ts'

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

type Request = {
  root: string
  head: string
  mainHead: string
  fingerprint: string
  hasVerify: boolean
  hasReview: boolean
}
type Row = Record<string, unknown>
export type ReadApplicability = ((request: Request, signal: AbortSignal) => Promise<Row | null>) & {
  invalidate?: () => void
}

type CachedApplicability = { key: string; value: Promise<Row | null>; expiresAt: number }

export function createApplicabilityReader(home: string, execute: KitProcess = execFile): ReadApplicability {
  const cache = new Map<string, CachedApplicability>()

  async function check(request: Request, signal: AbortSignal) {
    const { root, head, hasVerify, hasReview } = request
    const executable = await trustedKit(home)
    if (!executable || signal.aborted) return null
    const audit = join(root, '.audit')
    const args = ['pr-check', '--repo', root, '--head', head]
    if (hasVerify) args.push('--frozen-manifest', join(audit, 'verify-receipt.json'))
    if (hasReview) args.push('--cross-review-receipt', join(audit, 'cross-review-receipt.json'))
    args.push('--require-manifest', '--require-pass', '--require-cross-review')
    return new Promise<Row | null>((resolve) => {
      const profile = '(version 1) (allow default) (deny network*)'
      execute('/usr/bin/sandbox-exec', ['-p', profile, executable, ...args], {
        cwd: root, shell: false, signal, timeout: 6000, maxBuffer: 512 * 1024, encoding: 'utf8',
        env: {
          ...cliEnvironment(home), GIT_ALLOW_PROTOCOL: 'file', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
          GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
          PYTHONDONTWRITEBYTECODE: '1'
        }
      }, (error, stdout) => {
        if (signal.aborted || (error && error.code !== 1 && error.code !== 2)) return resolve(null)
        const result = json(stdout)
        const applicability = asRecord(result.applicability)
        if (applicability.schema_version !== 1 || applicability.product_head !== head) return resolve(null)
        const reviewCheck = asRecord(asRecord(result.checks).cross_review_receipt)
        resolve({ ...applicability, delivery_gaps: applicability.delivery_gaps ?? result.delivery_gaps,
          cross_review_errors: reviewCheck.errors })
      })
    })
  }

  const read: ReadApplicability = (request, signal) => {
    const { root, head, mainHead, fingerprint } = request
    if (signal.aborted || !isAbsolute(root) || !gitHash(head) || !gitHash(mainHead)) return Promise.resolve(null)
    const key = JSON.stringify([head, mainHead, fingerprint])
    const cached = cache.get(root)
    if (cached?.key === key && cached.expiresAt > Date.now()) return cached.value
    const value = check(request, signal).catch(() => null).then((result) => {
      if (cache.get(root) !== entry) return result
      if (!result) cache.delete(root)
      else if (result.verify === 'diagnostic_dirty' || result.cross_review === 'diagnostic_dirty') {
        entry.expiresAt = Date.now() + 60_000
      }
      return result
    })
    const entry: CachedApplicability = { key, value, expiresAt: Infinity }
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
