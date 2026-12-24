# hand.py <repo> <commit...>: reapply hand-fix commits file by file; follow .vt.test -> .test; report what did not apply
import subprocess,sys,re,os
repo=sys.argv[1]; run=lambda *a,**k: subprocess.run(['git','-C',repo,*a],capture_output=True,text=True,**k)
ls=set(run('ls-files').stdout.split('\n')); ok=0; bad=[]
SUB=[x.split(':') for x in os.environ.get('SUBST','').split(',') if x]
def sub(t):
    for a,b in SUB:
        t=t.replace(a.upper(),b.upper()).replace(a.capitalize(),b.capitalize()).replace(a,b)
    return t
assert all(run('merge-base','--is-ancestor',c,'origin/dev').returncode for c in sys.argv[2:]), 'a dev commit is not a hand fix'
for c in sys.argv[2:]:
    for f in run('diff-tree','-r','--no-commit-id','--name-only','-m','--first-parent',c).stdout.split('\n'):
        if not f: continue
        p=run('diff',f'{c}^1',c,'--',f).stdout
        if not p: continue
        g=sub(f); t=next((x for x in (f,g,f.replace('.vt.test.','.test.'),g.replace('.vt.test.','.test.')) if x in ls),g)
        if t not in ls:
            bad.append((c,f,'no such file now')); continue
        p=sub(p.replace('a/'+f,'a/@@P').replace('b/'+f,'b/@@P')).replace('@@P',t)
        r=run('apply','--recount','-C1',input=p)
        if r.returncode:
            # hunk by hunk
            head,*h=re.split(r'(?m)^(?=@@ )',p); fails=0
            for x in h:
                q=run('apply','--recount','-C1','--unidiff-zero',input=head+x)
                if q.returncode: fails+=1; open('/tmp/claude-0/s/634221486737/scratchpad/hand.rej','a').write(f'### {c[:9]} {t}\n{x}\n')
            if fails: bad.append((c,t,f'{fails}/{len(h)} hunks'))
            else: ok+=1
        else: ok+=1
print('applied',ok,'incomplete',len(bad)); [print(c[:9],f,w) for c,f,w in bad]
