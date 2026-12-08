#!/usr/bin/env bash
# Local start. Fake credentials for local use only; override by exporting APP_USERNAME / APP_PASSWORD first.
set -euo pipefail
cd "$(dirname "$0")"
export APP_USERNAME="${APP_USERNAME:-baker}"
export APP_PASSWORD="${APP_PASSWORD:-local-test-password}"
export PORT="${PORT:-3000}"
exec python3 app.py
