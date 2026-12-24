/**
 * CI ratchet over every Markdown page in `docs/` and `.claude/skills/`:
 *   1. A backticked repo path (`lib/foo.ts`) exists.
 *   2. A relative Markdown link resolves to a file or directory.
 *   3. No `docs/start-here/` page cites a line number; this one has no baseline.
 *   4. A page has at most 3,000 words.
 *
 * `scripts/ci/docs-baseline.json` holds what already broke rules 1, 2 and 4. A new
 * finding fails, and so does an entry that no longer occurs, so it only shrinks.
 * `--update-baseline` rewrites it; adding or raising an entry also needs `--allow-new`.
 * `--base <ref>` also compares it with that branch's copy: the totals may not rise.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

import {
  countWords,
  git,
  isDocPage,
  repoFiles,
  report,
  splitPage,
  type Page,
} from "./docs-markdown";

export const BASELINE = "scripts/ci/docs-baseline.json";
export const WORD_LIMIT = 3000;
/** A listed page may pass its number by this much, so that repointing a link never fails. */
const SLACK = 50;
const UPDATE = "npx tsx scripts/ci/check-docs-drift.ts --update-baseline";

const counts = z.record(z.string(), z.number().int().positive());
const baselineSchema = z.strictObject({
  /** Pages allowed over the limit for good, each with the reason. */
  exceptions: z.record(z.string(), z.string().min(1)),
  /** `file | rule | target` to the number of times it occurs. */
  findings: counts,
  /** Page to the most words it may have. */
  pages: counts,
});
type Baseline = z.infer<typeof baselineSchema>;

type Finding = {
  file: string;
  line: number;
  rule: "missing-path" | "broken-link" | "line-number";
  target: string;
};

/** A cited module may omit its extension (`lib/payments/ledger/post`). */
const MODULE_SUFFIXES = ["", ".ts", ".tsx", ".mts", "/index.ts"];
const PLACEHOLDER = /[*<>{}$]|\.\.\./;
const BACKTICK_PATH = /`([A-Za-z0-9_.@[\]/-]+\/[A-Za-z0-9_.@[\]-]+)`/g;
const MD_LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const LINE_REF = /[\w.[\]/-]+\.(?:ts|tsx|mts|js|mjs|sql|prisma):\d+/;

/** A malformed percent-escape is reported as a broken link rather than aborting the scan. */
function safeDecode(target: string): string | null {
  try {
    return decodeURI(target);
  } catch {
    return null;
  }
}

/** A leading `/` is repo-root-relative; anything else is relative to the page. */
function resolveLink(dir: string, target: string): string {
  const joined = path.posix.join(
    ...(target.startsWith("/") ? [".", target] : [dir, target]),
  );
  return joined.replace(/\/$/, "") || ".";
}

type Hit = Pick<Finding, "rule" | "target">;

