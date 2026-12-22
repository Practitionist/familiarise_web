/**
 * The read-only gate around `prisma migrate status`. Exit 1 means "pending", "failed"
 * or "unreachable" alike, so the printed output decides.
 *
 * - Deploy mode (db-migrate.yml): only a pending-only history proceeds, and a pending
 *   `_contract` folder only when the workflow_dispatch input names every pending one.
 *   A database that holds tables but was never migrated is refused.
 * - `--build` (the Netlify build, by its CONTEXT): every context refuses when DATABASE_URL,
 *   which the app reads, and DIRECT_URL, which this gate reads, are not one database. In `production` and `branch-deploy` a
 *   pending or failed migration refuses the build, so code never goes live ahead of its
 *   schema; db-migrate.yml's build hook rebuilds after. A `deploy-preview` warns and
 *   builds, because a pull request's own migration is applied only after it merges.
 *   Any other or missing context refuses.
 *
 * Both modes refuse a checkout without prisma/migrations/migration_lock.toml, in every
 * Netlify context: a build or deploy with no migration history must never pass.
 *
 * Usage: DISPATCH_MIGRATION=<folder or empty> tsx scripts/ci/migrate-gate.ts [--build]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { Client } from "pg";
import { z } from "zod";

import { differentDatabases } from "./database-target";

const ROOT = path.join(__dirname, "..", "..");
const LOCK_FILE = path.join(
  ROOT,
  "prisma",
  "migrations",
  "migration_lock.toml",
);

export type StatusVerdict =
  { ok: true; pending: string[] } | { ok: false; reason: string };

const PENDING_HEADER = /^Following migrations? have not yet been applied:$/m;

/** The folder names listed after the pending header, up to a blank line or Prisma's instructions. */
function pendingList(afterHeader: string): StatusVerdict {
  const pending: string[] = [];
  for (const line of afterHeader.split("\n").slice(1)) {
    const name = line.trim();
    if (!name || /^To apply migrations\b/.test(name)) break;
    if (!/^\w+$/.test(name))
      return {
        ok: false,
        reason: `unexpected line in the pending list: ${name}`,
      };
    pending.push(name);
  }
  return { ok: true, pending };
}

/** Judge `prisma migrate status` (stdout and stderr together) by its exit code and text. */
export function judgeStatus(exitCode: number, output: string): StatusVerdict {
  if (/have failed:/.test(output))
    return {
      ok: false,
      reason: "a migration is recorded as failed (P3009 territory)",
    };
  const error = /^Error: (.+)$/m.exec(output);
  if (error) return { ok: false, reason: error[1] };
  if (exitCode === 0 && /Database schema is up to date!/.test(output))
    return { ok: true, pending: [] };

  const header = PENDING_HEADER.exec(output);
  if (exitCode === 1 && header) {
    const listed = pendingList(output.slice(header.index + header[0].length));
    if (!listed.ok || listed.pending.length > 0) return listed;
  }
  return {
    ok: false,
    reason: `unrecognised migrate status output (exit ${exitCode}); re-pin the strings after a Prisma bump`,
  };
}

/**
 * Why the pending set may not be applied on this run, or null when it may.
 * `migrate deploy` applies everything pending, so the dispatch input must name
 * every pending `_contract` folder (comma- or space-separated) and nothing else.
 */
export function contractRefusal(
  pending: string[],
  dispatched: string,
): string | null {
  const named = dispatched.split(/[\s,]+/).filter(Boolean);
  for (const name of named) {
    if (!name.endsWith("_contract"))
      return `the dispatch input "${name}" is not a _contract folder`;
    if (!pending.includes(name))
      return `the dispatch input "${name}" is not a pending migration (pending: ${pending.join(", ") || "none"})`;
  }
  const contracts = pending.filter((name) => name.endsWith("_contract"));
  const unnamed = contracts.filter((name) => !named.includes(name));
  if (unnamed.length > 0)
    return `pending _contract migration(s) ${unnamed.join(", ")} apply only when the run's input names every pending _contract folder, so nothing was applied. Start DB Migrate by hand on this branch with the migration input "${contracts.join(",")}"; the run applies the other pending folders too`;
  return null;
}

const databaseStateSchema = z.object({
  hasHistory: z.boolean(),
  hasTables: z.boolean(),
});
export type DatabaseState = z.infer<typeof databaseStateSchema>;

/**
 * Why a database that was never migrated may not be deployed to, or null when it may.
 * `migrate status` lists it like an empty one; `migrate deploy` then stops with P3005.
 */
