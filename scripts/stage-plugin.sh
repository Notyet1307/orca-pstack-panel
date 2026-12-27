#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .orca
stage=$(mktemp -d "$PWD/.orca/swarm-dev.XXXXXX")
mkdir "$stage/src"
mkdir "$stage/src/views"
cp orca-plugin.json "$stage/"
cp src/{canvas,deliveries,delivery-pr,delivery-versions,evidence,frame,graph-state,kit,local,model-evidence,orchestration,panel,protocol,redaction,route-query,routes,safe-text,swarm,swarm-canvas,swarm-ui,task-attempts,unlock,unlock-ui,worker}.ts src/{panel,swarm-canvas}.html src/panel.css "$stage/src/"
cp src/views/*.ts "$stage/src/views/"
printf '%s\n' "$stage"
