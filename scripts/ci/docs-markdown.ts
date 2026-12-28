/** What the docs ratchets read: the repository's files and the parts of a Markdown page. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { gitBin } from "./git-bin";

export type Block = { lang: string; line: number; body: string };
export type Page = {
  prose: { line: number; text: string }[];
  blocks: Block[];
};

export const git = (root: string, ...args: string[]): string =>
  execFileSync(gitBin(), args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

/** Tracked and unignored files, so a local run sees what a CI checkout will. */
export function repoFiles(root: string): string[] {
  return git(root, "ls-files", "-z", "-co", "--exclude-standard")
    .split("\0")
    .filter((f) => f !== "" && fs.existsSync(path.join(root, f)));
}

export const isDocPage = (file: string): boolean =>
  /^(docs|\.claude\/skills)\/.*\.md$/.test(file);

/** Splits a page into its lines outside code fences and its fenced blocks, quoted ones included. */
export function splitPage(text: string): Page {
  const page: Page = { prose: [], blocks: [] };
  let open: { fence: string; block: Block } | null = null;
  text.split("\n").forEach((whole, i) => {
    const raw = whole.replace(/^(?:\s{0,3}> ?)+/, "");
    const mark = /^\s*(`{3,}(?=[^`]*$)|~{3,})\s*(\S*)/.exec(raw);
    if (!open) {
      if (!mark) {
        page.prose.push({ line: i + 1, text: whole });
        return;
      }
      open = {
        fence: mark[1],
        block: { lang: mark[2], line: i + 1, body: "" },
      };
      page.blocks.push(open.block);
    } else if (mark?.[2] === "" && mark[1].startsWith(open.fence)) {
      open = null;
    } else {
      open.block.body += `${raw}\n`;
    }
  });
  return page;
}

/** A word is a whitespace-separated token with a letter or digit, outside fenced code. */
export const countWords = (page: Page): number =>
  page.prose.reduce(
    (sum, l) =>
      sum + l.text.split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length,
    0,
  );

/** One finding: an annotation on GitHub, `file:line` elsewhere. */
export function report(
  level: "error" | "notice",
  title: string,
  message: string,
  file: string,
  line = 1,
): string {
  if (!process.env.GITHUB_ACTIONS) {
    return `${level} ${file}:${line} ${title}: ${message}`;
  }
  const escaped = message
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  return `::${level} file=${file},line=${line},title=${title}::${escaped}`;
}
