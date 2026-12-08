/**
 * @jest-environment node
 */

/** Every prisma/sql statement lands in exactly one planned cutover migration, and the rendered ones pass the gate. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { lintHistory } from "@/scripts/ci/check-migrations";
import {
  placeStatements,
  planProblems,
  renderMigrations,
  SQL_DIR,
} from "@/scripts/db/cutover-migration-plan";

/** A copy of today's prisma/sql with `extra` files written over it. */
function sqlDirWith(extra: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cutover-plan-"));
  fs.cpSync(SQL_DIR, dir, { recursive: true });
  for (const [file, sql] of Object.entries(extra))
    fs.writeFileSync(path.join(dir, file), sql);
  return dir;
}

it("places every statement of today's sidecars in exactly one planned migration", () => {
  expect(planProblems()).toEqual([]);
});

it("fails a new sidecar file, or a statement on a table no migration takes", () => {
  const dir = sqlDirWith({
    "new-guard.sql":
      'ALTER TABLE "Payment" ADD CONSTRAINT "p_chk" CHECK (true);\n-- SPLIT\nALTER TABLE "Unplanned" ADD CONSTRAINT "u_chk" CHECK (true);',
  });
  expect(planProblems(dir)).toEqual([
    expect.stringMatching(
      /^new-guard\.sql statement 1 \(relation:Unplanned\) lands in 0 planned migrations/,
    ),
  ]);
  expect(
    placeStatements(dir).find((p) => p.file === "new-guard.sql")?.folders,
  ).toEqual(["0_baseline_05_payment_guards"]);
});

it("fails an arriving file once it exists, until the plan stops listing it as arriving", () => {
  expect(
    planProblems(
      sqlDirWith({ "uuidv7.sql": "CREATE FUNCTION public.uuidv7() …" }),
    ),
  ).toEqual(["uuidv7.sql has arrived; remove it from ARRIVING_FILES"]);
});

it("renders migrations the DDL gate accepts: wrapped, pinned, expand-only", () => {
  const rendered = renderMigrations();
  expect(rendered.map((m) => m.folder)).toContain(
    "0_baseline_05_payment_guards",
  );
  expect(lintHistory(rendered, [])).toEqual([]);
});
