#!/usr/bin/env bash
# Removes every @map and @@map from prisma/schema.prisma and rewrites the SQL
# that names an old database identifier. Idempotent; run from any directory.
# Usage: scripts/dev/baseline-map-removal/apply.sh [--check | --inventory]
set -euo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
exec node_modules/.bin/tsx scripts/dev/baseline-map-removal/apply.ts "$@"
