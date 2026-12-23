S="${RENAME_WORK:-/tmp/rename-work}"; b=$1; W=/home/user/fw-claude-rename-$b; cd "$W" || exit 1
X=$(cd /home/user/familiarise_web; git diff --name-only --diff-filter=AMR 950290285 origin/dev | grep -vE "^__tests__/dashboards?/")
(printf '%s\n' $X; git ls-files __tests__/dashboard __tests__/dashboards) > $S/only-$b.txt
for m in tokens urls; do ONLY=$S/only-$b.txt node "$(dirname "$0")"/rename.cjs "$W" $2 $m --write | grep changed; git add -A; done
python3 "$(dirname "$0")"/paths.py "$W" $2 $(cat $S/only-$b.txt) | wc -l
bash "$(dirname "$0")"/fix-$2.sh 2>/dev/null; git diff -z --name-only | grep -zE '\.tsx?$' | xargs -0 -r npx prettier --write --log-level warn; git add -A; git -c core.hooksPath=/dev/null commit -qm "test: follow the renamed files in the converted suites"
npx vitest run $(git ls-files '__tests__/dashboard*/*.vt.test.*') > $S/vt-$b.log 2>&1; echo "== $b"; grep -E "^ FAIL|Test Files|  Tests |AssertionError|Cannot find|TypeError" $S/vt-$b.log | sort | uniq -c | cut -c1-200
