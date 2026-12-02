/** @jest-environment node */
import {
  readSessionTimeZone,
  sessionTimeZoneProblems,
} from "../../scripts/db/session-time-zone";

const tz = (sessionZone: string, databaseZone: string | null) => ({
  sessionZone,
  databaseZone,
  database: "postgres",
});

describe("sessionTimeZoneProblems", () => {
  it("accepts UTC and Etc/UTC", () => {
    expect(sessionTimeZoneProblems(tz("UTC", "UTC"))).toEqual([]);
    expect(sessionTimeZoneProblems(tz("Etc/UTC", "utc"))).toEqual([]);
  });

  it("reports a non-UTC session and a missing database setting, each naming the fix", () => {
    const problems = sessionTimeZoneProblems(tz("Asia/Kolkata", null));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('"Asia/Kolkata", not UTC');
    expect(problems[1]).toContain(
      'database "postgres" has no time zone setting',
    );
    for (const p of problems) expect(p).toContain("npm run db:sidecars");
  });
});

it("reads the database setting as null when the row carries none", async () => {
  const read = await readSessionTimeZone(async () => [
    { sessionZone: "UTC", databaseZone: null, database: "ci" },
  ]);
  expect(read).toEqual({
    sessionZone: "UTC",
    databaseZone: null,
    database: "ci",
  });
});

it("lib/prisma.ts asks every direct connection for UTC", async () => {
  const PrismaPg = jest.fn();
  await jest.isolateModulesAsync(async () => {
    jest.doMock("@prisma/adapter-pg", () => ({ PrismaPg }));
    jest.doMock("@prisma/client", () => ({
      PrismaClient: jest.fn(() => ({ $on: jest.fn(), $extends: jest.fn() })),
    }));
    await import("../../lib/prisma");
  });
  expect(PrismaPg).toHaveBeenCalledWith(
    expect.objectContaining({ options: "-c timezone=UTC" }),
  );
});
