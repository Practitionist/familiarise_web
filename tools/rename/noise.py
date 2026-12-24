# noise.py <repo> <old> <new>: changed lines that are not explained by the rename itself (after normalising both words, whitespace and shorthand)
import subprocess,sys,re
repo,old,new=sys.argv[1:4]
d=subprocess.run(["git","-C",repo,"diff","-M","-U0",__import__("os").environ.get("BASE","origin/dev"),"--",":(exclude)docs",":(exclude)*.md"],capture_output=True,text=True).stdout
def n(s):
    s=s.lower().replace(old,new); s=re.sub(r'\ban (?=expert)','a ',s); s=re.sub(r'\b(\w+): \1\b',r'\1',s); return re.sub(r'[\s,()]+','',s)
f=None;m=[];p=[];out=[]
def flush():
    if n(''.join(m))!=n(''.join(p)): out.append((f,m[:],p[:]))
    m.clear();p.clear()
for l in d.split('\n'):
    if l.startswith('diff --git'): flush()
    elif l.startswith('+++ '): f=l[6:]
    elif l.startswith('@@'): flush()
    elif l.startswith('-') and not l.startswith('---'): m.append(l[1:])
    elif l.startswith('+'): p.append(l[1:])
flush()
print(len(out),"unexplained hunks")
for f,a,b in out: print("##",f); [print("-",x.strip()[:170]) for x in a[:6]]; [print("+",x.strip()[:170]) for x in b[:6]]