export function unmigratedRefusal(
  pending: string[],
  { hasHistory, hasTables }: DatabaseState,
): string | null {
  if (pending.length === 0 || hasHistory || !hasTables) return null;
  return "the database holds tables but no migration history, so migrate deploy would stop with P3005; check that DIRECT_URL names the right database";
}

/** Read-only: whether the public schema has a migration table, and any table at all. */
async function readDatabaseState(): Promise<DatabaseState> {
  const connectionString = process.env.DIRECT_URL;
  if (!connectionString) throw new Error("DIRECT_URL is not set");
  const db = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 20_000,
  });
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS "hasHistory",
              EXISTS (SELECT 1 FROM pg_class
                      WHERE relnamespace = to_regnamespace('public')
                        AND relkind IN ('r', 'p')) AS "hasTables"`,
    );
    return databaseStateSchema.parse(rows[0]);
  } finally {
    await db.end();
  }
}

/** Why the build must stop, or null when the database already carries every migration. */
export function buildRefusal(verdict: StatusVerdict): string | null {
  if (!verdict.ok) return verdict.reason;
  if (verdict.pending.length > 0)
    return `the database lacks ${verdict.pending.join(", ")}; run db-migrate.yml first (its build hook rebuilds this deploy)`;
  return null;
}

export type BuildAction = {
  action: "build" | "warn" | "refuse";
  message?: string;
};

/** What the build does in Netlify `context` with this status: build, warn and build, or refuse. */
export function buildAction(
  context: string | undefined,
  verdict: StatusVerdict,
): BuildAction {
  const refusal = buildRefusal(verdict);
  if (!refusal) return { action: "build" };
  if (context === "deploy-preview") return { action: "warn", message: refusal };
  return { action: "refuse", message: refusal };
}

/** Why a checkout without migration history may neither build nor deploy, or null when it has one. */
export function lockFileRefusal(lockFileExists: boolean): string | null {
  return lockFileExists
    ? null
    : "this checkout has no migration history (prisma/migrations/migration_lock.toml is missing)";
}

function fail(reason: string): never {
  console.error(`::error title=Migration gate::${reason}`);
  process.exit(1);
}

/** Runs the build check; false when a deploy preview was warned and the gate should stop here. */
function buildMayProceed(verdict: StatusVerdict): boolean {
  const decision = buildAction(process.env.CONTEXT, verdict);
  if (decision.action === "refuse")
    fail(
      `${decision.message} (Netlify context: ${process.env.CONTEXT ?? "none"})`,
    );
  if (decision.action === "warn") {
    const banner = "!".repeat(72);
    console.warn(
      `${banner}\nmigrate-gate: DEPLOY PREVIEW BUILT AHEAD OF ITS SCHEMA\n${decision.message}\nPages that read the new schema fail on this preview until db-migrate.yml applies it.\n${banner}`,
    );
    return false;
  }
  return true;
}

async function main(build: boolean): Promise<void> {
  const noHistory = lockFileRefusal(fs.existsSync(LOCK_FILE));
  if (noHistory) fail(noHistory);
  if (build) {
    const different = differentDatabases(
      process.env.DATABASE_URL,
      process.env.DIRECT_URL,
    );
    if (different) fail(different);
  }
  const run = spawnSync(
    path.join(ROOT, "node_modules", ".bin", "prisma"),
    ["migrate", "status"],
    { cwd: ROOT, encoding: "utf8" },
  );
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  console.log(output);
  const verdict = judgeStatus(run.status ?? 1, output);

  if (build && !buildMayProceed(verdict)) return;
  if (!verdict.ok) fail(verdict.reason);
  if (!build) {
    const refusal = contractRefusal(
      verdict.pending,
      process.env.DISPATCH_MIGRATION ?? "",
    );
    if (refusal) fail(refusal);
    if (verdict.pending.length > 0) {
      const unmigrated = unmigratedRefusal(
        verdict.pending,
        await readDatabaseState(),
      );
      if (unmigrated) fail(unmigrated);
    }
  }

  const { pending } = verdict;
  console.log(
    pending.length
      ? `migrate-gate: ok — will apply ${pending.join(", ")}`
      : "migrate-gate: ok — nothing pending",
  );
}

// Run only as this file: a folder name that contains the script's name must not start it.
if (path.basename(process.argv[1] ?? "") === "migrate-gate.ts")
  main(process.argv.includes("--build")).catch((error: unknown) =>
    fail(error instanceof Error ? error.message : String(error)),
  );
