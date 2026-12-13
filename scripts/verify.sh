#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
