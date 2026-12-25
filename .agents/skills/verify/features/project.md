# Project selection and navigation

## Sub-features

Follow focus, pin a project, refresh manually, compact topbar `#source-pill` with `#lg-popover` source-coverage summary, unavailable-only `#source-notice` with motion/write freeze, status bar, on-demand `模型路由` panel, and observed terminal navigation from `项目总览` and its bottom `#overview-worktrees-fold`.

## How to get to it (user POV)

Choose Pstack Swarm in Orca's right activity bar. The selector defaults to following the focused local Git project. Hover, focus, or click `#source-pill` next to `#live-pill` to inspect `main` attachment, run/task coverage, and partial-source warnings without persistent metadata banners. Expand `#overview-worktrees-fold` at the bottom of `项目总览` to inspect `main`, idle worktrees, and live terminals.

## Driving it with Orca

Open two local Git projects. Pin the first and focus the other. Check the pinned project remains selected, then restore follow mode and check the project switches. Open a live terminal from its member row or stalled root-cause bar and check that Orca focuses the correct pane. Click the status item and observe the right sidebar open or close. Worker-level fixtures are in `src/worker.test.ts`. Controls render from `src/panel.html`, `src/swarm-canvas.html`, `src/panel.ts`, and `src/views/app.ts`.

Run `node scripts/verify-drive.mjs` for synthetic empty, non-pstack, and partial-coverage states (`#source-pill` popover lines and `#source-notice.hidden === true` outside `unavailable`), panel-to-canvas navigation (including legacy `members` intent expanding `#overview-worktrees-fold`), and alert source labels in the sidebar and full-width display. The `responsive-return` journey resizes from 1440 px to 340 px during route inspection, verifies the restored evidence drawer, then checks that the source pill opens after dismissal and that widening keeps the inspector closed. In Doctor, the Worker fixture observes status bar content and notification calls across run filters, interrupted reads, and confirmed resolution.

Open `模型路由` from the shared topbar `#routes` pill on either tab (`项目总览` / `交接与审计`) or from a task's ownership capsule / assignment link (narrow `< 960 px` opens a slide-over modal drawer; wide `≥ 960 px` opens the on-demand third column), then choose a task type and tier. Controls mount once so same-scope background refreshes keep `<select>` focus and ignore stale replies; switching projects or runs closes the view immediately. The preview compares the active project configuration against the `假设恢复 Pi Gemini` (`仅预览`) assumption without mutating toggles or past facts. The worker accepts the snapshot revision and an optional opaque task ID, then resolves the project and author locally in `src/worker.ts`. The Kit process and versioned response parser are in `src/kit.ts` and `src/route-query.ts`, and the panel UI is in `src/views/routes.ts`.

On macOS with the trusted Kit installed, run `node scripts/verify-routes.mjs`. It uses a temporary home, the installed Kit code and synthetic project overrides and pool states. It exercises the same sandboxed reader used by the Panel and reports cold query timings.

## Gotchas

The status item controls the right sidebar. Orca retains its previously selected tab when reopening. Session-only records offer the workspace when its identity is known. A host refusal is visible in the panel.
