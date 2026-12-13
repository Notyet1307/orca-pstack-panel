import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { canonicalDirectory, cliEnvironment, readFile } from './local.ts'

export const CANVAS_PATH = '.orca/pstack-swarm.json'
const POINTER = '{"version":1}\n'

const writePointer = String.raw`
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const [root, dev, ino, path, pointer] = process.argv.slice(1)
const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW, O_WRONLY, O_CREAT, O_EXCL } = fs.constants
const identity = stat => String(stat.dev) + ':' + String(stat.ino)
if (process.cwd() !== root || identity(fs.statSync('.', { bigint: true })) !== dev + ':' + ino) process.exit(1)
const top = execFileSync('/usr/bin/git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 1000 })
if (top !== root + '\n') process.exit(1)
execFileSync('/usr/bin/git', ['check-ignore', '-q', '--', path], { stdio: 'ignore', timeout: 1000 })
try {
  fs.mkdirSync('.orca', { mode: 0o700 })
} catch (error) {
  if (error.code !== 'EEXIST') throw error
}
const dir = fs.lstatSync('.orca', { bigint: true })
if (!dir.isDirectory()) process.exit(1)
process.chdir('.orca')
if (process.cwd() !== root + '/.orca' || identity(fs.statSync('.', { bigint: true })) !== identity(dir)) process.exit(1)
const filename = path.slice('.orca/'.length)
let fd
try {
  fd = fs.openSync(filename, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
} catch (error) {
  if (error.code !== 'EEXIST') throw error
  fd = fs.openSync(filename, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    const bytes = Buffer.alloc(Buffer.byteLength(pointer) + 1)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes.length - 1) process.exit(1)
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0)
    if (count !== bytes.length - 1 || bytes.toString('utf8', 0, count) !== pointer) process.exit(1)
  } finally {
    fs.closeSync(fd)
  }
  process.exit(0)
}
try {
  fs.writeFileSync(fd, pointer, 'utf8')
} finally {
  fs.closeSync(fd)
}
`

export async function ensureCanvasPointer(root: string, signal: AbortSignal): Promise<boolean> {
  if (await canonicalDirectory(root) !== root || signal.aborted) return false
  try {
    const { dev, ino } = await lstat(root, { bigint: true })
    const written = await new Promise<boolean>((done) => {
      execFile(process.execPath, ['-e', writePointer, '--', root, String(dev), String(ino), CANVAS_PATH, POINTER], {
        cwd: root, signal, timeout: 2500, maxBuffer: 16_384,
        env: { ...cliEnvironment(), ELECTRON_RUN_AS_NODE: '1', GIT_CEILING_DIRECTORIES: dirname(root) }, shell: false
      }, (error) => done(!error))
    })
    return written && !signal.aborted && (await readFile(root, join(root, CANVAS_PATH), 64))?.text === POINTER
  } catch {
    return false
  }
}
