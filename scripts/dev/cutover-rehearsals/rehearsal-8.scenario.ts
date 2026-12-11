/**
 * Rehearsal 8: the same key reads and writes through the application's own Prisma client, once on a UTC
 * session and once on an Asia/Kolkata session, on a migration-built, seeded database. The zone is set by
 * REH_ZONE; the app's pool normally refuses any zone but UTC, so this file swaps that one function to reach
 * the other zone, which is the only way the application can. Results go to the JSON file named by REH_RESULT.
 *
 * Not a jest test file by name: scripts/dev/cutover-rehearsals/08-time-zone.sh runs it with
 * `jest -c jest.db.config.ts --testMatch <this file>`.
 */
import { newId } from "../../../lib/ids/new-id";
import { writeFileSync } from "node:fs";

jest.mock("../../../lib/redis", () => ({
  ...jest.requireActual("../../../lib/redis"),
  acquireLock: jest.fn(async () => "tok"),
  releaseLock: jest.fn(async () => undefined),
  isMockRedis: jest.fn(() => false),
  checkRedisHealth: jest.fn(async () => true),
}));

import type basePrisma from "../../../lib/prisma";

const NOW = new Date("2026-12-10T20:30:00.000Z"); // 02:00 IST on the 11th: the two zones disagree on the day
const INSTANT = new Date("2026-12-02T20:00:00.000Z");
const results: Record<string, unknown> = {};
const json = (v: unknown) =>
  JSON.parse(
    JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? Number(x) : x)),
  );

afterAll(() => {
  writeFileSync(
    process.env.REH_RESULT ?? "/dev/null",
    JSON.stringify(results, null, 1),
  );
});

