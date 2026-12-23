// node prose.cjs <repo> <code|docs> --write : words people read. Suspicious lines are left alone and listed for a reader.
const fs=require("fs"),path=require("path"),cp=require("child_process");const [repo,mode]=process.argv.slice(2);const ts=require(path.join(repo,"node_modules/typescript"));
const W=[["consultee","learner"],["subscription","mentorship"],["consultant","expert"]];const cap=s=>s[0].toUpperCase()+s.slice(1);
const cfg=W.map(([w])=>JSON.parse(fs.readFileSync(path.join(__dirname,w+".json"),"utf8")));
const keep=cfg.map(c=>(c.keep||[]).map(r=>new RegExp("^(?:"+r+")$")));
const OTHER=/billing|licen[cs]e|newsletter|webhook|stream|novu|razorpay|resend|invoice|contract|unsubscri|per[- ]seat|recurring|realtime|push |organi[sz]ation|\borg\b/i;
const JOB=/(Management|Wellness|Educational|Leadership|Tax|IT|Career) Consultant/;
const files=cp.execFileSync("git",["-C",repo,"ls-files","-z"],{maxBuffer:1<<28}).toString().split("\0").filter(Boolean);
const LEGAL=/^app\/\(pages\)\/(privacy|terms|refund)\//;
const only=process.env.ONLY?new Set(fs.readFileSync(process.env.ONLY,"utf8").split("\n")):null;const sel0=mode==="docs"?f=>(/^(docs|prompts|\.claude|content)\//.test(f)||/^[^/]+\.md$/.test(f)||(/\.md$/.test(f)&&!/^(design|emails)\//.test(f)))&&/\.(md|mdx|mermaid|yaml|yml)$/.test(f)&&!/^docs\/decisions\//.test(f)&&f!=="docs/api/wire-change-ledger.md"&&!/^\.claude\/skills\/finance\/references\/razorpay\//.test(f)&&f!=="CLAUDE.md":f=>/^(app|components|lib|hooks|emails|jobs|scripts|schemas|types|utils|actions|prisma\/seed|__tests__|tests)/.test(f)&&/\.(tsx?|mts|mjs|md)$/.test(f)&&!LEGAL.test(f)&&!/generated/.test(f);
const flagged=[];
let pairs=[];for(const [w] of W)for(const m of["tokens","urls"]){const p=path.join(__dirname,`${w}.${m}.moves.tsv`);if(fs.existsSync(p))for(const l of fs.readFileSync(p,"utf8").split("\n").filter(Boolean)){pairs.push(l.split("\t"))}}
const words=s=>s; const article=s=>s.replace(/\b([Aa])( +(?:[*_`"“'‘]{0,3}))(?=[Ee]xpert)/g,"$1n$2");
function line(L,f,n,full){let out=L;for(let i=0;i<W.length;i++){const [a,b]=W[i];if(!out.toLowerCase().includes(a))continue;
 if(JOB.test(L)||(a==="subscription"&&(OTHER.test(L)||(cfg[i].skipFiles||[]).includes(f)))){flagged.push(`${f}:${n}\t${L.trim().slice(0,220)}`);continue}
 out=full?out.replace(new RegExp("[A-Za-z0-9_$]*"+a+"[A-Za-z0-9_]*","gi"),(t,o)=>{const pre=out[o-1],post=out[o+t.length];if(keep[i].some(r=>r.test(t)))return t;if((pre==="-"||post==="-")&&!/^(per|pre|non|post|co)$/i.test((out.slice(0,o-1).match(/[a-z]+$/i)||[""])[0])&&/^[a-z]/.test(t)&&!/^-(side|facing|initiated|only|owned|level|specific)/.test(out.slice(o+t.length))&&!/[\s(]$/.test(out.slice(Math.max(0,o-1),o)||" "))return t;return t.split(cap(a)).join(cap(b)).split(a.toUpperCase()).join(b.toUpperCase()).split(a).join(b)})
 :out.replace(new RegExp("(?<![A-Za-z0-9_$./\\-@#\\[{`])("+a+")(s?)(?![A-Za-z0-9_$/\\-\\]`]*[A-Z_/\\]`(])(?!-(?!side|facing|initiated|only|owned|level|specific|proposed))(?![A-Za-z0-9_$])","gi"),(m,x,s)=>(x===x.toUpperCase()?b.toUpperCase():x[0]===x[0].toUpperCase()?cap(b):b)+s);}
 return article(out)}
const block=(s,f,start,full)=>s.split("\n").map((L,k)=>line(L,f,start+k,full)).join("\n");
let ch=0;for(const f of files){if(only&&!only.has(f)||!sel0(f))continue;const abs=path.join(repo,f);if(!fs.lstatSync(abs).isFile())continue;const src=fs.readFileSync(abs,"utf8");if(!/consultant|consultee|subscription/i.test(src))continue;let out=src;
 if(mode==="docs"){out=block(src,f,1,true)}else if(/\.md$/.test(f)){out=block(src,f,1,false)}else{const sf=ts.createSourceFile(f,src,99,true,/x$/.test(f)?4:3);const ed=[],seen=new Set();const at=p=>sf.getLineAndCharacterOfPosition(p).line+1;const put=(a,b)=>{if(seen.has(a))return;seen.add(a);const t=src.slice(a,b),r=block(t,f,at(a),false);if(r!==t)ed.push([a,b,r])};
  const v=n=>{if(n.kind!==ts.SyntaxKind.JsxText)for(const g of[ts.getLeadingCommentRanges(src,n.pos),ts.getTrailingCommentRanges(src,n.end)])for(const c of g||[])put(c.pos,c.end);const s=n.getStart(sf);if(ts.isJsxText(n))put(n.pos,n.end);else if(ts.isStringLiteral(n)||ts.isNoSubstitutionTemplateLiteral(n)){if(/\s/.test(n.text))put(s+1,n.end-1)}else if(ts.isTemplateExpression(n)&&/\s/.test(n.getText(sf).replace(/\$\{[^}]*\}/g,"")))for(const p of[n.head,...n.templateSpans.map(x=>x.literal)])put(p.getStart(sf)+1,p.end-(p.kind===ts.SyntaxKind.TemplateTail?1:2));ts.forEachChild(n,v)};v(sf);if(sf.endOfFileToken)v(sf.endOfFileToken);
  ed.sort((a,b)=>b[0]-a[0]);let last=Infinity;for(const [a,b,r] of ed){if(b>last)continue;out=out.slice(0,a)+r+out.slice(b);last=a}}
 if(out!==src){ch++;if(process.argv[4]==="--write")fs.writeFileSync(abs,out)}}
fs.writeFileSync(path.join(__dirname,`prose.${mode}.flagged`),flagged.join("\n"));console.log(mode,"changed",ch,"flagged",flagged.length)
