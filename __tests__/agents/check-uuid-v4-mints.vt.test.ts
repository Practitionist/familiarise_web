/** @vitest-environment node */
import { expect, it } from "vitest";
import {
  countV4Mints,
  findV4Violations,
  isScanned,
  scanRepo,
} from "@/scripts/ci/check-uuid-v4-mints";

const LISTED = {
  "lib/locks.ts": { count: 1, why: "lock token" },
};

it("refuses a random v4 row id in a file off the list", () => {
  const files = new Map([
    ["lib/locks.ts", "const token = crypto.randomUUID();"],
    ["lib/orders.ts", "await tx.order.create({ data: { id: randomUUID() } });"],
  ]);
  expect(findV4Violations(files, LISTED)).toEqual([
    expect.stringMatching(/^lib\/orders\.ts: 1 random v4 call\(s\), 0 allowed/),
  ]);
});

it("refuses a second mint in a listed file, and gen_random_uuid() in SQL", () => {
  const files = new Map([
    ["lib/locks.ts", "const a = randomUUID();\nconst b = randomUUID();"],
    ["prisma/sql/x.sql", "INSERT INTO t (id) VALUES (gen_random_uuid());"],
  ]);
  expect(findV4Violations(files, LISTED)).toEqual([
    expect.stringMatching(/^lib\/locks\.ts: 2 random v4 call\(s\), 1 allowed/),
    expect.stringMatching(/^prisma\/sql\/x\.sql: 1 random v4/),
  ]);
});

it("does not count a mention inside a comment, and flags a stale entry", () => {
  const files = new Map([
    [
      "lib/orders.ts",
      "// never randomUUID() here\n/** nor gen_random_uuid() */",
    ],
    ["prisma/sql/x.sql", "-- not gen_random_uuid()\nSELECT uuidv7();"],
  ]);
  expect(countV4Mints("lib/orders.ts", files.get("lib/orders.ts")!)).toBe(0);
  expect(findV4Violations(files, LISTED)).toEqual([
    expect.stringMatching(/^lib\/locks\.ts: listed .* but not scanned/),
  ]);
});

it("skips a block comment across lines and counts code after one closes", () => {
  const source = [
    "{/* a note that names",
    "   randomUUID() on a line without a star */}",
    "const a = /* inline */ randomUUID();",
    'const glob = "src/**/*.ts"; const b = randomUUID();',
  ].join("\n");
  expect(countV4Mints("lib/x.tsx", source)).toBe(2);
});

it("scans application code and SQL, not tests or docs", () => {
  expect(isScanned("lib/ids/new-id.ts")).toBe(true);
  expect(isScanned("prisma/sql/uuidv7.sql")).toBe(true);
  expect(isScanned("__tests__/lib/new-id.vt.test.ts")).toBe(false);
  expect(isScanned("docs/decisions/x.md")).toBe(false);
});

it("finds the repository clean", () => {
  expect(findV4Violations(scanRepo())).toEqual([]);
});