it("reads and writes the same data in this session's zone", async () => {
  // The tier's setup has already built the shared client on a UTC pool, so a fresh module registry
  // is loaded behind one swapped function: the pool config. REH_ZONE unset keeps the application's own.
  jest.doMock("../../../lib/db/utc-session", () => {
    const actual = jest.requireActual("../../../lib/db/utc-session");
    return {
      ...actual,
      utcPoolConfig: (config: object) =>
        process.env.REH_ZONE
          ? {
              ...actual.utcPoolConfig(config),
              options: `-c timezone=${process.env.REH_ZONE}`,
            }
          : actual.utcPoolConfig(config),
    };
  });
  // lib/prisma reuses globalThis.prisma outside production, so the shared client is dropped first.
  delete (globalThis as { prisma?: unknown }).prisma;
  jest.resetModules();
  const fresh = <T extends object>(path: string) => jest.requireActual<T>(path);
  const prisma = fresh<{ default: typeof basePrisma }>(
    "../../../lib/prisma",
  ).default;
  const { readPendingAges } = fresh<
    typeof import("../../../lib/cron/pending-ages")
  >("../../../lib/cron/pending-ages");
  const { getConsultantMonthlyEarnings } = fresh<
    typeof import("../../../lib/data/consultant-earnings-analytics")
  >("../../../lib/data/consultant-earnings-analytics");
  const { getOrgAnalytics } = fresh<
    typeof import("../../../lib/data/org-analytics")
  >("../../../lib/data/org-analytics");
  const { defaultMetricsEnvironment, readJobRunMetrics } = fresh<
    typeof import("../../../lib/backoffice/job-run-metrics")
  >("../../../lib/backoffice/job-run-metrics");

  results.requestedZone = process.env.REH_ZONE ?? "(the real pool)";
  results.session = (
    await prisma.$queryRaw<
      { tz: string }[]
    >`SELECT current_setting('TimeZone') AS tz`
  )[0].tz;
  results.serverDefaultForThisDatabase = (
    await prisma.$queryRaw<
      { s: string }[]
    >`SELECT coalesce((SELECT array_to_string(setconfig, ',') FROM pg_db_role_setting WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) AND setrole = 0), 'none') AS s`
  )[0].s;
  const refusal = (() => {
    try {
      jest.requireActual("../../../lib/db/utc-session").utcPoolConfig({
        connectionString:
          "postgresql://u:p@localhost:5432/d?options=-c%20timezone%3DAsia%2FKolkata",
      });
      return "accepted";
    } catch (error) {
      return `refused: ${(error as Error).message.slice(0, 80)}`;
    }
  })();
  results.urlOptionKolkata = refusal;

  // Naked SQL: the constructs whose answer follows the session zone.
  const naked = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT ('2026-12-02 20:00:00+00'::timestamptz)::date::text AS day_of_instant,
           ('2026-12-02 20:00:00+00'::timestamptz)::text AS rendered,
           date_trunc('day', '2026-12-02 20:00:00+00'::timestamptz)::text AS truncated,
           to_char('2026-12-02 20:00:00+00'::timestamptz, 'YYYY-MM-DD HH24:MI') AS formatted,
           extract(epoch FROM '2026-12-02 20:00:00+00'::timestamptz)::text AS epoch`;
  results.nakedSql = json(naked[0]);

  // A Date bound as a parameter: does the instant survive the round trip?
  const echoed = await prisma.$queryRaw<{ ep: string }[]>`
    SELECT extract(epoch FROM ${INSTANT}::timestamptz)::text AS ep`;
  results.dateParamEpochMinusInstantSeconds =
    Number(echoed[0].ep) - INSTANT.getTime() / 1000;

  // Write a Date through Prisma, read it back through Prisma and as epoch seconds.
  const id = newId();
  await prisma.user.create({
    data: {
      id,
      name: "Rehearsal 8",
      email: `${id}@rehearsal.example.invalid`,
      createdAt: INSTANT,
    },
  });
  const back = await prisma.user.findUniqueOrThrow({
    where: { id },
    select: { createdAt: true },
  });
  const stored = await prisma.$queryRaw<{ ep: string }[]>`
    SELECT extract(epoch FROM "createdAt")::text AS ep FROM "User" WHERE id = ${id}::uuid`;
  results.writeThenReadMinusInstantSeconds = {
    viaPrisma: (back.createdAt.getTime() - INSTANT.getTime()) / 1000,
    storedEpoch: Number(stored[0].ep) - INSTANT.getTime() / 1000,
  };

  // A range filter bound to a Date, at cut-offs taken from the seeded rows themselves.
  const times = (
    await prisma.expertEarnings.findMany({
      select: { createdAt: true },
      orderBy: { createdAt: "asc" },
      take: 500,
    })
  ).map((r) => r.createdAt.getTime());
  const probes = [0.25, 0.5, 0.75].map(
    (q) => new Date(times[Math.floor(times.length * q)] ?? NOW.getTime()),
  );
  results.rangeFilterCounts = await Promise.all(
    probes.map(async (cut) => ({
      cut: cut.toISOString(),
      lte: await prisma.expertEarnings.count({
        where: { createdAt: { lte: cut } },
      }),
    })),
  );

  // The application's own readers, with a fixed clock where they take one.
  results.pendingAges = json(
    await prisma.$transaction((tx) => readPendingAges(tx, NOW)),
  );
  results.jobRunMetrics = json(
    await readJobRunMetrics(defaultMetricsEnvironment(), NOW),
  );
  const earner = await prisma.expertEarnings.groupBy({
    by: ["expertProfileId"],
    _count: true,
    orderBy: { _count: { expertProfileId: "desc" } },
    take: 1,
  });
  results.monthlyEarnings = json(
    await getConsultantMonthlyEarnings(earner[0].expertProfileId, 6),
  );
  const org = await prisma.organization.findFirst({
    select: { id: true },
    orderBy: { id: "asc" },
  });
  results.orgAnalytics = org ? json(await getOrgAnalytics(org.id)) : null;
  results.demandView = json(
    await prisma.$queryRaw`SELECT kind, "planKind", status, "createdAt", "notifiedAt", "bookedAt" FROM demand ORDER BY kind, "planId", "createdAt"`,
  );
  await prisma.$disconnect();
  expect(results.session).toBeDefined();
});
