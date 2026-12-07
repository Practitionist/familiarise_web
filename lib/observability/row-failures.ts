import { createHash } from "node:crypto";
import prisma from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  BATCH_KINDS_EXTRA,
  failureKind,
} from "@/lib/observability/batch-kinds";
import { reportSentryMessage } from "@/lib/observability/report";
import { scrubStringValue } from "@/lib/observability/sentry-scrubber";

/** How long a row's failure is remembered once paged. */
export const ROW_FAILURE_MEMORY_MS = 30 * 24 * 60 * 60 * 1000;
const FINDING_CATEGORY = "STANDING_FINDING";
const SAMPLE_SIZE = 10;

/** A failure's text; an Error's message, anything else as JSON when it serialises. */
function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/** A row a sweep failed to drive this run. */
export type RowFailure = {
  id: string;
  error: unknown;
  /** True when the failure cannot come round again, so it is always new. */
  isNew?: boolean;
};

/** One finding row per paged `<id>|<kind>`, so each is remembered for its own window. */
function findingId(job: string, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `standing:${job}:row-failure:${hash}`;
}

/** The failure keys already paged inside the window; null when the read failed. */
async function pagedKeys(
  job: string,
  keys: string[],
): Promise<Set<string> | null> {
  const byId = new Map(keys.map((key) => [findingId(job, key), key]));
  let rows: Array<{ correlationId: string | null }>;
  try {
    rows = await prisma.systemEvent.findMany({
      where: {
        category: FINDING_CATEGORY,
        correlationId: { in: [...byId.keys()] },
        createdAt: { gte: new Date(Date.now() - ROW_FAILURE_MEMORY_MS) },
      },
      select: { correlationId: true },
    });
  } catch (err) {
    console.warn(
      `[row-failures] ${job} lookup failed: ${scrubStringValue(textOf(err))}`,
    );
    return null;
  }
  return new Set(
    rows.flatMap((row) => byId.get(row.correlationId ?? "") ?? []),
  );
}

/**
 * Pages a sweep's row failures once per row and failure kind, never once per
 * run. Each paged `<id>|<kind>` is a `STANDING_FINDING` row remembered for 30
 * days; the run sends one fresh error listing only the new failures and their
 * kinds, and counts the rest. Call it outside any transaction.
 */
export async function reportNewRowFailures(args: {
  job: string;
  subsystem: string;
  failures: RowFailure[];
}): Promise<{ newFailures: number; repeatFailures: number }> {
  const { job, failures } = args;
  if (failures.length === 0) return { newFailures: 0, repeatFailures: 0 };
  const kindOf = (f: RowFailure) =>
    failureKind(scrubStringValue(textOf(f.error)));
  const keyOf = (f: RowFailure) => `${f.id}|${kindOf(f)}`;

  const judged = failures.filter((f) => !f.isNew);
  // A failed read pages everything: a lost report is worse than a repeat.
  const known =
    judged.length > 0 ? await pagedKeys(job, judged.map(keyOf)) : new Set();
  const fresh = failures.filter(
    (f) => f.isNew || !(known?.has(keyOf(f)) ?? false),
  );
  const repeatFailures = failures.length - fresh.length;
  if (fresh.length === 0) return { newFailures: 0, repeatFailures };

  for (const key of new Set(fresh.map(keyOf))) {
    await recordSystemEvent({
      category: FINDING_CATEGORY,
      severity: "WARN",
      message: `${job}: a row is failing`,
      context: { ids: [key] },
      correlationId: findingId(job, key),
    });
  }
  const sample = fresh.slice(0, SAMPLE_SIZE);
  // A fresh event, not the first error: a door may already have captured that object.
  reportSentryMessage(`${job}: ${fresh.length} row(s) failing in a new way`, {
    subsystem: args.subsystem,
    op: job,
    level: "error",
    fingerprint: [job, "new-failures"],
    extra: {
      newFailures: fresh.length,
      repeatFailures,
      ids: sample.map((f) => f.id),
      errors: sample.map(
        (f) => `${f.id}: ${scrubStringValue(textOf(f.error))}`,
      ),
      [BATCH_KINDS_EXTRA]: [...new Set(fresh.map(kindOf))].sort(
        (a, b) => Number(a > b) - Number(a < b),
      ),
    },
  });
  return { newFailures: fresh.length, repeatFailures };
}
