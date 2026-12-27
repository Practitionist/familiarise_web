/**
 * @vitest-environment node
 */

/**
 * sharp and @img stay in the traced output unless the host serves
 * /_next/image from its own CDN (Netlify, Vercel). Read as source: importing
 * next.config.mjs would load the Sentry webpack plugin.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const src = readFileSync(path.join(process.cwd(), "next.config.mjs"), "utf8");
const excludes = /outputFileTracingExcludes:\s*\{([\s\S]*?)\n\s{2}\},/
  .exec(src)?.[1]
  ?.replace(/^\s*\/\/.*$/gm, "");

describe("next.config.mjs sharp tracing exclusion", () => {
  it("finds the block it guards", () => {
    expect(excludes).toMatch(/node_modules\/typescript\/\*\*/);
  });

  it("lists sharp and @img only behind the Netlify or Vercel check", () => {
    const conditional =
      /\.\.\.\(process\.env\.NETLIFY === "true" \|\| process\.env\.VERCEL === "1"\s*\?\s*\[([^\]]*)\]\s*:\s*\[\]\)/.exec(
        excludes ?? "",
      )?.[1];
    expect(conditional).toContain('"node_modules/sharp/**"');
    expect(conditional).toContain('"node_modules/@img/**"');
    const unconditional = (excludes ?? "").replace(
      /\.\.\.\(process\.env\.NETLIFY[\s\S]*?\[\]\)/,
      "",
    );
    expect(unconditional).not.toMatch(/sharp|@img/);
  });
});
