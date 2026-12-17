# Swarm Runs and full-width canvas

## Sub-features

Project-scoped run selection, unified three-tab workbench shared between the right sidebar (`240–480 px` narrow drawer + auto-expanding two-column when dragged `≥ 960 px` + compact `#open-canvas` button) and full-width `1440 px` canvas (`交付进展` default Loomr-style 3-tier progress ledger in `src/views/progress.ts` with monospaced proof bar, strict green `已验审:<head>` badge, dashed `已交卷` self-report semantics, and inline vertical causal event chain with adjacent commit folding and `BLOCKING` excerpts; `交接记录` incremental scroll-preserving causal handoff tree with per-thread causal pruning, ancestor closure, 6-thread priority cap, folded prior attempts, and thread-aware action pills in `src/views/board.ts`; `成员与工作树` Loomr-style `main 主控 → 子工作树 → 成员` hierarchy tree in `src/views/members.ts` with read-only `main` root, live coordinator merging or `主控会话未附着`, collapsible events, retired members, and external alerts), `@container canvas-shell` responsive inspector (`360px` / `320px` / `840px` & narrow sidebar situation strip + slide-over drawer), worktree attempt-chain grouping (`buildDispatchGroups`) with dual Execution/Authoritative state (`前序失败` / `◎ 已交卷` / `✓ 已验审` / `✓ 已收尾` + concluded `已结束` runs), safe inline-code pills (`src/safe-text.ts`), neutral squared role+engine chips (`role-main` bold) and GPU-composited T3 live breathing pulse (`src/panel.css` + `src/views/format.ts`), `reduceUiState` tab & unlock-dialog lock invariants (`src/graph-state.ts`), 5-level font-size tokens, and strict 4-color + dashed self-report semantics (`T0–T6`).

## How to get to it (user POV)

In the sidebar or full-width canvas, choose a project (`跟随` or pinned) and `全部运行` or a specific Run. Click `展开全宽` in the sidebar or run `打开全宽 Swarm 面板` from the command palette to open the workspace pointer in Orca's main editor area. Switch across `交付进展`, `交接记录`, and `成员与工作树` via click or keyboard arrows (`ArrowLeft`/`ArrowRight`/`Home`/`End`).

## Driving it with Orca

Run `bash scripts/verify.sh`. Unit tests in `src/ui.test.ts` run an exhaustive BFS state-machine check on `reduceUiState`, verify zero `innerHTML`/`eval` sinks or external asset URLs across all runtime modules, validate hostile payload neutralization in `src/safe-text.ts`, verify `main` read-only / live coordinator merging without false `未知` labels, and prove Progress Ledger 3-tier grouping, strict proof bar semantics, and causal event chain commit folding. Worker and boundary tests remain in `src/worker.test.ts`, `src/orchestration.test.ts`, `src/canvas.test.ts`, and `src/unlock.test.ts`.

For real rendered verification, serve `.agents/skills/verify/fixtures/panel-server.mjs` with Bun and run `.agents/skills/verify/fixtures/drive-swarm-ui.mjs`, `.agents/skills/verify/fixtures/drive-evidence.mjs`, and `.agents/skills/verify/fixtures/drive-unlock.mjs` in `ego-browser nodejs`. Verify zero horizontal overflow (`scrollWidth <= clientWidth`), zero XSS execution, 4-tier container breakpoints (`1440px`, `1024px`, `840px` strip+drawer+Esc focus restore, `700px`), narrow sidebar widths (`240px–480px`), incremental scroll preservation on new snapshots, light/dark contrast across 1440 px canvas and 280 px sidebar, and clean confirmation-only unlock cancellation and submission.

## Gotchas

The pointer requires an ignored `.orca/pstack-swarm.json` path in the chosen checkout. A conflicting local object is refused. The project-wide board reads inboxes for the four newest visible Runs; selecting a Run reads that Run's inbox. Live `main` coordinator sessions from `agents.list` remain visible across selected runs without leaking `main` alerts, timeline, or decisions across runs.
