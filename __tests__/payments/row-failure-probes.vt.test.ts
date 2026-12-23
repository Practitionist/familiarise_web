/**
 * @vitest-environment node
 */

/**
 * The ticker's idle probes for the two refund sweeps count a row-failure
 * report Sentry has not accepted yet as work, through the probe's own client,
 * so an undelivered alert (a trial hold whose refund marker already cleared)
 * is not stranded once no payment is left to drive.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: () => {
        throw new Error("the probe must read through its own client");
      },
    },
  ),
}));
vi.mock("@/lib/payments/operations/dispute-share-follow-up", () => ({
  hasDisputeShareToStamp: async () => false,
  stampDisputeSharesAfterIncidents: async () => 0,
}));

import { memTable } from "../fixtures/mem-db.vt";
import { hasAutoRefundRetryWork } from "@/scripts/payments/retry-auto-refunds";
import { hasPaymentStatusReconcileWork } from "@/scripts/payments/reconcile-payment-status";
import { ROW_FAILURE_CLAIM_LEASE_MS } from "@/lib/observability/row-failures";
import type { PrismaLike } from "@/lib/prisma";

const NOW = new Date("2026-12-08T10:00:00Z");

/** A database with no payment work and one pending report claimed at `claimedAt`. */
function dbWithPendingReport(job: string, claimedAt: Date) {
  const events = memTable(
    [
      {
        category: "STANDING_FINDING_PENDING",
        correlationId: `standing:${job}:row-failure:0123456789abcdef`,
        createdAt: claimedAt,
        context: {
          rowId: "pay-1",
          kind: "earnings hold write timed out",
          error: "earnings hold write timed out",
        },
      },
    ],
    "event",
  );
  return {
    payment: { findFirst: vi.fn(async () => null) },
    systemEvent: events,
  } as unknown as PrismaLike;
}

const lapsed = new Date(NOW.getTime() - ROW_FAILURE_CLAIM_LEASE_MS - 1_000);
const inFlight = new Date(NOW.getTime() - 1_000);
const probes = [
  ["retry-auto-refunds", hasAutoRefundRetryWork],
  ["reconcile-payment-status", hasPaymentStatusReconcileWork],
] as const;

describe.each(probes)("the %s idle probe", (job, probe) => {
  it("counts an undelivered report whose claim lapsed as work", async () => {
    expect(
      await probe(dbWithPendingReport(job, lapsed), NOW, () => false),
    ).toBe(true);
  });

  it("leaves a report another run is still sending to that run", async () => {
    expect(
      await probe(dbWithPendingReport(job, inFlight), NOW, () => false),
    ).toBe(false);
  });

  it("ignores another job's undelivered report", async () => {
    expect(
      await probe(
        dbWithPendingReport("some-other-job", lapsed),
        NOW,
        () => false,
      ),
    ).toBe(false);
  });
});
