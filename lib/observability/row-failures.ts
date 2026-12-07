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

type ReportPlan = {
  job: string;
  subsystem: string;
  failures: RowFailure[];
  kindOf: (f: RowFailure) => string;
};

/** Pages `fresh` in one message if the error budget admits it; answers whether it did. */
async function pageIfAdmitted(
  plan: ReportPlan,
  fresh: RowFailure[],
  repeatFailures: number,
): Promise<boolean> {
  const { job, kindOf } = plan;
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
    tags: { subsystem: plan.subsystem, op: job, expected: "false" },
    extra,
    fingerprint,
  });
  if (!admitted) return false;
  // A fresh event, not the first error: a door may already have captured that object.
  reportSentryMessage(message, {
    subsystem: plan.subsystem,
    op: job,
    level: "error",
    fingerprint,
    tags: { [BUDGET_ADMITTED_TAG]: "true" },
    extra,
  });
  return true;
}

/**
 * Pages a sweep's row failures once per row and failure kind, never once per
 * run. A new `<id>|<kind>` is remembered for 30 days as a `STANDING_FINDING`
 * row, claimed under one advisory lock per job so overlapping reporters cannot
 * both claim it. The run sends one fresh error listing only the new failures
 * and their kinds, before the claim commits, and counts the rest; a batch the
 * error budget would drop is not remembered, so a later run pages it. Call it
 * outside any transaction.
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
  const plan: ReportPlan = { ...args, kindOf };
  const counts = (fresh: RowFailure[], sent: boolean): RowFailureCounts => ({
    newFailures: sent ? fresh.length : 0,
    repeatFailures: failures.length - fresh.length,
    heldFailures: sent ? 0 : fresh.length,
  });

  const judged = failures.filter((f) => !f.isNew);
  if (judged.length === 0) {
    return counts(failures, await pageIfAdmitted(plan, failures, 0));
  }
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`row-failures:${job}`}, 0))`;
      const keys = [...new Set(judged.map(keyOf))];
      const paged = await tx.systemEvent.findMany({
        where: {
          category: FINDING_CATEGORY,
          correlationId: { in: keys.map((key) => findingId(job, key)) },
          createdAt: { gte: new Date(Date.now() - ROW_FAILURE_MEMORY_MS) },
        },
        select: { correlationId: true },
      });
      const pagedIds = new Set(paged.map((row) => row.correlationId));
      const won = keys.filter((key) => !pagedIds.has(findingId(job, key)));
      const wonSet = new Set(won);
      const fresh = failures.filter((f) => f.isNew || wonSet.has(keyOf(f)));
      if (fresh.length === 0) return counts(fresh, true);
      const repeatFailures = failures.length - fresh.length;
      // Recorded first so a failed insert rolls back unsent; paged before the commit,
      // so a run that stops in between leaves no marker and the next run pages it.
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
      if (!(await pageIfAdmitted(plan, fresh, repeatFailures))) {
        throw new HeldByBudget(counts(fresh, false));
      }
      return counts(fresh, true);
    });
  } catch (err) {
    if (err instanceof HeldByBudget) {
      console.warn(
        `[row-failures] ${job}: the error budget held ${err.counts.heldFailures} new failure(s); a later run pages them`,
      );
      return err.counts;
    }
    // A failed claim pages everything, unremembered: a lost page is worse than a repeat.
    console.warn(
      `[row-failures] ${job} claim failed: ${scrubStringValue(textOf(err))}`,
    );
    return counts(failures, await pageIfAdmitted(plan, failures, 0));
  }
}

/** Rolls the claim back when the error budget would drop its page. */
class HeldByBudget extends Error {
  constructor(readonly counts: RowFailureCounts) {
    super("held by the error budget");
  }
}
