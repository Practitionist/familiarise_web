/**
 * CI guard — the SQL sidecars must actually be applied to the live database.
 *
 * Prisma manages neither triggers nor CHECK/EXCLUDE constraints, so every money
 * invariant that cannot be expressed in PSL lives in `prisma/sql/*.sql` and is
 * applied by `npm run db:sidecars`. The trap is that `npm run db:push:schema`
 * exists as a standalone script: run it on its own and the ledger balance
 * trigger plus every money CHECK silently disappear, with nothing in the
 * application or the test suite noticing. The double-entry invariant would then
 * be enforced by application code alone.
 *
 * This asserts that every named object declared in the sidecars is present in
 * the live catalog. It parses the SQL rather than hard-coding a list, so adding
 * a constraint to the sidecar automatically extends the guard. It also asserts
 * the session and database time zone are UTC (scripts/db/session-time-zone.ts).
 *
 * Skips cleanly (exit 0) when DATABASE_URL is absent, so forks and PRs without
 * secrets are not punished.
 */
// Without this the script reads a bare process.env, finds no DATABASE_URL, and
// self-skips with exit 0 — which is how this guard reported success on every CI
// run while never once executing. CI writes the secret to .env as a FILE; only
// Next loads that implicitly. Every other DB-touching script here does the same.
import "dotenv/config";
import path from "node:path";

import prisma from "../../lib/prisma";

const ROOT = path.join(__dirname, "..", "..");
const SQL_DIR = path.join(ROOT, "prisma", "sql");

import {
  parseSidecarDirectory,
  stripSqlComments,
  type SidecarObject,
} from "../db/sidecar-objects";
import {
  readSessionTimeZone,
  sessionTimeZoneProblems,
} from "../db/session-time-zone";

// Re-exported so the existing comment-stripping test keeps its import path;
// the implementation lives in scripts/db/sidecar-objects.ts (#1319).
export { stripSqlComments };

type Expected = SidecarObject;

function parseSidecars(): Expected[] {
  return parseSidecarDirectory(SQL_DIR);
}

/** The declared sidecar objects the database does not hold. */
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
      "::warning title=Database Sidecar Check Skipped::DATABASE_URL is unset — live database sidecar verification was skipped.",
    );
    console.log("check-db-sidecars: DATABASE_URL unset — skipping");
    return;
  }

  const expected = parseSidecars();
  if (expected.length === 0) {
    console.error(
      "check-db-sidecars: parsed zero objects from prisma/sql — the parser or the sidecars changed shape",
    );
    process.exitCode = 1;
    return;
  }

  const missing = await missingSidecarObjects(prisma, expected);
  // Through the pooled DATABASE_URL the session zone is the database's own setting;
  // on a direct URL lib/prisma.ts sets UTC itself, so only databaseZone proves the sidecar.
  const timeZone = await readSessionTimeZone((sql) =>
    prisma.$queryRawUnsafe(sql),
  );
  const timeZoneProblems = sessionTimeZoneProblems(timeZone);

  if (missing.length > 0) {
    console.error(
      `check-db-sidecars: FAILED — ${missing.length} of ${expected.length} sidecar objects are missing from the live database:\n`,
    );
    for (const m of missing) {
      console.error(
        `  - ${m.kind} "${m.name}"${m.table ? ` on "${m.table}"` : ""} (declared in prisma/sql/${m.source})`,
      );
    }
    console.error(
      "\nRun `npm run db:sidecars` against this database. If this fired right after a schema " +
        "change, someone almost certainly ran `npm run db:push:schema` instead of `npm run db:push` — " +
        "the former does not reapply the trigger or the CHECK constraints.",
    );
    process.exitCode = 1;
  }
  for (const problem of timeZoneProblems) {
    console.error(`check-db-sidecars: FAILED — ${problem}`);
    process.exitCode = 1;
  }
  if (missing.length > 0 || timeZoneProblems.length > 0) return;

  console.log(
    `check-db-sidecars: ok (${expected.length} sidecar objects present — ` +
      `${expected.filter((e) => e.kind === "constraint").length} constraints, ` +
      `${expected.filter((e) => e.kind === "index").length} indexes, ` +
      `${expected.filter((e) => e.kind === "trigger").length} triggers, ` +
      `${expected.filter((e) => e.kind === "view").length} views, ` +
      `${expected.filter((e) => e.kind === "function").length} functions; ` +
      `session and database time zone ${timeZone.sessionZone})`,
  );
}

// Only run when invoked as a script. `stripSqlComments` is unit-tested, and a
// bare `main()` at module scope meant importing it opened a database connection
// and raced the test runner's teardown.
if (process.argv[1] && /check-db-sidecars/.test(process.argv[1])) {
  main()
    .catch((err) => {
      console.error("check-db-sidecars: fatal", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
