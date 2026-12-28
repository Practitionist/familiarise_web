/**
 * CI ratchet: every ```mermaid block in a docs or skills page changed against a base parses.
 *
 *   check-docs-diagrams.ts <base-ref | all> [parser-dir] [--count]
 *
 * `mermaid` is not a dependency: `parser-dir` is a folder it was installed into
 * with `npm install --prefix`. Without one, the check only says how to get it.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { git, isDocPage, repoFiles, report, splitPage } from "./docs-markdown";

const fn = <T>() => z.custom<T>((v) => v instanceof Function);
const jsdomModule = z.object({
  JSDOM: fn<new (html: string) => { window: { document: unknown } }>(),
});
const mermaidModule = z.object({
  default: z.object({ parse: fn<(code: string) => Promise<unknown>>() }),
});

function changedDiagrams(root: string, base: string) {
  const list = (...args: string[]) => git(root, ...args, "-z").split("\0");
  const files =
    base === "all"
      ? repoFiles(root)
      : [
          ...list(
            "diff",
            "--name-only",
            "--diff-filter=ACMR",
            "--merge-base",
            base,
          ),
          ...list("ls-files", "--others", "--exclude-standard"),
        ];
  return files.filter(isDocPage).flatMap((file) =>
    splitPage(fs.readFileSync(path.join(root, file), "utf8"))
      .blocks.filter((b) => b.lang === "mermaid")
      .map((block) => ({ file, ...block })),
  );
}

/** The parser needs a DOM in place before it is imported. */
async function loadParser(dir: string) {
  const { JSDOM } = jsdomModule.parse(createRequire(__filename)("jsdom"));
  const { window } = new JSDOM("");
  Object.assign(globalThis, { window, document: window.document });
  const entry = path.resolve(dir, "node_modules/mermaid/dist/mermaid.core.mjs");
  const loaded: unknown = await import(pathToFileURL(entry).href);
  const { default: mermaid } = mermaidModule.parse(loaded);
  return (code: string) => mermaid.parse(code);
}

async function main(): Promise<void> {
  const [base, dir] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (!base) throw new Error("usage: check-docs-diagrams.ts <base-ref> [dir]");
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
  const blocks = changedDiagrams(root, base);
  if (process.argv.includes("--count")) return console.log(blocks.length);

  const summary = `check-docs-diagrams: ${blocks.length} mermaid blocks in pages changed against ${base}`;
  if (blocks.length === 0) return console.log(summary);
  if (!dir) {
    return console.log(
      `${summary}, not parsed. To parse them:\n` +
        `  cp -R scripts/ci/diagram-parser /tmp/ && npm ci --prefix /tmp/diagram-parser --ignore-scripts\n` +
        `  npx tsx scripts/ci/check-docs-diagrams.ts ${base} /tmp/diagram-parser`,
    );
  }

  const parse = await loadParser(dir);
  let broken = 0;
  for (const { file, line, body } of blocks) {
    try {
      await parse(body);
    } catch (error) {
      broken += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.log(report("error", "docs diagram", message, file, line));
    }
  }
  console.log(`${summary}, ${broken} broken`);
  if (broken > 0) process.exitCode = 1;
}

if (process.argv[1] && /check-docs-diagrams/.test(process.argv[1])) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
