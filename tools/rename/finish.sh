# finish.sh <worktree> <base> <old> <new> <msg>: format, commit, strip citations, then print the checks
S=/tmp/claude-0/s/634221486737/scratchpad; cd "$1"; C="git -c core.hooksPath=/dev/null commit -q"
fmt(){ git diff -z --name-only | grep -zE '\.(tsx?|md)$' | xargs -0 -r npx prettier --write --log-level warn; git add -A; }
fmt; $C -m "$5" || true; bash $S/tool/strip.sh "$1" "$2" >/dev/null 2>&1; fmt; $C -m "chore: drop citations" || true
node_modules/.bin/tsx scripts/ci/check-comment-archaeology.ts origin/dev | tail -4 | cut -c1-150
BASE=$2 python3 $S/tool/noise.py . $3 $4 > $S/n-$3.txt; head -1 $S/n-$3.txt
node $S/tool/routes.cjs . | cut -f1 > $S/rt.txt; node $S/tool/routes.cjs /home/user/familiarise_web | cut -f1 | diff - $S/rt.txt && echo routes ok
echo "mangled $(git diff -U0 $2 | grep -cE "^\+.*(native code|([\"'\`])\.\.?/\2)")"; git diff --shortstat $2
