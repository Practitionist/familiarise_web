#!/usr/bin/env bash
# The whole pre-push check for the current worktree. Each heavy step queues in heavy.sh on its own.
# Usage: scripts/dev/pre-push-checks.sh <log-dir>
# Each step logs to <log-dir>/<step>.log; <log-dir>/summary.txt gets one
# "name rc=N Ns" line per step, then DONE. Exits 1 if any step failed.
set -u

if [[ "$#" -ne 1 ]]; then
  echo "usage: $0 <log-dir>" >&2
  exit 2
fi
LOG_ARG="$1"

HEAVY="$(cd "$(dirname "$0")" && pwd)/heavy.sh"
ROOT="$(git rev-parse --show-toplevel)" || exit 2
mkdir -p "$LOG_ARG" || exit 2
LOG="$(cd "$LOG_ARG" && pwd)" || exit 2
cd "$ROOT" || exit 2

# The installed binaries only: npx could fetch and run a package on demand.
BIN=node_modules/.bin
for tool in prisma tsc eslint prettier tsx jest vitest; do
  if [[ ! -x "$BIN/$tool" ]]; then
    echo "missing $BIN/$tool: install or link node_modules in $ROOT first" >&2
    exit 2
  fi
done

# Without this a Ctrl-C ends only the current step and the later ones still queue.
trap 'exit 130' INT TERM HUP

SUMMARY="$LOG/summary.txt"
: >"$SUMMARY"
FAILED=0

note() {
  echo "$*" | tee -a "$SUMMARY"
}

T0=$SECONDS
begin() {
  T0=$SECONDS
}
record() { # record <name> <rc>, after a step that logged to <log-dir>/<name>.log
  local name="$1"
  local rc="$2"
  [[ "$rc" -eq 0 ]] || FAILED=1
  note "$name rc=$rc $((SECONDS - T0))s"
}

# xargs runs its command once even on empty input with GNU and never with BSD;
# an empty list is skipped here so neither lints the whole repository.
run_on_files() { # run_on_files <nul-separated list> <command...>
  local list="$1"
  shift
  if [[ ! -s "$list" ]]; then
    echo "no files to check"
    return 0
  fi
  xargs -0 "$@" <"$list"
}

no_session_links() {
  local bodies hits
  bodies="$(git log --format=%B origin/dev..HEAD)" || return 1
  hits="$(printf '%s\n' "$bodies" | grep -cE 'Claude-Session|claude\.ai/')"
  echo "commit body lines with a session trailer or claude.ai link: $hits"
  git log --format='%h %s' origin/dev..HEAD
  [[ "$hits" -eq 0 ]]
}

note "worktree $ROOT"
note "head start $(git rev-parse --short HEAD)"
note "origin/dev $(git rev-parse --short origin/dev)"
[[ ! -L node_modules ]] ||
  note "warning: node_modules is a symlink; a generate in another worktree can rewrite the client under these checks"
git merge-base --is-ancestor origin/dev HEAD ||
  note "warning: origin/dev is not merged into HEAD"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] ||
  note "warning: uncommitted edits; the checks below include them"

# The branch diff plus staged and unstaged tracked edits, deduplicated, keeping
# only files that still exist. No list means no lint, so a failure stops the run.
changed_files() {
  local out="$1"
  local part="$LOG/changed.part"
  local f
  : >"$part"
  git diff -z --name-only --diff-filter=ACMR origin/dev...HEAD >>"$part" || return 1
  git diff -z --name-only --diff-filter=ACMR --cached >>"$part" || return 1
  git diff -z --name-only --diff-filter=ACMR >>"$part" || return 1
  : >"$out"
  while IFS= read -r -d '' f; do
    if [[ -e "$f" ]]; then printf '%s\0' "$f" >>"$out"; fi
  done < <(sort -zu "$part")
  rm -f "$part"
}

