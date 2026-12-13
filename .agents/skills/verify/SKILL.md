---
name: verify-pstack-panel
description: Verify the Pstack Swarm sidebar, full-width canvas, status bar and confirmation-only circuit unlock in Orca using local fixtures and scoped desktop captures.
---

# Verify Pstack Swarm

## Launch

Use Orca 1.4.291 or newer on macOS with plugins enabled. Run `bash scripts/stage-plugin.sh` and keep its output as the dev folder. Run `orca plugin dev load "$stage" --json`. If approval is required, show the returned grants to the operator and wait for authorization for this plugin and those grants. Use the returned approval command only after authorization. The staging script copies the runtime files so local audits and tests stay outside the plugin frame's asset root.

## Doctor

Run `bash scripts/verify.sh`. Validate and inspect must succeed for `local.pstack-panel`. The Worker and evidence tests run in Orca's stand-in host using temporary fixtures, with project isolation, pagination, scrubbed messages and filesystem proof for the editor pointer. The script also runs the feature-map validator. Orca 1.4.308 check reports an empty `panels` array for HTML contributions. Check the actual HTML via desktop captures.

## Drive

Follow [the feature map](features/README.md). Take 280 px captures using `orca plugin shot local.pstack-panel --panel pstack-panel --width 280 --theme dark --out .audit/panel-dark.png --json` and repeat with `light`. Capture `orca plugin shot local.pstack-panel --status-bar --theme dark --out .audit/status-dark.png --json`. Keep Orca minimized for a theme override. Check `themeApplied`, `errors` and the PNG. Verify with a workspace active.

## Evidence

Keep JSON and PNG output in `.audit/`. Check the fixture tests for old HEAD, unrelated workspace rows, malformed frame requests, three consecutive failed reviews and one-call unlock boundaries. Use the synthetic browser fixture for confirmation and cancellation. Desktop checks use project and Run selection, reload, stable views and navigation. Open the full-width editor from the sidebar and the palette, then check Run selection sync in both directions.

## Cleanup

Run `orca plugin dev unload "$stage" --json` and remove the staging directory created by this run. Keep `.audit/` captures.
