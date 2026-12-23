# Project selection and navigation

## Sub-features

Follow focus, pin a project, refresh manually, use the status bar and navigate to an observed terminal.

## How to get to it (user POV)

Choose Pstack Swarm in Orca's right activity bar. The selector defaults to following the focused local Git project.

## Driving it with Orca

Open two local Git projects. Pin the first and focus the other. Check the pinned project remains selected, then restore follow mode and check the project switches. Open a live terminal from its member row and check that Orca focuses the correct pane. Click the status item and observe the right sidebar open or close. Worker-level fixtures are in `src/worker.test.ts`. Controls render from `src/panel.html` and `src/panel.ts`.

Run `node scripts/verify-drive.mjs` for synthetic empty and non-pstack project states and panel-to-canvas navigation.

Open `路由预览` from any tab and choose a task type and tier. The preview shows the current project configuration beside the Pi Gemini recovery assumption. The worker accepts the snapshot revision and an optional opaque task ID, then resolves the project and author locally in `src/worker.ts`. The Kit process and versioned response parser are in `src/kit.ts` and `src/route-query.ts`.

On macOS with the trusted Kit installed, run `node scripts/verify-routes.mjs`. It uses a temporary home, the installed Kit code and synthetic project overrides and pool states. It exercises the same sandboxed reader used by the Panel and reports cold query timings.

## Gotchas

The status item controls the right sidebar. Orca retains its previously selected tab when reopening. Session-only records offer the workspace when its identity is known. A host refusal is visible in the panel.
