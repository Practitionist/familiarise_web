/**
 * Read-only: the database DIRECT_URL names must match prisma/schema.prisma.
 *
 * Runs `prisma migrate diff` (no writes) and fails on any planned statement other than
 * the drop of a NULLS NOT DISTINCT unique index the migration history created, which
 * the schema cannot declare. A fix is a new migration, never a hand-applied change.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  MIGRATIONS_DIR,
  migrationFolders,
  nullsNotDistinctIndexes,
  unexpectedDiff,
} from "./check-migrations";

const ROOT = path.join(__dirname, "..", "..");

/** The planned statements the migration history does not explain. */
export function unexpectedLiveDrift(
  plan: string,
  dir: string = MIGRATIONS_DIR,
): string[] {
  const history = migrationFolders(dir).map((folder) =>
    fs.readFileSync(path.join(dir, folder, "migration.sql"), "utf8"),
  );
  return unexpectedDiff(plan, nullsNotDistinctIndexes(history));
}

function main(): void {
  // prisma.config.ts reads only DIRECT_URL; without it the diff targets a placeholder.
  if (!process.env.DIRECT_URL) {
    console.error("::error title=DB drift check::DIRECT_URL is not set");
    process.exit(1);
  }
  const plan = execFileSync(
    path.join(ROOT, "node_modules", ".bin", "prisma"),
    [
      "migrate",
      "diff",
      "--from-config-datasource",
      "--to-schema",
      path.join(ROOT, "prisma", "schema.prisma"),
      "--script",
    ],
    { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

  const unexpected = unexpectedLiveDrift(plan);
  if (unexpected.length === 0) {
    console.log("check-db-live-drift: ok — the database matches the schema");
    return;
  }
  for (const s of unexpected) {
    console.error(`::error title=Unexpected live DB drift::${s}`);
  }
  console.error(
    `check-db-live-drift: ${unexpected.length} unexpected statement(s). Find what changed the database outside the migration history, and fix it with a new migration.`,
  );
  process.exit(1);
}

if (process.argv[1] && /check-db-live-drift/.test(process.argv[1])) main();
