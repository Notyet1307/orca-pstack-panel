# Swarm Runs and full-width canvas

## Sub-features

Project-scoped run selection, retired worktrees, task and member attribution, scrubbed mail and review events, and the main editor canvas.

## How to get to it (user POV)

In the sidebar choose 全部运行 or a specific run, then click 打开全宽面板. The command palette also offers 打开全宽 Swarm 面板. Orca opens the pointer in the local workspace as Pstack Swarm.

## Driving it with Orca

Run `bash scripts/verify.sh`. The stand-in host exercises the button and command request paths in `src/worker.test.ts`. Check pagination, deleted worktrees, mixed-project mail and exact review metric paths in `src/orchestration.test.ts`. Check the writer against symlink and hard-link targets, tracked files and concurrent opens in `src/canvas.test.ts`. Verify the canvas actor can prepare and consume its own test challenge in `src/unlock.test.ts`.

In an approved local install, choose a run in either view and check the other selector updates. Choose a retired run to see its tasks, RETIRED members, board and relationships. Check an active roster entry can navigate to the observed terminal or workspace. Serve the synthetic fixture with `bun .agents/skills/verify/fixtures/panel-server.mjs`. The root is the sidebar and `/canvas` is the full-width page. Use the fixture to exercise cancellation, the confirmation checkbox and reason, current and retired Runs, and safe rendering of message bodies.

## Gotchas

The pointer requires an ignored `.orca/pstack-swarm.json` path in the chosen checkout. A conflicting local object is refused. The project-wide board reads inboxes for the four newest visible Runs. Selecting a Run reads that Run's inbox. Orca's isolated custom editor runs on desktop.
