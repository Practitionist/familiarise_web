// Usage: node rename.cjs <repo> <word> <mode: tokens|urls> [--write]
// tokens: identifiers, keys, param folders, file names, whole-string values. urls: route folders and path strings.
const fs = require("fs"), path = require("path"), cp = require("child_process");
const [repo, word, mode, flag] = process.argv.slice(2);
const write = flag === "--write";
const ts = require(path.join(repo, "node_modules/typescript"));
const TO = { consultee: "learner", subscription: "mentorship", consultant: "expert" }[word];
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, word + ".json"), "utf8"));
// cfg: keep[] regex on a token, keepStrings[] exact or /re/, skipFiles[] path prefix, keepLines{file:[substr]}, map{token:token}
const keep = (cfg.keep || []).map((r) => new RegExp("^(?:" + r + ")$"));
const keepStr = (cfg.keepStrings || []).map((r) => new RegExp("^(?:" + r + ")$"));
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const SKIP = [/^docs\//, /^design\//, /^prompts\//, /^\.claude\//, /^prisma\/migrations\//, /\.md$/, /^package-lock/, /^node_modules/, /\.(png|webp|jpg|svg|ico|woff2?|pdf|mp4)$/];
const git = (...a) => cp.execFileSync("git", ["-C", repo, ...a], { maxBuffer: 1 << 28 }).toString();
const all = git("ls-files", "-z").split("\0").filter(Boolean);
const only = process.env.ONLY ? new Set(fs.readFileSync(process.env.ONLY, "utf8").split("\n").filter(Boolean)) : null;
const files = all.filter((f) => !SKIP.some((r) => r.test(f)) && (!only || only.has(f)));
const skipFile = (f) => (cfg.skipFiles || []).some((p) => f === p || (p.endsWith("/") && f.startsWith(p)));
const art = (s) => s; // articles are fixed in the copy pass
const swap = (t) => {
  if (cfg.map && Object.hasOwn(cfg.map, t)) return cfg.map[t];
  if (keep.some((r) => r.test(t))) return t;
  return t.split(cap(word)).join(cap(TO)).split(word.toUpperCase()).join(TO.toUpperCase()).split(word).join(TO);
};
const TOKEN = new RegExp("[A-Za-z0-9_$]*" + word + "[A-Za-z0-9_]*", "gi");
const isCode = (t) => (/[a-z][A-Z]/.test(t)) || (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(t)) || t === word.toUpperCase();
const URLROOT = /^app\//;
// ---- file moves
const moves = new Map();
for (const f of files) {
  if (skipFile(f) || (cfg.keepNames || []).includes(f)) continue;
  const seg = f.split("/");
  const out = seg.map((s, i) => {
    if (!s.toLowerCase().includes(word)) return s;
    const last = i === seg.length - 1;
    const urlSeg = URLROOT.test(f) && !last && /^[a-z0-9-]+$/.test(s) && !seg.slice(0, i).some((x) => /^(components|hooks|lib|utils|_.*|adapters)$/.test(x));
    if (mode === "urls" ? !urlSeg : urlSeg) return s;
    const [stem, ...ext] = last ? s.split(".") : [s];
    if (keep.some((r) => r.test(stem))) return s;
    return [swap(stem), ...ext].join(".");
  }).join("/");
  if (out !== f) moves.set(f, out);
}
const fileSet = new Set(all);
for (const [a, b] of moves) if (fileSet.has(b) && !moves.has(b)) { console.error("COLLISION path", a, b); process.exit(1); }
const dirMoves = new Map();
for (const [a, b] of moves) { let x = path.posix.dirname(a), y = path.posix.dirname(b); while (x !== y && x.split("/").length === y.split("/").length) { dirMoves.set(x, y); x = path.posix.dirname(x); y = path.posix.dirname(y); } }
const newOf = (f) => moves.get(f) || f;
const EXT = ["", ".ts", ".tsx", ".mts", ".mjs", ".js", ".cjs", ".json", ".css", "/index.ts", "/index.tsx"];
function spec(s, from) { // import-like specifier -> new specifier or null
  let base;
  if (s.startsWith("@/")) base = s.slice(2); else if (/^\.\.?\/[^\s]/.test(s)) base = path.posix.normalize(path.posix.join(path.posix.dirname(from), s)); else return null;
  for (const e of EXT) if (fileSet.has(base + e)) {
    const n = newOf(base + e); if (n === base + e && (s.startsWith("@/") || newOf(from) === from)) return null; if (e && !n.endsWith(e)) return null;
    const nb = e ? n.slice(0, -e.length) : n;
    if (s.startsWith("@/")) return "@/" + nb;
    let r = path.posix.relative(path.posix.dirname(newOf(from)), nb); if (!r.startsWith(".")) r = "./" + r; return r || ".";
  }
  const d = base.replace(/\/$/, ""); if (dirMoves.has(d)) { if (s.startsWith("@/")) return "@/" + dirMoves.get(d); }
  return null;
}
const pathPairs = [...moves].concat([...moves].map(([a, b]) => [a.replace(/\.(tsx?|mts|cjs|mjs)$/, ""), b.replace(/\.(tsx?|mts|cjs|mjs)$/, "")]), [...dirMoves]).filter(([a, b]) => a !== b && a.includes("/")).sort((x, y) => y[0].length - x[0].length);
const pairRoots = new Map(); for (const p of pathPairs) { const k = p[0].split("/").slice(0, 2).join("/"); (pairRoots.get(k) || pairRoots.set(k, []).get(k)).push(p); }
function repoPaths(s) { if (!s.includes("/")) return s; for (const [k, ps] of pairRoots) if (s.includes(k)) for (const [a, b] of ps) if (s.includes(a)) s = s.split(a).join(b); return s; }
const report = { strings: new Map(), shorthand: 0, edits: 0, files: 0, both: [] };
const bump = (m, k, f) => { const v = m.get(k) || { n: 0, f }; v.n++; m.set(k, v); };
function text(s, kind, f) { // text inside a string, comment or plain file
  let r = repoPaths(s);
  if (mode === "tokens") {
    if (kind === "string" && keepStr.some((x) => x.test(s))) { bump(report.strings, "KEPT " + s, f); return s; }
    if (kind === "string" && new RegExp("^" + word + "s?$", cfg.wordStrings ? "i" : "").test(s)) return swap(s);
    if (kind === "string" && cfg.map && Object.hasOwn(cfg.map, s)) return cfg.map[s];
    if (kind === "string" || kind === "template" || kind === "regex") r = r.replace(new RegExp("(\\\\?['\"])(" + word + "s?)\\1", "g"), (m, q, w) => q + swap(w) + q);
    r = r.replace(TOKEN, (t, off) => { const pre = r[off - 1], post = r[off + t.length]; if (pre === "-" || post === "-" ) return t; return isCode(t) ? swap(t) : t; });
  }
  return r;
}
const URLRE = new RegExp("((?<![A-Za-z0-9_-])/?(?:api|dashboard|explore|checkout)(?:/(?:[^\"'`\\s?#]|\\$\\{[^}]*\\})*)?)", "g");
function urls(s) {
  return s.replace(URLRE, (u) => u.split("/").map((seg) => new RegExp("^([a-z-]*-)?" + word + "s?(-[a-z-]+)?$").test(seg) ? seg.split(word).join(TO) : seg).join("/"));
}
function doTs(f, src) {
  const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, /x$/.test(f) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const edits = [], seen = new Set(); const lines = (cfg.keepLines || {})[f] || [];
  const put = (a, b, n) => { if (src.slice(a, b) === n || seen.has(a)) return; if (lines.length) { const ls = src.lastIndexOf("\n", a) + 1, le = src.indexOf("\n", b); const L = src.slice(ls, le < 0 ? undefined : le); if (lines.some((x) => L.includes(x))) return; } seen.add(a); edits.push([a, b, n]); };
  const names = new Set();
  const comment = (pos, end) => { const c = src.slice(pos, end); let n = text(c, "comment", f); if (mode === "urls") n = urls(n); put(pos, end, n); };
  const cseen = new Set();
  const visit = (n) => {
    const st = n.getStart(sf, false);
    if (n.kind !== ts.SyntaxKind.JsxText) for (const g of [ts.getLeadingCommentRanges(src, n.pos), ts.getTrailingCommentRanges(src, n.end)]) for (const c of g || []) if (!cseen.has(c.pos) ) { cseen.add(c.pos); commentSafe(c, n); }
    if (ts.isIdentifier(n) || n.kind === ts.SyntaxKind.PrivateIdentifier) { names.add(n.text); if (mode === "tokens" && n.text.toLowerCase().includes(word)) put(st, n.end, swap(n.text)); }
    else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      const inner = src.slice(st + 1, n.end - 1); let r = spec(inner, f); if (r === null) { r = text(inner, "string", f); if (mode === "urls") r = urls(r); }
      put(st + 1, n.end - 1, r);
    } else if (ts.isTemplateExpression(n)) {
      if (mode === "urls") { // whole template so ${} spans do not split a path
        const parts = [n.head, ...n.templateSpans.map((x) => x.literal)];
        const raw = parts.map((p) => src.slice(p.getStart(sf) + 1, p.end - (p.kind === ts.SyntaxKind.TemplateTail ? 1 : 2)));
        const joined = urls(raw.map((x) => repoPaths(x)).join("\u0001")).split("\u0001");
        parts.forEach((p, i) => put(p.getStart(sf) + 1, p.end - (p.kind === ts.SyntaxKind.TemplateTail ? 1 : 2), joined[i]));
      } else for (const p of [n.head, ...n.templateSpans.map((x) => x.literal)]) { const a = p.getStart(sf) + 1, b = p.end - (p.kind === ts.SyntaxKind.TemplateTail ? 1 : 2); put(a, b, text(src.slice(a, b), "template", f)); }
    } else if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) { let r = text(src.slice(st, n.end), "regex", f); if (mode === "urls" && /dashboard|api|explore|checkout/.test(r)) r = r.replace(new RegExp("(?<![A-Za-z-])" + word + "(s?)(?![A-Za-z])", "g"), TO + "$1"); put(st, n.end, r); }
    ts.forEachChild(n, visit);
  };
  function commentSafe(c, n) { const p = n.parent; if (p && (ts.isJsxElement(p) || ts.isJsxFragment(p)) && c.pos >= n.end) return; comment(c.pos, c.end); }
  visit(sf); if (sf.endOfFileToken) visit(sf.endOfFileToken);
  if (mode === "tokens") for (const x of names) if (x.toLowerCase().includes(word)) { const y = swap(x); if (y !== x && names.has(y)) report.both.push(`${f}\t${x}\t${y}`); }
  edits.sort((a, b) => b[0] - a[0]); let out = src, last = Infinity;
  for (const [a, b, r] of edits) { if (b > last) continue; out = out.slice(0, a) + r + out.slice(b); last = a; report.edits++; }
  // `{ x: x }` made by the rename becomes a shorthand
  return out;
}
const changed = [];
for (const f of files) {
  const abs = path.join(repo, f); let st; try { st = fs.lstatSync(abs); } catch { continue; } if (!st.isFile()) continue;
  const src = fs.readFileSync(abs, "utf8");
  const relevant = new RegExp(word, "i").test(src) || moves.has(f); if (!relevant && ![...dirMoves.keys()].length) continue; if (src.includes("\0")) continue;
  let out;
  if (skipFile(f)) { out = /\.(m|c)?tsx?$/.test(f) ? src.replace(/(["'])((?:@\/|\.\.?\/)[^"'\n]+)\1/g, (m, q, s) => { const r = spec(s, f); return r ? q + r + q : m; }) : src; }
  else if (/\.(ts|tsx|mts|js|mjs|cjs)$/.test(f)) out = doTs(f, src);
  else { out = text(src, "plain", f); if (mode === "urls") out = urls(out); }
  if (out !== src) { changed.push(f); if (write) fs.writeFileSync(abs, out); }
}
if (write) for (const [a, b] of moves) { fs.mkdirSync(path.dirname(path.join(repo, b)), { recursive: true }); git("mv", a, b); }
fs.writeFileSync(path.join(__dirname, `${word}.${mode}.both.tsv`), report.both.join("\n"));
fs.writeFileSync(path.join(__dirname, `${word}.${mode}.moves.tsv`), [...moves].map((x) => x.join("\t")).join("\n"));
console.log({ word, mode, write, changed: changed.length, moves: moves.size, edits: report.edits, bothInFile: report.both.length, kept: [...report.strings].slice(0, 40).map(([k, v]) => k + " x" + v.n) });
