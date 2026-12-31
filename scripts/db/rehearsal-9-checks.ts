/**
 * The Supabase-specific checks of rehearsal 9, each a SQL read or probe over an open connection.
 * Every check takes a `Queryable`, so the database tier can run the same SQL on plain Postgres.
 * Doc: docs/start-here/12-how-the-database-is-built-and-changed.md, section 4.
 */

export interface Queryable {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

export type CheckStatus = "pass" | "fail" | "info";
export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

/** Roles a Supabase project provides; the Data API lockdown only acts when `anon` and `authenticated` exist. */
export const REQUIRED_ROLES = [
  "anon",
  "authenticated",
  "service_role",
  "postgres",
] as const;
export const DATA_API_ROLES = ["anon", "authenticated"] as const;

const result = (
  name: string,
  status: CheckStatus,
  detail: string,
): CheckResult => ({ name, status, detail });
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const num = (value: unknown) => Number(value);

/** The SQLSTATE of a pg error, or the message of anything else. */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error)
    return String(error.code);
  return error instanceof Error ? error.message : String(error);
}

/** The first row a query returns; its absence is an error in the check, not in the database. */
async function one(
  db: Queryable,
  sql: string,
  params?: unknown[],
): Promise<Record<string, unknown>> {
  const { rows } = await db.query(sql, params);
  if (rows.length === 0) throw new Error(`no row from: ${sql.slice(0, 60)}`);
  return rows[0];
}

export const SQL = {
  version: `SELECT current_setting('server_version_num')::int AS num, version() AS text`,
  roles: `SELECT rolname, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
  /** What each Data API role holds in public; the CASE keeps the planner from asking a sequence question of a table. */
  dataApiGrants: `SELECT r.rolname,
      (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))::int AS tables,
      (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S'
        AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(r.oid, c.oid, 'USAGE,SELECT,UPDATE') ELSE false END)::int AS sequences,
      (SELECT count(*) FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        WHERE p.pronamespace = 'public'::regnamespace AND a.grantee = r.oid)::int AS function_grants,
      (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p'))::int AS app_tables
    FROM pg_roles r WHERE r.rolname = ANY($1) ORDER BY r.rolname`,
  probeTable: `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
    ORDER BY (relname = 'Payment') DESC, relname LIMIT 1`,
  /** Public functions the Data API role can still call through the PUBLIC default, which `REVOKE ... FROM anon` leaves. */
  functionsViaPublic: `SELECT p.proname FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' AND has_function_privilege('anon', p.oid, 'EXECUTE')
    ORDER BY p.proname`,
  /** Each app table's row-level security, and how many policies public holds. */
  rowSecurity: `SELECT count(*)::int AS tables,
      coalesce(array_agg(c.relname::text ORDER BY c.relname) FILTER (WHERE NOT c.relrowsecurity), '{}') AS open_tables,
      coalesce(array_agg(c.relname::text ORDER BY c.relname) FILTER (WHERE c.relforcerowsecurity), '{}') AS forced_tables,
      (SELECT count(*) FROM pg_policies WHERE schemaname = 'public')::int AS policies
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`,
  extensions: `SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY e.extname`,
  exclusions: `SELECT con.conname, con.conrelid::regclass::text AS table_name, pg_get_constraintdef(con.oid) AS def, i.indisvalid,
      (SELECT string_agg(oc.opcname || ' in ' || ns.nspname, ', ' ORDER BY k.ord)
        FROM unnest(string_to_array(i.indclass::text, ' ')::oid[]) WITH ORDINALITY AS k(opc, ord)
        JOIN pg_opclass oc ON oc.oid = k.opc JOIN pg_namespace ns ON ns.oid = oc.opcnamespace) AS opclasses
    FROM pg_constraint con JOIN pg_index i ON i.indexrelid = con.conindid
    WHERE con.contype = 'x' AND con.connamespace = 'public'::regnamespace ORDER BY con.conname`,
  functionSearchPath: `SELECT p.proname,
      (SELECT string_agg(c, ';') FROM unnest(coalesce(p.proconfig, '{}')) AS c WHERE c LIKE 'search_path=%') AS pinned
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    ORDER BY p.proname`,
  /** The three readings of runbook-cutover.md step 6, in one row. */
  timezone: `SELECT
      (SELECT array_agg(c) FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS c
        WHERE s.setrole = 0 AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND c ILIKE 'timezone=%') AS database_setting,
      (SELECT array_agg(c) FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS c
        WHERE s.setrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
          AND c ILIKE 'timezone=%') AS role_setting,
      current_setting('TimeZone') AS session_zone,
      current_setting('search_path') AS search_path`,
};

export async function serverVersionCheck(db: Queryable): Promise<CheckResult> {
  const row = await one(db, SQL.version);
  const major = Math.floor(num(row.num) / 10000);
  return result(
    "server version",
    major === 17 ? "pass" : "fail",
    `${String(row.text).split(" on ")[0]} (the plan assumes PostgreSQL 17)`,
  );
}

export async function rolesCheck(db: Queryable): Promise<CheckResult> {
  const { rows } = await db.query(SQL.roles, [[...REQUIRED_ROLES]]);
  const found = rows.map((r) => String(r.rolname));
  const missing = REQUIRED_ROLES.filter((r) => !found.includes(r));
  const attrs = rows
    .map(
      (r) =>
        `${String(r.rolname)}(login=${String(r.rolcanlogin)}, bypassrls=${String(r.rolbypassrls)})`,
    )
    .join(", ");
  return result(
    "roles",
    missing.length === 0 ? "pass" : "fail",
    missing.length === 0
      ? attrs
      : `missing ${missing.join(", ")}; the lockdown's role guard would skip silently. Present: ${attrs || "none"}`,
  );
}

