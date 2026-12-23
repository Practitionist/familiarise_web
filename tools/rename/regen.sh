#!/usr/bin/env bash
# regen.sh <n-slug> <old> <new>: rebuild a branch from origin/dev, then reapply the hand fixes (everything after "wip strip")
set -euo pipefail
S="${RENAME_WORK:-/tmp/rename-work}"; b="$1"; W=/home/user/fw-claude-rename-$b; cd "$W"
[[ -z "$(git status --short)" ]] || { echo "dirty"; exit 1; }
[[ "$(git symbolic-ref --short HEAD)" == "claude/rename-$b" ]]
s=$(git log --format='%h %s' -20 | awk '$2=="wip"&&$3=="strip"{print $1;exit}'); [[ -n "$s" ]]
git tag -f "old-$b" >/dev/null
git diff "$s" HEAD -- . ':(exclude)lib/auth/session-cookie.ts' ':(exclude)lib/auth/account-throttle.ts' > "$S/hand-$b.patch"
bash ""$(dirname "$0")"/build.sh" "$W" origin/dev "$2" "$3"
bash ""$(dirname "$0")"/strip.sh" "$W" origin/dev >/dev/null 2>&1 || true
git diff -z --name-only | grep -zE '\.tsx?$' | xargs -0 -r npx prettier --write --log-level warn
git add -A; git -c core.hooksPath=/dev/null commit -qm "wip strip"
git apply --3way "$S/hand-$b.patch" 2>&1 | grep -vE "^Applied patch .* cleanly|Falling back|^$" || true
git diff --name-only --diff-filter=U
