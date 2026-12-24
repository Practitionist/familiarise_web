#!/usr/bin/env bash
# The three docs ratchets, run by both CI jobs that can see a docs change.
# Usage: docs-ratchets.sh <base-ref>
set -uo pipefail

base="$1"
status=0

node_modules/.bin/tsx scripts/ci/check-docs-drift.ts || status=1

# The diagram parser is installed only when a changed page holds a diagram.
count="$(node_modules/.bin/tsx scripts/ci/check-docs-diagrams.ts "$base" --count)" || exit 1
if [[ "$count" != 0 ]]; then
  dir="${RUNNER_TEMP:?}/mermaid"
  npm install --prefix "$dir" --no-save --no-audit --no-fund --ignore-scripts mermaid@11.17.2 || exit 1
  node_modules/.bin/tsx scripts/ci/check-docs-diagrams.ts "$base" "$dir" || status=1
fi

exit "$status"