/** Both Data API roles hold nothing on public's tables, sequences or functions, and cannot read a table. */
export async function dataApiChecks(db: Queryable): Promise<CheckResult[]> {
  const { rows } = await db.query(SQL.dataApiGrants, [[...DATA_API_ROLES]]);
  const out: CheckResult[] = [];
  const held = rows.filter(
    (r) =>
      num(r.tables) + num(r.sequences) + num(r.function_grants) > 0 ||
      num(r.app_tables) === 0,
  );
  out.push(
    result(
      "Data API grants (catalog)",
      rows.length === DATA_API_ROLES.length && held.length === 0
        ? "pass"
        : "fail",
      rows
        .map(
          (r) =>
            `${String(r.rolname)}: ${num(r.tables)} of ${num(r.app_tables)} tables, ${num(r.sequences)} sequences, ${num(r.function_grants)} function grants held`,
        )
        .join("; ") || "neither role exists",
    ),
  );

  const table = String((await one(db, SQL.probeTable)).relname);
  for (const role of DATA_API_ROLES) out.push(await readAs(db, role, table));

  const { rows: fns } = await db.query(SQL.functionsViaPublic);
  out.push(
    result(
      "Data API function execute (PUBLIC default)",
      "info",
      fns.length === 0
        ? "no public function is callable by anon"
        : `${fns.length} public functions stay callable by anon through the PUBLIC default (the REVOKE names anon and authenticated, not PUBLIC): ${fns
            .slice(0, 8)
            .map((f) => String(f.proname))
            .join(", ")}${fns.length > 8 ? ", ..." : ""}`,
    ),
  );
  return out;
}

/** A read of one app table as `role`: refused with 42501, or skipped when this connection cannot assume the role. */
async function readAs(
  db: Queryable,
  role: string,
  table: string,
): Promise<CheckResult> {
  const name = `${role} reads ${table}`;
  await db.query("BEGIN");
  try {
    try {
      await db.query(`SET LOCAL ROLE ${quote(role)}`);
    } catch (error) {
      return result(
        name,
        "info",
        `skipped: this connection cannot SET ROLE ${role} (${errorCode(error)}); the catalog check above stands`,
      );
    }
    try {
      await db.query(`SELECT 1 FROM ${quote(table)} LIMIT 1`);
      return result(name, "fail", `${role} can read ${table}`);
    } catch (error) {
      const code = errorCode(error);
      return result(
        name,
        code === "42501" ? "pass" : "fail",
        code === "42501"
          ? "permission denied (42501)"
          : `unexpected error ${code}`,
      );
    }
  } finally {
    await db.query("ROLLBACK");
  }
}

