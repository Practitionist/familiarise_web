#!/usr/bin/env bash
# Prints the newest commit behind HEAD whose dev push run of ci.yaml succeeded, or nothing.
# Nothing means what was last tested is unknown, so the caller checks everything.
# Needs GH_TOKEN (actions: read), GITHUB_REPOSITORY and the full history.
set -euo pipefail

runs="repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yaml/runs?branch=dev&event=push&status=success&per_page=50"
shas="$(gh api "$runs" --jq '.workflow_runs[] | select(.conclusion == "success") | .head_sha')" || exit 0
head="$(git rev-parse HEAD)"
for sha in $shas; do
  # HEAD itself is skipped, so re-running a green run still compares with the one before it.
  if [[ $sha != "$head" ]] && git merge-base --is-ancestor "$sha" "$head" 2>/dev/null; then
    echo "$sha"
    exit 0
  fi
done
