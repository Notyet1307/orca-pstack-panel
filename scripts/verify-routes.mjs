import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRouteReader, trustedKit } from '../src/kit.ts'

const kit = await trustedKit(homedir())
assert.ok(kit, 'The local Kit must be available at the trusted installation.')
const home = await realpath(await mkdtemp(join(tmpdir(), 'panel-routes-')))
try {
  const copy = join(home, 'ops/orca-pstack-kit')
  const config = join(home, '.config/orca-pstack-kit/model-pools.json')
  const first = join(home, 'project-a')
  const second = join(home, 'project-b')
  for (const path of [copy, dirname(config), join(home, '.local/bin'), first, join(second, '.pstack')]) {
    await mkdir(path, { recursive: true })
  }
  for (const entry of ['bin', 'orca_kit', 'templates']) await cp(join(dirname(dirname(kit)), entry), join(copy, entry), { recursive: true })
  await symlink(join(copy, 'bin/orca-kit'), join(home, '.local/bin/orca-kit'))
  const read = createRouteReader(home)
  const timings = []
  async function query(project, author) {
    const start = performance.now()
    const result = await read(project, author)
    timings.push({ project: project === first ? 'A' : 'B', author: author?.cli ?? null, ms: Math.round(performance.now() - start) })
    assert.ok(result)
    return result
  }
  const task = (scenario) => scenario.tasks.find(({ kind, tier }) => kind === 'stateful-frontend' && tier === 'L3')
  await writeFile(config, '["pi:google-ai-ultra"]')
  assert.equal((await query(first)).sheets.find(({ source }) => source === 'global').status, 'missing')
  await mkdir(join(home, '.agents'))
  await cp(join(copy, 'templates/orca-pstack-models.template.md'), join(home, '.agents/pstack-models.md'))
  read.invalidate()
  const a = await query(first)
  assert.equal(task(a.scenarios[0]).development.target.cli, 'codex')
  assert.equal(task(a.scenarios[0]).review.primary.status, 'refused')
  assert.equal(task(a.scenarios[0]).review.fallback.target.cli, 'antigravity')
  assert.equal(task(a.scenarios[1]).review.primary.target.model, 'google-ai-ultra/gemini-4-carbon')
  assert.equal(task(a.scenarios[1]).review.primary.status, 'conditional')
  assert.deepEqual(a.scenarios[0].tasks.find(({ kind }) => kind === 'mixed').split, ['stateful-frontend', 'visual-frontend'])
  const antigravity = await query(first, { cli: 'antigravity', model: 'gemini-4-neon-xhigh', tier: 'L3' })
  for (const scenario of antigravity.scenarios) {
    assert.equal(scenario.existingReview.primary.target.model, 'baizhi-responses/gpt-6.3-astra')
    assert.equal(scenario.existingReview.primary.target.effort, 'max')
  }
  const claude = await query(first, { cli: 'antigravity', model: 'claude-opus-5-5-high', tier: 'L3' })
  assert.equal(claude.scenarios[0].existingReview.family, 'anthropic')
  const unknownPi = await query(first, { cli: 'pi', model: 'unknown-family', tier: 'L3' })
  assert.equal(unknownPi.scenarios[0].existingReview.primary.status, 'indeterminate')

  const sheet = join(second, '.pstack/pstack-models.md')
  await writeFile(sheet, 'stateful/complex frontend: antigravity (--model gemini-4-carbon-high)\n')
  const b = await query(second)
  assert.equal(b.sheets.find(({ source }) => source === 'project').status, 'read')
  assert.equal(task(b.scenarios[0]).development.target.model, 'gemini-4-carbon-high')
  assert.equal(task(b.scenarios[0]).development.target.embeddedEffort, 'high')

  await writeFile(config, '[]')
  read.invalidate()
  assert.equal(task((await query(first)).scenarios[0]).review.primary.target.cli, 'pi')
  await writeFile(config, '{bad JSON')
  read.invalidate()
  const corrupt = await query(first)
  for (const scenario of corrupt.scenarios) {
    assert.equal(scenario.pools.find(({ id }) => id === 'pi:google-ai-ultra').state, 'unknown')
    assert.equal(task(scenario).review.primary.status, 'indeterminate')
    assert.equal(task(scenario).review.fallback, null)
  }
  await writeFile(sheet, 'stateful/complex frontend: codex (--model private-unlisted-model --effort high)\n')
  read.invalidate()
  const unlisted = await query(second)
  assert.equal(task(unlisted.scenarios[0]).development.target, null)
  assert.equal(task(unlisted.scenarios[0]).development.reason, 'unrecognized_route')
  assert.doesNotMatch(JSON.stringify(unlisted), /private-unlisted-model|\bUsers\//)
  console.log(JSON.stringify({ queries: timings }, null, 2))
} finally {
  await rm(home, { recursive: true, force: true })
}
