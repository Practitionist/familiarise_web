/**
 * @vitest-environment node
 */

/**
 * A faked Prisma accepts a query the database would refuse, so new tests of
 * stored rows belong in `__tests__/db`. This holds the number of unit suites
 * that fake `lib/prisma` where it is; docs/testing/vitest.md says what to write.
 */

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

const TESTS = path.join(__dirname, "..");

/** Lower it when a suite stops faking Prisma; never raise it. */
const LIMIT = 1063;

const FAKES_PRISMA =
  /\bvi\s*\.\s*(?:mock|doMock)\(\s*(?:import\(\s*)?["'][^"']*\blib\/prisma["']/;

const suites = readdirSync(TESTS, { recursive: true, encoding: "utf8" })
  .map((file) => file.split(path.sep).join("/"))
  .filter((file) => /\.test\.tsx?$/.test(file) && !file.startsWith("db/"));

it("no new unit suite fakes the database", () => {
  const faking = suites.filter((file) =>
    FAKES_PRISMA.test(readFileSync(path.join(TESTS, file), "utf8")),
  );
  expect(
    faking.length,
    "Another unit suite fakes lib/prisma. Test stored rows on the real Postgres in __tests__/db instead.",
  ).toBeLessThanOrEqual(LIMIT);
});

it.each([
  ['vi.mock("../../lib/prisma", () => ({}))', true],
  ['vi.mock(\n  "@/lib/prisma",\n  factory)', true],
  ['vi.doMock("../../lib/prisma", factory)', true],
  ['vi.mock(import("@/lib/prisma"), factory)', true],
  ['vi.mock("../../lib/prisma-extensions", factory)', false],
  ['import prisma from "@/lib/prisma"', false],
])("reads %j as a fake: %s", (source, isFake) => {
  expect(FAKES_PRISMA.test(source)).toBe(isFake);
});
