#!/usr/bin/env bash
# Generic fresh-worktree bootstrap template for Orca-managed task worktrees.
set -euo pipefail

for dir in /opt/homebrew/bin /usr/local/bin "$HOME/.bun/bin" "$HOME/.local/bin"; do
  if [ -d "$dir" ]; then
    case ":$PATH:" in
      *":$dir:"*) ;;
      *) PATH="$dir:$PATH" ;;
    esac
  fi
done
export PATH

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Replace with project dependency sync & verification doctor commands.
# If CI pins a specific Python version (e.g. 3.12), pin it here too (`uv sync --frozen --python 3.12`) so local pytest matches CI:
# [ -f uv.lock ] && uv sync --frozen
[ -f frontend/package.json ] && (cd frontend && bun install --frozen-lockfile)

COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
if [ -x "$COMMON_GIT_DIR/hooks/pre-commit" ] || git config --get-regexp '^hook\..*\.event$' '^pre-commit$' >/dev/null 2>&1; then
  echo "HOOK_STATUS pre-commit=installed path=$COMMON_GIT_DIR/hooks/pre-commit"
else
  echo "HOOK_STATUS pre-commit=missing (install prek/pre-commit in primary checkout when authorized)"
fi
echo "BOOTSTRAP_READY repo=$REPO_ROOT"
