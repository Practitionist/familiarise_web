/**
 * @vitest-environment node
 */

/**
 * Turbopack builds server source maps even when Sentry's are disabled, so a build
 * that uploads none has to turn Turbopack's off too or it exceeds the 8 GB
 * builder. Read as source: importing next.config.mjs would load the Sentry plugin.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const src = readFileSync(path.join(process.cwd(), "next.config.mjs"), "utf8");

describe("next.config.mjs build memory", () => {
  it("turns Turbopack source maps off exactly where Sentry's are off", () => {
    expect(src).toMatch(
      /\.\.\.\(SKIP_SOURCE_MAPS \? \{ turbopackSourceMaps: false \} : \{\}\)/,
    );
    expect(src).toMatch(/sourcemaps: \{\s*disable: SKIP_SOURCE_MAPS,\s*\}/);
  });

  it("has Netlify's builds release Turbopack's freed memory at once", () => {
    const toml = readFileSync(path.join(process.cwd(), "netlify.toml"), "utf8");
    expect(toml).toMatch(/^\s*MIMALLOC_PURGE_DELAY = "0"$/m);
  });
});
