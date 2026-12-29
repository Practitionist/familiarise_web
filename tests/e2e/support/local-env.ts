/** Where the browser journeys run: every service on this machine, stand-ins for Razorpay and for an organisation's sign-in service, every other vendor off. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { parse } from "dotenv";

import { localDatabaseName } from "../../../__tests__/db/guard";

export const APP_PORT = 3100;
export const APP_URL = `http://localhost:${APP_PORT}`;
export const REDIS_REST_PORT = 8079;
export const REDIS_REST_TOKEN = "e2e-local-token";
export const RAZORPAY_PORT = 8081;
export const IDP_PORT = 8082;
/** The organisation's sign-in service. The name never resolves; both the app and the browser are led to the stand-in. */
export const IDP_URL = "https://login.e2e.example.invalid";
export const IDP_CLIENT_ID = "familiarise-e2e";
export const RAZORPAY_WEBHOOK_SECRET = "e2e-local-webhook-secret";
/** A test key opens the payment sheet; the calls it signs never leave this machine. */
const RAZORPAY_KEY_ID = "rzp_test_e2elocal";
/** Signs what the payment sheet hands back to the page. */
export const RAZORPAY_SECRET = "e2e-local-secret";
/** Made up, in the form and state the app accepts: organisation billing needs a GST registration. */
export const PLATFORM_GSTIN = "06AAAAA0000A1Z5";
/** Signs the app's sessions and encrypts the seeded two-factor secrets. */
export const AUTH_SECRET = "e2e-only-not-a-secret-never-deploy-this";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DATABASE_KEYS = [
  "E2E_DATABASE_URL",
  "DATABASE_URL",
  "DIRECT_URL",
  "SHADOW_DATABASE_URL",
];
const REDIS_URL_KEYS = ["E2E_REDIS_URL", "UPSTASH_REDIS_REST_URL"];

type Env = Readonly<Record<string, string | undefined>>;

export const databaseUrl = (env: Env = process.env): string =>
  env.E2E_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/ci";

/** Whether this run serves the app as GST-registered; the platform launches unregistered. */
export const isGstRegistered = (env: Env = process.env): boolean =>
  env.E2E_GST_REGISTERED === "true";

export const redisUrl = (env: Env = process.env): string =>
  env.E2E_REDIS_URL ?? "redis://127.0.0.1:6379";

function isLoopbackUrl(url: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Throws unless every database and Redis the run could reach is on this machine. */
export function assertLocalTargets(env: Env = process.env): void {
  // The messages name the variable only: a URL carries its password.
  for (const key of DATABASE_KEYS) {
    const url = env[key];
    if (url && localDatabaseName(url) === null) {
      throw new Error(`Browser journeys refuse ${key}: it is not on loopback.`);
    }
  }
  for (const key of REDIS_URL_KEYS) {
    const url = env[key];
    if (url && !isLoopbackUrl(url)) {
      throw new Error(`Browser journeys refuse ${key}: it is not on loopback.`);
    }
  }
  if (localDatabaseName(databaseUrl(env)) !== "ci") {
    throw new Error(
      "Browser journeys seed and write, so they only run on a throwaway database named ci.",
    );
  }
}

/** Every key a `.env*` file or the sample names, so that none of them reaches the app. */
function keysToBlank(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(".env"))
    .flatMap((entry) =>
      Object.keys(parse(readFileSync(path.join(root, entry.name)))),
    );
}

/**
 * The variables set over the process's own for the build and the server. A blank wins over a
 * `.env` file, which Next and Prisma read only for a variable that is not set at all.
 */
export function localAppEnv(
  env: Env = process.env,
  root: string = process.cwd(),
): Record<string, string> {
  assertLocalTargets(env);
  const blanked = Object.fromEntries(keysToBlank(root).map((key) => [key, ""]));
  return {
    ...blanked,
    DATABASE_URL: databaseUrl(env),
    DIRECT_URL: databaseUrl(env),
    PG_POOL_MAX: "5",
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${REDIS_REST_PORT}`,
    UPSTASH_REDIS_REST_TOKEN: REDIS_REST_TOKEN,
    // Storage refuses to load without a URL; `.invalid` never resolves.
    NEXT_PUBLIC_SUPABASE_URL: "https://supabase.e2e.invalid",
    NEXT_PUBLIC_APP_URL: APP_URL,
    BETTER_AUTH_URL: APP_URL,
    BETTER_AUTH_TRUSTED_ORIGINS: APP_URL,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    RAZORPAY_KEY_ID,
    NEXT_PUBLIC_RAZORPAY_KEY_ID: RAZORPAY_KEY_ID,
    RAZORPAY_SECRET,
    RAZORPAY_WEBHOOK_SECRET,
    RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION: "true",
    E2E_RAZORPAY_PORT: String(RAZORPAY_PORT),
    // Encrypts the sign-in service's client secret; made up.
    AUTH_CONFIG_ENCRYPTION_KEY: "e2".repeat(32),
    E2E_IDP_PORT: String(IDP_PORT),
    E2E_IDP_URL: IDP_URL,
    PLATFORM_GSTIN: isGstRegistered(env) ? PLATFORM_GSTIN : "",
    NEXT_TELEMETRY_DISABLED: "1",
    // The type check has its own job; the build here skips it.
    CI_LEAN_BUILD: "true",
  };
}
