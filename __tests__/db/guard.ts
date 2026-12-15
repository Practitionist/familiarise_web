import { parse } from "pg-connection-string";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];
// Query keys that name a connection target apart from the URL's authority and path.
const TARGET_OVERRIDES = ["host", "hostaddr", "port", "dbname", "service"];

/**
 * The database pg would open on this machine for `url`, read with pg's own parser,
 * or null when the URL targets another host or names its target in a query key.
 */
export function localDatabaseName(url: string): string | null {
  try {
    const query = new URL(url).searchParams;
    if (TARGET_OVERRIDES.some((key) => query.has(key))) return null;
    const { host, database } = parse(url);
    return host && LOOPBACK_HOSTS.includes(host.toLowerCase()) && database
      ? database
      : null;
  } catch {
    return null;
  }
}

/** The database tier may only ever touch the CI job's disposable Postgres. */
export function assertDisposableDatabase(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const database = env.DATABASE_URL
    ? localDatabaseName(env.DATABASE_URL)
    : null;
  if (env.CI !== "true" || database !== "ci")
    throw new Error(
      "The database tier runs only in CI against the disposable localhost /ci Postgres (CI=true and DATABASE_URL on localhost with database ci).",
    );
}

// Jest globalSetup: runs once, after next/jest has loaded .env and before any test connects.
export default function globalSetup(): void {
  assertDisposableDatabase();
}
