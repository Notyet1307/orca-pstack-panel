import { asRecord } from './protocol.ts'
import type { Tier } from './protocol.ts'
import { safeModel } from './model-evidence.ts'
import { CLIS, EFFORTS, FAMILIES, KINDS, POOL_STATES, ROUTE_REASONS, SHEETS, STATUSES, TIERS } from './routes.ts'
import type { Candidate, PoolState, ReviewPlan, RouteAuthor, Routes, Scenario, Target, TaskRoute } from './routes.ts'

function oneOf<T extends string>(value: unknown, values: readonly T[]): T | null {
  return values.find((option) => option === value) ?? null
}

function token(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 193 ? safeModel(value) : null
}

export function routeAuthor(cli: unknown, model: unknown, tier: Tier): RouteAuthor | null {
  const engine = oneOf(cli, CLIS)
  const id = token(model)
  if (!engine || (engine === 'pi' && !id) || (model != null && !id)) return null
  return { cli: engine, model: id, tier }
}

function invalid(): never {
  throw new Error('Invalid Kit route response')
}

function list(value: unknown, bound: number): unknown[] {
  return Array.isArray(value) && value.length <= bound ? value : invalid()
}

function nullable<T>(value: unknown, parse: (value: unknown) => T | null): T | null {
  return value === null ? null : parse(value) ?? invalid()
}

function target(value: unknown): Target {
  const row = asRecord(value)
  const cli = oneOf(row.cli, CLIS) ?? invalid()
  const model = token(row.model_id) ?? invalid()
  const provider = nullable(row.provider, (value) => token(value)?.includes('/') ? null : token(value))
  if (provider !== (cli === 'pi' && model.includes('/') ? model.split('/')[0] : null)) invalid()
  return {
    cli, model, provider,
    family: nullable(row.family, (value) => oneOf(value, FAMILIES)),
    effort: nullable(row.effort, (value) => oneOf(value, EFFORTS)),
    embeddedEffort: nullable(row.embedded_effort, (value) => oneOf(value, EFFORTS))
  }
}

function candidate(value: unknown, pools: ReadonlyMap<string, PoolState>): Candidate {
  const row = asRecord(value)
  const status = oneOf(row.status, STATUSES) ?? invalid()
  const reason = typeof row.reason === 'string' && Object.hasOwn(ROUTE_REASONS, row.reason)
    ? row.reason as keyof typeof ROUTE_REASONS : 'unknown'
  const goal = row.target === null ? null : target(row.target)
  if (status === 'refused' || status === 'indeterminate') return { status, reason, target: goal }
  if (!goal) invalid()
  const pool = goal.cli === 'pi' ? pools.get(`pi:${goal.provider}`) : undefined
  if (pool === 'disabled') return { status: 'refused', reason: 'pool_disabled', target: goal }
  if (goal.cli === 'pi' && pool !== 'enabled') return { status: 'indeterminate', reason: 'invalid_pool_state', target: goal }
  if (reason === 'unknown') return { status: 'indeterminate', reason, target: goal }
  return { status, reason, target: goal }
}

function review(value: unknown, pools: ReadonlyMap<string, PoolState>, tier: Tier): ReviewPlan {
  const row = asRecord(value)
  if (row.tier !== tier) invalid()
  return {
    author: oneOf(row.author_cli, CLIS) ?? invalid(), family: nullable(row.author_family, (value) => oneOf(value, FAMILIES)), tier,
    primary: candidate(row.primary, pools), fallback: row.fallback === null ? null : candidate(row.fallback, pools)
  }
}

function scenario(value: unknown, name: Scenario['name'], author?: RouteAuthor): Scenario {
  const row = asRecord(value)
  if (row.name !== name || asRecord(row.pools) !== row.pools) invalid()
  const pools = Object.entries(asRecord(row.pools)).map(([id, state]) => {
    if (!id.startsWith('pi:') || !token(id.slice(3)) || id.includes('/')) invalid()
    return { id, state: oneOf(state, POOL_STATES) ?? invalid() }
  })
  if (pools.length > 32 || !pools.some(({ id }) => id === 'pi:google-ai-ultra')) invalid()
  const states = new Map(pools.map(({ id, state }) => [id, state]))
  const otherDisabled = row.other_disabled_pool_count
  if (otherDisabled !== null && (typeof otherDisabled !== 'number' || !Number.isSafeInteger(otherDisabled) || otherDisabled < 0)) invalid()
  const seen = new Set<string>()
  const tasks = list(row.tasks, KINDS.length * TIERS.length).map((value): TaskRoute => {
    const task = asRecord(value)
    const kind = oneOf(task.kind, KINDS) ?? invalid()
    const tier = oneOf(task.tier, TIERS) ?? invalid()
    if ((author && tier !== author.tier) || seen.has(`${kind}:${tier}`)) invalid()
    seen.add(`${kind}:${tier}`)
    const development = candidate(task.development, states)
    const plan = task.review === null ? null : review(task.review, states, tier)
    if (plan && development.target && plan.author !== development.target.cli) invalid()
    return { kind, tier, development, review: development.status === 'recommended' ? plan : null,
      split: task.split === undefined ? [] : list(task.split, 2).map((item) => oneOf(item, KINDS) ?? invalid()) }
  })
  if (tasks.length !== KINDS.length * (author ? 1 : TIERS.length)) invalid()
  const plans = list(row.existing_author_reviews, 1)
  if (plans.length !== Number(Boolean(author))) invalid()
  const existing = author ? review(plans[0], states, author.tier) : null
  if (existing && existing.author !== author?.cli) invalid()
  // Kit uses "pi" when a Pi slug does not identify a vendor. That cannot prove cross-family independence.
  const existingReview = existing && (!existing.family || existing.family === 'pi')
    ? { ...existing, primary: { status: 'indeterminate', reason: 'author_family_required', target: null } as const, fallback: null }
    : existing
  return { name, pools, otherDisabled, tasks, existingReview }
}

export function parseRoutes(value: unknown, author?: RouteAuthor): Routes | null {
  try {
    const row = asRecord(value)
    if (row.schema_version !== 1 || row.runtime_availability !== 'unchecked') return null
    const values = list(row.scenarios, 2)
    const scenarios: Routes['scenarios'] = [scenario(values[0], 'current', author), scenario(values[1], 'pi_gemini_enabled', author)]
    const sheets = list(row.model_sheets, 3).map((value) => {
      const item = asRecord(value)
      return { source: oneOf(item.source, SHEETS) ?? invalid(),
        status: oneOf(item.status, ['read', 'missing', 'invalid'] as const) ?? invalid() }
    })
    const currentPools = new Map(scenarios[0].pools.map(({ id, state }) => [id, state]))
    const coordinator = list(asRecord(row.coordinator).candidates, 3).map((item) => candidate(item, currentPools))
    if (!sheets.length || !coordinator.length) invalid()
    return { sheets, coordinator, watchPr: candidate(row.watch_pr, currentPools), scenarios }
  } catch {
    return null
  }
}
