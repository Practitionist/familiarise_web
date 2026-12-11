/**
 * Which database a connection URL names. Nothing here connects, and no message holds a
 * URL, a password or a project ref.
 *
 * Run as a script (db-migrate.yml), it refuses unless DIRECT_URL is the Supabase project
 * DATABASE_PROJECT_REF names.
 */
import { parse } from "pg-connection-string";

/** The one database `migrate diff --from-migrations` may wipe; nothing else uses the name. */
export const SHADOW_DATABASE = "migrations_shadow";

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/;
const SUPABASE_HOST = /\.supabase\.(?:co|com)$/;
const PROJECT_REF = /^[a-z0-9]{20}$/;
// Query keys that move a connection away from the URL's own host, user or path.
const TARGET_OVERRIDES = [
  "host",
  "hostaddr",
  "port",
  "user",
  "database",
  "dbname",
  "service",
];

export type DatabaseTarget = {
  /** The Supabase project, or the host and port; loopback names read alike. */
  server: string;
  database: string;
  project: string | null;
  loopback: boolean;
};

/** A Supabase URL's project, from `db.<ref>.supabase.co` and a `postgres.<ref>` user, which must agree. */
function supabaseProject(host: string, user: string): string | null {
  const fromHost = /^db\.([a-z0-9]{20})\.supabase\.co$/.exec(host)?.[1];
  const fromUser = /^postgres\.([a-z0-9]{20})$/.exec(user)?.[1];
  if (!host.endsWith(".pooler.supabase.com"))
    return fromUser && fromUser !== fromHost ? null : (fromHost ?? null);
  return fromUser ?? null;
}

/** The database `url` names, or null when that cannot be read for certain. */
export function databaseTarget(url: string): DatabaseTarget | null {
  let parsed: ReturnType<typeof parse>;
  try {
    const query = new URL(url).searchParams;
    if (TARGET_OVERRIDES.some((key) => query.has(key))) return null;
    parsed = parse(url);
  } catch {
    return null;
  }
  // A fully qualified name's trailing dot names the same host, so it must not dodge the match.
  const host = (parsed.host ?? "").toLowerCase().replace(/\.$/, "");
  const { database } = parsed;
  if (!host || !database) return null;
  const project = SUPABASE_HOST.test(host)
    ? supabaseProject(host, parsed.user ?? "")
    : null;
  if (SUPABASE_HOST.test(host) && !project) return null;
  const loopback = LOOPBACK.test(host);
  const server = `${loopback ? "loopback" : host}:${parsed.port || "5432"}`;
  return { server: project ?? server, database, project, loopback };
}

/** Why `url` is not the application database of the Supabase project `ref`, or null when it is. */
export function wrongProject(
  url: string | undefined,
  ref: string | undefined,
): string | null {
  if (!ref || !PROJECT_REF.test(ref))
    return "DATABASE_PROJECT_REF on this environment is not a Supabase project ref";
  const target = url ? databaseTarget(url) : null;
  if (!target?.project)
    return "DIRECT_URL is missing, or names no Supabase project";
  if (target.project !== ref)
    return "DIRECT_URL names another project than DATABASE_PROJECT_REF; set DIRECT_URL on this environment";
  if (target.database !== "postgres")
    return "DIRECT_URL names another database than postgres";
  return null;
}

/** Why the app's DATABASE_URL and the migrations' DIRECT_URL are not one database, or null when they are. */
export function differentDatabases(
  databaseUrl: string | undefined,
  directUrl: string | undefined,
): string | null {
  const app = databaseUrl ? databaseTarget(databaseUrl) : null;
  const migrations = directUrl ? databaseTarget(directUrl) : null;
  if (!app) return "DATABASE_URL is missing or cannot be read";
  if (!migrations) return "DIRECT_URL is missing or cannot be read";
  if (app.server !== migrations.server)
    return "DATABASE_URL and DIRECT_URL name different projects or servers";
  if (app.database !== migrations.database)
    return "DATABASE_URL and DIRECT_URL name different databases";
  return null;
}

/** Why `shadow` may not be wiped, or null when it is the dedicated local database and no primary URL is. */
export function shadowRefusal(
  shadow: string,
  primaries: (string | undefined)[],
): string | null {
  const target = databaseTarget(shadow);
  if (!target?.loopback || target.database !== SHADOW_DATABASE)
    return `SHADOW_DATABASE_URL must name the database ${SHADOW_DATABASE} on localhost, because the diff wipes it; refusing`;
  for (const url of primaries) {
    if (!url) continue;
    const primary = databaseTarget(url);
    if (!primary)
      return "DATABASE_URL or DIRECT_URL cannot be read, so it may be the shadow database; refusing";
    // On the name alone, because a forwarded port or a host alias can hide that two servers are one.
    if (primary.database === SHADOW_DATABASE)
      return `DATABASE_URL or DIRECT_URL names ${SHADOW_DATABASE}, which the diff wipes; refusing`;
  }
  return null;
}

/** Why `prisma migrate dev` may not run with these URLs and arguments, or null when every database it may reach is on this machine. */
export function localMigrateRefusal(
  env: {
    DIRECT_URL?: string;
    DATABASE_URL?: string;
    SHADOW_DATABASE_URL?: string;
  },
  args: readonly string[] = [],
): string | null {
  const override = args.find((arg) => /^--(?:url|config)(?:=|$)/.test(arg));
  if (override)
    return `${override.split("=")[0]} picks another database than the checked URLs; refusing`;
  if (!env.DIRECT_URL)
    return "DIRECT_URL is not set; set it to a database on localhost; refusing";
  for (const name of [
    "DIRECT_URL",
    "DATABASE_URL",
    "SHADOW_DATABASE_URL",
  ] as const) {
    const url = env[name];
    if (url && !databaseTarget(url)?.loopback)
      return `${name} is not a database on localhost, and migrate dev can reset what it reaches; refusing`;
  }
  return null;
}

if (process.argv[1] && /database-target/.test(process.argv[1])) {
  const refusal = wrongProject(
    process.env.DIRECT_URL,
    process.env.DATABASE_PROJECT_REF,
  );
  if (refusal) {
    console.error(`::error title=DB migrate::${refusal}`);
    process.exit(1);
  }
  console.log("database-target: DIRECT_URL names this environment's project");
}
