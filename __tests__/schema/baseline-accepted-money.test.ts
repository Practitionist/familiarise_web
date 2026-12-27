/**
 * @vitest-environment node
 *
 * The money accepted items on the cutover baseline, read from the schema, the
 * sidecar and the money-column guard: the refund's seat decision is a column,
 * and a discount code's value is basis points or paise, never one number that
 * means either.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.join(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const schema = read("prisma/schema.prisma");

function field(model: string, name: string): string | undefined {
  const start = schema.indexOf(`model ${model} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return schema
    .slice(start, schema.indexOf("\n}", start))
    .split("\n")
    .find((l) => l.trim().split(/\s+/)[0] === name);
}

describe("AC-B1: Refund.endsSeat", () => {
  it("is a nullable column", () => {
    expect(field("Refund", "endsSeat")).toMatch(/endsSeat\s+Boolean\?/);
  });
});

describe("AC-D2: DiscountCode value split", () => {
  it("carries percentBps and amountPaise, and no discountValue", () => {
    expect(field("DiscountCode", "discountValue")).toBeUndefined();
    expect(field("DiscountCode", "percentBps")).toMatch(/percentBps\s+Int\?/);
    expect(field("DiscountCode", "amountPaise")).toMatch(
      /amountPaise\s+BigInt\?/,
    );
  });

  it("the sidecar CHECK ties each value to its type", () => {
    const sql = read("prisma/sql/check-constraints.sql");
    expect(sql).toContain('ADD CONSTRAINT "discount_code_value_matches_type"');
  });

  it("the money-column guard allowlists nothing", () => {
    const guard = read("scripts/ci/check-money-columns.ts");
    const list = guard.slice(
      guard.indexOf("ALLOWLIST = new Set<string>(["),
      guard.indexOf("]);", guard.indexOf("ALLOWLIST")),
    );
    expect(list).not.toMatch(/"[A-Za-z]+\.[A-Za-z]+"/);
  });
});