/** Row-level security is on for every table, not forced on the owner, and no policy opens one. */
export async function rowSecurityCheck(db: Queryable): Promise<CheckResult> {
  const row = await one(db, SQL.rowSecurity);
  const open = row.open_tables as string[];
  const forced = row.forced_tables as string[];
  const problems = [
    num(row.tables) === 0 ? "no table in public" : null,
    open.length > 0 ? `row-level security is off on ${open.join(", ")}` : null,
    forced.length > 0
      ? `row-level security is forced on the owner of ${forced.join(", ")}`
      : null,
    num(row.policies) > 0 ? `${num(row.policies)} policies in public` : null,
  ].filter((p): p is string => p !== null);
  return result(
    "row-level security",
    problems.length === 0 ? "pass" : "fail",
    problems.length === 0
      ? `on for all ${num(row.tables)} tables, with no policy`
      : problems.join("; "),
  );
}

export async function extensionsCheck(db: Queryable): Promise<CheckResult> {
  const { rows } = await db.query(SQL.extensions);
  const list = rows.map((r) => `${String(r.extname)} in ${String(r.nspname)}`);
  const inPublic = rows.filter((r) => r.nspname === "public");
  const gist = rows.find((r) => r.extname === "btree_gist");
  const problems = [
    gist ? null : "btree_gist is not installed",
    gist && gist.nspname !== "extensions"
      ? `btree_gist is in ${String(gist.nspname)}, not extensions`
      : null,
    inPublic.length > 0
      ? `extensions in public: ${inPublic.map((r) => String(r.extname)).join(", ")}`
      : null,
  ].filter((p): p is string => p !== null);
  return result(
    "extensions and their schemas",
    problems.length === 0 ? "pass" : "fail",
    problems.length === 0 ? list.join(", ") : problems.join("; "),
  );
}

export const EXCLUSION_NAMES = [
  "occurrence_no_confirmed_overlap",
  "program_assignment_no_active_overlap",
] as const;

/** Both overlap exclusions exist, are valid, and their `gist_*` operator classes live in `extensions`. */
export async function exclusionCatalogCheck(
  db: Queryable,
): Promise<CheckResult> {
  const { rows } = await db.query(SQL.exclusions);
  const problems: string[] = [];
  for (const name of EXCLUSION_NAMES) {
    const row = rows.find((r) => r.conname === name);
    if (!row) {
      problems.push(`${name} is missing`);
      continue;
    }
    if (!String(row.def).startsWith("EXCLUDE USING gist"))
      problems.push(`${name} is not a gist exclusion`);
    if (row.indisvalid !== true) problems.push(`${name} is not valid`);
    const gistClasses = String(row.opclasses)
      .split(", ")
      .filter((c) => c.startsWith("gist_"));
    if (gistClasses.length === 0)
      problems.push(`${name} resolved no btree_gist operator class`);
    for (const c of gistClasses)
      if (!c.endsWith(" in extensions"))
        problems.push(`${name} resolved ${c}, not one in extensions`);
  }
  if (rows.length !== EXCLUSION_NAMES.length)
    problems.push(
      `expected ${EXCLUSION_NAMES.length} exclusion constraints, found ${rows.length}`,
    );
  return result(
    "exclusion constraints resolve their operators",
    problems.length === 0 ? "pass" : "fail",
    problems.length === 0
      ? rows
          .map((r) => `${String(r.conname)}: ${String(r.opclasses)}`)
          .join("; ")
      : problems.join("; "),
  );
}

interface ProbeCase {
  label: string;
  values: string;
  expect: "ok" | "violation";
}
interface ExclusionProbe {
  table: string;
  constraint: (typeof EXCLUSION_NAMES)[number];
  columns: string;
  cases: ProbeCase[];
}

const HOST_A = "00000000-0000-7000-8000-00000000000a";
const HOST_B = "00000000-0000-7000-8000-00000000000b";
const PROGRAM = "00000000-0000-7000-8000-000000000011";
const MEMBER_A = "00000000-0000-7000-8000-000000000021";
const MEMBER_B = "00000000-0000-7000-8000-000000000022";

