import { createHash } from "node:crypto";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { recordSystemEventsTx } from "@/lib/enterprise/system-events";
import {
  BATCH_KINDS_EXTRA,
  BUDGET_ADMITTED_TAG,
  errorHttpStatus,
  failureKind,
} from "@/lib/observability/batch-kinds";
import {
  reportSentryMessage,
  reportSentryMessageDelivered,
} from "@/lib/observability/report";
import { scrubStringValue } from "@/lib/observability/sentry-scrubber";

/** How long a row's failure is remembered once Sentry accepted its page. */
export const ROW_FAILURE_MEMORY_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a claimed, unconfirmed page belongs to its sender; after it, any run may page it. */
export const ROW_FAILURE_CLAIM_LEASE_MS = 5 * 60 * 1000;
/** How long a run waits for Sentry to accept its page. */
const DELIVERY_TIMEOUT_MS = 3_000;
/** A failure whose page Sentry accepted. */
const SENT = "STANDING_FINDING";
/** A failure claimed for a page Sentry has not accepted yet. */
const PENDING = "STANDING_FINDING_PENDING";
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
export type RowFailure = { id: string; error: unknown };

export type RowFailureCounts = {
  /** Failures Sentry accepted a page for this run, earlier undelivered ones included. */
  newFailures: number;
  /** Failures already paged, or being paged by an overlapping run; counted, not paged. */
  repeatFailures: number;
  /** New failures the error budget or Sentry did not take; still pending, so a later run pages them. */
  heldFailures: number;
};

/** One failure to page: its row, its kind and its scrubbed text. */
type Finding = { rowId: string; kind: string; error: string };

/** The finding's payload on its `SystemEvent`, so a later run can page it without the failure recurring. */
const findingContext = z.object({
  rowId: z.string(),
  kind: z.string(),
  error: z.string(),
});

function findingOf(failure: RowFailure): Finding {
  const error = scrubStringValue(textOf(failure.error));
  const kind = failureKind(error);
  const status = errorHttpStatus(failure.error);
  return {
    rowId: failure.id,
    kind:
      status !== undefined && !kind.includes(String(status))
        ? `${kind} (HTTP ${status})`
        : kind,
    error,
  };
}

/** One finding row per `<row id>|<kind>`, so each is remembered for its own window. */
function correlationIdOf(job: string, f: Finding): string {
  const hash = createHash("sha256")
    .update(`${f.rowId}|${f.kind}`)
    .digest("hex")
    .slice(0, 16);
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

/** The one message a run sends for its new findings. */
function pageOf(job: string, subsystem: string, findings: Finding[]) {
  const sample = findings.slice(0, SAMPLE_SIZE);
  const message = `${job}: ${findings.length} row(s) failing in a new way`;
  const extra = {
    newFailures: findings.length,
    ids: sample.map((f) => f.rowId),
    errors: sample.map((f) => `${f.rowId}: ${f.error}`),
    [BATCH_KINDS_EXTRA]: [...new Set(findings.map((f) => f.kind))].sort(
      (a, b) => Number(a > b) - Number(a < b),
    ),
  };
  const fingerprint = [job, "new-failures"];
  const tags = { subsystem, op: job, expected: "false" };
  return { message, extra, fingerprint, tags };
}

type Claim = {
  claimedAt: Date;
  findings: Finding[];
  correlationIds: string[];
  repeatFailures: number;
};

/**
 * Claims, under one advisory lock per job, every finding of this run not
 * already sent or in flight, plus every earlier claim whose lease ran out.
 * Only Postgres work happens inside the transaction.
 */
function claimFindings(job: string, run: Map<string, Finding>): Promise<Claim> {
  const claimedAt = new Date();
  const lockKey = `row-failures:${job}`;
  const leaseCutoff = new Date(
    claimedAt.getTime() - ROW_FAILURE_CLAIM_LEASE_MS,
  );
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    const known = await tx.systemEvent.findMany({
      where: {
        createdAt: {
          gte: new Date(claimedAt.getTime() - ROW_FAILURE_MEMORY_MS),
        },
        OR: [
          { category: SENT, correlationId: { in: [...run.keys()] } },
          {
            category: PENDING,
            correlationId: { startsWith: `standing:${job}:row-failure:` },
          },
        ],
      },
      select: {
        id: true,
        category: true,
        correlationId: true,
        createdAt: true,
        context: true,
      },
    });
    const sent = new Set(
      known.filter((r) => r.category === SENT).map((r) => r.correlationId),
    );
    const pending = new Map(
      known.flatMap((r) =>
        r.category === PENDING && r.correlationId
          ? [[r.correlationId, r] as const]
          : [],
      ),
    );

    const claimed = new Map<string, Finding>();
    const reclaim: string[] = [];
    const insert: Array<[string, Finding]> = [];
    let repeatFailures = 0;
    for (const [cid, finding] of run) {
      const row = pending.get(cid);
      if (sent.has(cid) || (row && row.createdAt >= leaseCutoff)) {
        repeatFailures += 1;
      } else if (row) {
        reclaim.push(row.id);
        claimed.set(cid, finding);
      } else {
        insert.push([cid, finding]);
        claimed.set(cid, finding);
      }
    }
    // Earlier findings Sentry never accepted, whose rows may not fail again.
    for (const [cid, row] of pending) {
      if (run.has(cid) || row.createdAt >= leaseCutoff) continue;
      const parsed = findingContext.safeParse(row.context);
      if (!parsed.success) continue;
      reclaim.push(row.id);
      claimed.set(cid, parsed.data);
    }

    if (reclaim.length > 0) {
      await tx.systemEvent.updateMany({
        where: {
          id: { in: reclaim },
          category: PENDING,
          createdAt: { lt: leaseCutoff },
        },
        data: { createdAt: claimedAt },
      });
    }
    await recordSystemEventsTx(
      tx,
      insert.map(([cid, f]) => ({
        category: PENDING,
        severity: "WARN" as const,
        message: `${job}: a row failure is waiting to be paged`,
        context: { ids: [`${f.rowId}|${f.kind}`], ...f },
        correlationId: cid,
        createdAt: claimedAt,
      })),
    );
    return {
      claimedAt,
      findings: [...claimed.values()],
      correlationIds: [...claimed.keys()],
      repeatFailures,
    };
  });
}

