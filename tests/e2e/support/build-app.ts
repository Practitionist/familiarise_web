/** Makes the app the journeys run against: migrated database, fixture, then the production build. */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

import { openDatabase } from "./database";
import { localAppEnv } from "./local-env";
import { seed } from "./seed";

const env = { ...process.env, ...localAppEnv() };

function run(binary: string, args: string[]): void {
  const { status } = spawnSync(`node_modules/.bin/${binary}`, args, {
    env,
    stdio: "inherit",
  });
  if (status !== 0) throw new Error(`${binary} ${args.join(" ")} failed`);
}

async function main(): Promise<void> {
  run("prisma", ["migrate", "deploy"]);
  const db = openDatabase();
  try {
    // The history sets no time zone, a database setting; every database must be UTC.
    await db.$executeRawUnsafe(`ALTER DATABASE ci SET timezone TO 'UTC'`);
    // Before the build: the explore pages are prerendered from these rows.
    await seed(db);
  } finally {
    await db.$disconnect();
  }
  // CI restores `.next/cache`, and its data cache still lists the previous database's experts.
  rmSync(".next/cache/fetch-cache", { recursive: true, force: true });
  run("tsx", ["scripts/ci/next-react-ping.ts"]);
  run("next", ["build", "--turbopack"]);
  run("tsx", ["scripts/ci/next-react-ping.ts", "--built"]);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
