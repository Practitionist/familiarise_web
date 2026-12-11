/** @jest-environment node */
import { Client } from "pg";

import { utcPoolConfig } from "@/lib/db/utc-session";
import { getResendClient } from "@/lib/email/deliver";

import { localDatabaseName } from "../db/guard";

const VENDOR_VARIABLE =
  /^(NEXT_PUBLIC_)?(RAZORPAYX?|STREAM|NOVU|UPSTASH|SENTRY|RESEND|STRIPE)_/;

describe("the jest setup", () => {
  it("leaves no vendor variable for a suite to read", () => {
    const held = Object.keys(process.env).filter((name) =>
      VENDOR_VARIABLE.test(name),
    );
    expect(held).toEqual([]);
  });

  it("leaves no Resend key, so a suite can never send real mail", () => {
    expect(process.env.RESEND_API_KEY).toBeUndefined();
    expect(getResendClient()).toBeNull();
  });

  it("pins the storage credentials to test values", () => {
    expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBe(
      "https://test.supabase.co",
    );
    expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBe("test-service-role-key");
    expect(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY).toBeUndefined();
    expect(process.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
  });

  it("never keeps a database URL that points off this machine", () => {
    for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
      const value = process.env[name];
      if (value === undefined) continue;
      expect(localDatabaseName(value)).not.toBeNull();
    }
  });
});

describe("the jest setup's database check", () => {
  const DEAD = "postgresql://jest:jest@127.0.0.1:1/jest";
  const saved = {
    DATABASE_URL: process.env.DATABASE_URL,
    DIRECT_URL: process.env.DIRECT_URL,
  };
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // Runs the real setup file against the given URL, as it runs before every suite.
  const afterSetup = async (url: string) => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    await jest.isolateModulesAsync(async () => {
      await import("../../jest.setup");
    });
    return [process.env.DATABASE_URL, process.env.DIRECT_URL];
  };

  it.each([
    "postgresql://postgres:postgres@localhost:5432/ci",
    "postgresql://postgres:postgres@localhost:49153/ci",
    "postgresql://u:p@[::1]:5432/app",
    "postgresql://u:p@127.0.0.1:5432/app?schema=public",
  ])("keeps the local URL %s", async (url) => {
    expect(await afterSetup(url)).toEqual([url, url]);
  });

  it.each([
    "postgresql://u:p@localhost:5432/app?host=db.example.invalid",
    "postgresql://u:p@localhost:5432/app?hostaddr=192.0.2.10",
    "postgresql://u:p@localhost:5432/app?service=shared",
    "postgresql://u:p@/app?host=db.example.invalid",
    "postgresql://u:p@%64b.example.invalid:5432/app",
    "postgresql://u:p@db.example.invalid:5432/app",
  ])("replaces %s with one nothing listens on", async (url) => {
    expect(await afterSetup(url)).toEqual([DEAD, DEAD]);
  });
});

describe("the jest setup with no database URL and inherited PG variables", () => {
  const INHERITED = {
    PGHOST: "db.example.invalid",
    PGHOSTADDR: "192.0.2.10",
    PGPORT: "6543",
    PGDATABASE: "inherited",
    PGUSER: "inherited",
    PGPASSWORD: "inherited",
    PGSERVICE: "inherited",
  };
  const NAMES = ["DATABASE_URL", "DIRECT_URL", ...Object.keys(INHERITED)];
  const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // The target a pg client built as lib/prisma.ts builds its pool would open; no socket is made.
  const pgTarget = (connectionString: string | undefined) => {
    const { host, port, database, user } = new Client(
      utcPoolConfig({ connectionString }),
    );
    return { host, port, database, user };
  };

  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])(
    "replaces %s URLs with the dead loopback one, so pg inherits no PG variable",
    async (_form, url) => {
      Object.assign(process.env, INHERITED);
      for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
        if (url === undefined) delete process.env[name];
        else process.env[name] = url;
      }
      await jest.isolateModulesAsync(async () => {
        await import("../../jest.setup");
      });

      const dead = {
        host: "127.0.0.1",
        port: 1,
        database: "jest",
        user: "jest",
      };
      expect(pgTarget(process.env.DATABASE_URL)).toEqual(dead);
      expect(pgTarget(process.env.DIRECT_URL)).toEqual(dead);
    },
  );
});
