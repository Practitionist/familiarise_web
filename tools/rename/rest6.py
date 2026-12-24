import re,sys
V=[('detect-consultant-no-shows','detect-expert-no-shows'),('consultee-booking','learner-booking'),('CONSULTANT_NO_SHOW','EXPERT_NO_SHOW'),('/consultee-c1/','/learner-c1/'),('new-consultant-application','new-expert-application'),('subscription-started','mentorship-started'),('subscription-cancelled','mentorship-cancelled'),('subscription-renewed','mentorship-renewed'),('subscription-unallocated-refunded','mentorship-unallocated-refunded'),('consultant-no-show:','expert-no-show:')]
for f in [l for l in open(sys.argv[1]).read().split('\n') if l]:
    s=open(f).read()
    if '<<<<<<<' not in s: continue
    def r(x):
        b=x[2]
        for p,q in V: b=b.replace(p,q)
        return (x[1].rstrip('\n')+'\n\n'+x[2]) if f.endswith('wire-change-ledger.md') else b
    s=re.sub(r'<<<<<<< [^\n]*\n(.*?)=======\n(.*?)>>>>>>> [^\n]*\n',r,s,flags=re.S); open(f,'w').write(s); print(f)
