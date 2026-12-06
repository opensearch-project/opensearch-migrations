#!/usr/bin/env bash
set -euo pipefail

if [[ ! -x node_modules/.bin/vite ]]; then
  npm ci
fi
exec node_modules/.bin/vite --mode sample
