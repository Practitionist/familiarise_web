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
  const joined = target.startsWith("/")
    ? target.slice(1)
    : path.posix.join(dir, target);
  return joined.replace(/\/$/, "");
}

function checkPage(
  file: string,
  page: Page,
  roots: Set<string>,
  exists: (p: string) => boolean,
): Finding[] {
  const findings: Finding[] = [];
  const dir = path.posix.dirname(file);

  for (const { line, text } of page.prose) {
    const add = (rule: Finding["rule"], target: string) =>
      findings.push({ file, line, rule, target });

    for (const m of text.matchAll(BACKTICK_PATH)) {
      const token = m[1]
        .replace(/^@\//, "")
        .replace(/:\d+(-\d+)?$/, "")
        .replace(/#.*$/, "");
      if (!roots.has(token.split("/")[0]) || PLACEHOLDER.test(token)) continue;
      const bare = token.replace(/\/$/, "");
      if (!MODULE_SUFFIXES.some((suffix) => exists(bare + suffix))) {
        add("missing-path", token);
      }
    }

    for (const m of text.matchAll(MD_LINK)) {
      const target = m[1];
      if (/^(https?:|mailto:|#)/.test(target) || PLACEHOLDER.test(target)) {
        continue;
      }
      const bare = safeDecode(target.replace(/[#?].*$/, ""));
      if (bare === "") continue;
      if (bare === null || !exists(resolveLink(dir, bare))) {
        add("broken-link", target);
      }
    }

    if (file.startsWith("docs/start-here/")) {
      const ref = LINE_REF.exec(text);
      if (ref) add("line-number", ref[0]);
    }
  }
  return findings;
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

export function checkDrift(
  root: string,
  options: { update?: boolean; allowNew?: boolean } = {},
): { failed: boolean; lines: string[] } {
  const file = path.join(root, BASELINE);
  const baseline: Baseline = fs.existsSync(file)
    ? baselineSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")))
    : { exceptions: {}, findings: {}, pages: {} };
  const { findings, words } = scan(root);

  const fresh: string[] = []; // new or grown: needs --allow-new to record
  const fixed: string[] = []; // lines for the findings no baseline can hold
  const stale: string[] = []; // entries to remove
  const notices: string[] = [];
  const next: Baseline = { exceptions: {}, findings: {}, pages: {} };
  const accept = (value: number, old: number | undefined) =>
    options.allowNew ? value : Math.min(value, old ?? 0);

  const byKey = new Map<string, Finding[]>();
  for (const f of findings) {
    if (f.rule === "line-number") {
      const message = `${MESSAGES[f.rule]}: ${f.target}`;
      fixed.push(report("error", `docs ${f.rule}`, message, f.file, f.line));
      continue;
    }
    const key = `${f.file} | ${f.rule} | ${f.target}`;
    byKey.set(key, [...(byKey.get(key) ?? []), f]);
  }
  for (const [key, found] of byKey) {
    const old = baseline.findings[key];
    if (found.length > (old ?? 0)) {
      for (const f of found) {
        const message = `${MESSAGES[f.rule]}: ${f.target} (${found.length} here, ${old ?? 0} in the baseline)`;
        fresh.push(report("error", `docs ${f.rule}`, message, f.file, f.line));
      }
    }
    const kept = accept(found.length, old);
    if (kept > 0) next.findings[key] = kept;
  }
  for (const [key, old] of Object.entries(baseline.findings)) {
    const now = byKey.get(key)?.length ?? 0;
    if (now >= old) continue;
    const message = `the baseline lists "${key}" ${old} time(s), now ${now}`;
    stale.push(report("error", "docs stale-baseline", message, BASELINE));
  }

  for (const [page, reason] of Object.entries(baseline.exceptions)) {
    if ((words.get(page) ?? 0) > WORD_LIMIT) next.exceptions[page] = reason;
    else {
      const message = `${page} no longer needs its exception`;
      stale.push(report("error", "docs stale-baseline", message, BASELINE));
    }
  }
  for (const [page, count] of words) {
    if (count <= WORD_LIMIT || page in baseline.exceptions) continue;
    const old = baseline.pages[page];
    const kept = accept(count, old);
    if (kept > 0) next.pages[page] = kept;
    if (count > (old ?? WORD_LIMIT)) {
      const message = `${count} words; ${old ? `the baseline records ${old}` : `the limit is ${WORD_LIMIT}`}. Split or trim the page.`;
      fresh.push(report("error", "docs page-length", message, page));
    } else if (count < old) {
      const message = `${count} words, down from ${old}; ${UPDATE} records it`;
      notices.push(report("notice", "docs page-length", message, page));
    }
  }
  for (const page of Object.keys(baseline.pages)) {
    if (page in next.pages) continue;
    const message = `${page} is gone, excepted or within ${WORD_LIMIT} words, so it leaves the baseline`;
    stale.push(report("error", "docs stale-baseline", message, BASELINE));
  }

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

  const errors = [...fixed, ...fresh, ...stale];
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
    },
  );
  console.log(lines.join("\n"));
  if (failed) process.exitCode = 1;
}
