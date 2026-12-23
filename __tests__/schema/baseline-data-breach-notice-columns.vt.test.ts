/**
 * @vitest-environment node
 */

/**
 * The backoffice breach routes record the mode and content of the DPDP Rule
 * 7(1) notice to Data Principals. Both columns stay in the baseline because
 * the routes write them.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const SCHEMA = readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8");

function dataBreachBody(): string {
  const match = /^model DataBreach \{\n([\s\S]*?)\n\}/m.exec(SCHEMA);
  if (match === null) throw new Error("model DataBreach is not declared");
  return match[1];
}

describe("DataBreach principal-notice columns", () => {
  it("declares the channel as an optional string", () => {
    expect(dataBreachBody()).toMatch(
      /^\s{2}principalNotificationChannel\s+String\?(\s|$)/m,
    );
  });

  it("declares the note as an optional text column", () => {
    expect(dataBreachBody()).toMatch(
      /^\s{2}principalNotificationNote\s+String\?\s+@db\.Text\b/m,
    );
  });

  it("is read and written by the breach routes", () => {
    const list = readFileSync(
      path.join(ROOT, "app/api/admin/data-breaches/route.ts"),
      "utf8",
    );
    const detail = readFileSync(
      path.join(ROOT, "app/api/admin/data-breaches/[breachId]/route.ts"),
      "utf8",
    );
    expect(list).toContain("principalNotificationChannel");
    expect(detail).toContain("principalNotificationChannel");
    expect(detail).toContain("principalNotificationNote");
  });
});
