import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const fixtures = new URL('.agents/skills/verify/fixtures/', root)
const audit = fileURLToPath(new URL('.audit/', root))
const nonce = randomBytes(16).toString('hex')
const space = `Pstack Drive ${nonce}`
const signalController = new AbortController()
const { signal } = signalController

for (const [name, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(name, () => {
    process.exitCode = code
    signalController.abort(new Error(`Drive interrupted by ${name}`))
  })
}

function childExit(child) {
  return new Promise((resolve, reject) => {
    let error
    child.on('error', (cause) => { error = cause })
    child.once('close', (code, signal) => {
      if (error) reject(error)
      else resolve({ code, signal })
    })
  })
}

async function ego(script, { signal, timeout = 30_000 } = {}) {
  const child = spawn('ego-browser', ['nodejs'], {
    stdio: ['pipe', 'inherit', 'inherit'], detached: true, signal, timeout, killSignal: 'SIGKILL'
  })
  const closed = childExit(child)
  let inputError
  child.stdin.on('error', (error) => { inputError = error })
  child.stdin.end(script)
  const { code, signal: exitSignal } = await closed
  if (code !== 0) throw new Error(`ego-browser exited with ${exitSignal ?? code}`)
  if (inputError) throw inputError
}

async function drive() {
  await mkdir(audit, { recursive: true })
  const output = await mkdtemp(join(audit, 'drive-run-'))
  signal.throwIfAborted()
  const server = spawn('bun', [fileURLToPath(new URL('panel-server.mjs', fixtures))], {
    cwd: root, env: { ...process.env, PSTACK_VERIFY_NONCE: nonce, PSTACK_VERIFY_OUTPUT: output },
    stdio: ['ignore', 'pipe', 'inherit'], detached: true
  })
  const stopped = childExit(server)
  const lines = createInterface({ input: server.stdout })
  let spaceRequested = false
  let origin
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }),
      stopped.then(({ code, signal }) => { throw new Error(`Fixture server exited before startup: ${signal ?? code}`) })
    ])
    lines.close()
    const { url, nonce: servedNonce } = JSON.parse(line)
    assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/)
    assert.equal(servedNonce, nonce, 'Fixture startup nonce mismatch')
    origin = new URL(url).origin
    console.log(`Driving ${origin}. Evidence directory ${output}`)

    signal.throwIfAborted()
    spaceRequested = true
    await ego(`await createTaskSpace(${JSON.stringify(space)})`)
    const prelude = `
const URL = ${JSON.stringify(url)}
const OUTPUT = ${JSON.stringify(output)}
const task = await useTaskSpace(${JSON.stringify(space)})
const page = task.page('p1')
const { gotoFixture } = await import(${JSON.stringify(new URL('fixture-page.mjs', fixtures).href)})
const navigate = (url) => gotoFixture(page, url, ${JSON.stringify(origin)}, ${JSON.stringify(nonce)})
`
    for (const name of ['drive-delivery.mjs', 'drive-swarm-ui.mjs', 'drive-evidence.mjs', 'drive-unlock.mjs', 'drive-routes.mjs']) {
      signal.throwIfAborted()
      const script = await readFile(new URL(name, fixtures), 'utf8')
      console.log(`Running ${name}`)
      await ego(prelude + script, { signal, timeout: 300_000 })
    }
  } finally {
    lines.close()
    server.kill('SIGKILL')
    try {
      if (spaceRequested) {
        await ego(`
const entry = (await listTaskSpaces()).find((space) => space.name === ${JSON.stringify(space)})
if (entry) {
  const task = await useTaskSpace(entry.id)
  await task.finish({ keep: [] })
}
`)
      }
    } finally {
      await stopped
    }
  }
  signal.throwIfAborted()
  await writeFile(join(output, 'run.json'), JSON.stringify({ origin, nonce, space, status: 'PASS' }, null, 2) + '\n')
}

try {
  await drive()
} catch (error) {
  console.error(signal.reason ?? error)
  process.exitCode ??= 1
}
