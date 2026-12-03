/** @jest-environment node */
import { Client } from "pg";
import { z } from "zod";

import { utcSession } from "../../lib/db/utc-session";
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

describe("utcSession", () => {
  const BASE = "postgresql://app:secret@db.internal:5432/app";
  // The driver's resolved parameters are not in its public types.
  const resolved = z.object({
    connectionParameters: z.object({ options: z.string().optional() }),
  });
  /** The start-up options the driver sends for this configuration, without connecting. */
  const sent = (connectionString: string | undefined, options: string) =>
    resolved.parse(new Client({ connectionString, options }))
      .connectionParameters.options;

  it("leaves a URL with no options untouched and asks for UTC beside it", () => {
    const session = utcSession(`${BASE}?sslmode=require`);
    expect(session).toEqual({
      connectionString: `${BASE}?sslmode=require`,
      options: "-c timezone=UTC",
    });
    expect(sent(session.connectionString, session.options)).toBe(
      "-c timezone=UTC",
    );
  });

  it("asks for UTC when there is no URL at all", () => {
    expect(utcSession(undefined)).toEqual({
      connectionString: undefined,
      options: "-c timezone=UTC",
    });
  });

  it("keeps a URL's own start-up options and adds UTC to what the driver sends", () => {
    const url = `${BASE}?options=-c%20statement_timeout%3D5000&sslmode=require`;
    // The driver lets the URL's options replace the configured one.
    expect(sent(url, "-c timezone=UTC")).toBe("-c statement_timeout=5000");

    const session = utcSession(url);
    expect(sent(session.connectionString, session.options)).toBe(
      "-c statement_timeout=5000 -c timezone=UTC",
    );
    const rewritten = new URL(session.connectionString ?? "");
    expect(rewritten.searchParams.get("sslmode")).toBe("require");
    expect(rewritten.password).toBe("secret");
    expect(rewritten.host).toBe("db.internal:5432");
  });

  it("accepts a URL that already asks for UTC, in either spelling", () => {
    for (const zone of ["UTC", "Etc/UTC", "'utc'"]) {
      const url = `${BASE}?options=${encodeURIComponent(`-c TimeZone=${zone}`)}`;
      const session = utcSession(url);
      expect(sent(session.connectionString, session.options)).toBe(
        `-c TimeZone=${zone}`,
      );
    }
  });

  it("refuses a URL whose options name another zone, without printing the URL", () => {
    for (const setting of [
      "-c timezone=Asia/Kolkata",
      "-ctimezone=Asia/Kolkata",
      "--timezone=Asia/Kolkata",
      "-c statement_timeout=5000 -c TimeZone='Asia/Kolkata'",
      "-c timezone=UTC -c timezone=Asia/Kolkata",
    ]) {
      const url = `${BASE}?options=${encodeURIComponent(setting)}`;
      let message = "";
      try {
        utcSession(url);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain('"Asia/Kolkata"');
      expect(message).toContain("DATABASE_URL");
      expect(message).not.toContain("secret");
      expect(message).not.toContain("db.internal");
    }
  });
});

describe("lib/prisma.ts", () => {
  const savedUrl = process.env.DATABASE_URL;
  afterEach(() => {
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  async function adapterConfig(databaseUrl: string): Promise<unknown> {
    process.env.DATABASE_URL = databaseUrl;
    const PrismaPg = jest.fn();
    await jest.isolateModulesAsync(async () => {
      jest.doMock("@prisma/adapter-pg", () => ({ PrismaPg }));
      jest.doMock("@prisma/client", () => ({
        PrismaClient: jest.fn(() => ({ $on: jest.fn(), $extends: jest.fn() })),
      }));
      await import("../../lib/prisma");
    });
    return PrismaPg.mock.calls[0]?.[0];
  }

  it("asks every direct connection for UTC", async () => {
    expect(
      await adapterConfig("postgresql://app:secret@db.internal:5432/app"),
    ).toEqual(expect.objectContaining({ options: "-c timezone=UTC" }));
  });

  it("opens the pool with a URL whose own options now carry UTC", async () => {
    const config = await adapterConfig(
      "postgresql://app:secret@db.internal:5432/app?options=-c%20statement_timeout%3D5000",
    );
    expect(config).toEqual(
      expect.objectContaining({
        options: "-c statement_timeout=5000 -c timezone=UTC",
      }),
    );
    const { connectionString } = config as { connectionString: string };
    expect(new URL(connectionString).searchParams.get("options")).toBe(
      "-c statement_timeout=5000 -c timezone=UTC",
    );
  });

  it("refuses to start on a URL that asks for another zone", async () => {
    await expect(
      adapterConfig(
        "postgresql://app:secret@db.internal:5432/app?options=-c%20timezone%3DAsia%2FKolkata",
      ),
    ).rejects.toThrow('"Asia/Kolkata"');
  });
});
