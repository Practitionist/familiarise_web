/**
 * Cutover rehearsal 9: the baseline and the twelve rendered migrations on a throwaway Supabase project,
 * with `btree_gist` in `extensions`, then the Supabase-specific checks and a catalog diff against the
 * old-way build on a local server. Doc: docs/prisma/07-sidecars-to-migrations-plan.md, section 9;
 * owner steps: .claude/skills/schema/references/runbook-cutover.md, "Rehearsal 9".
 *
 * Usage: REHEARSAL_SUPABASE_URL=… REHEARSAL_SUPABASE_POOLER_URL=… REHEARSAL_SUPABASE_PROJECT_REF=… \
 *        REHEARSAL_SERVER_URL=postgresql://postgres:postgres@localhost:<port>/postgres \
 *          tsx scripts/db/rehearsal-9-supabase.ts [--report <file>]
 *        tsx scripts/db/rehearsal-9-supabase.ts --local-dry-run   (CI: no Supabase, REHEARSAL_SERVER_URL only)
 * scripts/dev/cutover-rehearsal.sh --supabase starts the local container and runs this.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { parse } from "pg-connection-string";
import type { ClientConfig } from "pg";

import {
  PUSHED_DB,
  allowlistSchema,
  baselineSql,
  buildOldWay,
  catalogQueries,
  databaseUrl,
  diffCatalogs,
  readCatalog,
  recreateDatabase,
  rehearsalServer,
  withClient,
  wrap,
  type AllowedDifference,
  type Catalog,
  type CatalogDiff,
} from "./cutover-rehearsal";
import { renderMigrations } from "./cutover-migration-plan";
import {
  EXCLUSION_PROBES,
  dataApiChecks,
  exclusionBehaviourCheck,
  exclusionCatalogCheck,
  extensionsCheck,
  poolerChecks,
  rolesCheck,
  searchPathCheck,
  serverVersionCheck,
  timezoneChecks,
  type CheckResult,
} from "./rehearsal-9-checks";

export const ALLOWLIST_FILE = path.join(
  __dirname,
  "rehearsal-9-allowlist.json",
);
/** The shared project, development and production alike: no rehearsal ever connects to it. */
export const DENIED_PROJECT_REFS = ["pzmbxqdgibfkhjwzeprf"];
const REF = /^[a-z0-9]{20}$/;
const HISTORY9_DB = "rehearsal_history9";

export interface SupabaseTarget {
  ref: string;
  /** Applies the migrations: the direct connection, or the session pooler on an IPv4-only network. */
  direct: ClientConfig;
  /** The transaction pooler, port 6543. */
  pooler: ClientConfig;
  directKind: "direct" | "session pooler";
}

function refuseDenied(name: string, raw: string): void {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // an undecodable value is still searched raw
  }
  const haystack = `${raw}\n${decoded}`.toLowerCase();
  const hit = DENIED_PROJECT_REFS.find((ref) => haystack.includes(ref));
  if (hit)
    throw new Error(`refusing ${name}: it names the shared project ${hit}`);
}

/** A Supabase endpoint's project ref, from `db.<ref>.supabase.co` or a pooler user `postgres.<ref>`. */
function endpoint(
  name: string,
  raw: string,
  ports: number[],
): { ref: string; config: ClientConfig; viaPooler: boolean } {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(raw);
  } catch {
    throw new Error(`${name} is not a connection URL`);
  }
  const host = (parsed.host ?? "").toLowerCase();
  const port = parsed.port ? Number(parsed.port) : 5432;
  const direct = /^db\.([a-z0-9]{20})\.supabase\.co$/.exec(host);
  const pooled = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host);
  const user = parsed.user ?? "";
  const pooledRef = /^postgres\.([a-z0-9]{20})$/.exec(user)?.[1];
  const ref = direct ? direct[1] : pooled ? pooledRef : undefined;
  if (!direct && !pooled)
    throw new Error(
      `refusing ${name}: ${host || "no host"} is not a Supabase host (db.<ref>.supabase.co or *.pooler.supabase.com)`,
    );
  if (!ref || !REF.test(ref))
    throw new Error(
      `${name} names no project ref: a pooler user must be postgres.<ref>`,
    );
  if (!ports.includes(port))
    throw new Error(`${name} must use port ${ports.join(" or ")}, not ${port}`);
  return {
    ref,
    viaPooler: pooled,
    config: {
      host,
      port,
      user,
      password: parsed.password ?? undefined,
      database: parsed.database ?? "postgres",
      // Supabase's CA is not in Node's store, and the project is throwaway and empty.
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 20_000,
    },
  };
}

