/**
 * Cutover rehearsals 1 and 2 on a throwaway Postgres server (localhost only).
 *
 * 1. Builds `rehearsal_history` from empty: the wrapped `migrate diff --from-empty` baseline,
 *    then the rendered `0_baseline_NN_*` migrations in order, and times it.
 * 2. Builds `rehearsal_pushed` the old way: the same schema SQL, then every replayed sidecar
 *    in apply order. Diffs the two catalogs and fails on any difference not in
 *    scripts/db/cutover-rehearsal-allowlist.json.
 *
 * Usage: REHEARSAL_SERVER_URL=postgresql://postgres:postgres@localhost:<port>/postgres \
 *          tsx scripts/db/cutover-rehearsal.ts
 * Locally, scripts/dev/cutover-rehearsal.sh starts the container and runs this.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { Client } from "pg";
import { z } from "zod";

import { renderMigrations } from "./cutover-migration-plan";
import { SIDECAR_FILES } from "./sidecar-objects";

const ROOT = path.join(__dirname, "..", "..");
export const ALLOWLIST_FILE = path.join(
  __dirname,
  "cutover-rehearsal-allowlist.json",
);
const HISTORY_DB = "rehearsal_history";
const PUSHED_DB = "rehearsal_pushed";

export const allowlistSchema = z.array(
  z
    .object({
      category: z.string().min(1),
      side: z.enum(["history-only", "push-only"]),
      entry: z.string().min(1),
      reason: z.string().min(20),
    })
    .strict(),
);
export type AllowedDifference = z.infer<typeof allowlistSchema>[number];
export type Catalog = Record<string, string[]>;

/** Objects in a schema the server or an extension owns are not ours to compare. */
const USER_SCHEMA = String.raw`NOT (%s LIKE 'pg\_%%' OR %s = 'information_schema')`;
const userSchema = (col: string) =>
  USER_SCHEMA.replaceAll("%s", col).replaceAll("%%", "%");
