/**
 * The database holds every named object the migration history declares: the CHECK and
 * EXCLUDE constraints, indexes, triggers, views and functions, with later drops and
 * renames applied, and its session and database time zone are UTC.
 * `prisma migrate status` proves which migrations ran; this proves what they left.
 *
 * Read-only: it only reads the catalog and the time zone settings. By hand, against
 * any database: `DATABASE_URL=<url> npm run db:check`. Exits 0 with a warning when
 * DATABASE_URL is unset.
 */
// CI writes the secret to .env as a file, and only Next loads that implicitly.
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

import prisma from "../../lib/prisma";
import {
  parseSidecarSql,
  stripSqlComments,
  type SidecarObject,
} from "../db/sidecar-objects";
import {
  readSessionTimeZone,
  sessionTimeZoneProblems,
} from "../db/session-time-zone";
import {
  MIGRATIONS_DIR,
  migrationFolders,
  rawStatements,
} from "./check-migrations";

export { stripSqlComments };

type Expected = SidecarObject;

const IDENT = String.raw`(?:"?\w+"?\.)?"?(\w+)"?`;
const statementRe = (pattern: string) => new RegExp(`^${pattern}`, "i");
const DROP_INDEX = statementRe(
  String.raw`DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?${IDENT}`,
);
const DROP_TRIGGER = statementRe(
  String.raw`DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+ON\s+${IDENT}`,
);
const DROP_VIEW = statementRe(
  String.raw`DROP\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+EXISTS\s+)?${IDENT}`,
);
const DROP_FUNCTION = statementRe(
  String.raw`DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?${IDENT}`,
);
const DROP_TABLE = statementRe(
  String.raw`DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${IDENT}`,
);
const ALTER_TABLE = statementRe(
  String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${IDENT}`,
);
const RENAME_TABLE = statementRe(
  String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+RENAME\s+TO\s+${IDENT}`,
);
const RENAME_INDEX = statementRe(
  String.raw`ALTER\s+INDEX\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+RENAME\s+TO\s+${IDENT}`,
);
const RENAME_TRIGGER = statementRe(
  String.raw`ALTER\s+TRIGGER\s+${IDENT}\s+ON\s+${IDENT}\s+RENAME\s+TO\s+${IDENT}`,
);
const RENAME_VIEW = statementRe(
  String.raw`ALTER\s+VIEW\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+RENAME\s+TO\s+${IDENT}`,
);
const DROP_CONSTRAINT = /DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/gi;
const RENAME_CONSTRAINT = /RENAME\s+CONSTRAINT\s+"?(\w+)"?\s+TO\s+"?(\w+)"?/gi;

const key = (o: Expected) =>
  o.kind === "function"
    ? `function ${o.name}(${(o.args ?? []).join(",")})`
    : `${o.kind} ${o.name}`;

/** Applies one statement's drops and renames to the declared objects. */
function forget(declared: Map<string, Expected>, statement: string): void {
  const remove = (match: (o: Expected) => boolean) => {
    for (const [k, o] of declared) if (match(o)) declared.delete(k);
  };
  const rename = (kind: Expected["kind"], from: string, to: string) => {
    const o = declared.get(`${kind} ${from}`);
    if (!o) return;
    declared.delete(`${kind} ${from}`);
    declared.set(`${kind} ${to}`, { ...o, name: to });
  };
  let m: RegExpExecArray | null;
  if ((m = DROP_INDEX.exec(statement))) {
    remove((o) => o.kind === "index" && o.name === m![1]);
  } else if ((m = DROP_TRIGGER.exec(statement))) {
    remove((o) => o.kind === "trigger" && o.name === m![1]);
  } else if ((m = DROP_VIEW.exec(statement))) {
    remove((o) => o.kind === "view" && o.name === m![1]);
  } else if ((m = DROP_FUNCTION.exec(statement))) {
    remove((o) => o.kind === "function" && o.name === m![1]);
  } else if ((m = DROP_TABLE.exec(statement))) {
    remove((o) => o.kind !== "view" && o.table === m![1]);
  } else if ((m = RENAME_INDEX.exec(statement))) {
    rename("index", m[1], m[2]);
  } else if ((m = RENAME_TRIGGER.exec(statement))) {
    rename("trigger", m[1], m[3]);
  } else if ((m = RENAME_VIEW.exec(statement))) {
    rename("view", m[1], m[2]);
  } else if ((m = RENAME_TABLE.exec(statement))) {
    for (const o of declared.values()) if (o.table === m[1]) o.table = m[2];
  } else if (ALTER_TABLE.test(statement)) {
    for (const d of statement.matchAll(DROP_CONSTRAINT))
      remove((o) => o.kind === "constraint" && o.name === d[1]);
    for (const r of statement.matchAll(RENAME_CONSTRAINT))
      rename("constraint", r[1], r[2]);
  }
}