/** Marks the claim sent, or hands it back for the next run; a compare-and-set on the claim time. */
async function settleClaim(
  job: string,
  claim: Claim,
  delivered: boolean,
): Promise<void> {
  try {
    await prisma.systemEvent.updateMany({
      where: {
        category: PENDING,
        correlationId: { in: claim.correlationIds },
        createdAt: claim.claimedAt,
      },
      data: delivered
        ? {
            category: SENT,
            createdAt: new Date(),
            message: `${job}: a row failure was paged`,
          }
        : {
            createdAt: new Date(
              claim.claimedAt.getTime() - ROW_FAILURE_CLAIM_LEASE_MS,
            ),
          },
    });
  } catch (err) {
    // The claim stays pending; its lease lets a later run page it again.
    console.warn(
      `[row-failures] ${job}: settling the claim failed: ${scrubStringValue(textOf(err))}`,
    );
  }
}

/** Sends the page if the error budget admits it; true only once Sentry accepted it. */
async function deliverPage(
  job: string,
  page: ReturnType<typeof pageOf>,
  subsystem: string,
  repeatFailures: number,
): Promise<boolean> {
  const extra = { ...page.extra, repeatFailures };
  if (!(await budgetAdmits({ ...page, extra, level: "error" }))) return false;
  try {
    // A fresh event, not the first error: a door may already have captured that object.
    return await reportSentryMessageDelivered(
      page.message,
      {
        subsystem,
        op: job,
        level: "error",
        fingerprint: page.fingerprint,
        tags: { [BUDGET_ADMITTED_TAG]: "true" },
        extra,
      },
      DELIVERY_TIMEOUT_MS,
    );
  } catch {
    return false;
  }
}

/**
 * Pages a sweep's row failures once per row and failure kind, never once per
 * run. A new `<id>|<kind>` is claimed as a pending `SystemEvent` in a short
 * transaction under one advisory lock per job, paged outside it, and marked
 * sent only once Sentry accepted the page; until then it stays pending, so a
 * later run pages it even when the row does not fail again. Remembered for 30
 * days once sent. Call it outside any transaction.
 */
export async function reportNewRowFailures(args: {
  job: string;
  subsystem: string;
  failures: RowFailure[];
}): Promise<RowFailureCounts> {
  const { job, subsystem, failures } = args;
  const none = { newFailures: 0, repeatFailures: 0, heldFailures: 0 };
  const run = new Map<string, Finding>();
  for (const failure of failures) {
    const finding = findingOf(failure);
    run.set(correlationIdOf(job, finding), finding);
  }
  if (run.size === 0 && !(await hasLapsedClaim(job))) return none;

  let claim: Claim;
  try {
    claim = await claimFindings(job, run);
  } catch (err) {
    // A failed claim pages everything, unremembered: a lost page is worse than a repeat.
    console.warn(
      `[row-failures] ${job} claim failed: ${scrubStringValue(textOf(err))}`,
    );
    if (run.size === 0) return none;
    const page = pageOf(job, subsystem, [...run.values()]);
    reportSentryMessage(page.message, {
      subsystem,
      op: job,
      level: "error",
      fingerprint: page.fingerprint,
      extra: page.extra,
    });
    return { ...none, newFailures: run.size };
  }
  const { findings, repeatFailures } = claim;
  if (findings.length === 0) return { ...none, repeatFailures };

  const delivered = await deliverPage(
    job,
    pageOf(job, subsystem, findings),
    subsystem,
    repeatFailures,
  );
  await settleClaim(job, claim, delivered);
  if (!delivered) {
    console.warn(
      `[row-failures] ${job}: Sentry did not take ${findings.length} new failure(s); a later run pages them`,
    );
  }
  return {
    newFailures: delivered ? findings.length : 0,
    repeatFailures,
    heldFailures: delivered ? 0 : findings.length,
  };
}

/** True when an earlier run left a claim whose lease ran out; a failed read answers false. */
async function hasLapsedClaim(job: string): Promise<boolean> {
  const now = Date.now();
  try {
    const row = await prisma.systemEvent.findFirst({
      where: {
        category: PENDING,
        correlationId: { startsWith: `standing:${job}:row-failure:` },
        createdAt: {
          gte: new Date(now - ROW_FAILURE_MEMORY_MS),
          lt: new Date(now - ROW_FAILURE_CLAIM_LEASE_MS),
        },
      },
      select: { id: true },
    });
    return row !== null;
  } catch {
    return false;
  }
}
