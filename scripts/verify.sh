#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
stage=$(bash scripts/stage-plugin.sh)
trap 'rm -rf -- "$stage"' EXIT
orca plugin validate "$stage" --json
orca plugin inspect "$stage" --json
(cd "$stage" && node --input-type=module -e '
  import { readFileSync } from "node:fs"
  const { main } = JSON.parse(readFileSync("orca-plugin.json", "utf8"))
  await import("./" + main)
')
orca plugin test . --json
orca plugin check "$stage" --json
orca plugin types "$stage" --json
printf '%s\n' '{"extends":"./.orca/types/tsconfig.json","include":["src/panel.ts","src/swarm-canvas.ts","src/views/**/*.ts"]}' > "$stage/tsconfig.views.json"

if [[ -n ${TSC_BIN:-} ]]; then
  tsc_bin=$(command -v "$TSC_BIN" || true)
  if [[ ! -f "$tsc_bin" || ! -x "$tsc_bin" ]]; then
    echo 'TSC_BIN must point to an executable TypeScript tsc.' >&2
    exit 1
  fi
else
  tsc_bin=$(command -v tsc || true)
  if [[ ! -f "$tsc_bin" || ! -x "$tsc_bin" ]]; then
    for candidate in "$HOME"/.npm/_npx/*/node_modules/typescript/bin/tsc; do
      if [[ -f "$candidate" && -x "$candidate" ]]; then
        tsc_bin=$candidate
        break
      fi
    done
  fi
fi
if [[ ! -f "$tsc_bin" || ! -x "$tsc_bin" ]]; then
  echo 'TypeScript tsc is unavailable offline. Set TSC_BIN to an installed tsc.' >&2
  exit 1
fi
"$tsc_bin" --noEmit --pretty false -p "$stage/tsconfig.views.json"
orca-kit verify-map --repo . --json