/** Rows go into a temporary clone that carries the real constraint definition, so no foreign key or other trigger is involved. */
export const EXCLUSION_PROBES: ExclusionProbe[] = [
  {
    table: "AppointmentOccurrence",
    constraint: "occurrence_no_confirmed_overlap",
    columns: `"expertProfileId", "startsAt", "endsAt", "isTentative"`,
    cases: [
      {
        label: "first booking",
        values: `('${HOST_A}', '2030-01-01T10:00:00Z', '2030-01-01T11:00:00Z', false)`,
        expect: "ok",
      },
      {
        label: "overlapping booking, same host",
        values: `('${HOST_A}', '2030-01-01T10:30:00Z', '2030-01-01T11:30:00Z', false)`,
        expect: "violation",
      },
      {
        label: "back-to-back booking",
        values: `('${HOST_A}', '2030-01-01T11:00:00Z', '2030-01-01T12:00:00Z', false)`,
        expect: "ok",
      },
      {
        label: "same time, other host",
        values: `('${HOST_B}', '2030-01-01T10:00:00Z', '2030-01-01T11:00:00Z', false)`,
        expect: "ok",
      },
      {
        label: "overlapping tentative hold",
        values: `('${HOST_A}', '2030-01-01T10:15:00Z', '2030-01-01T10:45:00Z', true)`,
        expect: "ok",
      },
    ],
  },
  {
    table: "ProgramAssignment",
    constraint: "program_assignment_no_active_overlap",
    columns: `"programId", "orgMembershipId", "periodStart", "periodEnd", "status"`,
    cases: [
      {
        label: "first assignment",
        values: `('${PROGRAM}', '${MEMBER_A}', '2030-01-01T00:00:00Z', '2030-02-01T00:00:00Z', 'ACTIVE')`,
        expect: "ok",
      },
      {
        label: "overlapping active assignment",
        values: `('${PROGRAM}', '${MEMBER_A}', '2030-01-15T00:00:00Z', '2030-02-15T00:00:00Z', 'ACTIVE')`,
        expect: "violation",
      },
      {
        label: "back-to-back assignment",
        values: `('${PROGRAM}', '${MEMBER_A}', '2030-02-01T00:00:00Z', '2030-03-01T00:00:00Z', 'ACTIVE')`,
        expect: "ok",
      },
      {
        label: "same period, other member",
        values: `('${PROGRAM}', '${MEMBER_B}', '2030-01-15T00:00:00Z', '2030-02-15T00:00:00Z', 'ACTIVE')`,
        expect: "ok",
      },
      {
        label: "overlapping closed assignment",
        values: `('${PROGRAM}', '${MEMBER_A}', '2030-01-15T00:00:00Z', '2030-02-15T00:00:00Z', 'CLOSED')`,
        expect: "ok",
      },
    ],
  },
];

