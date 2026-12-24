// changed template/string text that looks like SQL or holds a quoted bare word
const ts=require(process.argv[2]+"/node_modules/typescript"),cp=require("child_process"),fs=require("fs"),path=require("path");const r=process.argv[2];
const g=(...a)=>cp.execFileSync("git",["-C",r,...a],{maxBuffer:1<<28}).toString();
const files=g("diff","-z","--name-only","--diff-filter=M",(process.env.BASE||"origin/dev")).split("\0").filter(f=>/\.(tsx?|mts|mjs)$/.test(f));
const lits=(s,f)=>{const o=[];const sf=ts.createSourceFile(f,s,99,true,/x$/.test(f)?4:3);const v=n=>{if(ts.isStringLiteral(n)||ts.isNoSubstitutionTemplateLiteral(n)||[16,17,18].includes(n.kind))o.push([n.text,sf.getLineAndCharacterOfPosition(n.getStart(sf)).line+1]);ts.forEachChild(n,v)};v(sf);return o};
for(const f of files){let a;try{a=g("show","origin/dev:"+f)}catch{continue}const A=lits(a,f),B=lits(fs.readFileSync(path.join(r,f),"utf8"),f);if(A.length!==B.length){console.log("COUNT",f,A.length,B.length);continue}
A.forEach(([x],i)=>{const [y,l]=B[i];if(x===y)return;const d=x.split("\n").map((q,k)=>[q,y.split("\n")[k]]).filter(([p,q])=>p!==q);for(const [p,q] of d)if(/\b(SELECT|WHERE|CASE|WHEN|THEN|FROM|UPDATE|INSERT|JOIN|LIKE)\b/.test(x)||/['"](expert|learner|mentorship)s?['"]/.test(q)||!/\s/.test(y))console.log(`${f}:${l}\t${p.trim().slice(0,90)}\t=>\t${(q||"").trim().slice(0,90)}`)})}
