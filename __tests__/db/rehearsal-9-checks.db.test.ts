/**
 * Rehearsal 9's check SQL against real Postgres: it must run, pass where the catalog is right and fail where it is not.
 * The Data API roles are created here and dropped after, since Supabase's are absent on this container.
 */
import { Client } from "pg";

import {
  EXCLUSION_PROBES,
  dataApiChecks,
  exclusionBehaviourCheck,
  exclusionCatalogCheck,
  poolerChecks,
  rolesCheck,
  searchPathCheck,
  timezoneChecks,
} from "../../scripts/db/rehearsal-9-checks";
import { assertDisposableDatabase } from "./guard";

const ROLES = ["anon", "authenticated", "service_role"];
let db: Client;

beforeAll(async () => {
  assertDisposableDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  for (const role of ROLES)
    await db.query(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`,
    );
});

afterAll(async () => {
  await db.query(
    `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${ROLES.join(", ")}`,
  );
  for (const role of ROLES) await db.query(`DROP ROLE IF EXISTS ${role}`);
  await db.end();
});

it("reads the roles of this cluster", async () => {
  const check = await rolesCheck(db);
  expect(check.detail).toContain("anon(");
  expect(check.detail).not.toContain("missing anon");
});

it("passes the Data API checks when the roles hold nothing, and fails once one table is granted", async () => {
  const clean = await dataApiChecks(db);
  expect(clean.filter((c) => c.status === "fail")).toEqual([]);
  expect(clean.map((c) => c.name)).toEqual(
    expect.arrayContaining([
      "Data API grants (catalog)",
      "anon reads Payment",
      "authenticated reads Payment",
    ]),
  );
  expect(clean.find((c) => c.name === "anon reads Payment")?.status).toBe(
    "pass",
  );

  await db.query(`GRANT SELECT ON "Payment" TO anon`);
  try {
    const granted = await dataApiChecks(db);
    expect(
      granted.filter((c) => c.status === "fail").map((c) => c.name),
    ).toEqual(["Data API grants (catalog)", "anon reads Payment"]);
  } finally {
    await db.query(`REVOKE ALL ON "Payment" FROM anon`);
  }
});

it("refuses the overlaps on both real exclusion constraints", async () => {
  for (const probe of EXCLUSION_PROBES) {
    const check = await exclusionBehaviourCheck(db, probe);
    expect(check).toMatchObject({ status: "pass" });
  }
});

it("catches an exclusion probe that is not refused", async () => {
  const probe = { ...EXCLUSION_PROBES[0], constraint: "no_such_constraint" };
  const check = await exclusionBehaviourCheck(
    db,
    probe as unknown as (typeof EXCLUSION_PROBES)[number],
  );
  expect(check.status).toBe("fail");
});

it("reads btree_gist in public as not yet moved", async () => {
  const check = await exclusionCatalogCheck(db);
  expect(check.status).toBe("fail");
  expect(check.detail).toContain("not one in extensions");
});

it("finds every function in public pinned", async () => {
  expect(await searchPathCheck(db)).toMatchObject({ status: "pass" });
});

it("runs the time zone and pooler reads", async () => {
  const zone = await timezoneChecks(db);
  expect(zone).toHaveLength(4);
  expect(zone.map((c) => c.name)).toContain("time zone: direct session");
  const pooled = await poolerChecks(db);
  expect(pooled.filter((c) => c.status === "fail")).toEqual([]);
  expect(pooled).toHaveLength(4);
});