/** Every named object the history leaves in place, read in the order `migrate deploy` applies it. */
export function historyObjects(dir: string = MIGRATIONS_DIR): Expected[] {
  const declared = new Map<string, Expected>();
  for (const folder of migrationFolders(dir)) {
    const sql = fs.readFileSync(
      path.join(dir, folder, "migration.sql"),
      "utf8",
    );
    for (const statement of rawStatements(sql)) {
      const text = statement.trim();
      forget(declared, text);
      for (const o of parseSidecarSql(text, folder)) declared.set(key(o), o);
    }
  }
  return [...declared.values()];
}

/** The declared objects the database does not hold. */
export async function missingSidecarObjects(
  db: Pick<typeof prisma, "$queryRaw">,
  expected: readonly Expected[],
): Promise<Expected[]> {
  const constraints = new Set(
    (
      await db.$queryRaw<{ conname: string }[]>`
        SELECT c.conname FROM pg_constraint c
        JOIN pg_namespace n ON n.oid = c.connamespace AND n.nspname = 'public'
      `
    ).map((r) => r.conname),
  );
  const indexes = new Set(
    (
      await db.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
      `
    ).map((r) => r.indexname),
  );
  const triggers = new Set(
    (
      await db.$queryRaw<{ tgname: string }[]>`
        SELECT t.tgname FROM pg_trigger t
        JOIN pg_class cl ON cl.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = 'public'
        WHERE NOT t.tgisinternal
      `
    ).map((r) => r.tgname),
  );

  const views = new Set(
    (
      await db.$queryRaw<{ viewname: string }[]>`
        SELECT viewname FROM pg_views WHERE schemaname = 'public'
      `
    ).map((r) => r.viewname),
  );

  // Resolved by exact signature, so an overload or a different return type is not the declared function.
  const declared = expected.filter((e) => e.kind === "function");
  const functions = new Set(
    (
      await db.$queryRaw<{ name: string }[]>`
        SELECT e.name FROM unnest(
          ${declared.map((e) => e.name)}::text[],
          ${declared.map((e) => `public.${e.name}(${(e.args ?? []).join(", ")})`)}::text[],
          ${declared.map((e) => e.returns ?? "void")}::text[]
        ) AS e(name, signature, returns)
        JOIN pg_proc p ON p.oid = to_regprocedure(e.signature)
        WHERE p.prorettype = to_regtype(e.returns)
      `
    ).map((r) => r.name),
  );

  const catalog: Record<Expected["kind"], Set<string>> = {
    constraint: constraints,
    index: indexes,
    trigger: triggers,
    view: views,
    function: functions,
  };
  return expected.filter((e) => !catalog[e.kind].has(e.name));
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.warn(
      "::warning title=Database Object Check Skipped::DATABASE_URL is unset; the declared-object check was skipped.",
    );
    console.log("check-db-sidecars: DATABASE_URL unset — skipping");
    return;
  }

  const expected = historyObjects();
  if (expected.length === 0) {
    console.error(
      "check-db-sidecars: parsed zero objects from prisma/migrations; the parser or the history changed shape",
    );
    process.exitCode = 1;
    return;
  }

  const missing = await missingSidecarObjects(prisma, expected);
  // Through the pooled DATABASE_URL the session zone is the database's own setting;
  // on a direct URL lib/prisma.ts sets UTC itself, so only databaseZone proves the database setting.
  const timeZone = await readSessionTimeZone((sql) =>
    prisma.$queryRawUnsafe(sql),
  );
  const timeZoneProblems = sessionTimeZoneProblems(timeZone);

  if (missing.length > 0) {
    console.error(
      `check-db-sidecars: FAILED — ${missing.length} of ${expected.length} declared objects are missing from the database:\n`,
    );
    for (const m of missing) {
      console.error(
        `  - ${m.kind} "${m.name}"${m.table ? ` on "${m.table}"` : ""} (declared in prisma/migrations/${m.source})`,
      );
    }
    console.error(
      "\nRun `prisma migrate status` against this database. If every migration is applied, the object " +
        "was dropped outside the history: restore it with a new migration, never by hand.",
    );
    process.exitCode = 1;
  }
  for (const problem of timeZoneProblems) {
    console.error(`check-db-sidecars: FAILED — ${problem}`);
    process.exitCode = 1;
  }
  if (missing.length > 0 || timeZoneProblems.length > 0) return;

  console.log(
    `check-db-sidecars: ok (${expected.length} declared objects present — ` +
      `${expected.filter((e) => e.kind === "constraint").length} constraints, ` +
      `${expected.filter((e) => e.kind === "index").length} indexes, ` +
      `${expected.filter((e) => e.kind === "trigger").length} triggers, ` +
      `${expected.filter((e) => e.kind === "view").length} views, ` +
      `${expected.filter((e) => e.kind === "function").length} functions; ` +
      `session and database time zone ${timeZone.sessionZone})`,
  );
}

// Only as a script: a bare `main()` would open a connection when a test imports this file.
if (process.argv[1] && /check-db-sidecars/.test(process.argv[1])) {
  main()
    .catch((err) => {
      console.error("check-db-sidecars: fatal", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
