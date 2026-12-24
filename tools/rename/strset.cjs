// strset.cjs <repo> <from> <to>: distinct string literals (source files) present on one side only
const ts=require("/home/user/familiarise_web/node_modules/typescript"),cp=require("child_process");const [r,a,b]=process.argv.slice(2);
const g=(...x)=>cp.execFileSync("git",["-C",r,...x],{maxBuffer:1<<30}).toString();
const col=ref=>{const s=new Map();const fs=g("ls-tree","-r","--name-only","-z",ref).split("\0").filter(f=>/^(app|lib|components|utils|hooks|jobs|scripts|actions|emails|schemas|types)\/.*\.(tsx?|mts)$/.test(f));
 const out=cp.execFileSync("git",["-C",r,"cat-file","--batch"],{input:fs.map(f=>ref+":"+f).join("\n")+"\n",maxBuffer:1<<30});let p=0;for(const f of fs){const e=out.indexOf(10,p);const n=+out.slice(p,e).toString().split(" ").pop();const src=out.slice(e+1,e+1+n).toString();p=e+n+2;if(!/consult|subscri|expert|learner|mentor/i.test(src))continue;
 const sf=ts.createSourceFile(f,src,99,true,/x$/.test(f)?4:3);const v=x=>{if((ts.isStringLiteral(x)||ts.isNoSubstitutionTemplateLiteral(x)||[16,17,18].includes(x.kind))&&x.text&&!/^(@|\.)/.test(x.text)&&/consult(ant|ee)|subscription|expert|learner|mentorship/i.test(x.text))s.set(x.text,(s.get(x.text)||f));ts.forEachChild(x,v)};v(sf)}return s};
const A=col(a),B=col(b);for(const [k,f] of A)if(!B.has(k))console.log("- "+k.replace(/\s+/g," ").slice(0,110)+"\t"+f);
