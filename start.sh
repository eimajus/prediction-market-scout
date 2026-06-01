#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-8787}"
PID_FILE="./prediction-market-scout.pid"
LOG_FILE="./prediction-market-scout.log"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "Prediction Market Scout is already running at http://localhost:${PORT}"
  exit 0
fi

nohup node server.mjs > "$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"
echo "Started Prediction Market Scout at http://localhost:${PORT}"
echo "Stop it with: ./stop.sh"
