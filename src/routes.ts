import type { Tier } from './protocol.ts'

export const ROUTE_REASONS = {
  policy_route: '按 Kit 路由规则',
  model_sheet: '来自模型表',
  if_pi_ready_and_started: 'Pi 就绪且启动成功时',
  if_pi_not_ready_or_start_rejected: 'Pi 未就绪或启动被拒绝时',
  if_pi_not_ready: 'Pi 未就绪时',
  primary_pool_refused: '首选池已停用，采用备选',
  heavy_coordination: '复杂 L3 或深度规格协调时',
  lightweight_chores: '仅用于轻量杂务',
  watch_pr_cli_default: 'Kit 的 PR 监听默认值',
  coordinator_not_configured: '模型表没有主控条目',
  pool_disabled: '目标池已停用',
  invalid_pool_state: '无法确定池状态',
  pi_provider_required: '需要明确 Pi 提供商',
  invalid_model_sheet: '模型表无效或无法读取',
  unrecognized_route: 'Kit 未收录该目标',
  mixed_requires_split: '混合任务需要拆分',
  neon_disallowed_for_stateful: '有状态前端需要选择适用模型或记录覆盖理由',
  effort_requires_model: '指定 effort 需要同时指定模型',
  manual_only_ace: '该模型仅接受显式人工选择',
  author_family_required: '缺少作者模型家族',
  same_cli: '与作者使用相同 CLI',
  same_family: '与作者使用相同模型家族',
  unknown: 'Kit 未提供可识别的原因'
} as const

export const CLIS = ['codex', 'antigravity', 'pi'] as const
export const TIERS = ['L1', 'L2', 'L3'] as const
export const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'ultra', 'xhigh', 'max'] as const
export const FAMILIES = ['openai', 'google', 'anthropic', 'deepseek', 'xai', 'qwen', 'glm', 'pi'] as const
export const STATUSES = ['recommended', 'conditional', 'fallback', 'refused', 'indeterminate'] as const
export const SHEETS = ['project', 'project_pi_home', 'global'] as const
export const POOL_STATES = ['enabled', 'disabled', 'unknown'] as const
export const KINDS = ['backend', 'backend-hard', 'frontend-polish', 'visual-frontend', 'stateful-frontend',
  'mixed', 'architecture', 'rescue'] as const

export type RouteAuthor = { cli: typeof CLIS[number]; model: string | null; tier: Tier }

export type PoolState = typeof POOL_STATES[number]
export type Target = {
  cli: RouteAuthor['cli']; model: string; provider: string | null; family: typeof FAMILIES[number] | null
  effort: typeof EFFORTS[number] | null; embeddedEffort: typeof EFFORTS[number] | null
}
export type Candidate = { status: typeof STATUSES[number]; reason: keyof typeof ROUTE_REASONS; target: Target | null }
export type ReviewPlan = { author: RouteAuthor['cli']; family: Target['family']; tier: Tier; primary: Candidate; fallback: Candidate | null }
export type TaskRoute = { kind: typeof KINDS[number]; tier: Tier; development: Candidate; review: ReviewPlan | null; split: TaskRoute['kind'][] }
export type Scenario = {
  name: 'current' | 'pi_gemini_enabled'; pools: { id: string; state: PoolState }[]
  otherDisabled: number | null; tasks: TaskRoute[]; existingReview: ReviewPlan | null
}
export type Routes = {
  sheets: { source: typeof SHEETS[number]; status: 'read' | 'missing' | 'invalid' }[]
  coordinator: Candidate[]; watchPr: Candidate; scenarios: [Scenario, Scenario]
}
