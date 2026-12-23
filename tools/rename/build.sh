#!/usr/bin/env bash
# build.sh <worktree> <base ref> <old word> <new word> [fixup patch]: regenerate a rename branch from its base (local, unpushed)
set -euo pipefail
T="$(cd "$(dirname "$0")" && pwd)"; cd "$1"; base="$2"; old="$3"; new="$4"; fix="${5:-}"
C="git -c core.hooksPath=/dev/null commit -qm"
git reset -q --hard "$base"
node "$T/rename.cjs" "$1" "$old" tokens --write | grep -E "changed|moves"; git add -A
bash "$T/short.sh" "$1" HEAD "$new"
fmt() { git diff -z --name-only --diff-filter=d HEAD | grep -zE '\.(tsx?|mts|mjs|js|json|yml)$' | xargs -0 -n 200 -P 3 npx prettier --write --log-level warn; git add -A; }
fmt; $C "wip tokens"
node "$T/rename.cjs" "$1" "$old" urls --write | grep -E "changed|moves"; git add -A; fmt; $C "wip urls"
if [[ -f "$T/fix-$old.sh" ]]; then bash "$T/fix-$old.sh"; git add -A; fmt; $C "wip fixups" || true; fi
git log --oneline "$base"..HEAD | cat