/** Inserts overlapping rows and expects `23P01` exactly where the constraint should refuse. */
export async function exclusionBehaviourCheck(
  db: Queryable,
  probe: ExclusionProbe,
): Promise<CheckResult> {
  const name = `${probe.constraint} refuses an overlap`;
  const problems: string[] = [];
  await db.query("BEGIN");
  try {
    await db.query(
      `CREATE TEMP TABLE rehearsal_probe (LIKE ${quote(probe.table)} INCLUDING DEFAULTS) ON COMMIT DROP`,
    );
    const { rows: required } = await db.query(
      `SELECT attname FROM pg_attribute WHERE attrelid = 'pg_temp.rehearsal_probe'::regclass
        AND attnum > 0 AND NOT attisdropped AND attnotnull`,
    );
    if (required.length > 0)
      await db.query(
        `ALTER TABLE rehearsal_probe ${required.map((r) => `ALTER COLUMN ${quote(String(r.attname))} DROP NOT NULL`).join(", ")}`,
      );
    const { rows } = await db.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2`,
      [quote(probe.table), probe.constraint],
    );
    if (rows.length === 0) return result(name, "fail", "constraint is missing");
    await db.query(
      `ALTER TABLE rehearsal_probe ADD CONSTRAINT rehearsal_probe_excl ${String(rows[0].def)}`,
    );
    for (const c of probe.cases) {
      await db.query("SAVEPOINT probe_case");
      let code = "ok";
      try {
        await db.query(
          `INSERT INTO rehearsal_probe (${probe.columns}) VALUES ${c.values}`,
        );
        await db.query("RELEASE SAVEPOINT probe_case");
      } catch (error) {
        code = errorCode(error);
        await db.query("ROLLBACK TO SAVEPOINT probe_case");
      }
      const wanted = c.expect === "ok" ? "ok" : "23P01";
      if (code !== wanted)
        problems.push(`${c.label}: expected ${wanted}, got ${code}`);
    }
  } catch (error) {
    problems.push(`could not set the probe up: ${errorCode(error)}`);
  } finally {
    await db.query("ROLLBACK");
  }
  return result(
    name,
    problems.length === 0 ? "pass" : "fail",
    problems.length === 0
      ? `${probe.cases.length} inserts behaved: the overlap raised 23P01, the others were accepted`
      : problems.join("; "),
  );
}

/** Every app function in public pins `search_path`. */
export async function searchPathCheck(db: Queryable): Promise<CheckResult> {
  const { rows } = await db.query(SQL.functionSearchPath);
  const unpinned = rows.filter((r) => !r.pinned).map((r) => String(r.proname));
  const values = [...new Set(rows.map((r) => String(r.pinned)))];
  return result(
    "functions pin search_path",
    rows.length > 0 && unpinned.length === 0 ? "pass" : "fail",
    rows.length === 0
      ? "no function in public"
      : unpinned.length === 0
        ? `${rows.length} functions, all pinned to: ${values.join(" | ")}`
        : `${unpinned.length} of ${rows.length} unpinned: ${unpinned.join(", ")}`,
  );
}

const isUtc = (setting: string) => /^timezone=(utc|etc\/utc)$/i.test(setting);

/** Runbook step 6's three readings: the database setting, the role's own setting, and the session. */
export async function timezoneChecks(db: Queryable): Promise<CheckResult[]> {
  const row = await one(db, SQL.timezone);
  const dbSetting = (row.database_setting as string[] | null) ?? [];
  const roleSetting = (row.role_setting as string[] | null) ?? [];
  return [
    result(
      "time zone: database setting",
      dbSetting.length === 1 && isUtc(dbSetting[0]) ? "pass" : "fail",
      dbSetting.length === 0
        ? "unset: the owner has not run ALTER DATABASE postgres SET timezone TO 'UTC' (runbook-cutover.md step 6)"
        : dbSetting.join(", "),
    ),
    result(
      "time zone: connecting role's setting",
      roleSetting.every(isUtc) ? "pass" : "fail",
      roleSetting.length === 0 ? "absent" : roleSetting.join(", "),
    ),
    result(
      "time zone: direct session",
      /^(utc|etc\/utc)$/i.test(String(row.session_zone)) ? "pass" : "fail",
      String(row.session_zone),
    ),
    result(
      "search_path of the direct session",
      "info",
      String(row.search_path),
    ),
  ];
}

/** A pooled connection with no start-up options: simple, parameterised and in-transaction statements, no named prepared statement. */
export async function poolerChecks(db: Queryable): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const attempt = async (name: string, run: () => Promise<string>) => {
    try {
      out.push(result(name, "pass", await run()));
    } catch (error) {
      out.push(result(name, "fail", errorCode(error)));
    }
  };
  await attempt("pooler: simple query", async () => {
    await one(db, "SELECT 1 AS one");
    return "SELECT 1";
  });
  await attempt("pooler: parameterised query (unnamed statement)", async () => {
    const n = num((await one(db, "SELECT $1::int + 1 AS n", [41])).n);
    if (n !== 42) throw new Error(`got ${n}`);
    return "SELECT $1::int + 1 = 42";
  });
  await attempt("pooler: time zone of a fresh session", async () => {
    const zone = String((await one(db, "SHOW timezone")).TimeZone);
    if (!/^(utc|etc\/utc)$/i.test(zone))
      throw new Error(`the pooler session runs in ${zone}`);
    return zone;
  });
  await attempt("pooler: transaction keeps one backend", async () => {
    await db.query("BEGIN");
    try {
      const before = num((await one(db, "SELECT pg_backend_pid() AS pid")).pid);
      await db.query("CREATE TEMP TABLE rehearsal_pool (x int) ON COMMIT DROP");
      await db.query("INSERT INTO rehearsal_pool VALUES (1)");
      const count = num(
        (await one(db, "SELECT count(*) AS n FROM rehearsal_pool")).n,
      );
      const after = num((await one(db, "SELECT pg_backend_pid() AS pid")).pid);
      if (before !== after || count !== 1)
        throw new Error(`pid ${before} then ${after}, ${count} rows`);
      return `one backend for the whole transaction, 1 row written and read`;
    } finally {
      await db.query("ROLLBACK");
    }
  });
  return out;
}
