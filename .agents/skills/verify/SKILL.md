---
name: verify-pstack-panel
description: Verify the Pstack Swarm sidebar, full-width canvas, status bar and confirmation-only circuit unlock in Orca using local fixtures and scoped desktop captures.
---

# Verify Pstack Swarm

## Launch

Use Orca 1.4.291 or newer on macOS with plugins enabled. Run `bash scripts/stage-plugin.sh` and keep its output as the dev folder. Run `orca plugin dev load "$stage" --json`. If approval is required, show the returned grants to the operator and wait for authorization for this plugin and those grants. Use the returned approval command only after authorization. The staging script copies the runtime files so local audits and tests stay outside the plugin frame's asset root.

## Doctor

Run `bash scripts/verify.sh`. Validate and inspect must succeed for `local.pstack-panel`. The Worker, evidence, and UI tests run in Orca's stand-in host using temporary fixtures, covering project isolation, pagination, scrubbed messages, live `main` coordinator merging across selected runs, exhaustive Tab/Unlock state-machine BFS invariants, zero `innerHTML` blast-radius proof, Progress Ledger 3-tier grouping and causal chain folding, and filesystem proof for the editor pointer. The script also runs the feature-map validator. Orca 1.4.308 check reports an empty `panels` array for HTML contributions. Check the actual HTML via desktop captures or the synthetic browser fixtures.

## Drive

From the repo root, run `node scripts/verify-drive.mjs` with Bun and ego-browser on PATH. The launcher starts a fresh Bun server on a random loopback port and creates a fresh Ego task space. Every fixture navigation checks the page's origin and run nonce before any UI assertions. The launcher runs Swarm UI, evidence, and unlock journeys in order and cleans up the server and space on exit.

On a clean commit, run `orca-kit verify --check-name doctor -- bash scripts/verify.sh` and `orca-kit verify --check-name drive -- node scripts/verify-drive.mjs` to record both surfaces. Reviewers can run the Drive command directly. Each invocation writes its PNG and JSON evidence to a new `.audit/drive-run-*` directory.

Follow [the feature map](features/README.md). For live desktop checks, capture 280 px panels with `orca plugin shot local.pstack-panel --panel pstack-panel --width 280 --theme dark --out .audit/panel-dark.png --json` (and `light`) plus `--status-bar`.

## Evidence

Keep JSON and PNG output in `.audit/`. Check fixture tests for old HEAD, unrelated workspace rows, malformed frame requests, three consecutive failed reviews, one-call unlock boundaries, safe DOM rendering of hostile `<img onerror>`/`<script>` payloads, zero horizontal overflow across `240–1440 px`, and read-only `main` coordinator presentation without false `未知` labels. Desktop checks verify project/Run selection sync, reload stability, and full-width editor opening from sidebar and palette.

## Cleanup

After a live desktop check, run `orca plugin dev unload "$stage" --json` and remove the staging directory created by this run. Keep `.audit/` captures.
