/**
 * Stuck work lists every captured top-up the wallet never received, at any age, so one the sweep
 * stopped retrying after 30 days stays in front of ops for a manual refund.
 */
import { expect, it } from "vitest";
import { uncreditedTopUpWhere } from "@/lib/backoffice/queue-predicates";

const NOW = new Date("2026-12-12T10:00:00Z");

it("lists a capture from 40 days ago and none from the last five minutes", () => {
  const where = uncreditedTopUpWhere(NOW);
  expect(where).toEqual({
    status: { in: ["PENDING", "FAILED"] },
    gatewayPaymentId: { not: null },
    capturedAt: { lt: new Date("2026-12-12T09:55:00Z") },
    captureRefundedAt: null,
  });
  expect(where.capturedAt).not.toHaveProperty("gte");
});
