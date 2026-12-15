/**
 * Every Postgres session must run in UTC: `@prisma/adapter-pg` drops the offset
 * of each timestamp it reads and writes, so any other zone shifts every instant.
 * `prisma/sql/database-settings.sql` sets it per database; this reads the result.
 */

/** Runs one SQL text and returns its rows: Prisma's `$queryRawUnsafe` or a `pg` client. */
export type RunQuery = (sql: string) => Promise<Record<string, unknown>[]>;

export interface SessionTimeZone {
  /** `SHOW timezone` on the connection that ran the query. */
  sessionZone: string;
  /** Where that value came from: `pg_settings.source`, such as client, session, database user, user or database. */
  sessionZoneSource: string;
  /** The `ALTER DATABASE … SET timezone` value for this database, or null when unset. */
  databaseZone: string | null;
  database: string;
  /** The role that logged in; its own settings override the database's. */
  role: string;
  /** `ALTER ROLE … SET timezone`, for every database. */
  roleZone: string | null;
  /** `ALTER ROLE … IN DATABASE … SET timezone`, for this database. */
  roleDatabaseZone: string | null;
}

const UTC_ZONE_NAMES = ["utc", "etc/utc"];

export function isUtcZone(zone: string | null): boolean {
  return zone !== null && UTC_ZONE_NAMES.includes(zone.toLowerCase());
}

const zoneSetting = (role: string, database: string) => `
         (SELECT split_part(cfg, '=', 2)
            FROM pg_db_role_setting s
            CROSS JOIN LATERAL unnest(s.setconfig) AS cfg
           WHERE s.setrole = ${role}
             AND s.setdatabase = ${database}
             AND lower(split_part(cfg, '=', 1)) = 'timezone'
           LIMIT 1)`;
const ROLE_OID = "(SELECT oid FROM pg_roles WHERE rolname = session_user)";
const DATABASE_OID =
  "(SELECT oid FROM pg_database WHERE datname = current_database())";

export const SESSION_TIME_ZONE_SQL = `
  SELECT current_setting('TimeZone') AS "sessionZone",
         (SELECT source FROM pg_settings WHERE name = 'TimeZone') AS "sessionZoneSource",
         current_database()::text AS "database",
         session_user::text AS "role",
         ${zoneSetting("0", DATABASE_OID)} AS "databaseZone",
         ${zoneSetting(ROLE_OID, "0")} AS "roleZone",
         ${zoneSetting(ROLE_OID, DATABASE_OID)} AS "roleDatabaseZone"
`;

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

export async function readSessionTimeZone(
  run: RunQuery,
): Promise<SessionTimeZone> {
  const [row] = await run(SESSION_TIME_ZONE_SQL);
  return {
    sessionZone: String(row?.sessionZone ?? ""),
    sessionZoneSource: String(row?.sessionZoneSource ?? ""),
    databaseZone: text(row?.databaseZone),
    database: String(row?.database ?? ""),
    role: String(row?.role ?? ""),
    roleZone: text(row?.roleZone),
    roleDatabaseZone: text(row?.roleDatabaseZone),
  };
}

/** The database setting is the owner's statement, not a migration; it reaches new sessions only. */
const fix = (database: string) =>
  `Fix: as the database owner, run ALTER DATABASE "${database}" SET timezone TO 'UTC', then reconnect: the setting applies to new sessions only.`;

/**
 * A role's zone overrides the database setting; its setting for this database also
 * overrides its every-database one here. The database setting clears neither, so both are reported.
 */
function roleProblems(tz: SessionTimeZone): string[] {
  const problems: string[] = [];
  if (tz.roleDatabaseZone !== null && !isUtcZone(tz.roleDatabaseZone)) {
    problems.push(
      `role "${tz.role}" has its own time zone "${tz.roleDatabaseZone}" in database "${tz.database}", ` +
        `which overrides the database setting for every session it opens here, including those behind ` +
        `the transaction pooler. Fix: ALTER ROLE "${tz.role}" IN DATABASE "${tz.database}" RESET timezone, then reconnect.`,
    );
  }
  if (tz.roleZone !== null && !isUtcZone(tz.roleZone)) {
    const reach =
      tz.roleDatabaseZone === null
        ? "so it sets every session the role opens here, including those behind the transaction pooler"
        : `but its setting for database "${tz.database}" ("${tz.roleDatabaseZone}") takes precedence here, so it reaches only the role's other databases`;
    problems.push(
      `role "${tz.role}" has its own time zone "${tz.roleZone}" in every database, which overrides the ` +
        `database setting wherever the role has no setting for that database, ${reach}. ` +
        `Fix: ALTER ROLE "${tz.role}" RESET timezone, then reconnect.`,
    );
  }
  return problems;
}

/** What set the session's zone, from `pg_settings.source`, and its fix. */
function sessionCause(source: string, database: string): string {
  switch (source) {
    case "user":
    case "database user":
      return "The role setting reported below sets it; reset that.";
    case "client":
      return (
        "A start-up option on this connection sets it (the client's `options` or PGOPTIONS); " +
        "remove it, then reconnect."
      );
    case "session":
      return "A SET on this connection sets it; nothing may set the zone per session.";
    default:
      return fix(database);
  }
}

/** One line per problem; empty when the session, the database and the role are all UTC. */
export function sessionTimeZoneProblems(tz: SessionTimeZone): string[] {
  const roles = roleProblems(tz);
  const problems: string[] = [];
  if (!isUtcZone(tz.sessionZone)) {
    problems.push(
      `this session's time zone is "${tz.sessionZone}", not UTC: the Prisma pg adapter drops the ` +
        `offset of every timestamp, so each instant read or written on it is off by that zone's offset. ` +
        sessionCause(tz.sessionZoneSource, tz.database),
    );
  }
  if (!isUtcZone(tz.databaseZone)) {
    problems.push(
      `database "${tz.database}" has ${tz.databaseZone === null ? "no time zone setting" : `time zone setting "${tz.databaseZone}"`}, ` +
        `so a session that does not set its own zone (every one behind the transaction pooler) gets the server default. ${fix(tz.database)}`,
    );
  }
  return [...problems, ...roles];
}
