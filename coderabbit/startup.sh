#!/usr/bin/env bash
# Paste this into the CodeRabbit environment's "Startup script" field.
# Assumes the working directory is the repo root (unconfirmed in the CodeRabbit docs).
# APP_USERNAME and APP_PASSWORD must be set as environment variables in the CodeRabbit environment, not here.
rm -f data/recipes.db
PORT=3000 python3 app.py > /tmp/app.log 2>&1 &
until curl -sf http://127.0.0.1:3000 > /dev/null; do sleep 1; done
