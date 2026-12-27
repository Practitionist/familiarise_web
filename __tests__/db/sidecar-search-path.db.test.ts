/** Every sidecar function resolves names in public, whatever the caller's search_path holds. */
import { expect, it } from "vitest";
import { Client } from "pg";
import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";

const PINNED = "search_path=public, pg_temp";
const SHADOW_ID = "01a25518-8500-7000-8000-000000000001";

it("every plpgsql and sql function in public pins search_path to public, pg_temp", async () => {
  const functions = await prisma.$queryRaw<
    { name: string; config: string[] | null }[]
  >`
    SELECT p.proname AS name, p.proconfig AS config
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
    JOIN pg_language l ON l.oid = p.prolang AND l.lanname IN ('plpgsql', 'sql')
    ORDER BY p.proname
  `;
  expect(functions.length).toBeGreaterThan(0);
  expect(
    functions
      .filter((f) => !(f.config ?? []).includes(PINNED))
      .map((f) => f.name),
  ).toEqual([]);
});

it("a session temp table cannot stand in for a table a sidecar function reads", async () => {
  assertDisposableDatabase();
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    // Temp tables come first on the default path; this one claims a payment of 5 paise with no legs.
    await client.query(
      `CREATE TEMP TABLE "Payment" ("id" uuid PRIMARY KEY, "amountPaise" bigint)`,
    );
    await client.query(`INSERT INTO "Payment" VALUES ('${SHADOW_ID}', 5)`);
    await expect(
      client.query(`SELECT assert_payment_legs_ok('${SHADOW_ID}')`),
    ).resolves.toBeDefined();
  } finally {
    await client.end();
  }
});