const notExtensionMember = (classid: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${classid}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;

/** One query per category; each row is one comparable line. */
export const CATALOG_QUERIES: Record<string, string> = {
  extensions: `SELECT e.extname || ' in schema ' || n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`,
  schemas: `SELECT nspname || ' acl=' || coalesce(nspacl::text, '-') FROM pg_namespace WHERE ${userSchema("nspname")}`,
  relations: `SELECT c.relkind::text || ' ' || n.nspname || '.' || c.relname
      || ' rls=' || c.relrowsecurity || ' force_rls=' || c.relforcerowsecurity
      || ' acl=' || coalesce(c.relacl::text, '-') || ' options=' || coalesce(array_to_string(c.reloptions, ','), '-')
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND ${userSchema("n.nspname")}
      AND ${notExtensionMember("pg_class", "c.oid")}`,
  columns: `SELECT n.nspname || '.' || c.relname || '.' || a.attname || ' #' || a.attnum
      || ' ' || format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
      || coalesce(' default ' || pg_get_expr(ad.adbin, ad.adrelid), '')
      || CASE WHEN a.attidentity <> '' THEN ' identity ' || a.attidentity::text ELSE '' END
      || CASE WHEN a.attgenerated <> '' THEN ' generated ' || a.attgenerated::text ELSE '' END
      || coalesce(' collate ' || co.collname, '') || ' acl=' || coalesce(a.attacl::text, '-')
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    LEFT JOIN pg_collation co ON co.oid = a.attcollation AND a.attcollation <> 0 AND co.collname <> 'default'
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND ${userSchema("n.nspname")} AND ${notExtensionMember("pg_class", "c.oid")}`,
  constraints: `SELECT coalesce(nullif(con.conrelid, 0)::regclass::text, con.contypid::regtype::text)
      || ' ' || con.conname || ': ' || pg_get_constraintdef(con.oid, true) || ' validated=' || con.convalidated
    FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace WHERE ${userSchema("n.nspname")}`,
  indexes: `SELECT i.indexrelid::regclass::text || ': ' || pg_get_indexdef(i.indexrelid) || ' valid=' || i.indisvalid
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${userSchema("n.nspname")} AND ${notExtensionMember("pg_class", "i.indrelid")}`,
  triggers: `SELECT t.tgrelid::regclass::text || ' ' || t.tgname || ': ' || pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text
    FROM pg_trigger t WHERE NOT t.tgisinternal`,
  functions: `SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
      || ' returns ' || pg_get_function_result(p.oid) || ' kind=' || p.prokind::text || ' lang=' || l.lanname
      || ' volatility=' || p.provolatile::text || ' security_definer=' || p.prosecdef
      || ' config=' || coalesce(array_to_string(p.proconfig, ','), '-') || ' acl=' || coalesce(p.proacl::text, '-')
      || ' body_md5=' || md5(p.prosrc)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
    WHERE ${userSchema("n.nspname")} AND ${notExtensionMember("pg_proc", "p.oid")}`,
  views: `SELECT n.nspname || '.' || c.relname || ': ' || regexp_replace(pg_get_viewdef(c.oid, true), '\\s+', ' ', 'g')
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND ${userSchema("n.nspname")}`,
  types: `SELECT n.nspname || '.' || t.typname || ' ' || t.typtype::text || CASE
        WHEN t.typtype = 'e' THEN ' = ' || (SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)
        WHEN t.typtype = 'd' THEN ' over ' || format_type(t.typbasetype, t.typtypmod)
        ELSE '' END
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype IN ('e', 'd') AND ${userSchema("n.nspname")} AND ${notExtensionMember("pg_type", "t.oid")}`,
  sequences: `SELECT s.seqrelid::regclass::text || ' ' || format_type(s.seqtypid, NULL) || ' start=' || s.seqstart
      || ' increment=' || s.seqincrement || ' min=' || s.seqmin || ' max=' || s.seqmax || ' cycle=' || s.seqcycle
    FROM pg_sequence s`,
  default_privileges: `SELECT d.defaclrole::regrole::text || ' in ' || coalesce(n.nspname, '*') || ' on ' || d.defaclobjtype::text
      || ': ' || d.defaclacl::text
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace`,
};

export interface CatalogDiff {
  unexpected: string[];
  allowed: string[];
  stale: AllowedDifference[];
}

/** Byte order, so the report reads the same on every machine; never locale order. */
function byCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Each line in one catalog and not the other, labelled; allowlisted lines are reported apart. */
export function diffCatalogs(
  history: Catalog,
  pushed: Catalog,
  allowlist: AllowedDifference[],
): CatalogDiff {
  const used = new Set<AllowedDifference>();
  const unexpected: string[] = [];
  const allowed: string[] = [];
  const categories = [
    ...new Set([...Object.keys(history), ...Object.keys(pushed)]),
  ].sort(byCodePoint);
  for (const category of categories) {
    const a = new Set(history[category] ?? []);
    const b = new Set(pushed[category] ?? []);
    const sides: [AllowedDifference["side"], string[]][] = [
      ["history-only", [...a].filter((x) => !b.has(x)).sort(byCodePoint)],
      ["push-only", [...b].filter((x) => !a.has(x)).sort(byCodePoint)],
    ];
    for (const [side, entries] of sides)
      for (const entry of entries) {
        const line = `[${category}] ${side}: ${entry}`;
        const hit = allowlist.find(
          (x) =>
            x.category === category && x.side === side && x.entry === entry,
        );
        if (hit) {
          used.add(hit);
          allowed.push(line);
        } else unexpected.push(line);
      }
  }
  return { unexpected, allowed, stale: allowlist.filter((x) => !used.has(x)) };
}

/** The server URL, refused unless it is a local server. */
export function rehearsalServer(url: string | undefined): URL {
  if (!url) throw new Error("REHEARSAL_SERVER_URL is unset");
  const parsed = new URL(url);
  if (!["localhost", "127.0.0.1"].includes(parsed.hostname))
    throw new Error(
      `refusing ${parsed.hostname}: the rehearsal only runs on a localhost server`,
    );
  return parsed;
}

function databaseUrl(server: URL, name: string): string {
  const url = new URL(server.toString());
  url.pathname = `/${name}`;
  return url.toString();
}

async function withClient<T>(
  url: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const wrap = (sql: string) =>
  `BEGIN;\nSET LOCAL lock_timeout = '3s';\n${sql}\nCOMMIT;\n`;

function baselineSql(server: URL): string {
  const local = databaseUrl(server, "postgres");
  const out = spawnSync(
    path.join(ROOT, "node_modules", ".bin", "prisma"),
    [
      "migrate",
      "diff",
      "--from-empty",
      "--to-schema",
      path.join(ROOT, "prisma", "schema.prisma"),
      "--script",
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      // dotenv never overrides a set variable, so no .env URL reaches Prisma.
      env: { ...process.env, DATABASE_URL: local, DIRECT_URL: local },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (out.status !== 0)
    throw new Error(`prisma migrate diff failed: ${out.stderr}`);
  return out.stdout;
}

async function readCatalog(url: string): Promise<Catalog> {
  return withClient(url, async (client) => {
    const catalog: Catalog = {};
    for (const [category, sql] of Object.entries(CATALOG_QUERIES)) {
      const { rows } = await client.query<{ line: string }>(
        `SELECT line FROM (${sql}) AS q(line) ORDER BY 1`,
      );
      catalog[category] = rows.map((r) => r.line);
    }
    return catalog;
  });
}

async function main(): Promise<void> {
  const server = rehearsalServer(process.env.REHEARSAL_SERVER_URL);
  const allowlist = allowlistSchema.parse(
    JSON.parse(fs.readFileSync(ALLOWLIST_FILE, "utf8")),
  );
  const schemaSql = baselineSql(server);
  await withClient(databaseUrl(server, "postgres"), async (admin) => {
    for (const name of [HISTORY_DB, PUSHED_DB]) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
    }
  });

  const migrations = [
    { folder: "0_baseline", sql: wrap(schemaSql) },
    ...renderMigrations(),
  ];
  const historyStart = performance.now();
  await withClient(databaseUrl(server, HISTORY_DB), async (client) => {
    for (const m of migrations) {
      try {
        await client.query(m.sql);
      } catch (error) {
        throw new Error(`${m.folder} failed: ${(error as Error).message}`);
      }
    }
  });
  const historyMs = performance.now() - historyStart;

  const pushStart = performance.now();
  await withClient(databaseUrl(server, PUSHED_DB), async (client) => {
    await client.query(schemaSql);
    for (const file of SIDECAR_FILES)
      await client.query(
        wrap(fs.readFileSync(path.join(ROOT, "prisma", "sql", file), "utf8")),
      );
  });
  const pushMs = performance.now() - pushStart;

  const [history, pushed] = await Promise.all([
    readCatalog(databaseUrl(server, HISTORY_DB)),
    readCatalog(databaseUrl(server, PUSHED_DB)),
  ]);
  const diff = diffCatalogs(history, pushed, allowlist);
  const seconds = (ms: number) => (ms / 1000).toFixed(2);
  console.log(
    `cutover-rehearsal: history build ${seconds(historyMs)} s (${migrations.length} migrations: 0_baseline + ${migrations.length - 1} rendered); old-way build ${seconds(pushMs)} s (schema + ${SIDECAR_FILES.length} sidecars)`,
  );
  console.log(
    `catalog: ${Object.entries(history)
      .map(([k, v]) => `${k} ${v.length}`)
      .join(", ")}`,
  );
  for (const line of diff.allowed) console.log(`allowed ${line}`);
  for (const line of diff.unexpected)
    console.error(`::error title=Cutover rehearsal::${line}`);
  for (const e of diff.stale)
    console.error(
      `::error title=Cutover rehearsal::stale allowlist entry [${e.category}] ${e.side}: ${e.entry}`,
    );
  console.log(
    `catalog diff: ${diff.unexpected.length} unexpected, ${diff.allowed.length} allowed, ${diff.stale.length} stale allowlist entries`,
  );
  if (diff.unexpected.length > 0 || diff.stale.length > 0) process.exit(1);
}

if (process.argv[1] && /cutover-rehearsal/.test(process.argv[1]))
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