/** Cited repository paths on one line that do not exist. */
function missingPaths(
  text: string,
  roots: Set<string>,
  exists: (p: string) => boolean,
): Hit[] {
  return [...text.matchAll(BACKTICK_PATH)]
    .map((m) =>
      m[1]
        .replace(/^@\//, "")
        .replace(/:\d+(-\d+)?$/, "")
        .replace(/#.*$/, ""),
    )
    .filter((t) => roots.has(t.split("/")[0]) && !PLACEHOLDER.test(t))
    .filter((t) => {
      const bare = t.replace(/\/$/, "");
      return !MODULE_SUFFIXES.some((suffix) => exists(bare + suffix));
    })
    .map((target) => ({ rule: "missing-path", target }));
}

/** Relative links on one line that do not resolve. */
function brokenLinks(
  text: string,
  dir: string,
  exists: (p: string) => boolean,
): Hit[] {
  return [...text.matchAll(MD_LINK)]
    .map((m) => m[1])
    .filter((t) => !/^(https?:|mailto:|#)/.test(t) && !PLACEHOLDER.test(t))
    .filter((t) => {
      const bare = safeDecode(t.replace(/[#?].*$/, ""));
      if (bare === "") return false;
      return bare === null || !exists(resolveLink(dir, bare));
    })
    .map((target) => ({ rule: "broken-link", target }));
}

function lineNumbers(file: string, text: string): Hit[] {
  const ref = file.startsWith("docs/start-here/") ? LINE_REF.exec(text) : null;
  return ref ? [{ rule: "line-number", target: ref[0] }] : [];
}

function checkPage(
  file: string,
  page: Page,
  roots: Set<string>,
  exists: (p: string) => boolean,
): Finding[] {
  const dir = path.posix.dirname(file);
  return page.prose.flatMap(({ line, text }) =>
    [
      ...missingPaths(text, roots, exists),
      ...brokenLinks(text, dir, exists),
      ...lineNumbers(file, text),
    ].map((hit) => ({ file, line, ...hit })),
  );
}

function scan(root: string) {
  const files = repoFiles(root);
  const known = new Set(["."]);
  for (const file of files) {
    for (let p = file; p !== "."; p = path.posix.dirname(p)) known.add(p);
  }
  const roots = new Set(
    files.filter((f) => f.includes("/")).map((f) => f.split("/")[0]),
  );
  const findings: Finding[] = [];
  const words = new Map<string, number>();
  for (const file of files.filter(isDocPage)) {
    const page = splitPage(fs.readFileSync(path.join(root, file), "utf8"));
    findings.push(...checkPage(file, page, roots, (p) => known.has(p)));
    words.set(file, countWords(page));
  }
  return { findings, words };
}

const MESSAGES: Record<Finding["rule"], string> = {
  "missing-path": "cited path does not exist",
  "broken-link": "link does not resolve",
  "line-number": "start-here pages cite files and functions, not line numbers",
};

/** Sorted keys and one entry per line, so merges stay small. */
function serialise(baseline: Baseline): string {
  const sorted = <T>(record: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  const { exceptions, findings, pages } = baseline;
  return `${JSON.stringify(
    {
      exceptions: sorted(exceptions),
      findings: sorted(findings),
      pages: sorted(pages),
    },
    null,
    2,
  )}\n`;
}

type Result = {
  /** New or grown: needs --allow-new to record. */
  fresh: string[];
  /** Findings no baseline can hold. */
  fixed: string[];
  /** Entries to remove. */
  stale: string[];
  notices: string[];
  next: Baseline;
};
type Accept = (value: number, old: number | undefined) => number;

const staleEntry = (message: string) =>
  report("error", "docs stale-baseline", message, BASELINE);

function compareFindings(
  findings: Finding[],
  baseline: Baseline,
  accept: Accept,
  out: Result,
): void {
  const byKey = new Map<string, Finding[]>();
  for (const f of findings) {
    if (f.rule === "line-number") {
      const message = `${MESSAGES[f.rule]}: ${f.target}`;
      out.fixed.push(
        report("error", `docs ${f.rule}`, message, f.file, f.line),
      );
      continue;
    }
    const key = `${f.file} | ${f.rule} | ${f.target}`;
    byKey.set(key, [...(byKey.get(key) ?? []), f]);
  }
  for (const [key, found] of byKey) {
    const old = baseline.findings[key];
    const kept = accept(found.length, old);
    if (kept > 0) out.next.findings[key] = kept;
    if (found.length <= (old ?? 0)) continue;
    for (const f of found) {
      const message = `${MESSAGES[f.rule]}: ${f.target} (${found.length} here, ${old ?? 0} in the baseline)`;
      out.fresh.push(
        report("error", `docs ${f.rule}`, message, f.file, f.line),
      );
    }
  }
  for (const [key, old] of Object.entries(baseline.findings)) {
    const now = byKey.get(key)?.length ?? 0;
    if (now >= old) continue;
    out.stale.push(
      staleEntry(`the baseline lists "${key}" ${old} time(s), now ${now}`),
    );
  }
}

function compareLength(
  page: string,
  count: number,
  old: number | undefined,
  out: Result,
): void {
  if (count > (old ? old + SLACK : WORD_LIMIT)) {
    const allowed = old
      ? `the baseline records ${old}`
      : `the limit is ${WORD_LIMIT}`;
    const message = `${count} words; ${allowed}. Split or trim the page.`;
    out.fresh.push(report("error", "docs page-length", message, page));
  } else if (old && count < old) {
    const message = `${count} words, down from ${old}; ${UPDATE} records it`;
    out.notices.push(report("notice", "docs page-length", message, page));
  }
}

function comparePages(
  words: Map<string, number>,
  baseline: Baseline,
  accept: Accept,
  out: Result,
): void {
  for (const [page, reason] of Object.entries(baseline.exceptions)) {
    if ((words.get(page) ?? 0) > WORD_LIMIT) out.next.exceptions[page] = reason;
    else out.stale.push(staleEntry(`${page} no longer needs its exception`));
  }
  for (const [page, count] of words) {
    if (count <= WORD_LIMIT || page in baseline.exceptions) continue;
    const old = baseline.pages[page];
    // Within the slack the recorded number stands, even with --allow-new.
    const kept =
      old && count > old && count <= old + SLACK ? old : accept(count, old);
    if (kept > 0) out.next.pages[page] = kept;
    compareLength(page, count, old, out);
  }
  for (const page of Object.keys(baseline.pages)) {
    if (page in out.next.pages) continue;
    out.stale.push(
      staleEntry(
        `${page} is gone, excepted or within ${WORD_LIMIT} words, so it leaves the baseline`,
      ),
    );
  }
}

const total = (record: Record<string, number>) =>
  Object.values(record).reduce((sum, n) => sum + n, 0);

/** A renamed page keeps the totals, so only an added allowance raises them. */
export function compareWithBase(now: Baseline, then: Baseline): string[] {
  const errors: string[] = [];
  const rose = (what: string, a: number, b: number) => {
    if (a <= b) return;
    errors.push(
      staleEntry(`${what} rose from ${b} to ${a}; the list may only shrink`),
    );
  };
  rose("known findings", total(now.findings), total(then.findings));
  rose(
    "known long pages",
    Object.keys(now.pages).length,
    Object.keys(then.pages).length,
  );
  for (const [page, words] of Object.entries(now.pages)) {
    rose(`words allowed for ${page}`, words, then.pages[page] ?? words);
  }
  return errors;
}

/** The baseline as the base branch has it, or null when it has none. */
function baselineAt(root: string, base: string | undefined): Baseline | null {
  if (!base || base === "all") return null;
  const listed = git(root, "ls-tree", "--name-only", base, "--", BASELINE);
  if (listed.trim() === "") return null;
  return baselineSchema.parse(
    JSON.parse(git(root, "show", `${base}:${BASELINE}`)),
  );
}

export function checkDrift(
  root: string,
  options: { update?: boolean; allowNew?: boolean; base?: string } = {},
): { failed: boolean; lines: string[] } {
  const file = path.join(root, BASELINE);
  const baseline: Baseline = fs.existsSync(file)
    ? baselineSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")))
    : { exceptions: {}, findings: {}, pages: {} };
  const { findings, words } = scan(root);
  const accept: Accept = (value, old) =>
    options.allowNew ? value : Math.min(value, old ?? 0);
  const out: Result = {
    fresh: [],
    fixed: [],
    stale: [],
    notices: [],
    next: { exceptions: {}, findings: {}, pages: {} },
  };
  compareFindings(findings, baseline, accept, out);
  comparePages(words, baseline, accept, out);
  const { fresh, fixed, stale, notices, next } = out;

  const summary = `check-docs-drift: ${words.size} pages, ${findings.length} findings, ${[...words.values()].filter((n) => n > WORD_LIMIT).length} over ${WORD_LIMIT} words`;

  if (options.update) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, serialise(next));
    const refused = options.allowNew ? fixed : [...fixed, ...fresh];
    const hint = fresh.length && !options.allowNew;
    return {
      failed: refused.length > 0,
      lines: [
        ...refused,
        ...(hint
          ? ["Not recorded. Fix these, or add --allow-new to record them."]
          : []),
        `Wrote ${BASELINE}`,
        summary,
      ],
    };
  }

  const then = baselineAt(root, options.base);
  const raised = then ? compareWithBase(baseline, then) : [];
  const errors = [...fixed, ...fresh, ...stale, ...raised];
  return {
    failed: errors.length > 0,
    lines: [
      ...errors,
      ...notices,
      ...(stale.length ? [`Rewrite the baseline with: ${UPDATE}`] : []),
      summary,
    ],
  };
}

if (process.argv[1] && /check-docs-drift/.test(process.argv[1])) {
  const { failed, lines } = checkDrift(
    git(process.cwd(), "rev-parse", "--show-toplevel").trim(),
    {
      update: process.argv.includes("--update-baseline"),
      allowNew: process.argv.includes("--allow-new"),
      base: process.argv.includes("--base")
        ? process.argv[process.argv.indexOf("--base") + 1]
        : undefined,
    },
  );
  console.log(lines.join("\n"));
  if (failed) process.exitCode = 1;
}
