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

export function modelSettings(value: unknown, executionAgent?: unknown): ModelSettings | undefined {
  const row = asRecord(value)
  const recorded = row.agent ?? row.engine
  const cli = recorded ?? executionAgent
  const piProvider = typeof cli === 'string' && cli.startsWith('pi:') ? modelToken(cli.slice(3)) : null
  const engine = piProvider ? 'pi' : cli === 'local' ? null : modelToken(cli)
  const provider = engine === 'pi' || cli == null ? piProvider ?? modelToken(row.provider) : null
  const rawModel = safeModel(row.model)
  const model = provider && rawModel && !rawModel.includes('/') ? safeModel(`${provider}/${rawModel}`) : rawModel
  const effort = modelToken(row.effort)
  if (!(recorded && engine) && !model && !effort) return undefined
  return { engine, model, effort }
}

function evidence(request: unknown, configuration: unknown, run: unknown, agent: unknown, reported: boolean): ModelEvidence {
  const requested = modelSettings(request)
  const configured = modelSettings(configuration, agent)
  const { source } = asRecord(run)
  const runtime = source === 'admitted' || (reported && source == null) ? modelSettings(run, agent) : undefined
  return {
    ...(runtime && { runtime: { ...runtime, reported } }),
    ...(configured && { configured }), ...(requested && { requested })
  }
}

export function launchEvidence(value: unknown): ModelEvidence {
  const options = asRecord(value)
  const { requested, effective } = asRecord(options.launch)
  const { agent, engine } = asRecord(effective)
  return evidence(requested, effective, options.runtime, agent ?? engine ?? options.agent ?? options.engine, false)
}

export function completionEvidence(value: unknown, executionEngine: string | null): ModelEvidence {
  const { requested, configured, runtime } = asRecord(value)
  return evidence(requested, configured, runtime, executionEngine, true)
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
