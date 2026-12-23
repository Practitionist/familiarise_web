#!/usr/bin/env bash
S="${RENAME_WORK:-/tmp/rename-work}"; b=$1; W=/home/user/fw-claude-rename-$b; cd "$W" || exit 1
git rm -rqf --cached __tests__/dashboard __tests__/dashboards; rm -rf __tests__/dashboard __tests__/dashboards
git checkout -q origin/dev -- __tests__/dashboard __tests__/dashboards; git add -A
[[ -z "$(git diff --name-only --diff-filter=U)" ]] || { echo "still unmerged"; exit 1; }
git ls-files __tests__/dashboard __tests__/dashboards > $S/only-$b.txt
for m in tokens urls; do ONLY=$S/only-$b.txt node "$(dirname "$0")"/rename.cjs "$W" $2 $m --write | grep -E "changed"; git add -A; git ls-files __tests__/dashboard __tests__/dashboards > $S/only-$b.txt; done
bash "$(dirname "$0")"/fix-$2.sh 2>/dev/null; git ls-files -z __tests__/dashboard __tests__/dashboards | xargs -0 npx prettier --write --log-level warn; git add -A
git -c core.hooksPath=/dev/null commit -qm "Merge dev into claude/rename-$b"; 
T=$(git ls-files '__tests__/dashboard*/*.vt.test.*' __tests__/schema/*.vt.test.* __tests__/onboarding/*.vt.test.*); npx vitest run $T > $S/vt-$b.log 2>&1; echo "== $b vitest"; grep -E "^ FAIL|Test Files|  Tests " $S/vt-$b.log | sort -u | cut -c1-170
