#!/usr/bin/env bash
# The three docs ratchets, run by both CI jobs that can see a docs change.
# Usage: docs-ratchets.sh <base-ref | all>   ("all" parses every diagram)
set -uo pipefail

base="$1"
status=0

node_modules/.bin/tsx scripts/ci/check-docs-drift.ts --base "$base" || status=1

# The diagram parser is installed only when a page in scope holds a diagram, from its own lockfile.
count="$(node_modules/.bin/tsx scripts/ci/check-docs-diagrams.ts "$base" --count)" || exit 1
if [[ "$count" != 0 ]]; then
  dir="${RUNNER_TEMP:?}/diagram-parser"
  cp -R scripts/ci/diagram-parser "$dir" || exit 1
  npm ci --prefix "$dir" --no-audit --no-fund --ignore-scripts || exit 1
  node_modules/.bin/tsx scripts/ci/check-docs-diagrams.ts "$base" "$dir" || status=1
fi

exit "$status"
