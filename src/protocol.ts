export const PANEL = 'pstack-panel'
export const CIRCUIT_LIMIT = 3
export const MIN_UNLOCK_REASON = 8
export const MAX_UNLOCK_REASON = 512
export const STAGES = ['Gate 1 / 规划', '实现 / 修复', 'Commit & Verify', '跨家族终审', 'PR & Watch-PR', 'Gate 2 / 放行'] as const

export type Tier = 'L1' | 'L2' | 'L3'
export type Assessment = 'pass' | 'fail' | 'pending' | 'unknown' | 'stale' | 'invalid'
export type Health = 'pass' | 'fail' | 'unknown' | 'stale'
export type AgentState = 'working' | 'waiting' | 'blocked' | 'done' | 'unknown'
export type Role = 'main' | 'implementer' | 'reviewer' | 'watch-pr' | 'member'
export type EventKind = 'commit' | 'verify-pass' | 'verify-fail' | 'review-start' | 'review-pass' | 'review-fail' | 'pr' | 'ci-ready'
export type AlertKind = 'gate1' | 'circuit' | 'gate2'

export type Slice = {
  key: string
  label: string
  main: boolean
  head: string | null
  tier: Tier | null
  stage: number | null
  implementation: number | null
  review: number | null
  failures: number | null
  verify: Assessment
  crossReview: Assessment
  decisions: number
  report: { verdict: 'pass' | 'fail' | 'invalid'; independent: boolean; decisions: boolean; gaps: boolean } | null
  unlockable: boolean
}
export type Member = {
  key: string
  slice: string
  role: Role
  engine: string | null
  model: string | null
  state: AgentState
  since: number | null
  jump: 'terminal' | 'workspace' | null
}
export type TimelineEvent = { slice: string; at: number | null; kind: EventKind; head: string | null; round: number | null }
export type Decision = { slice: string; at: number; phase: string; result: string }
export type Alert = { slice: string; kind: AlertKind }
export type Snapshot = {
  stream: string
  revision: number
  project: string | null
  pinned: string | null
  projects: { key: string; label: string }[]
  availability: 'loading' | 'ready' | 'no-project' | 'unavailable'
  at: number | null
  configuredReviewer: string | null
  health: Health
  metrics: 'available' | 'partial' | 'unknown'
  orchestration: 'available' | 'partial' | 'unknown'
  slices: Slice[]
  members: Member[]
  timeline: TimelineEvent[]
  decisions: Decision[]
  alerts: Alert[]
}

export type FocusInput = { revision: number; key: string }
export type FocusResult = { result: 'terminal' | 'workspace' | 'unavailable' }
export type UnlockResult = 'armed' | 'cancelled' | 'stale' | 'busy' | 'invalid' | 'refused' | 'uncertain' | 'done'
export type UnlockChallenge = { token: string; key: string; project: string; worktree: string; head: string; expiresAt: number }

export function unlockReason(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_UNLOCK_REASON) return null
  const reason = value.trim()
  return [...reason].length >= MIN_UNLOCK_REASON && !reason.startsWith('-') && !/[\x00-\x1f\x7f]/.test(reason) ? reason : null
}

declare module 'orca' {
  interface PluginRequests {
    'swarm.get': { output: Snapshot }
    'swarm.refresh': { output: Snapshot }
    'swarm.select': { input: { key: string | null }; output: Snapshot }
    'swarm.focus': { input: FocusInput; output: FocusResult }
    'swarm.unlock.prepare': { input: FocusInput; output: UnlockResult }
    'swarm.unlock.confirm': { input: { token: string; reason: string; confirmed: true }; output: UnlockResult }
    'swarm.unlock.cancel': { input: { token: string }; output: UnlockResult }
  }
  interface PluginPanelEvents {
    'swarm.snapshot': Snapshot
    'swarm.unlock.challenge': UnlockChallenge
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function recordList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : []
}

export function timestamp(value: unknown): number | null {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) && time >= 0 && time <= Date.now() + 60_000 ? time : null
}

export function emptySnapshot(): Snapshot {
  return {
    stream: '', revision: 0, project: null, pinned: null, projects: [], availability: 'loading', at: null, configuredReviewer: null,
    health: 'unknown', metrics: 'unknown', orchestration: 'unknown',
    slices: [], members: [], timeline: [], decisions: [], alerts: []
  }
}
