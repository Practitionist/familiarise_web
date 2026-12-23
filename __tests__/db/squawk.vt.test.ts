/**
 * @vitest-environment node
 */

/** Squawk with .squawk.toml: the lock-risk lint ci.yaml runs on a pull request's migrations. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

const ROOT = path.join(__dirname, "..", "..");
const SQUAWK = require.resolve("squawk-cli/js/bin/squawk");
const report = z.array(z.object({ rule_name: z.string() }));
const wrap = (...body: string[]) =>
  ["BEGIN;", "SET LOCAL lock_timeout = '3s';", ...body, "COMMIT;"].join("\n");

let cwd: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fw-squawk-"));
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

/** Exit code and broken rules for one migration, run as ci.yaml runs it. */
function squawk(folder: string, sql: string) {
  const file = path.join("prisma", "migrations", folder, "migration.sql");
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), sql);
  const run = spawnSync(
    process.execPath,
    [
      SQUAWK,
      "--config",
      path.join(ROOT, ".squawk.toml"),
      "--no-error-on-unmatched-pattern",
      "--reporter",
      "json",
      file,
    ],
    { cwd, encoding: "utf8" },
  );
  const rules = run.stdout.trim()
    ? report.parse(JSON.parse(run.stdout)).map((v) => v.rule_name)
    : [];
  return { status: run.status, rules };
}

const FULL_SCAN_CHECK = wrap(
  'ALTER TABLE "t" ADD CONSTRAINT "c" CHECK ("a" > 0);',
);

describe("Squawk on a migration", () => {
  it.each([
    [
      "require-concurrent-index-creation",
      wrap('CREATE INDEX "i" ON "t" ("a");'),
    ],
    ["constraint-missing-not-valid", FULL_SCAN_CHECK],
    [
      "constraint-missing-not-valid",
      wrap(
        'ALTER TABLE "t" ADD CONSTRAINT "c" CHECK ("a" > 0) NOT VALID;',
        'ALTER TABLE "t" VALIDATE CONSTRAINT "c";',
      ),
    ],
    [
      "adding-foreign-key-constraint",
      wrap(
        'ALTER TABLE "t" ADD CONSTRAINT "f" FOREIGN KEY ("u") REFERENCES "u"("id");',
      ),
    ],
    [
      "disallowed-unique-constraint",
      wrap('ALTER TABLE "t" ADD CONSTRAINT "k" UNIQUE ("a");'),
    ],
    [
      "adding-field-with-default",
      wrap(
        'ALTER TABLE "t" ADD COLUMN "k" uuid NOT NULL DEFAULT gen_random_uuid();',
      ),
    ],
    [
      "adding-not-nullable-field",
      wrap('ALTER TABLE "t" ALTER COLUMN "a" SET NOT NULL;'),
    ],
    [
      "prefer-timestamp-tz",
      wrap('ALTER TABLE "t" ADD COLUMN "at" TIMESTAMP(3);'),
    ],
  ])("refuses %s", (rule, sql) => {
    const result = squawk("20270101000000_change", sql);
    expect(result.status).toBe(1);
    expect(result.rules).toContain(rule);
  });

  it.each([
    ["a lone CONCURRENTLY file", 'CREATE INDEX CONCURRENTLY "i" ON "t" ("a");'],
    [
      "a NOT VALID check",
      wrap('ALTER TABLE "t" ADD CONSTRAINT "c" CHECK ("a" > 0) NOT VALID;'),
    ],
    ["its later validation", wrap('ALTER TABLE "t" VALIDATE CONSTRAINT "c";')],
    [
      "an expand change",
      wrap(
        'ALTER TABLE "t" ADD COLUMN "a" INTEGER NOT NULL DEFAULT 0, ADD COLUMN "at" TIMESTAMPTZ(3);',
        'ALTER TABLE "t" ALTER COLUMN "b" DROP NOT NULL;',
        "ALTER TYPE \"Kind\" ADD VALUE 'C';",
        'UPDATE "t" SET "b" = \'x\' WHERE "b" IS NULL;',
      ),
    ],
    [
      "a new table with its indexes and keys",
      wrap(
        'CREATE TABLE "n" ("id" UUID NOT NULL, "label" VARCHAR(40), "tId" TEXT NOT NULL, CONSTRAINT "n_pkey" PRIMARY KEY ("id"));',
        'CREATE INDEX "n_tId_idx" ON "n" ("tId");',
        'ALTER TABLE "n" ADD CONSTRAINT "n_tId_fkey" FOREIGN KEY ("tId") REFERENCES "t"("id") ON DELETE CASCADE;',
      ),
    ],
  ])("passes %s", (_label, sql) => {
    expect(squawk("20270101000000_change", sql)).toEqual({
      status: 0,
      rules: [],
    });
  });

  it("leaves a drop in a _contract folder to check-migrations.ts", () => {
    const sql = wrap('ALTER TABLE "t" DROP COLUMN "a";', 'DROP TABLE "u";');
    expect(squawk("20270101000000_drop_a_contract", sql).status).toBe(0);
  });

  it("leaves a rename in a _contract folder to check-migrations.ts", () => {
    const sql = wrap(
      'ALTER TABLE "t" RENAME TO "n";',
      'ALTER TABLE "n" RENAME COLUMN "a" TO "b";',
      'ALTER TABLE "n" RENAME CONSTRAINT "t_pkey" TO "n_pkey";',
      'ALTER INDEX "t_a_idx" RENAME TO "n_b_idx";',
    );
    expect(squawk("20270101000000_rename_t_contract", sql)).toEqual({
      status: 0,
      rules: [],
    });
  });

  it("exempts the baseline folders only", () => {
    expect(squawk("0_baseline", FULL_SCAN_CHECK).status).toBe(0);
    expect(squawk("0_baseline_04_guards", FULL_SCAN_CHECK).status).toBe(0);
    expect(squawk("20270101000000_baseline", FULL_SCAN_CHECK).status).toBe(1);
  });
});
