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
  /** The `ALTER DATABASE … SET timezone` value for this database, or null when unset. */
  databaseZone: string | null;
  database: string;
}

const UTC_ZONE_NAMES = ["utc", "etc/utc"];

export function isUtcZone(zone: string | null): boolean {
  return zone !== null && UTC_ZONE_NAMES.includes(zone.toLowerCase());
}

export const SESSION_TIME_ZONE_SQL = `
  SELECT current_setting('TimeZone') AS "sessionZone",
         current_database()::text AS "database",
         (SELECT split_part(cfg, '=', 2)
            FROM pg_db_role_setting s
            CROSS JOIN LATERAL unnest(s.setconfig) AS cfg
           WHERE s.setrole = 0
             AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND lower(split_part(cfg, '=', 1)) = 'timezone'
           LIMIT 1) AS "databaseZone"
`;

export async function readSessionTimeZone(
  run: RunQuery,
): Promise<SessionTimeZone> {
  const [row] = await run(SESSION_TIME_ZONE_SQL);
  return {
    sessionZone: String(row?.sessionZone ?? ""),
    databaseZone:
      typeof row?.databaseZone === "string" ? row.databaseZone : null,
    database: String(row?.database ?? ""),
  };
}

const FIX =
  "Fix: run `npm run db:sidecars` against this database (prisma/sql/database-settings.sql " +
  "runs ALTER DATABASE … SET timezone TO 'UTC'), then reconnect: the setting applies to new sessions only.";

/** One line per problem; empty when the session and the database are both UTC. */
export function sessionTimeZoneProblems(tz: SessionTimeZone): string[] {
  const problems: string[] = [];
  if (!isUtcZone(tz.sessionZone)) {
    problems.push(
      `this session's time zone is "${tz.sessionZone}", not UTC: the Prisma pg adapter drops the ` +
        `offset of every timestamp, so each instant read or written on it is off by that zone's offset. ${FIX}`,
    );
  }
  if (!isUtcZone(tz.databaseZone)) {
    problems.push(
      `database "${tz.database}" has ${tz.databaseZone === null ? "no time zone setting" : `time zone setting "${tz.databaseZone}"`}, ` +
        `so a session that does not set its own zone (every one behind the transaction pooler) gets the server default. ${FIX}`,
    );
  }
  return problems;
}
