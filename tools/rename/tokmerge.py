import re,sys
F=[l for l in open(sys.argv[1]).read().split('\n') if l]
W=[('consultee','learner'),('subscription','mentorship'),('consultant','expert')]
def new(t):
    for a,b in W: t=t.replace(a,b).replace(a.capitalize(),b.capitalize()).replace(a.upper(),b.upper())
    return t
OLD=re.compile('consultant|consultee|subscription',re.I)
tok=lambda s: re.findall(r'[A-Za-z]+|\s+|[^A-Za-z\s]',s)
def mk(s):
    # compare without whitespace, remember tokens
    return [t for t in tok(s) if not t.isspace()]
n=m=0
for f in F:
    s=open(f).read()
    def r(x):
        global n,m
        a,b=x[1],x[2]
        A,B=mk(a),mk(b)
        fix=lambda T:[('a' if t=='an' else 'A' if t=='An' else new(t)) for t in T if t!=',']
        if fix(A)!=fix(B):
            m+=1; print('##',f); print('<',a.rstrip()[:900]); print('>',b.rstrip()[:900]); return x[0]
        # walk B's layout, choose the new spelling where either side has it
        ai=iter([t for t in A if t!=',']); out=[]
        for t in tok(b):
            if t.isspace() or t==',': out.append(t); continue
            u=next(ai); out.append(u if OLD.search(t) and not OLD.search(u) else t)
        n+=1; return ''.join(out)
    s=re.sub(r'<<<<<<< [^\n]*\n(.*?)=======\n(.*?)>>>>>>> [^\n]*\n',r,s,flags=re.S); open(f,'w').write(s)
print('resolved',n,'left',m)
