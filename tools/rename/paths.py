# paths.py <repo> <word> <files...>: rewrite old file paths (with or without extension) to the new ones
import sys,re,os
repo,w=sys.argv[1:3]; mv={}
import subprocess
for l in subprocess.run(["git","-C",repo,"diff","-M30","-l0","--name-status","--diff-filter=R","origin/dev"],capture_output=True,text=True).stdout.splitlines():
    _,a,b=l.split("\t"); mv[a]=b
P=[]
for a,b in mv.items():
    P.append((a,b)); s=re.compile(r'(\.vt)?\.(tsx?|mts)$'); P.append((re.sub(r'\.(tsx?|mts)$','',a),re.sub(r'\.(tsx?|mts)$','',b)))
P.sort(key=lambda x:-len(x[0]))
for f in sys.argv[3:]:
    p=os.path.join(repo,f)
    if not os.path.isfile(p): continue
    s=open(p,encoding='utf8').read(); o=s
    for a,b in P:
        if a in s: s=s.replace(a,b)
    if s!=o: open(p,'w',encoding='utf8').write(s); print('paths',f)
