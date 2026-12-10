/**
 * Scratch renderer for the rehearsals: the planned migrations, plus one extra folder for every
 * sidecar statement the plan has not yet placed (the plan lags the baseline branch's sidecars).
 * Prints the number of unplaced statements and the stale `takes` keys, so a rehearsal can report them.
 *
 * Usage: tsx scripts/dev/cutover-rehearsals/render-scratch.ts <out-dir>
 */
import fs from "node:fs";
import path from "node:path";

import {
  placeStatements,
  planProblems,
  renderMigrations,
} from "../../db/cutover-migration-plan";

const out = process.argv[2];
if (!out) {
  console.error("usage: tsx render-scratch.ts <out-dir>");
  process.exit(1);
}

const write = (folder: string, sql: string) => {
  fs.mkdirSync(path.join(out, folder), { recursive: true });
  fs.writeFileSync(path.join(out, folder, "migration.sql"), sql);
};

for (const { folder, sql } of renderMigrations()) write(folder, sql);

const unplaced = placeStatements().filter((p) => p.folders.length === 0);
if (unplaced.length > 0) {
  const body = unplaced.map((p) => `${p.statement.trim()};`);
  write(
    "0_baseline_03a_unplaced",
    [
      "-- Scratch only: statements the plan does not place yet.",
      "BEGIN;",
      "SET LOCAL lock_timeout = '3s';",
      ...body,
      "COMMIT;",
      "",
    ].join("\n"),
  );
}
const problems = planProblems();
console.log(
  `render-scratch: ${unplaced.length} unplaced statements in 0_baseline_03a_unplaced; ${problems.length} plan problems`,
);
