import { createHash } from "node:crypto";
import prisma from "@/lib/prisma";
import { recordSystemEventsTx } from "@/lib/enterprise/system-events";
import {
  BATCH_KINDS_EXTRA,
  BUDGET_ADMITTED_TAG,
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

export type RowFailureCounts = {
  /** Failures paged this run. */
  newFailures: number;
  /** Failures already paged; counted, not paged. */
  repeatFailures: number;
  /** New failures the error budget held; not remembered, so a later run pages them. */
  heldFailures: number;
};

/** One finding row per paged `<id>|<kind>`, so each is remembered for its own window. */
function findingId(job: string, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `standing:${job}:row-failure:${hash}`;
}

/**
 * Claims the keys no reporter paged inside the window and records them, under
 * one advisory lock per job so overlapping reporters cannot both claim a key.
 * Answers the keys this call won, or null when the claim failed.
 */
async function claimKeys(
  job: string,
  keys: string[],
): Promise<Set<string> | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`row-failures:${job}`}, 0))`;
      const ids = keys.map((key) => findingId(job, key));
      const paged = await tx.systemEvent.findMany({
        where: {
          category: FINDING_CATEGORY,
          correlationId: { in: ids },
          createdAt: { gte: new Date(Date.now() - ROW_FAILURE_MEMORY_MS) },
        },
        select: { correlationId: true },
      });
      const pagedIds = new Set(paged.map((row) => row.correlationId));
      const won = keys.filter((key) => !pagedIds.has(findingId(job, key)));
      await recordSystemEventsTx(
        tx,
        won.map((key) => ({
          category: FINDING_CATEGORY,
          severity: "WARN" as const,
          message: `${job}: a row is failing`,
          context: { ids: [key] },
          correlationId: findingId(job, key),
        })),
      );
      return new Set(won);
    });
  } catch (err) {
    console.warn(
      `[row-failures] ${job} claim failed: ${scrubStringValue(textOf(err))}`,
    );
    return null;
  }
}

/** Takes back claims whose page the error budget held, so a later run pages them. */
async function releaseKeys(
  job: string,
  keys: string[],
  claimedSince: Date,
): Promise<void> {
  if (keys.length === 0) return;
  await prisma.systemEvent
    .deleteMany({
      where: {
        category: FINDING_CATEGORY,
        correlationId: { in: keys.map((key) => findingId(job, key)) },
        createdAt: { gte: claimedSince },
      },
    })
    .catch((err: unknown) => {
      console.warn(
        `[row-failures] ${job} release failed: ${scrubStringValue(textOf(err))}`,
      );
    });
}

/** Runs the event through the process's error budget now, as `beforeSend` would. */
async function budgetAdmits(event: {
  message: string;
  level: "error";
  tags: Record<string, string>;
  extra: Record<string, unknown>;
  fingerprint: string[];
}): Promise<boolean> {
  try {
    const { applyErrorBudget } = await import("@/sentry.shared.config");
    return applyErrorBudget({ ...event, tags: { ...event.tags } }) !== null;
  } catch {
    return true;
  }
}

/**
 * Pages a sweep's row failures once per row and failure kind, never once per
 * run. A new `<id>|<kind>` is claimed as a `STANDING_FINDING` row remembered
 * for 30 days; the run sends one fresh error listing only the new failures and
 * their kinds, and counts the rest. A batch the error budget holds is released,
 * so a later run pages it. Call it outside any transaction.
 */
export async function reportNewRowFailures(args: {
  job: string;
  subsystem: string;
  failures: RowFailure[];
}): Promise<RowFailureCounts> {
  const { job, failures } = args;
  const none = { newFailures: 0, repeatFailures: 0, heldFailures: 0 };
  if (failures.length === 0) return none;
  const kindOf = (f: RowFailure) =>
    failureKind(scrubStringValue(textOf(f.error)));
  const keyOf = (f: RowFailure) => `${f.id}|${kindOf(f)}`;

  const judged = failures.filter((f) => !f.isNew);
  const claimedSince = new Date();
  // A failed claim pages everything unremembered: a lost page is worse than a repeat.
  const won =
    judged.length > 0
      ? await claimKeys(job, [...new Set(judged.map(keyOf))])
      : new Set<string>();
  const fresh = failures.filter(
    (f) => f.isNew || won === null || won.has(keyOf(f)),
  );
  const repeatFailures = failures.length - fresh.length;
  if (fresh.length === 0) return { ...none, repeatFailures };

  const sample = fresh.slice(0, SAMPLE_SIZE);
  const message = `${job}: ${fresh.length} row(s) failing in a new way`;
  const extra = {
    newFailures: fresh.length,
    repeatFailures,
    ids: sample.map((f) => f.id),
    errors: sample.map((f) => `${f.id}: ${scrubStringValue(textOf(f.error))}`),
    [BATCH_KINDS_EXTRA]: [...new Set(fresh.map(kindOf))].sort(
      (a, b) => Number(a > b) - Number(a < b),
    ),
  };
  const fingerprint = [job, "new-failures"];
  const admitted = await budgetAdmits({
    message,
    level: "error",
    tags: { subsystem: args.subsystem, op: job, expected: "false" },
    extra,
    fingerprint,
  });
  if (!admitted) {
    await releaseKeys(job, won === null ? [] : [...won], claimedSince);
    console.warn(
      `[row-failures] ${job}: the error budget held ${fresh.length} new failure(s); a later run pages them`,
    );
    return { ...none, repeatFailures, heldFailures: fresh.length };
  }
  // A fresh event, not the first error: a door may already have captured that object.
  reportSentryMessage(message, {
    subsystem: args.subsystem,
    op: job,
    level: "error",
    fingerprint,
    tags: { [BUDGET_ADMITTED_TAG]: "true" },
    extra,
  });
  return { ...none, newFailures: fresh.length, repeatFailures };
}
