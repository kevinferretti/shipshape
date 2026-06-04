#!/usr/bin/env bash
set -euo pipefail

pnpm_version="${PNPM_VERSION:-}"
if [ -z "$pnpm_version" ]; then
  pnpm_version="$(
    node -e "const pm = require('./package.json').packageManager || 'pnpm@10.27.0'; const match = pm.match(/^pnpm@(.+)$/); if (!match) { throw new Error('packageManager must be pnpm@<version>'); } process.stdout.write(match[1]);"
  )"
fi

corepack_timeout="${COREPACK_PREPARE_TIMEOUT:-120s}"
corepack_attempts="${COREPACK_PREPARE_ATTEMPTS:-2}"

if corepack enable; then
  attempt=1
  while [ "$attempt" -le "$corepack_attempts" ]; do
    echo "Preparing pnpm@$pnpm_version with Corepack (attempt $attempt/$corepack_attempts)..."
    if timeout "$corepack_timeout" corepack prepare "pnpm@$pnpm_version" --activate; then
      pnpm --version
      exit 0
    fi

    if [ "$attempt" -lt "$corepack_attempts" ]; then
      echo "Corepack prepare failed or timed out; retrying..."
      sleep 5
    fi

    attempt=$((attempt + 1))
  done
else
  echo "Corepack enable failed; falling back to npm-installed pnpm."
fi

echo "Corepack could not prepare pnpm@$pnpm_version; falling back to npm install."
npm install --global --no-audit --no-fund "pnpm@$pnpm_version"
pnpm --version
