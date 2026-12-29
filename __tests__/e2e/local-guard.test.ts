// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { isPlatformGstRegistered } from "@/lib/pdf/supplier";

import {
  assertLocalTargets,
  localAppEnv,
} from "../../tests/e2e/support/local-env";

const LOCAL = "postgresql://postgres:postgres@127.0.0.1:5432/ci";
const REMOTE = "postgresql://postgres:secret@db.example.com:6543/ci";

describe("browser journeys refuse anything that is not on this machine", () => {
  it.each([
    ["E2E_DATABASE_URL", REMOTE],
    ["DATABASE_URL", REMOTE],
    ["DIRECT_URL", REMOTE],
    ["SHADOW_DATABASE_URL", REMOTE],
    // pg reads a host named in the query over the one in the authority.
    ["E2E_DATABASE_URL", `${LOCAL}?host=db.example.com`],
    ["E2E_REDIS_URL", "redis://cache.example.com:6379"],
    ["UPSTASH_REDIS_REST_URL", "https://cache.upstash.io"],
  ])("refuses a remote %s", (key, url) => {
    expect(() => assertLocalTargets({ [key]: url })).toThrow(key);
  });

  it("never prints the URL, which carries a password", () => {
    expect(() => assertLocalTargets({ DATABASE_URL: REMOTE })).not.toThrow(
      "secret",
    );
  });

  it("refuses a local database that is not the throwaway one", () => {
    const url = "postgresql://postgres:postgres@localhost:5432/familiarise";
    expect(() => assertLocalTargets({ E2E_DATABASE_URL: url })).toThrow(
      "named ci",
    );
  });

  it("accepts loopback targets and none at all", () => {
    expect(() => assertLocalTargets({})).not.toThrow();
    expect(() =>
      assertLocalTargets({
        E2E_DATABASE_URL: LOCAL,
        E2E_REDIS_URL: "redis://localhost:6379",
      }),
    ).not.toThrow();
  });
});

describe("the app's environment", () => {
  const root = mkdtempSync(path.join(tmpdir(), "e2e-env-"));
  writeFileSync(
    path.join(root, ".env"),
    `RAZORPAY_SECRET=live\nPLATFORM_GSTIN=live\nSTREAM_API_SECRET=live\nDATABASE_URL=${REMOTE}\n`,
  );
  writeFileSync(path.join(root, ".env.sample"), "RESEND_API_KEY=\n");
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllEnvs());

  it("blanks every key an env file names and points the database at loopback", () => {
    const env = localAppEnv({ E2E_DATABASE_URL: LOCAL }, root);

    expect(env.STREAM_API_SECRET).toBe("");
    expect(env.RESEND_API_KEY).toBe("");
    expect(env.DATABASE_URL).toBe(LOCAL);
    expect(env.DIRECT_URL).toBe(LOCAL);
    expect(env.UPSTASH_REDIS_REST_URL).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  it("gives the app made-up Razorpay keys in place of the ones an env file holds", () => {
    const env = localAppEnv({ E2E_DATABASE_URL: LOCAL }, root);

    expect(env.RAZORPAY_SECRET).toBe("e2e-local-secret");
    expect(env.RAZORPAY_KEY_ID).toBe("rzp_test_e2elocal");
    expect(env.NEXT_PUBLIC_RAZORPAY_KEY_ID).toBe(env.RAZORPAY_KEY_ID);
  });

  it.each([
    [undefined, false],
    ["true", true],
  ])(
    "serves the app as GST-registered only when the run asks for it (%s)",
    (asked, registered) => {
      const env = localAppEnv(
        { E2E_DATABASE_URL: LOCAL, E2E_GST_REGISTERED: asked },
        root,
      );
      vi.stubEnv("PLATFORM_GSTIN", env.PLATFORM_GSTIN);

      expect(isPlatformGstRegistered()).toBe(registered);
    },
  );
});
