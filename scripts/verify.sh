#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
stage=$(bash scripts/stage-plugin.sh)
trap 'rm -rf -- "$stage"' EXIT
orca plugin validate "$stage" --json
orca plugin inspect "$stage" --json
orca plugin test . --json
orca plugin check "$stage" --json
orca-kit verify-map --repo . --json
