import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CANVAS_PATH, ensureCanvasPointer } from './canvas.ts'

async function fixture(use: (root: string, external: string) => Promise<void>) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'swarm-canvas-')))
  try {
    const root = join(temp, 'worktree')
    const external = join(temp, 'outside')
    await mkdir(root)
    await mkdir(external)
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root })
    await use(root, external)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

const signal = new AbortController().signal

test('the canvas pointer is gitignored, tiny, idempotent and written exclusively', () => fixture(async (root) => {
  assert.equal(await ensureCanvasPointer(root, signal), false)
  await writeFile(join(root, '.gitignore'), '.orca/\n')
  const results = await Promise.all([ensureCanvasPointer(root, signal), ensureCanvasPointer(root, signal)])
  assert.ok(results.some(Boolean))
  assert.equal(await ensureCanvasPointer(root, signal), true)
  assert.deepEqual(await readdir(join(root, '.orca')), ['pstack-swarm.json'])
  assert.equal(await readFile(join(root, CANVAS_PATH), 'utf8'), '{"version":1}\n')
  execFileSync('/usr/bin/git', ['add', '-f', '--', CANVAS_PATH], { cwd: root })
  assert.equal(await ensureCanvasPointer(root, signal), false)
  assert.equal(await ensureCanvasPointer(root, AbortSignal.abort()), false)
}))

test('the pointer refuses directory aliases, file links and pre-existing user data', () => fixture(async (root, external) => {
  await writeFile(join(root, '.gitignore'), '.orca/\n')
  const outside = join(external, 'pstack-swarm.json')
  await writeFile(outside, 'outside')
  const alias = join(external, 'alias')
  await symlink(root, alias)
  assert.equal(await ensureCanvasPointer(alias, signal), false)
  await symlink(external, join(root, '.orca'))
  assert.equal(await ensureCanvasPointer(root, signal), false)
  await rm(join(root, '.orca'))
  await mkdir(join(root, '.orca'))
  const pointer = join(root, CANVAS_PATH)
  await symlink(outside, pointer)
  assert.equal(await ensureCanvasPointer(root, signal), false)
  await rm(pointer)
  await link(outside, pointer)
  assert.equal(await ensureCanvasPointer(root, signal), false)
  await rm(pointer)
  await writeFile(pointer, 'existing user data')
  assert.equal(await ensureCanvasPointer(root, signal), false)
  assert.equal(await readFile(outside, 'utf8'), 'outside')
  assert.equal(await readFile(pointer, 'utf8'), 'existing user data')
}))

test('an ignored enclosing repository cannot authorize a stub checkout but a linked worktree can ignore its own pointer', () => fixture(async (root) => {
  await writeFile(join(root, '.gitignore'), '/scratch/\n')
  const stub = join(root, 'scratch', 'stub')
  await mkdir(join(stub, '.git'), { recursive: true })
  await writeFile(join(stub, '.git', 'HEAD'), 'ref: refs/heads/main\n')

  assert.equal(await ensureCanvasPointer(stub, signal), false)
  assert.deepEqual(await readdir(stub), ['.git'])

  execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: root })
  const linked = join(root, 'scratch', 'linked')
  execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', linked], { cwd: root })
  assert.equal(await ensureCanvasPointer(linked, signal), false)
  await writeFile(join(linked, '.gitignore'), '.orca/\n')
  assert.equal(await ensureCanvasPointer(linked, signal), true)
}))