/** The throwaway project from the environment, refused unless it is a Supabase project the owner named. */
export function parseSupabaseTarget(
  env: Record<string, string | undefined>,
): SupabaseTarget {
  const urls = {
    REHEARSAL_SUPABASE_URL: env.REHEARSAL_SUPABASE_URL,
    REHEARSAL_SUPABASE_POOLER_URL: env.REHEARSAL_SUPABASE_POOLER_URL,
    REHEARSAL_SUPABASE_PROJECT_REF: env.REHEARSAL_SUPABASE_PROJECT_REF,
  };
  for (const [name, value] of Object.entries(urls)) {
    if (!value) throw new Error(`${name} is unset`);
    refuseDenied(name, value);
  }
  const direct = endpoint(
    "REHEARSAL_SUPABASE_URL",
    urls.REHEARSAL_SUPABASE_URL!,
    [5432],
  );
  const pooler = endpoint(
    "REHEARSAL_SUPABASE_POOLER_URL",
    urls.REHEARSAL_SUPABASE_POOLER_URL!,
    [6543],
  );
  const confirmed = urls.REHEARSAL_SUPABASE_PROJECT_REF!.trim();
  if (direct.ref !== pooler.ref)
    throw new Error(
      `the two URLs name different projects (${direct.ref} and ${pooler.ref})`,
    );
  if (confirmed !== direct.ref)
    throw new Error(
      `REHEARSAL_SUPABASE_PROJECT_REF ${confirmed} does not match the URLs' project ${direct.ref}`,
    );
  return {
    ref: direct.ref,
    direct: direct.config,
    pooler: pooler.config,
    directKind: direct.viaPooler ? "session pooler" : "direct",
  };
}

const GIST_FROM = /CREATE EXTENSION IF NOT EXISTS btree_gist;/;
const GIST_TO =
  "CREATE SCHEMA IF NOT EXISTS extensions;\nCREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;";
const RLS_LINE =
  'ALTER TABLE "OrgDataExportArtifact" ENABLE ROW LEVEL SECURITY;';

export interface Migration {
  folder: string;
  sql: string;
}

/** The hand edits of doc 03 section 6 that rehearsal 9 tests: btree_gist in `extensions`, and RLS on the export ledger. */
export function withHandEdits(migrations: Migration[]): {
  migrations: Migration[];
  applied: string[];
} {
  const applied: string[] = [];
  const copy = migrations.map((m) => ({ ...m }));
  const run = (
    folder: string,
    label: string,
    change: (sql: string) => string,
  ) => {
    const m = copy.find((x) => x.folder === folder);
    if (!m) throw new Error(`hand edit "${label}": ${folder} is not rendered`);
    const next = change(m.sql);
    if (next === m.sql)
      throw new Error(`hand edit "${label}" matched nothing in ${folder}`);
    m.sql = next;
    applied.push(`${folder}: ${label}`);
  };
  run(
    "0_baseline_02_extensions",
    "btree_gist in the extensions schema",
    (sql) => sql.replace(GIST_FROM, GIST_TO),
  );
  run(
    "0_baseline_01_data_api_lockdown",
    "row-level security on OrgDataExportArtifact",
    (sql) => sql.replace(/COMMIT;\s*$/, `${RLS_LINE}\nCOMMIT;\n`),
  );
  return { migrations: copy, applied };
}

/** The history to build: the wrapped baseline, then the rendered migrations with the hand edits. */
export function historyMigrations(schemaSql: string): {
  migrations: Migration[];
  applied: string[];
} {
  const edited = withHandEdits(renderMigrations());
  return {
    migrations: [
      { folder: "0_baseline", sql: wrap(schemaSql) },
      ...edited.migrations,
    ],
    applied: edited.applied,
  };
}

/** The catalog both builds are read with: the app's schema only, grants left to the explicit checks. */
export const publicScope = (skipExtensions: string[]) => ({
  onlySchema: "public",
  ignoreAcl: true,
  skipExtensions,
});

