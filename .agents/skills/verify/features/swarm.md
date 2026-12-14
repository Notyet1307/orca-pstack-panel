# Swarm Runs and full-width canvas

## Sub-features

Project-scoped run selection, two-segment 280 px sidebar (`现况` with single priority situation card + inline evidence subview, `交接` with key/all handoffs), full-width 1440 px three-tab workbench (`交接记录` default with incremental scroll-preserving feed and key/all toggle, `成员与工作树` grouped by worktree with collapsible retired/external sections, `关系图` filtering machine review/unlock events with 1-row toolbar and `⋯ 选项` popover), 4-tier `@container` responsive fixed-width inspector (`360px` / `320px` / `840px` situation strip + slide-over drawer / `<720px` single-column), inline pixel-art bee avatars (`src/bees.ts`), safe inline-code pills (`src/safe-text.ts`), interactive Graph timeline playback (`src/graph-state.ts`, `src/graph-svg.ts`) with `按派工` / `按消息` modes and pure-local SVG export, 5-level font-size tokens, and strict semantic color rules.

## How to get to it (user POV)

In the sidebar or full-width canvas, choose a project (`跟随` or pinned) and `全部运行` or a specific Run. Click `打开全宽画布` in the sidebar or run `打开全宽 Swarm 面板` from the command palette to open the workspace pointer in Orca's main editor area. Switch across `交接记录`, `成员与工作树`, and `关系图` via click or keyboard arrows (`ArrowLeft`/`ArrowRight`/`Home`/`End`).

## Driving it with Orca

Run `bash scripts/verify.sh`. Unit tests in `src/ui.test.ts` run an exhaustive BFS state-machine check on `reduceUiState`, verify zero `innerHTML`/`eval` sinks or external asset URLs across all runtime modules, validate hostile payload neutralization in `src/safe-text.ts`, and verify non-overlapping Graph layouts in both `Mentions` and `Hive` modes. Worker and boundary tests remain in `src/worker.test.ts`, `src/orchestration.test.ts`, `src/canvas.test.ts`, and `src/unlock.test.ts`.

For real rendered verification, serve `.agents/skills/verify/fixtures/panel-server.mjs` with Bun and run `.agents/skills/verify/fixtures/drive-swarm-ui.mjs` followed by `.agents/skills/verify/fixtures/drive-unlock.mjs` in `ego-browser nodejs`. Verify zero horizontal overflow (`scrollWidth <= clientWidth`), zero XSS execution, 4-tier container breakpoints (`1440px`, `1024px`, `840px` strip+drawer+Esc focus restore, `700px`), incremental scroll preservation on new snapshots, light/dark contrast across 1440 px canvas and 280 px sidebar, and clean confirmation-only unlock cancellation and submission.

## Gotchas

The pointer requires an ignored `.orca/pstack-swarm.json` path in the chosen checkout. A conflicting local object is refused. The project-wide board reads inboxes for the four newest visible Runs; selecting a Run reads that Run's inbox. `Export SVG` serializes only the local SVG DOM via `Blob` + object URL with zero network traffic.
