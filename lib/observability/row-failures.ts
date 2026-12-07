import {
  BATCH_KINDS_EXTRA,
  failureKind,
} from "@/lib/observability/batch-kinds";
import { reportSentryError } from "@/lib/observability/report";
import { reportStandingFinding } from "@/lib/observability/standing-finding";

/** How long the finding ledger remembers a row's failure when no row field does. */
export const ROW_FAILURE_MEMORY_MS = 30 * 24 * 60 * 60 * 1000;
const SAMPLE_SIZE = 10;

/** A failure's text; an Error's message, anything else as JSON. */
function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return JSON.stringify(error) ?? String(error);
}

/** A row a sweep failed to drive this run. */
export type RowFailure = {
  id: string;
  error: unknown;
  /** Set when a field on the row already says whether this failure is new. */
  isNew?: boolean;
};

/**
 * Pages a sweep's row failures once per row and failure kind, never once per
 * run: one Sentry error lists only the new ones and their kinds, and the rest
 * are counted. A failure no row field can judge is remembered as `<id>|<kind>`
 * in the `<job>:row-failures` standing finding. Call it outside any transaction.
 */
export async function reportNewRowFailures(args: {
  job: string;
  subsystem: string;
  failures: RowFailure[];
}): Promise<{ newFailures: number; repeatFailures: number }> {
  const { job, failures } = args;
  if (failures.length === 0) return { newFailures: 0, repeatFailures: 0 };
  const keyOf = (f: RowFailure) => `${f.id}|${failureKind(textOf(f.error))}`;

  const unjudged = failures.filter((f) => f.isNew === undefined);
  let ledgerNew = new Set<string>();
  if (unjudged.length > 0) {
    await reportStandingFinding(
      {
        key: `${job}:row-failures`,
        ids: unjudged.map(keyOf),
        message: `${job}: ${unjudged.length} row(s) failing`,
        windowMs: ROW_FAILURE_MEMORY_MS,
      },
      (newIds) => {
        ledgerNew = new Set(newIds);
      },
    );
  }

  const fresh = failures.filter((f) => f.isNew ?? ledgerNew.has(keyOf(f)));
  const repeatFailures = failures.length - fresh.length;
  if (fresh.length > 0) {
    const sample = fresh.slice(0, SAMPLE_SIZE);
    reportSentryError(fresh[0].error, {
      subsystem: args.subsystem,
      op: job,
      fingerprint: [job, "new-failures"],
      extra: {
        newFailures: fresh.length,
        repeatFailures,
        ids: sample.map((f) => f.id),
        errors: sample.map((f) => `${f.id}: ${textOf(f.error)}`),
        [BATCH_KINDS_EXTRA]: [
          ...new Set(fresh.map((f) => failureKind(textOf(f.error)))),
        ].sort((a, b) => Number(a > b) - Number(a < b)),
      },
    });
  }
  return { newFailures: fresh.length, repeatFailures };
}
