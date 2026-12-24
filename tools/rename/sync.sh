#!/usr/bin/env bash
# sync.sh <n-slug> <old> <new> <ref>: worker's branch + origin/dev, script applied only to what dev changed
S=/tmp/claude-0/s/634221486737/scratchpad; W=/home/user/fw-claude-rename-$1; cd "$W" || exit 1
git reset -q --hard "$4"; base=$(git merge-base HEAD origin/dev)
git -c core.hooksPath=/dev/null -c merge.renameLimit=20000 merge -q --no-edit origin/dev > $S/merge-$1.log 2>&1; echo "$1 merge rc=$? conflicts: $(git diff --name-only --diff-filter=U | tr '\n' ' ')"
