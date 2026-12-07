#!/usr/bin/env bash
# Restart the bridge when it crashes. A clean exit (SIGINT/SIGTERM handled by
# the process, status 0) stops the supervisor. Logs append to the state dir.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

STATE_DIR="${STATE_DIR:-$ROOT/state}"
mkdir -p "$STATE_DIR"
LOG_FILE="${LOG_FILE:-$STATE_DIR/bridge.log}"
NODE_BIN="${NODE_BIN:-node}"

if [[ ! -f "$ROOT/dist/cli.js" ]]; then
  echo "dist/cli.js is missing. Run npm run build first." >&2
  exit 1
fi

stop=0
child=0
trap 'stop=1; if [[ "$child" -ne 0 ]]; then kill -TERM "$child" 2>/dev/null || true; fi' INT TERM

while [[ "$stop" -eq 0 ]]; do
  echo "[$(date -Is)] supervisor: starting bridge" >> "$LOG_FILE"
  "$NODE_BIN" --disable-warning=ExperimentalWarning "$ROOT/dist/cli.js" start >> "$LOG_FILE" 2>&1 &
  child=$!
  wait "$child"
  status=$?
  child=0
  if [[ "$stop" -eq 1 ]]; then
    echo "[$(date -Is)] supervisor: stopped" >> "$LOG_FILE"
    exit 0
  fi
  if [[ "$status" -eq 0 ]]; then
    echo "[$(date -Is)] supervisor: bridge exited cleanly" >> "$LOG_FILE"
    exit 0
  fi
  echo "[$(date -Is)] supervisor: bridge exited status=${status}, restarting in 3s" >> "$LOG_FILE"
  sleep 3
done
