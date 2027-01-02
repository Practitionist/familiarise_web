/** @vitest-environment node */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

import { Client, Pool, type PoolConfig } from "pg";
import { z } from "zod";

import { utcPoolConfig } from "../../lib/db/utc-session";
import {
  readSessionTimeZone,
  sessionTimeZoneProblems,
} from "../../scripts/db/session-time-zone";

const tz = (
  sessionZone: string,
  databaseZone: string | null,
  extra: {
    roleZone?: string | null;
    roleDatabaseZone?: string | null;
    source?: string;
  } = {},
) => ({
  sessionZone,
  sessionZoneSource: extra.source ?? "configuration file",
  databaseZone,
  database: "postgres",
  role: "app_user",
  roleZone: extra.roleZone ?? null,
  roleDatabaseZone: extra.roleDatabaseZone ?? null,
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
    for (const p of problems)
      expect(p).toContain("ALTER DATABASE \"postgres\" SET timezone TO 'UTC'");
  });

  it("reports a role's own zone with the role reset as its fix, even when the session reads UTC", () => {
    const problems = sessionTimeZoneProblems(
      tz("UTC", "UTC", { roleZone: "Asia/Kolkata" }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('role "app_user"');
    expect(problems[0]).toContain('ALTER ROLE "app_user" RESET timezone');
    expect(problems[0]).not.toContain("ALTER DATABASE");
  });

  it("names the database-scoped role reset, and sends a pooled session's problem to it", () => {
    const problems = sessionTimeZoneProblems(
      tz("Asia/Kolkata", "UTC", {
        roleDatabaseZone: "Asia/Kolkata",
        source: "database user",
      }),
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("role setting reported below sets it");
    for (const p of problems) expect(p).not.toContain("ALTER DATABASE");
    expect(problems.join("\n")).toContain(
      'ALTER ROLE "app_user" IN DATABASE "postgres" RESET timezone',
    );
  });

  it("still reports a role's every-database zone that its own setting for this database masks, without claiming it applies here", () => {
    const problems = sessionTimeZoneProblems(
      tz("Asia/Kolkata", "UTC", {
        roleZone: "Asia/Kolkata",
        roleDatabaseZone: "UTC",
        source: "client",
      }),
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).not.toContain("role setting reported below sets it");
    expect(problems[1]).toContain('ALTER ROLE "app_user" RESET timezone');
    expect(problems[1]).toContain(
      'its setting for database "postgres" ("UTC") takes precedence here',
    );
    expect(problems[1]).not.toContain("for every session it opens");
  });

  it("names the session zone's actual source, not a role default that differs from it", () => {
    const fromClient = sessionTimeZoneProblems(
      tz("Asia/Kolkata", "UTC", {
        roleDatabaseZone: "Europe/Berlin",
        source: "client",
      }),
    );
    expect(fromClient[0]).toContain("start-up option");
    expect(fromClient[0]).not.toContain("role setting");
    expect(fromClient[0]).not.toContain("ALTER DATABASE");
    expect(fromClient[1]).toContain('"Europe/Berlin"');

    const fromSet = sessionTimeZoneProblems(
      tz("Asia/Kolkata", "UTC", { source: "session" }),
    );
    expect(fromSet[0]).toContain("SET");
    expect(fromSet[0]).not.toContain("ALTER DATABASE");
  });
});

it("reads the database setting as null when the row carries none", async () => {
  const read = await readSessionTimeZone(async () => [
    {
      sessionZone: "UTC",
      sessionZoneSource: "database",
      databaseZone: null,
      database: "ci",
      role: "postgres",
      roleZone: null,
      roleDatabaseZone: null,
    },
  ]);
  expect(read).toEqual({
    sessionZone: "UTC",
    sessionZoneSource: "database",
    databaseZone: null,
    database: "ci",
    role: "postgres",
    roleZone: null,
    roleDatabaseZone: null,
  });
});

describe("utcPoolConfig", () => {
  const BASE = "postgresql://app:secret@db.internal:5432/app";
  // The driver's resolved parameters are not in its public types.
  const resolved = z.object({
    connectionParameters: z
      .object({ options: z.string().optional() })
      .passthrough(),
  });
  /** The parameters the driver resolves for this config, without connecting. */
  const params = (config: PoolConfig) =>
    resolved.parse(new Client(config)).connectionParameters;
  const sent = (config: PoolConfig) => params(config).options;
  const withOptions = (...values: string[]) =>
    `${BASE}?${values.map((v) => `options=${encodeURIComponent(v)}`).join("&")}`;

  it("parses URLs with the driver's own copy of pg-connection-string", () => {
    const fromDriver = createRequire(require.resolve("pg")).resolve(
      "pg-connection-string",
    );
    expect(require.resolve("pg-connection-string")).toBe(fromDriver);
  });

  it("asks for UTC when the URL carries no options, and when there is no URL", () => {
    expect(sent(utcPoolConfig({ connectionString: BASE }))).toBe(
      "-c timezone=UTC",
    );
    expect(utcPoolConfig({})).toEqual({ options: "-c timezone=UTC" });
  });

  it("keeps a URL's own options and puts UTC last", () => {
    const url = withOptions("-c statement_timeout=5000");
    // As it is, the driver lets the URL's options replace the configured one.
    expect(sent({ connectionString: url, options: "-c timezone=UTC" })).toBe(
      "-c statement_timeout=5000",
    );
    expect(sent(utcPoolConfig({ connectionString: url }))).toBe(
      "-c statement_timeout=5000 -c timezone=UTC",
    );
  });

  it("reads a repeated options key as the driver does, the last value winning", () => {
    expect(
      sent({
        connectionString: withOptions("", "-c timezone=Asia/Kolkata"),
        options: "-c timezone=UTC",
      }),
    ).toBe("-c timezone=Asia/Kolkata");
    expect(
      sent(
        utcPoolConfig({
          connectionString: withOptions("", "-c statement_timeout=5000"),
        }),
      ),
    ).toBe("-c statement_timeout=5000 -c timezone=UTC");
    expect(
      sent(
        utcPoolConfig({
          connectionString: withOptions("-c timezone=Asia/Kolkata", ""),
        }),
      ),
    ).toBe("-c timezone=UTC");
  });

  it("accepts a URL that already asks for UTC, in either spelling", () => {
    for (const zone of ["UTC", "Etc/UTC", "'utc'"]) {
      const config = utcPoolConfig({
        connectionString: withOptions(`-c TimeZone=${zone}`),
      });
      expect(sent(config)).toBe(`-c TimeZone=${zone} -c timezone=UTC`);
    }
  });

  it("refuses options that name another zone, without printing the URL", () => {
    for (const values of [
      ["-c timezone=Asia/Kolkata"],
      ["-ctimezone=Asia/Kolkata"],
      ["--timezone=Asia/Kolkata"],
      ["-c statement_timeout=5000 -c TimeZone='Asia/Kolkata'"],
      ["-c timezone=UTC -c timezone=Asia/Kolkata"],
      ["", "-c timezone=Asia/Kolkata"],
    ]) {
      let message = "";
      try {
        utcPoolConfig({ connectionString: withOptions(...values) });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain('"Asia/Kolkata"');
      expect(message).toContain("DATABASE_URL");
      expect(message).not.toContain("secret");
      expect(message).not.toContain("db.internal");
    }
  });

  it("forwards no key outside the allowlist: a nested connectionString, connection, stream or an unknown key", () => {
    const nested = withOptions("", "-c timezone=Asia/Kolkata");
    const outer = `${BASE}?connectionString=${encodeURIComponent(nested)}&connection=x&stream=y&pgbouncer=true&connection_limit=1&schema=public`;
    // As it is, the driver ignores every one of these keys in a URL.
    expect(sent({ connectionString: outer, options: "-c timezone=UTC" })).toBe(
      "-c timezone=UTC",
    );

    const config = utcPoolConfig({ connectionString: outer });
    for (const key of [
      "connectionString",
      "connection",
      "stream",
      "pgbouncer",
      "connection_limit",
      "schema",
    ]) {
      expect(config).not.toHaveProperty(key);
    }
    expect(sent(config)).toBe("-c timezone=UTC");
    expect(() => new Client(config)).not.toThrow();
  });

  it("refuses a NUL byte in a URL field, which would split one start-up field into two, without printing the URL", () => {
    for (const query of [
      "application_name=review%00TimeZone%00Asia%2FKolkata",
      "options=-c%20statement_timeout%3D5000%00TimeZone%00Asia%2FKolkata",
      "host=db%00internal",
    ]) {
      let message = "";
      try {
        utcPoolConfig({ connectionString: `${BASE}?${query}` });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("NUL");
      expect(message).toContain("DATABASE_URL");
      expect(message).not.toContain("secret");
      expect(message).not.toContain("Kolkata");
    }
  });

  it("takes a URL's timeouts from the config instead, as the allowlist omits them", () => {
    const config = utcPoolConfig({
      connectionString: `${BASE}?statement_timeout=2500&query_timeout=1`,
      statement_timeout: 5000,
      query_timeout: 6000,
    });
    expect(params(config)).toEqual(
      expect.objectContaining({ statement_timeout: 5000, query_timeout: 6000 }),
    );
  });

  it("resolves every other connection parameter as the driver does from the raw URL", () => {
    const base = { statement_timeout: 5000, query_timeout: 6000 };
    for (const query of [
      "sslmode=require&application_name=web",
      "ssl=no-verify&application_name=api",
      "ssl=true&port=6543&host=pooler.internal",
      "options=-c%20statement_timeout%3D5000",
    ]) {
      const raw = { ...base, connectionString: `${BASE}?${query}` };
      const { options: rawOptions, ...expected } = params(raw);
      const { options, ...actual } = params(utcPoolConfig(raw));
      expect(actual).toEqual(expected);
      expect(new Client(utcPoolConfig(raw)).password).toBe("secret");
      expect(options).toBe(
        rawOptions ? `${rawOptions} -c timezone=UTC` : "-c timezone=UTC",
      );
    }
  });

  it("leaves the pool's own settings to the config, as a raw URL does", () => {
    const connectionString = `${BASE}?max=50&idleTimeoutMillis=1&connectionTimeoutMillis=1`;
    for (const config of [
      { connectionString },
      { connectionString, max: 1, connectionTimeoutMillis: 3000 },
    ]) {
      const raw = new Pool(config).options;
      const normalised = new Pool(utcPoolConfig(config)).options;
      for (const key of [
        "max",
        "idleTimeoutMillis",
        "connectionTimeoutMillis",
      ] as const) {
        expect(normalised[key]).toBe(raw[key]);
      }
    }
  });
});

describe("lib/prisma.ts", () => {
  const savedUrl = process.env.DATABASE_URL;
  afterEach(() => {
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  async function adapterConfig(databaseUrl: string): Promise<PoolConfig> {
    process.env.DATABASE_URL = databaseUrl;
    const PrismaPg = vi.fn();
    vi.resetModules();
    vi.doMock("@prisma/adapter-pg", () => ({ PrismaPg }));
    vi.doMock("@prisma/client", () => ({
      PrismaClient: vi.fn(function () {
        return {
          $on: vi.fn(),
          $extends: vi.fn(() => ({ $transaction: vi.fn() })),
        };
      }),
    }));
    await import("../../lib/prisma");
    // lib/prisma.ts hands the adapter a built pg Pool; its options are the config it was built from.
    const pool: { options: PoolConfig } | undefined =
      PrismaPg.mock.calls[0]?.[0];
    return pool?.options ?? {};
  }

  it("asks every direct connection for UTC", async () => {
    expect(
      await adapterConfig("postgresql://app:secret@db.internal:5432/app"),
    ).toEqual(expect.objectContaining({ options: "-c timezone=UTC" }));
  });

  it("opens the pool with the parsed URL, its own options first and UTC last", async () => {
    const config = await adapterConfig(
      "postgresql://app:secret@db.internal:5432/app?options=&options=-c%20statement_timeout%3D5000",
    );
    expect(config).toEqual(
      expect.objectContaining({
        host: "db.internal",
        database: "app",
        options: "-c statement_timeout=5000 -c timezone=UTC",
      }),
    );
    expect(config).not.toHaveProperty("connectionString");
  });

  it("refuses to start on a URL that asks for another zone", async () => {
    await expect(
      adapterConfig(
        "postgresql://app:secret@db.internal:5432/app?options=&options=-c%20timezone%3DAsia%2FKolkata",
      ),
    ).rejects.toThrow('"Asia/Kolkata"');
  });
});
