#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PID_FILE="./prediction-market-scout.pid"
PORT="${PORT:-8787}"
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "Running at http://localhost:${PORT} (pid $(cat "$PID_FILE"))"
else
  echo "Not running. Start with: ./start.sh"
fi
