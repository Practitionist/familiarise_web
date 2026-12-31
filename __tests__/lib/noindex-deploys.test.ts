/** @vitest-environment node */
/** Only the production deploy may be indexed. Asks the real `next.config.mjs`, in its own process as a build does. */
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

function robotsHeaders(context: string | undefined): string[] {
  const script = `
    const { default: config } = await import("./next.config.mjs");
    const rules = await config.headers();
    console.log("RULES" + JSON.stringify(rules.flatMap((rule) =>
      rule.headers.filter((h) => h.key === "X-Robots-Tag").map((h) => rule.source + " " + h.value))));
  `;
  const { CONTEXT: _, ...env } = process.env;
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { env: { ...env, ...(context && { CONTEXT: context }) }, encoding: "utf8" },
  );
  return JSON.parse(out.slice(out.indexOf("RULES") + 5)) as string[];
}

it.each(["deploy-preview", "branch-deploy"])(
  "a %s tells crawlers to keep every page out",
  (context) => {
    expect(robotsHeaders(context)).toEqual(["/(.*) noindex, nofollow"]);
  },
  30_000,
);

it.each(["production", undefined])(
  "a build in context %s says nothing",
  (context) => {
    expect(robotsHeaders(context)).toEqual([]);
  },
  30_000,
);
