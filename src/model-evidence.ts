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

export function modelSettings(value: unknown, engineHint?: string | null): ModelSettings | undefined {
  const row = asRecord(value)
  const cli = row.agent ?? row.engine
  const piProvider = typeof cli === 'string' && cli.startsWith('pi:') ? modelToken(cli.slice(3)) : null
  const engine = piProvider ? 'pi' : cli === 'local' ? null : modelToken(cli)
  const provider = (engine ?? engineHint) === 'pi' ? piProvider ?? modelToken(row.provider) : null
  const rawModel = safeModel(row.model)
  const model = provider && rawModel && !rawModel.includes('/') ? safeModel(`${provider}/${rawModel}`) : rawModel
  const effort = modelToken(row.effort)
  if (!engine && !model && !effort) return undefined
  // The engine hint identifies this dispatch. Model and effort always come from the same record.
  return { engine: cli == null ? engineHint ?? null : engine, model, effort }
}

export function launchEvidence(value: unknown): ModelEvidence {
  const options = asRecord(value)
  const launch = asRecord(options.launch)
  const engine = modelSettings(options)?.engine
  const configured = modelSettings(launch.effective, engine)
  const requested = modelSettings(launch.requested, engine)
  const runtime = asRecord(options.runtime)
  const admitted = runtime.source === 'admitted' ? modelSettings(runtime, configured?.engine ?? engine) : undefined
  return {
    ...(configured && { configured }), ...(requested && { requested }),
    ...(admitted && { runtime: { ...admitted, reported: false } })
  }
}

export function completionEvidence(value: unknown, engine: string | null): ModelEvidence {
  const settings = asRecord(value)
  const reported = asRecord(settings.runtime)
  const runtime = reported.source == null || reported.source === 'admitted' ? modelSettings(reported, engine) : undefined
  const configured = modelSettings(settings.configured, engine)
  const requested = modelSettings(settings.requested, engine)
  return {
    ...(runtime && { runtime: { ...runtime, reported: true } }),
    ...(configured && { configured }), ...(requested && { requested })
  }
}

export function mergeCompletion(base: ModelEvidence, completion: ModelEvidence): ModelEvidence {
  const requested = completion.requested
  const prior = base.requested
  if (requested && !requested.engine && prior?.engine &&
      (requested.model === prior.model || sameEmbeddedModel(prior, requested))) {
    return { ...base, ...completion, requested: { ...requested, engine: prior.engine } }
  }
  return { ...base, ...completion }
}

export function memberModel(modelEvidence: ModelEvidence) {
  const chosen = modelEvidence.runtime ?? modelEvidence.configured ?? modelEvidence.requested ?? modelEvidence.observed
  return { modelEvidence, engine: chosen?.engine ?? null, model: chosen?.model ?? null }
}
