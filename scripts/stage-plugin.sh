#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .orca
stage=$(mktemp -d "$PWD/.orca/swarm-dev.XXXXXX")
mkdir "$stage/src"
mkdir "$stage/src/views"
cp orca-plugin.json "$stage/"
cp src/{bees,canvas,evidence,frame,graph-state,graph-svg,local,orchestration,panel,protocol,redaction,safe-text,swarm,swarm-canvas,swarm-ui,unlock,unlock-ui,worker}.ts src/{panel,swarm-canvas}.html src/panel.css "$stage/src/"
cp src/views/*.ts "$stage/src/views/"
printf '%s\n' "$stage"
