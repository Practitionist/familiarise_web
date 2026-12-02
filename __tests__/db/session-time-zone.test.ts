/** @jest-environment node */
import {
  readSessionTimeZone,
  sessionTimeZoneProblems,
} from "../../scripts/db/session-time-zone";

const tz = (
  sessionZone: string,
  databaseZone: string | null,
  role: { roleZone?: string | null; roleDatabaseZone?: string | null } = {},
) => ({
  sessionZone,
  databaseZone,
  database: "postgres",
  role: "app_user",
  roleZone: role.roleZone ?? null,
  roleDatabaseZone: role.roleDatabaseZone ?? null,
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

  it("reports a role's own zone with the role reset as its fix, even when the session reads UTC", () => {
    const problems = sessionTimeZoneProblems(
      tz("UTC", "UTC", { roleZone: "Asia/Kolkata" }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('role "app_user"');
    expect(problems[0]).toContain('ALTER ROLE "app_user" RESET timezone');
    expect(problems[0]).not.toContain("db:sidecars");
  });

  it("names the database-scoped role reset, and sends a pooled session's problem to it", () => {
    const problems = sessionTimeZoneProblems(
      tz("Asia/Kolkata", "UTC", { roleDatabaseZone: "Asia/Kolkata" }),
    );
    expect(problems).toHaveLength(2);
    for (const p of problems) expect(p).not.toContain("db:sidecars");
    expect(problems.join("\n")).toContain(
      'ALTER ROLE "app_user" IN DATABASE "postgres" RESET timezone',
    );
  });
});

it("reads the database setting as null when the row carries none", async () => {
  const read = await readSessionTimeZone(async () => [
    {
      sessionZone: "UTC",
      databaseZone: null,
      database: "ci",
      role: "postgres",
      roleZone: null,
      roleDatabaseZone: null,
    },
  ]);
  expect(read).toEqual({
    sessionZone: "UTC",
    databaseZone: null,
    database: "ci",
    role: "postgres",
    roleZone: null,
    roleDatabaseZone: null,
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
