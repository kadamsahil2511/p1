#!/bin/sh
set -eu
umask 077
cd /app
export PYTHONPATH="/app/apps/api${PYTHONPATH:+:$PYTHONPATH}"
/opt/venv/bin/python -m uvicorn api:app --host 127.0.0.1 --port 8765 &
api_pid=$!
cleanup() { kill "$api_pid" 2>/dev/null || true; }
trap cleanup EXIT INT TERM
cd /app/apps/bot
node --import tsx src/server.ts
