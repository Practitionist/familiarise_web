# sweep.py <repo> [--write]: rename every leftover retired word outside the kept list
import re,subprocess,sys,os
os.chdir(sys.argv[1]); W='--write' in sys.argv
g=lambda *a: subprocess.run(['git',*a],capture_output=True,text=True).stdout
RX='consultant|consultee|subscriptionplan|/subscriptions?/\\[|(plans|bookings)/subscriptions?'
EX=['.',':(exclude)docs',':(exclude)design',':(exclude)prisma/migrations',':(exclude)prisma/sql',':(exclude)__tests__/schema',':(exclude)*.snap']
KEEPFILE=re.compile(r'live-data-playbook\.md|not-used-here/|holder-name-match\.ts|support-content\.ts|retired-words')
KEEP=re.compile(r'''consultantUserId|consultant_payout_account_rpd|consultantPayout:|consultantBps|not\.toContain\("Consultant"\)|not\.toMatch\(/consult|not\.toHaveProperty\("consult|occurrence_confirmed_requires_consultant_chk.?"|"consultant_fee_waiver_|queryByText\(/consult|uploadedByRole|@map\(|@@map|LOAD_GATE_|consultant_id|(Management|Wellness|Educational|Leadership) Consultant|\$\{domain\} Consultant|SubscriptionPlan\(''')
P=[('consultee','learner'),('subscriptionPlan','mentorshipPlan'),('consultant','expert')]
def conv(s):
    s=re.sub(r"consultant/consultee",'expert/learner',s); s=re.sub('Consultant/Consultee','Expert/Learner',s)
    for a,b in P: s=s.replace(a,b).replace(a[0].upper()+a[1:],b[0].upper()+b[1:]).replace(a.upper(),b.upper())
    s=re.sub(r"\b([Aa]) (?=[`\"']?(expert|Expert|EXPERT)\b)",r'\1n ',s)
    return re.sub(r"\b([Aa])n (?=(learner|Learner))",r'\1 ',s)
COL={'__tests__/booking-algorithm/schedulingService.test.ts':('consultee-1','learner-10'),'__tests__/booking-algorithm/trial-request-history.test.ts':('consultant-1','expert-10'),'__tests__/payments/legacy-capture-tentative-birth.test.ts':('consultant-1','expert-10'),'__tests__/scheduling/grid-route-flags.test.ts':('user-consultee','user-learner-10')}
coll=[]; n=0; kept=[]
for f in g('grep','-lIiE',RX,'--',*EX).split('\n'):
    if not f: continue
    if KEEPFILE.search(f): continue
    s=open(f).read()
    if f in COL: assert COL[f][1] not in s; s=re.sub(re.escape(COL[f][0])+r'(?![\w-])',COL[f][1],s)
    L=s.split('\n'); out=[]
    old=set(re.findall(r'[\w.-]*consult(?:ant|ee)[\w.-]*',s)); rest=set(re.findall(r'[\w.-]+',s))
    for t in old:
        if conv(t) in rest and re.search(r'[-_]?\d|user|^u-|profile',t): coll.append((f,t,conv(t)))
    for i,l in enumerate(L):
        if re.search('consultant|consultee|subscriptionplan',l,re.I):
            if KEEP.search(l): kept.append(f'{f}:{i+1}:{l.strip()[:120]}')
            else: l=conv(l); n+=1
        out.append(l)
    if W: open(f,'w').write('\n'.join(out))
print('lines',n,'collisions',len(coll)); [print(' ',*c) for c in coll]
print('KEPT',len(kept)); [print(' ',k) for k in kept]
