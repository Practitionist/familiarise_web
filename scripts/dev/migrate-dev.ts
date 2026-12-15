/**
 * `prisma migrate dev` against a database on this machine only: it can reset what it
 * reaches. Reads `.env` as prisma.config.ts does; a shell value wins over the file.
 *
 * Usage: DIRECT_URL=postgresql://postgres:postgres@localhost:5432/fw npm run db:migrate:dev -- --create-only --name <what>
 */
import "dotenv/config";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { localMigrateRefusal } from "../ci/database-target";

const { DIRECT_URL, DATABASE_URL, SHADOW_DATABASE_URL } = process.env;
const args = process.argv.slice(2);
const refusal = localMigrateRefusal(
  { DIRECT_URL, DATABASE_URL, SHADOW_DATABASE_URL },
  args,
);
if (refusal) {
  console.error(`db:migrate:dev: ${refusal}`);
  process.exit(1);
}

const prisma = path.join(
  __dirname,
  "..",
  "..",
  "node_modules",
  ".bin",
  "prisma",
);
const run = spawnSync(prisma, ["migrate", "dev", ...args], {
  stdio: "inherit",
});
process.exit(run.status ?? 1);
