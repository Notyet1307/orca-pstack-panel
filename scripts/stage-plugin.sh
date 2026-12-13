#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .orca
stage=$(mktemp -d "$PWD/.orca/swarm-dev.XXXXXX")
mkdir "$stage/src"
cp orca-plugin.json "$stage/"
cp src/{evidence,local,orchestration,panel,protocol,unlock,worker}.ts src/panel.{html,css} "$stage/src/"
printf '%s\n' "$stage"
