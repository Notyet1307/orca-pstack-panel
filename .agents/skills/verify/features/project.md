# Project selection and navigation

## Sub-features

Follow focus, pin a project, refresh manually, use the status bar and navigate to an observed terminal.

## How to get to it (user POV)

Choose Pstack Swarm in Orca's right activity bar. The selector defaults to following the focused local Git project.

## Driving it with Orca

Open two local Git projects. Pin the first and focus the other. Check the pinned project remains selected, then restore follow mode and check the project switches. Open a live terminal from its member row and check that Orca focuses the correct pane. Click the status item and observe the right sidebar open or close. Worker-level fixtures are in `src/worker.test.ts`. Controls render from `src/panel.html` and `src/panel.ts`.

Run `node scripts/verify-drive.mjs` for synthetic empty and non-pstack project states and panel-to-canvas navigation.

## Gotchas

The status item controls the right sidebar. Orca retains its previously selected tab when reopening. Session-only records offer the workspace when its identity is known. A host refusal is visible in the panel.