export function loadAllowlist(): AllowedDifference[] {
  return allowlistSchema.parse(
    JSON.parse(fs.readFileSync(ALLOWLIST_FILE, "utf8")),
  );
}

export interface BuildStep {
  folder: string;
  ms: number;
}

async function applyMigrations(
  client: { query(sql: string): Promise<unknown> },
  migrations: Migration[],
): Promise<BuildStep[]> {
  const steps: BuildStep[] = [];
  for (const m of migrations) {
    const start = performance.now();
    try {
      await client.query(m.sql);
    } catch (error) {
      throw new Error(`${m.folder} failed: ${(error as Error).message}`);
    }
    steps.push({ folder: m.folder, ms: performance.now() - start });
  }
  return steps;
}

export interface RehearsalReport {
  ref: string;
  directKind: string;
  date: string;
  build: BuildStep[];
  oldWayMs: number;
  handEdits: string[];
  buildError?: string;
  checks: CheckResult[];
  counts: Record<string, number>;
  diff?: CatalogDiff;
  dryRun?: boolean;
}

export function verdict(report: RehearsalReport): "PASS" | "FAIL" {
  const failed =
    report.buildError !== undefined ||
    report.checks.some((c) => c.status === "fail") ||
    report.diff === undefined ||
    report.diff.unexpected.length + report.diff.stale.length > 0;
  return failed ? "FAIL" : "PASS";
}

const secs = (ms: number) => (ms / 1000).toFixed(2);
const cell = (text: string) =>
  text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** The markdown report; it names the project ref and never a URL or a password. */
export function renderReport(report: RehearsalReport): string {
  const lines = [
    `# Rehearsal 9: ${verdict(report)}`,
    "",
    report.dryRun
      ? "- Target: the local server only, a dry run with no Supabase project"
      : `- Project ref: \`${report.ref}\` (applied through the ${report.directKind} connection)`,
    `- Date: ${report.date}`,
    `- Migrations applied: ${report.build.length} (\`0_baseline\` plus ${Math.max(report.build.length - 1, 0)} rendered), ${secs(report.build.reduce((t, s) => t + s.ms, 0))} s; the old-way build on the local server took ${secs(report.oldWayMs)} s`,
    `- Hand edits applied: ${report.handEdits.length > 0 ? report.handEdits.join("; ") : "none"}`,
  ];
  if (report.buildError)
    lines.push("", `**Build failed:** ${report.buildError}`);
  lines.push(
    "",
    "## Checks",
    "",
    "| Check | Result | Detail |",
    "| --- | --- | --- |",
    ...report.checks.map(
      (c) =>
        `| ${cell(c.name)} | ${c.status.toUpperCase()} | ${cell(c.detail)} |`,
    ),
    "",
    `## Catalog diff (${report.dryRun ? "the local history build" : "Supabase"} \`public\` against the local old-way build)`,
    "",
  );
  if (report.diff) {
    lines.push(
      `Compared: ${Object.entries(report.counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(
          ", ",
        )}. Grants are not compared; the Data API checks above cover them.`,
      "",
      `${report.diff.unexpected.length} unexpected, ${report.diff.allowed.length} allowed, ${report.diff.stale.length} stale allowlist entries.`,
    );
    for (const line of report.diff.allowed) lines.push(`- allowed ${line}`);
    for (const line of report.diff.unexpected)
      lines.push(`- UNEXPECTED ${line}`);
    for (const e of report.diff.stale)
      lines.push(`- STALE [${e.category}] ${e.side}: ${e.entry}`);
  } else lines.push("Not run: the build did not finish.");
  if (!report.dryRun)
    lines.push(
      "",
      "## After the run",
      "",
      "Delete the throwaway project in the Supabase dashboard (Project Settings, General, Delete project). Nothing else was written outside it.",
    );
  lines.push("");
  return lines.join("\n");
}

/** Reads the public-schema catalog of a build. */
const readPublic =
  (skip: string[]) => (client: Parameters<typeof readCatalog>[0]) =>
    readCatalog(client, catalogQueries(publicScope(skip)));

