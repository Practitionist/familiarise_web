/**
 * The class and webinar plan list routes only read. Plans are created through
 * the planner's crud-with-plan routes, which parse their body with Zod.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe.each([
  "app/api/plans/classes/route.ts",
  "app/api/plans/webinars/route.ts",
])("%s", (rel) => {
  const source = fs.readFileSync(path.join(process.cwd(), rel), "utf8");

  it("exports GET and no write handler", () => {
    expect(source).toMatch(/export async function GET\(/);
    expect(source).not.toMatch(
      /export (async )?(function|const) (POST|PUT|PATCH|DELETE)\b/,
    );
    expect(source).not.toContain("readJsonBody");
  });
});
