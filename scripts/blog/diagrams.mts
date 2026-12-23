/** Draws every Mermaid fence in content/blog to public/blog/<slug>/<hash>.svg. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createProcessor } from "@mdx-js/mdx";

import {
  diagramHash,
  diagramTitle,
  mermaidFences,
} from "../../lib/blog/source";
import { parseBody, readSources } from "../../lib/content/markdown";

const MERMAID_CLI = "@mermaid-js/mermaid-cli@12.2.0";
const SYSTEM_CHROMIUM = "/opt/pw-browsers/chromium";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const OUTPUT = path.join(ROOT, "public", "blog");

// Set by npm itself, so nothing is looked up on the PATH here.
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Run this as `npm run blog:diagrams`.");

const work = mkdtempSync(path.join(tmpdir(), "blog-diagrams-"));

const config = path.join(work, "mermaid.json");
writeFileSync(
  config,
  JSON.stringify({
    theme: "neutral",
    fontFamily: "Arial, Helvetica, sans-serif",
  }),
);

const useSystemChromium = existsSync(SYSTEM_CHROMIUM);
const env = {
  ...process.env,
  ...(useSystemChromium ? { PUPPETEER_SKIP_DOWNLOAD: "1" } : {}),
};
const puppeteerArgs: string[] = [];
if (useSystemChromium) {
  const puppeteer = path.join(work, "puppeteer.json");
  writeFileSync(
    puppeteer,
    JSON.stringify({
      executablePath: SYSTEM_CHROMIUM,
      args: ["--no-sandbox"],
    }),
  );
  puppeteerArgs.push("--puppeteerConfigFile", puppeteer);
}

const wanted = new Set<string>();
const failures: string[] = [];

for (const source of readSources(path.join(ROOT, "content", "blog"))) {
  mermaidFences(parseBody(source, createProcessor)).forEach((fence, index) => {
    const label = `${source.file}: diagram ${index + 1} (${diagramTitle(fence) ?? "no accTitle"})`;
    const target = path.join(OUTPUT, source.slug, `${diagramHash(fence)}.svg`);
    wanted.add(target);
    if (existsSync(target)) return;

    const input = path.join(work, "diagram.mmd");
    writeFileSync(input, fence);
    mkdirSync(path.dirname(target), { recursive: true });
    try {
      execFileSync(
        process.execPath,
        [
          npmCli,
          "exec",
          "--yes",
          `--package=${MERMAID_CLI}`,
          "--",
          "mmdc",
          "--input",
          input,
          "--output",
          target,
          "--backgroundColor",
          "white",
          "--configFile",
          config,
          ...puppeteerArgs,
        ],
        { env, stdio: ["ignore", "ignore", "pipe"] },
      );
      console.log(`drew ${label}`);
    } catch (error) {
      failures.push(`${label}\n${String(error)}`);
    }
  });
}

if (existsSync(OUTPUT)) {
  for (const slug of readdirSync(OUTPUT, { withFileTypes: true })) {
    if (!slug.isDirectory()) continue;
    const folder = path.join(OUTPUT, slug.name);
    for (const name of readdirSync(folder)) {
      const file = path.join(folder, name);
      if (/^[0-9a-f]{12}\.svg$/.test(name) && !wanted.has(file)) {
        rmSync(file);
        console.log(`removed ${path.relative(ROOT, file)}`);
      }
    }
  }
}

rmSync(work, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exitCode = 1;
}
