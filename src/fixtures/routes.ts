import type { RouteAuthor } from '../routes.ts'

export function routeResponse(author?: RouteAuthor) {
  const target = (cli: RouteAuthor['cli'], model_id: string, provider: string | null, effort: string | null) => ({
    cli, model_id, provider, family: provider === 'google-ai-ultra' || cli === 'antigravity' ? 'google' : 'openai',
    effort, embedded_effort: cli === 'antigravity' ? 'xhigh' : null
  })
  const codex = target('codex', 'gpt-6.2-sol', null, 'ultra')
  const antigravity = target('antigravity', 'gemini-4-neon-xhigh', null, null)
  const pi = target('pi', 'google-ai-ultra/gemini-4-carbon', 'google-ai-ultra', 'high')
  const astra = target('pi', 'baizhi-responses/gpt-6.3-astra', 'baizhi-responses', 'max')
  const candidate = (target: unknown, status = 'recommended', reason = 'policy_route') => ({ target, status, reason })
  return {
    schema_version: 1,
    runtime_availability: 'unchecked',
    model_sheets: [{ source: 'project', status: 'missing' }, { source: 'project_pi_home', status: 'missing' },
      { source: 'global', status: 'read' }],
    coordinator: { candidates: [candidate(antigravity)] },
    watch_pr: candidate(codex, 'recommended', 'watch_pr_cli_default'),
    scenarios: ['current', 'pi_gemini_enabled'].map((name, index) => {
      const review = (cli: RouteAuthor['cli'], tier: string) => ({
        author_cli: cli, author_family: cli === 'antigravity' ? 'google' : cli === 'pi' ? 'pi' : 'openai', tier,
        primary: cli === 'antigravity' ? candidate(astra, 'conditional', 'if_pi_ready_and_started') :
          index ? candidate(pi, 'conditional', 'if_pi_ready_and_started') : candidate(pi, 'refused', 'pool_disabled'),
        fallback: cli === 'antigravity' ? candidate(codex, 'conditional', 'if_pi_not_ready_or_start_rejected') :
          index ? candidate(antigravity, 'conditional', 'if_pi_not_ready_or_start_rejected') :
            candidate(antigravity, 'fallback', 'primary_pool_refused')
      })
      return {
        name, pools: { 'pi:google-ai-ultra': index ? 'enabled' : 'disabled', 'pi:baizhi-responses': 'enabled' },
        other_disabled_pool_count: 0,
        tasks: (author ? [author.tier] : ['L1', 'L2', 'L3']).flatMap((tier) =>
          ['backend', 'backend-hard', 'frontend-polish', 'visual-frontend', 'stateful-frontend', 'mixed', 'architecture', 'rescue']
            .map((kind) => kind === 'mixed'
              ? { kind, tier, development: candidate(null, 'refused', 'mixed_requires_split'), review: null,
                split: ['stateful-frontend', 'visual-frontend'] }
              : { kind, tier, development: candidate(codex), review: review('codex', tier) })),
        existing_author_reviews: author ? [review(author.cli, author.tier)] : []
      }
    })
  }
}
