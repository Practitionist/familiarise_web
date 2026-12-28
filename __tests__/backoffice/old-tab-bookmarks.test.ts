/**
 * A bookmark that named an inner view as `tab` lands on that view under `show`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

// Read as source: importing next.config.mjs loads the Sentry plugin.
const config = readFileSync(
  path.join(process.cwd(), "next.config.mjs"),
  "utf8",
);

it("translates the old tab selections before the plain page redirects", () => {
  const plain = config.indexOf('["recordings", "appointments?tab=recordings"]');
  for (const entry of [
    /\["recordings", "all", "appointments\?tab=recordings&show=all"\]/,
    /"newsletter",\s+"subscribers",\s+"announcements\?tab=newsletter&show=subscribers",/,
  ]) {
    const at = config.search(entry);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(plain);
  }
  expect(config).toContain('has: [{ type: "query", key: "tab", value: tab }]');
});
