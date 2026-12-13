#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .orca
stage=$(mktemp -d "$PWD/.orca/swarm-dev.XXXXXX")
mkdir "$stage/src"
cp orca-plugin.json "$stage/"
cp src/{canvas,evidence,frame,local,orchestration,panel,protocol,redaction,swarm,swarm-canvas,unlock,unlock-ui,worker}.ts src/{panel,swarm-canvas}.html src/panel.css "$stage/src/"
printf '%s\n' "$stage"
