/**
 * @vitest-environment node
 */

/**
 * #1824 review — an unrelated later refund keeps a credit seat queued; only an
 * ops credit return after the escalation (or no credit left) settles it.
 */

import { expect, it, vi } from "vitest";
const refunds: unknown[] = vi.hoisted(() => []);
const closes: { correlationId: string; createdAt: Date }[] = vi.hoisted(
  () => [],
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    refund: { findMany: async () => refunds },
    referralCreditUsage: {
      findMany: async () => [{ paymentId: "pay_1", amountPaise: 59_000 }],
    },
    systemEvent: { findMany: async () => closes },
  },
}));

import prisma from "../../lib/prisma";
import { openCreditItems } from "../../lib/payments/operations/partial-credit";

const escalatedAt = new Date("2026-09-25T10:00:00Z");
const later = new Date("2026-09-25T11:00:00Z");
const item = { id: "evt_1", createdAt: escalatedAt, paymentId: "pay_1" };

it("keeps the seat after an unrelated refund, drops it after an ops credit return", async () => {
  refunds.push({ paymentId: "pay_1", createdAt: later, metadata: null });
  expect(await openCreditItems(prisma, [item])).toEqual([item]);
  refunds.push({
    paymentId: "pay_1",
    createdAt: later,
    metadata: { source: "free-credit-partial" },
  });
  expect(await openCreditItems(prisma, [item])).toEqual([]);
});

it("drops a credit plan an operator closed as no credit owed after its event", async () => {
  refunds.length = 0;
  closes.length = 0;
  closes.push({
    correlationId: "partial-credit-closed:pay_1",
    createdAt: new Date("2026-09-25T09:00:00Z"),
  });
  // A close older than this escalation does not answer it.
  expect(await openCreditItems(prisma, [item])).toEqual([item]);
  closes.push({
    correlationId: "partial-credit-closed:pay_1",
    createdAt: later,
  });
  expect(await openCreditItems(prisma, [item])).toEqual([]);
});
