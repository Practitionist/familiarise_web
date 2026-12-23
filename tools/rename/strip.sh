# strip.sh <worktree> <base>: drop ticket citations from the comment lines this branch touched
cd "$1"; T="$(cd "$(dirname "$0")" && pwd)"; O="$T/guard-$(basename "$1").txt"
node_modules/.bin/tsx scripts/ci/check-comment-archaeology.ts "$2" > "$O" 2>&1
python3 - "$O" <<'PY'
import re,sys
N=r'(?:[A-Z]{1,3}-?\d*[A-Za-z]?\s*)?#\d{2,5}(?:[ -][A-Z]{1,3}-?\d+[a-z]?)?'
L=rf'{N}(?:\s*(?:,|/|and|&|\+)\s*{N})*'
P=[(rf'\s*\((?:[Ii]ssue |[Ss]ee |PR |fix(?:es|ed)? |[Ff]ollow-up to )?{L}(?:[^()#]{{0,12}})?\)',''),(rf'(^|(?<=[*/{{]))(\s*){L}\s*(?:—|–|-|:)\s*',r'\2'),(rf'\s*(?:—|–)\s*{L}(?=[.,;:]?\s*$)',''),(rf'\s*,?\s*(?:[Ss]ince|[Ss]ee|[Pp]er|from|after|[Pp]art of|in) (?:issue |PR )?{L}(?=[\s.,;:)]|$)',''),(rf'{L}\s+(?=[A-Za-z])',''),(rf'(?<=[a-z]) {L}(?=[.,;:)]|\s*$)','')]
seen={}
for l in open(sys.argv[1]):
    m=re.match(r'\s*(\S.*?\.(?:tsx?|mts|mjs|js|sql|prisma)):(\d+):',l)
    if m: seen.setdefault(m[1],set()).add(int(m[2]))
for f,ns in seen.items():
    s=open(f).read().split('\n')
    for n in ns:
        x=s[n-1]
        for p,r in P: x=re.sub(p,r,x)
        x=re.sub(r'((?://|\*)\s+)([a-z])',lambda k:k[1]+k[2],x,1)
        s[n-1]=x.rstrip()
    open(f,'w').write('\n'.join(s))
PY
node_modules/.bin/tsx scripts/ci/check-comment-archaeology.ts "$2" > "$O" 2>&1; echo "$(basename "$1") guard rc=$? left=$(grep -cE ':[0-9]+:' "$O")"
