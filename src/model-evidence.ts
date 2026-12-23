import { asRecord, sameEmbeddedModel } from './protocol.ts'
import type { ModelEvidence, ModelSettings } from './protocol.ts'
import { publicLabel } from './redaction.ts'

function modelToken(value: unknown) {
  if (typeof value !== 'string' || publicLabel(value, '') !== value ||
      !/^[a-z0-9][a-z0-9._-]*$/i.test(value) ||
      /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|^(?:ya29\.|ctx_|task_|run_|tty_|term_|dispatch_|item_|msg_|thread_)/i.test(value)) return null
  return value
}

export function safeModel(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const parts = value.split('/')
  return parts.length <= 2 && parts.every(modelToken) &&
    !(parts.length === 2 && /^(?:users|home|private|tmp|var|volumes|opt|etc|bin|usr)$/i.test(parts[0])) ? value : null
}

function parseSettings(value: unknown, executionEngine?: string | null): ModelSettings | undefined {
  const row = asRecord(value)
  const cli = row.agent ?? row.engine
  const piProvider = typeof cli === 'string' && cli.startsWith('pi:') ? modelToken(cli.slice(3)) : null
  const recordedEngine = piProvider ? 'pi' : cli === 'local' ? null : modelToken(cli)
  const engine = cli == null ? executionEngine ?? null : recordedEngine
  const provider = engine === 'pi' ? piProvider ?? modelToken(row.provider) : null
  const rawModel = safeModel(row.model)
  const model = provider && rawModel && !rawModel.includes('/') ? safeModel(`${provider}/${rawModel}`) : rawModel
  const effort = modelToken(row.effort)
  if (!recordedEngine && !model && !effort) return undefined
  return { engine, model, effort }
}

export function modelSettings(value: unknown): ModelSettings | undefined {
  return parseSettings(value)
}

export function launchEvidence(value: unknown): ModelEvidence {
  const options = asRecord(value)
  const launch = asRecord(options.launch)
  const engine = modelSettings(options)?.engine
  const configured = parseSettings(launch.effective, engine)
  const requested = modelSettings(launch.requested)
  const runtime = asRecord(options.runtime)
  const admitted = runtime.source === 'admitted' ? parseSettings(runtime, configured?.engine ?? engine) : undefined
  return {
    ...(configured && { configured }), ...(requested && { requested }),
    ...(admitted && { runtime: { ...admitted, reported: false } })
  }
}

export function completionEvidence(value: unknown, executionEngine: string | null): ModelEvidence {
  const settings = asRecord(value)
  const reported = asRecord(settings.runtime)
  const runtime = reported.source == null || reported.source === 'admitted' ? parseSettings(reported, executionEngine) : undefined
  const configured = parseSettings(settings.configured, executionEngine)
  const requested = modelSettings(settings.requested)
  return {
    ...(runtime && { runtime: { ...runtime, reported: true } }),
    ...(configured && { configured }), ...(requested && { requested })
  }
}

export function mergeModelEvidence(base: ModelEvidence, newer: ModelEvidence): ModelEvidence {
  const requested = newer.requested
  const prior = base.requested
  if (requested && !requested.engine && prior?.engine) {
    const fields = ['model', 'effort'] as const
    const restatesPrior = fields.every((field) => requested[field] === null || prior[field] === requested[field])
    if (restatesPrior || sameEmbeddedModel(prior, requested)) {
      return { ...base, ...newer, requested: restatesPrior ? prior : { ...requested, engine: prior.engine } }
    }
  }
  return { ...base, ...newer }
}

export function memberModel(modelEvidence: ModelEvidence) {
  const chosen = modelEvidence.runtime ?? modelEvidence.configured ?? modelEvidence.requested ?? modelEvidence.observed
  return { modelEvidence, engine: chosen?.engine ?? null, model: chosen?.model ?? null }
}
