/** @vitest-environment node */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { historyObjects } from "@/scripts/ci/check-db-sidecars";
import { unexpectedLiveDrift } from "@/scripts/ci/check-db-live-drift";

function history(folders: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-objects-"));
  for (const [name, sql] of Object.entries(folders)) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, "migration.sql"), sql);
  }
  return dir;
}

const names = (dir: string) =>
  historyObjects(dir)
    .map((o) => `${o.kind} ${o.name}`)
    .sort();

describe("historyObjects", () => {
  it("declares what the history creates, minus what a later migration drops or renames", () => {
    const dir = history({
      "0_a": `BEGIN;
        CREATE TABLE "T" (id int);
        ALTER TABLE "T" ADD CONSTRAINT "t_pos" CHECK (id > 0);
        CREATE UNIQUE INDEX "t_one" ON "T" (id) NULLS NOT DISTINCT;
        CREATE INDEX "t_old" ON "T" (id);
        CREATE TRIGGER t_guard BEFORE UPDATE ON "T" FOR EACH ROW EXECUTE FUNCTION f();
        COMMIT;`,
      "1_b": `BEGIN;
        DROP INDEX IF EXISTS "t_one";
        ALTER INDEX "t_old" RENAME TO "t_new";
        ALTER TABLE "T" DROP CONSTRAINT IF EXISTS "t_pos";
        DROP TRIGGER IF EXISTS t_guard ON "T";
        CREATE TRIGGER t_guard BEFORE UPDATE ON "T" FOR EACH ROW EXECUTE FUNCTION f();
        COMMIT;`,
    });
    expect(names(dir)).toEqual(["index t_new", "trigger t_guard"]);
  });

  it("forgets the constraints, indexes and triggers of a dropped table", () => {
    const dir = history({
      "0_a": `CREATE TABLE "T" (id int);
        ALTER TABLE "T" ADD CONSTRAINT "t_pos" CHECK (id > 0);
        CREATE INDEX "t_idx" ON "T" (id);
        CREATE TRIGGER t_guard AFTER INSERT OR UPDATE ON "T" FOR EACH ROW EXECUTE FUNCTION f();
        CREATE INDEX "u_idx" ON "U" (id);`,
      "1_b_contract": `DROP TABLE "T";`,
    });
    expect(names(dir)).toEqual(["index u_idx"]);
  });

  it("reads the committed history, money guards included", () => {
    const declared = historyObjects().map((o) => o.name);
    expect(declared).toEqual(
      expect.arrayContaining([
        "ledger_txn_balanced",
        "payment_legs_sum_to_amount",
        "occurrence_no_confirmed_overlap",
        // Dropped and added again by a later migration, so it is still in place.
        "mentorship_sessions_dropped_by_expert_range",
      ]),
    );
  });
});

describe("unexpectedLiveDrift", () => {
  it("tolerates only the drop of a NULLS NOT DISTINCT index the history created", () => {
    const dir = history({
      "0_a": `CREATE UNIQUE INDEX "t_one" ON "T" (a, b) NULLS NOT DISTINCT;
        CREATE INDEX "t_plain" ON "T" (a);`,
    });
    const plan = [
      "-- DropIndex",
      'DROP INDEX "t_one";',
      "-- DropIndex",
      'DROP INDEX "t_plain";',
      "-- AlterTable",
      'ALTER TABLE "T" ADD COLUMN "c" INTEGER;',
    ].join("\n");
    expect(unexpectedLiveDrift(plan, dir)).toEqual([
      'DROP INDEX "t_plain"',
      'ALTER TABLE "T" ADD COLUMN "c" INTEGER',
    ]);
  });
});
