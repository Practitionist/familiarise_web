/**
 * Builds a fresh database on this machine from the current checkout's migrations, so the
 * owner can check a schema pull request's UI before it merges. It creates the database,
 * runs `prisma migrate deploy` and `scripts/ci/check-db-sidecars.ts`, then prints the seed
 * and `next dev` commands; it runs neither. Refuses any server that is not on this machine.
 *
 * Usage: DIRECT_URL=postgresql://postgres:postgres@localhost:5432/postgres npm run db:schema-pr-local [-- <database-name>]
 */
import "dotenv/config";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { Client } from "pg";

import { localMigrateRefusal } from "../ci/database-target";
import { gitBin } from "../ci/git-bin";

const NAME = /^[a-z][a-z0-9_]{0,62}$/;

export type LocalDatabasePlan =
  { refusal: string } | { refusal: null; name: string; url: string };

/** The database to create beside the server `directUrl` names, or why that may not be done. */
export function localDatabasePlan(
  directUrl: string | undefined,
  requested: string | undefined,
  branch: string,
): LocalDatabasePlan {
  const refusal = localMigrateRefusal({ DIRECT_URL: directUrl });
  if (refusal || !directUrl)
    return { refusal: refusal ?? "DIRECT_URL is not set" };
  const slug = branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const name = requested ?? `fw_pr_${slug}`.slice(0, 63).replace(/_+$/, "");
  if (!NAME.test(name))
    return {
      refusal: `${name} is not a database name: lowercase letters, digits and underscores, at most 63, starting with a letter; refusing`,
    };
  const next = new URL(directUrl);
  next.pathname = `/${name}`;
  const url = next.toString();
  const again = localMigrateRefusal({ DIRECT_URL: url });
  return again ? { refusal: again } : { refusal: null, name, url };
}

function run(bin: string, args: string[], env: Record<string, string>): number {
  const root = path.join(__dirname, "..", "..");
  const result = spawnSync(path.join(root, "node_modules", ".bin", bin), args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
  return result.status ?? 1;
}

/** The checked-out branch, which names the database. */
export function currentBranch(): string {
  return (
    spawnSync(gitBin(), ["rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
    }).stdout.trim() || "checkout"
  );
}

async function main(): Promise<number> {
  const plan = localDatabasePlan(
    process.env.DIRECT_URL,
    process.argv[2],
    currentBranch(),
  );
  if (plan.refusal !== null) {
    console.error(`db:schema-pr-local: ${plan.refusal}`);
    return 1;
  }
  const { name, url } = plan;

  const admin = new Client({ connectionString: process.env.DIRECT_URL });
  await admin.connect();
  try {
    const taken = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    if (taken.rowCount) {
      console.error(
        `db:schema-pr-local: database ${name} already exists; drop it (dropdb ${name}) or pass another name`,
      );
      return 1;
    }
    // The name passed NAME, so quoting it is safe; CREATE DATABASE takes no parameter.
    await admin.query(`CREATE DATABASE "${name}"`);
    // Migrations do not set the zone; check-db-sidecars fails on a database that is not UTC.
    await admin.query(`ALTER DATABASE "${name}" SET timezone TO 'UTC'`);
  } finally {
    await admin.end();
  }

  const env = { DIRECT_URL: url, DATABASE_URL: url, SHADOW_DATABASE_URL: "" };
  const deployed = run("prisma", ["migrate", "deploy"], env);
  if (deployed !== 0) {
    console.error(
      `db:schema-pr-local: migrate deploy failed; drop ${name} and retry`,
    );
    return deployed;
  }
  const checked = run("tsx", ["scripts/ci/check-db-sidecars.ts"], env);
  if (checked !== 0) return checked;

  const host = new URL(url).hostname;
  console.log(`
Database ${name} is built from this checkout's migrations. Now, in this checkout:

  export DIRECT_URL='${url}'
  export DATABASE_URL="$DIRECT_URL"
  SEED_TARGET_CONFIRM=${host} npm run db:seed:small
  npm run dev

When done: dropdb ${name}`);
  return 0;
}

if (process.argv[1] && /schema-pr-local-db\.ts$/.test(process.argv[1])) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(
        `db:schema-pr-local: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    },
  );
}