begin
changed_files "$LOG/changed.z" >"$LOG/changed-files.log" 2>&1
CHANGED_RC=$?
record changed-files "$CHANGED_RC"
if [[ "$CHANGED_RC" -ne 0 ]]; then
  note "stopped: no changed-file list (is origin/dev fetched, with a merge base?)"
  note "DONE"
  exit 1
fi
grep -zE '\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$' "$LOG/changed.z" >"$LOG/changed-src.z" || true
note "changed files $(tr -cd '\0' <"$LOG/changed.z" | wc -c | tr -d ' '), source files $(tr -cd '\0' <"$LOG/changed-src.z" | wc -c | tr -d ' ')"

heavy() { # heavy <label> <MB> <command...>
  local label="$1" mem="$2"
  shift 2
  "$HEAVY" --label "$label" --mem "$mem" -- "$@"
}

begin
heavy generate 1024 "$BIN/prisma" generate >"$LOG/generate.log" 2>&1
record generate $?

# The type check peaks near 7 GB; a bigger heap than 8 GB buys nothing.
begin
eval "$("$HEAVY" --machine)"
# shellcheck disable=SC2154 # total_mb comes from --machine
HEAP=$((total_mb - 1024 < 8192 ? total_mb - 1024 : 8192))
if ((HEAP < 7168)); then
  echo "this machine has $total_mb MB, too little for a 7168 MB type-check heap; leave tsc to CI" >"$LOG/tsc.log"
  note "  $(cat "$LOG/tsc.log")"
  record tsc 1
else
  heavy tsc 7168 env NODE_OPTIONS="--max-old-space-size=$HEAP" "$BIN/tsc" --noEmit --incremental false >"$LOG/tsc.log" 2>&1
  record tsc $?
fi

begin
run_on_files "$LOG/changed-src.z" "$HEAVY" --label eslint --mem 2048 -- "$BIN/eslint" --max-warnings=0 --no-warn-ignored -- >"$LOG/eslint.log" 2>&1
record eslint $?

begin
run_on_files "$LOG/changed.z" "$HEAVY" --label prettier --mem 512 -- "$BIN/prettier" --check --ignore-unknown -- >"$LOG/prettier.log" 2>&1
record prettier $?

begin
heavy archaeology 512 "$BIN/tsx" scripts/ci/check-comment-archaeology.ts origin/prod >"$LOG/archaeology.log" 2>&1
record archaeology $?

begin
no_session_links >"$LOG/session-links.log" 2>&1
record session-links $?

# One worker per two cores, fewer when free memory is short of 1.5 GB each, but two where there are cores.
begin
eval "$("$HEAVY" --machine)"
# shellcheck disable=SC2154 # available_mb and cores come from --machine
FIT=$((available_mb / 1500 > 2 ? available_mb / 1500 : 2))
# shellcheck disable=SC2154
WORKERS=$((cores / 2 < FIT ? cores / 2 : FIT))
((WORKERS > 0)) || WORKERS=1
# The idle limit recycles a worker found above it after a suite; it does not bound memory during a suite.
heavy jest $((WORKERS * 1500 + 500)) \
  "$BIN/jest" --coverage=false --maxWorkers="$WORKERS" --workerIdleMemoryLimit=1200MB >"$LOG/jest.log" 2>&1
record jest $?
grep -E '^(Test Suites|Tests):' "$LOG/jest.log" | sed 's/^/  /' | tee -a "$SUMMARY"

begin
heavy vitest $((WORKERS * 1500 + 500)) \
  env NO_COLOR=1 "$BIN/vitest" run --maxWorkers="$WORKERS" >"$LOG/vitest.log" 2>&1
record vitest $?
grep -E '^ *(Test Files|Tests) ' "$LOG/vitest.log" | sed 's/^ */  /' | tee -a "$SUMMARY"

note "head end $(git rev-parse --short HEAD)"
note "DONE"
echo
echo "summary: $SUMMARY"
cat "$SUMMARY"
exit "$FAILED"
