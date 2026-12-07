/**
 * The read-only gate around `prisma migrate status`. Exit 1 means "pending", "failed"
 * or "unreachable" alike, so the printed output decides.
 *
 * - Deploy mode (db-migrate.yml): only a pending-only history proceeds, and a pending
 *   `_contract` folder only when the workflow_dispatch input names every pending one.
 * - `--build` (the Netlify build): any pending migration refuses the build, so code
 *   never goes live ahead of its schema; db-migrate.yml's build hook rebuilds after.
 *
 * Both are inert until prisma/migrations/migration_lock.toml exists: deploy mode
 * refuses, build mode passes.
 *
 * Usage: DISPATCH_MIGRATION=<folder or empty> tsx scripts/ci/migrate-gate.ts [--build]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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
  const unnamed = pending.filter(
    (name) => name.endsWith("_contract") && !named.includes(name),
  );
  if (unnamed.length > 0)
    return `pending contract migration(s) ${unnamed.join(", ")} apply only from a workflow_dispatch run whose input names every pending _contract folder`;
  return null;
}

/** Why the build must stop, or null when the database already carries every migration. */
export function buildRefusal(verdict: StatusVerdict): string | null {
  if (!verdict.ok) return verdict.reason;
  if (verdict.pending.length > 0)
    return `the database lacks ${verdict.pending.join(", ")}; run db-migrate.yml first (its build hook rebuilds this deploy)`;
  return null;
}

function fail(reason: string): never {
  console.error(`::error title=Migration gate::${reason}`);
  process.exit(1);
}

function main(build: boolean): void {
  if (!fs.existsSync(LOCK_FILE)) {
    if (build) {
      console.log(
        "migrate-gate: inert (no prisma/migrations/migration_lock.toml; the schema is still managed by db push)",
      );
      return;
    }
    fail(
      "prisma/migrations/migration_lock.toml does not exist; migrations are not in use until the cutover",
    );
  }
  const run = spawnSync(
    path.join(ROOT, "node_modules", ".bin", "prisma"),
    ["migrate", "status"],
    { cwd: ROOT, encoding: "utf8" },
  );
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  console.log(output);
  const verdict = judgeStatus(run.status ?? 1, output);

  if (!verdict.ok) fail(verdict.reason);
  const refusal = build
    ? buildRefusal(verdict)
    : contractRefusal(verdict.pending, process.env.DISPATCH_MIGRATION ?? "");
  if (refusal) fail(refusal);

  const { pending } = verdict;
  console.log(
    pending.length
      ? `migrate-gate: ok — will apply ${pending.join(", ")}`
      : "migrate-gate: ok — nothing pending",
  );
}

if (process.argv[1] && /migrate-gate/.test(process.argv[1]))
  main(process.argv.includes("--build"));
