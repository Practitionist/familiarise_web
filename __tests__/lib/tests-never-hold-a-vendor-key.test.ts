/** @jest-environment node */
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