async function prismaRoundTrip(pooler: ClientConfig): Promise<CheckResult> {
  const name = "pooler: Prisma query and $transaction";
  const [{ PrismaClient }, { PrismaPg }, { Pool }, { utcPoolConfig }] =
    await Promise.all([
      import("@prisma/client"),
      import("@prisma/adapter-pg"),
      import("pg"),
      import("../../lib/db/utc-session"),
    ]);
  // The same wiring as lib/prisma.ts: the adapter over one pooled pg connection, unnamed statements.
  const pool = new Pool({
    ...utcPoolConfig({ ...pooler, max: 1 }),
    ssl: pooler.ssl,
  });
  const prisma = new PrismaClient({
    adapter: new PrismaPg(pool, { disposeExternalPool: true }),
  });
  try {
    const payments = await prisma.payment.count();
    const seen = await prisma.$transaction(async (tx) => {
      const pid = () =>
        tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
      const [before] = await pid();
      await tx.$executeRaw`CREATE TEMP TABLE rehearsal_prisma (x int) ON COMMIT DROP`;
      await tx.$executeRaw`INSERT INTO rehearsal_prisma VALUES (1)`;
      const [row] = await tx.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM rehearsal_prisma`;
      const [after] = await pid();
      return { same: before.pid === after.pid, rows: row.n };
    });
    const ok = seen.same && seen.rows === 1 && payments === 0;
    return {
      name,
      status: ok ? "pass" : "fail",
      detail: `payment.count() = ${payments}; interactive transaction: one backend ${seen.same}, ${seen.rows} row written and read`,
    };
  } catch (error) {
    return {
      name,
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await prisma.$disconnect();
  }
}

/** The Data API over HTTP with the anon key: a table read must not succeed. Optional, needs REHEARSAL_SUPABASE_ANON_KEY. */
async function dataApiHttpCheck(
  ref: string,
  key: string | undefined,
  table: string,
): Promise<CheckResult> {
  const name = "Data API over HTTP with the anon key";
  if (!key)
    return {
      name,
      status: "info",
      detail: "skipped: REHEARSAL_SUPABASE_ANON_KEY is unset",
    };
  const headers: Record<string, string> = { apikey: key };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  try {
    const res = await fetch(
      `https://${ref}.supabase.co/rest/v1/${encodeURIComponent(table)}?select=*&limit=1`,
      { headers },
    );
    const body = (await res.text()).slice(0, 160);
    const refused = [401, 403, 404].includes(res.status);
    return {
      name,
      status: res.ok ? "fail" : refused ? "pass" : "info",
      detail: `GET /rest/v1/${table} answered ${res.status}: ${body}`,
    };
  } catch (error) {
    return {
      name,
      status: "info",
      detail: `request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function runSupabase(
  target: SupabaseTarget,
  server: URL,
): Promise<RehearsalReport> {
  const report: RehearsalReport = {
    ref: target.ref,
    directKind: target.directKind,
    date: new Date().toISOString(),
    build: [],
    oldWayMs: 0,
    handEdits: [],
    checks: [],
    counts: {},
  };
  const schemaSql = baselineSql(server);
  await recreateDatabase(server, PUSHED_DB);
  report.oldWayMs = await buildOldWay(server, schemaSql);

  const history = historyMigrations(schemaSql);
  report.handEdits = history.applied;
  const skip = await withClient(target.direct, async (db) => {
    await db.query("SET statement_timeout = '10min'");
    const pre = [await serverVersionCheck(db), await rolesCheck(db)];
    const { rows: tables } = await db.query(
      `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'S')`,
    );
    if (Number(tables[0].n) > 0)
      pre.push({
        name: "project is empty",
        status: "fail",
        detail: `public already holds ${tables[0].n} relations; the rehearsal needs a fresh project`,
      });
    report.checks.push(...pre);
    if (pre.some((c) => c.status === "fail")) {
      report.buildError = "preconditions failed; nothing was applied";
      return [];
    }
    const { rows: ext } = await db.query("SELECT extname FROM pg_extension");
    const existing = ext.map((r) => String(r.extname));
    try {
      report.build = await applyMigrations(db, history.migrations);
    } catch (error) {
      report.buildError = (error as Error).message;
      return existing;
    }
    report.checks.push(
      ...(await dataApiChecks(db)),
      await extensionsCheck(db),
      await exclusionCatalogCheck(db),
    );
    for (const probe of EXCLUSION_PROBES)
      report.checks.push(await exclusionBehaviourCheck(db, probe));
    report.checks.push(
      await searchPathCheck(db),
      ...(await timezoneChecks(db)),
    );
    return existing;
  });
  if (report.buildError) return report;

  await withClient(target.pooler, async (db) => {
    report.checks.push(...(await poolerChecks(db)));
  });
  report.checks.push(await prismaRoundTrip(target.pooler));
  report.checks.push(
    await dataApiHttpCheck(
      target.ref,
      process.env.REHEARSAL_SUPABASE_ANON_KEY,
      "Payment",
    ),
  );

  const [supabase, pushed] = await Promise.all([
    withClient(target.direct, readPublic(skip)),
    withClient(databaseUrl(server, PUSHED_DB), readPublic(skip)),
  ]);
  report.counts = Object.fromEntries(
    Object.entries(supabase).map(([k, v]) => [k, v.length]),
  );
  report.diff = diffCatalogs(supabase, pushed, loadAllowlist());
  return report;
}

/** CI: the same build and diff on the local server, so the allowlist cannot drift before the owner spends a project. */
async function runLocalDryRun(server: URL): Promise<RehearsalReport> {
  const report: RehearsalReport = {
    ref: "none",
    directKind: "local server",
    dryRun: true,
    date: new Date().toISOString(),
    build: [],
    oldWayMs: 0,
    handEdits: [],
    checks: [],
    counts: {},
  };
  const schemaSql = baselineSql(server);
  await recreateDatabase(server, PUSHED_DB);
  await recreateDatabase(server, HISTORY9_DB);
  report.oldWayMs = await buildOldWay(server, schemaSql);
  const history = historyMigrations(schemaSql);
  report.handEdits = history.applied;
  report.build = await withClient(databaseUrl(server, HISTORY9_DB), (db) =>
    applyMigrations(db, history.migrations),
  );
  // The checks that need no Supabase role or pooler, on plain Postgres with the moved extension.
  report.checks = await withClient(
    databaseUrl(server, HISTORY9_DB),
    async (db) => {
      const checks = [
        await extensionsCheck(db),
        await exclusionCatalogCheck(db),
      ];
      for (const probe of EXCLUSION_PROBES)
        checks.push(await exclusionBehaviourCheck(db, probe));
      checks.push(await searchPathCheck(db));
      return checks;
    },
  );
  const skip = ["plpgsql"];
  const [built, pushed]: Catalog[] = await Promise.all([
    withClient(databaseUrl(server, HISTORY9_DB), readPublic(skip)),
    withClient(databaseUrl(server, PUSHED_DB), readPublic(skip)),
  ]);
  report.counts = Object.fromEntries(
    Object.entries(built).map(([k, v]) => [k, v.length]),
  );
  report.diff = diffCatalogs(built, pushed, loadAllowlist());
  return report;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const server = rehearsalServer(process.env.REHEARSAL_SERVER_URL);
  const dry = args.includes("--local-dry-run");
  const reportIndex = args.indexOf("--report");
  const reportFile =
    reportIndex >= 0 && args[reportIndex + 1]
      ? args[reportIndex + 1]
      : path.join(os.tmpdir(), "rehearsal-9-report.md");
  const report = dry
    ? await runLocalDryRun(server)
    : await runSupabase(parseSupabaseTarget(process.env), server);
  const markdown = renderReport(report);
  fs.writeFileSync(reportFile, markdown);
  console.log(markdown);
  for (const line of report.diff?.unexpected ?? [])
    console.error(`::error title=Rehearsal 9::${line}`);
  for (const e of report.diff?.stale ?? [])
    console.error(
      `::error title=Rehearsal 9::stale allowlist entry [${e.category}] ${e.side}: ${e.entry}`,
    );
  console.log(`report written to ${reportFile}`);
  if (dry)
    console.log(
      `rehearsal-9 dry run: ${report.diff?.unexpected.length ?? "?"} unexpected, ${report.diff?.allowed.length ?? "?"} allowed, ${report.diff?.stale.length ?? "?"} stale allowlist entries`,
    );
  if (verdict(report) === "FAIL") process.exit(1);
}

if (
  process.argv[1] &&
  path.basename(process.argv[1]) === "rehearsal-9-supabase.ts"
)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
