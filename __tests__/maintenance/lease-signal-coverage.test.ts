/**
 * @jest-environment node
 */

/**
 * Every money job's lock callback takes the lease, so its core can stop when
 * another run takes the lease over. Read as text: job modules connect to
 * Prisma and Redis at import time.
 */

import fs from "node:fs";
import path from "node:path";
import { FINANCIAL_JOB_NAMES } from "@/lib/cron/financial-jobs";

const ROOT = path.join(__dirname, "..", "..");
const CORE_DIRS = ["lib", "jobs", "scripts"];

/** Lock calls that do not read the lease, each with the reason. */
const SINGLE_ITEM_LOCKS: Record<string, string> = {
  "lib/maintenance-remediation.ts#maintenance-booking-remediation":
    "one remediation item per run; its own CAS on completedAt fences it",
  "scripts/appointments/settle-cancelled-sessions.ts#settle-cancelled-sessions":
    "the console's one-occurrence run; the scheduled run reads the lease",
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

interface LockCall {
  site: string;
  readsLease: boolean;
}

function lockCalls(): LockCall[] {
  const re =
    /withCronLock\(\s*["'`]([^"'`]+)["'`]\s*,\s*\{[^}]*\}\s*,\s*(async\s*)?(\(\{\s*signal\s*\}\)|\(lease\))?/g;
  return CORE_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir)))
    .filter((file) => !file.endsWith("with-cron-lock.ts"))
    .flatMap((file) => {
      const rel = path.relative(ROOT, file);
      const src = fs.readFileSync(file, "utf8");
      return [...src.matchAll(re)].map((m) => ({
        site: `${rel}#${m[1]}`,
        readsLease: m[3] !== undefined,
      }));
    });
}

describe("money jobs read their lease", () => {
  const calls = lockCalls().filter((call) =>
    FINANCIAL_JOB_NAMES.has(call.site.split("#")[1]),
  );

  it("finds a lock for every money job", () => {
    const locked = new Set(calls.map((call) => call.site.split("#")[1]));
    expect(
      [...FINANCIAL_JOB_NAMES].filter((name) => !locked.has(name)),
    ).toEqual([]);
  });

  it("hands the lease to every money core but the listed single-item runs", () => {
    const blind = calls
      .filter((call) => !call.readsLease)
      .map((call) => call.site);
    expect([...new Set(blind)].sort()).toEqual(
      Object.keys(SINGLE_ITEM_LOCKS).sort(),
    );
  });
});
