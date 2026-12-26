# Progress and evidence

## Sub-features

`项目总览` focus delivery card with 5 px 6-segment sliding glow stage ruler (`.lg-stage-ruler`), curved-elbow execution tree (`.delivery-tree`), single-row `.ownership-capsule-bar`, top-level `.focus-root-cause` (`circuit`, `human-decision`, `rework`, `stall`, `verify-issue`, `normal`), Slice 2 execution status strip (`.focus-execution-strip`, `.other-active-strip`, `.focus-prior-attempts`, `.focus-worktree-visibility`), 4 px queue microbars (`.queue-stage-microbar`), bottom collapsible `#overview-worktrees-fold` (`src/views/members.ts`), and 2+1 on-demand `#inspector` with decoupled topbar/persistent worktree `<select class="inspector-slice-select">` (`open-evidence` for verification checks, review rounds, report links, and TSV decision rows; `open-source` for structured message headers, rework HEAD comparisons, and lazy-fetched full body).

## How to get to it (user POV)

Open `Pstack Swarm` from the right activity bar or open the full-width canvas. Inspect the active delivery's 6-stage ruler, root cause, and curved-elbow execution tree directly on `项目总览`; hover/focus/click a stage segment for its digest popover or click a stage on wide viewports to inspect it in place; click `核对证据` or `查看原文` to open the on-demand third column (wide) or modal drawer (narrow) without stale cross-branch carryover.

## Driving it with Orca

Run `bash scripts/verify.sh` to exercise worker evidence parsing (`src/evidence.test.ts`, `src/worker.test.ts`), LG-FUSION pure view-model derivations (`src/lg-fusion-model.test.ts`), and UI state/safety tests (`src/ui.test.ts`). Run `node scripts/verify-drive.mjs` for rendered evidence scenarios, including explicit local base checks (`drive-evidence.mjs`), same-tree receipt reuse and original report opening, failed and running named checks, independent execution gaps, quota, sidebar-to-canvas navigation, and `open-source` full handoff rendering with cached text when a new revision invalidates its pending response. The `return-list` journey restores the dispatch list through routes and verifies focus in the narrow list. The wide board dispatch list is inline at rest. The `board-back-open` and `default-bar-stale` journeys check source popover access, close-control visibility and resizing after a list or tab transition. The `board-default-select-snapshot` journey verifies that the narrow board list keeps its worktree and keyboard focus across a same-run snapshot, and returns focus to the opener on Escape. The `return-switch` journey verifies that Escape returns focus to the active focus card’s evidence control after switching worktrees in the drawer.

## Gotchas

HTML panels have no scenario engine or CLI actions in Orca 1.4.308. Use desktop captures or the synthetic browser fixtures for visual evidence. On wide `项目总览`, `#inspector` starts closed by default and automatically closes old `evidence` / `source` panels when switching branches, tasks, tabs, runs, or projects.
