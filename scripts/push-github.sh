#!/usr/bin/env bash
# Push main and the feature branch to GitHub. Requires an empty remote repo and gh/git auth.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
REMOTE="${REMOTE:-origin}"
URL="${1:-https://github.com/oripilpel/notion-event-bridge.git}"
if git remote get-url "$REMOTE" >/dev/null 2>&1; then
  git remote set-url "$REMOTE" "$URL"
else
  git remote add "$REMOTE" "$URL"
fi
git push -u "$REMOTE" main
git push -u "$REMOTE" cursor/notion-event-bridge-db2e