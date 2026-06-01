#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PID_FILE="./prediction-market-scout.pid"

if [ ! -f "$PID_FILE" ]; then
  echo "Prediction Market Scout is not running (no pid file)."
  exit 0
fi
PID="$(cat "$PID_FILE")"
if kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  rm -f "$PID_FILE"
  echo "Stopped Prediction Market Scout."
else
  rm -f "$PID_FILE"
  echo "Prediction Market Scout was not running. Cleaned stale pid file."
fi
