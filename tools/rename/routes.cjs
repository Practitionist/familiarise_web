// Every /api, /dashboard, /explore, /checkout path string must resolve to a route in app/. Usage: node routes.cjs <repo>
const fs=require("fs"),path=require("path"),cp=require("child_process");const repo=process.argv[2];
const ls=cp.execFileSync("git",["-C",repo,"ls-files","-z"],{maxBuffer:1<<28}).toString().split("\0").filter(Boolean);
const routes=ls.filter(f=>/^app\/.*\/(page|route)\.tsx?$/.test(f)).map(f=>f.split("/").slice(1,-1).filter(s=>!/^\(.*\)$/.test(s)));
const isP=s=>s.startsWith("[");
function ok(segs,prefix){return routes.some(r=>{let i=0;for(;i<segs.length;i++){const a=segs[i],b=r[i];if(b===undefined)return false;if(b.startsWith("[..."))return true;if(b.startsWith("[[..."))return true;if(isP(b))continue;if(a==="*")continue;if(a!==b)return false}return prefix||r.length===i||/^\[\[/.test(r[i]||"")})}
const bad=new Map();
for(const f of ls){if(!/\.(tsx?|mts|mjs|js)$/.test(f)||/^(design|docs)\//.test(f))continue;const s=fs.readFileSync(path.join(repo,f),"utf8");
 for(const m of s.matchAll(/["'`](\/(?:api|dashboard|explore|checkout)\/(?:[^"'`\s?#$]|\$\{(?:[^{}]|\{[^}]*\})*\})*)/g)){let p=m[1].replace(/\$\{(?:[^{}]|\{[^}]*\})*\}/g,"*");if(/[<>()|\\:]/.test(p)&&!/\[/.test(p))continue;const pre=p.endsWith("/");const segs=p.split("/").filter(Boolean).map(x=>x.includes("*")||isP(x)?"*":x);if(!ok(segs,pre)&&!ok(segs,true)){const k=segs.join("/");(bad.get(k)||bad.set(k,new Set()).get(k)).add(f)}}}
for(const [k,v] of [...bad].sort())console.log(k+"\t"+[...v].slice(0,3).join(" "));
