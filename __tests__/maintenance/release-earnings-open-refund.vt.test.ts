/**
 * @vitest-environment node
 */

// Invariant: an earning is not released while a cash refund on its payment is
// PENDING, or SUCCEEDED with its cascade not yet applied; the claim restates it.

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/earnings-release-world.vt")
    >("../fixtures/earnings-release-world.vt")
  ).cronLockModule(),
);

vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/earnings-release-world.vt")
    >("../fixtures/earnings-release-world.vt")
  ).earningsPrismaModule(),
);

import prisma from "@/lib/prisma";
import type { Row } from "../fixtures/mem-db.vt";
import {
  seedEarnings,
  type EarningsTable as Table,
} from "../fixtures/earnings-release-world.vt";
import { releaseEarningsFromHold } from "@/scripts/earnings/release-earnings";

const expertEarnings = prisma.expertEarnings as unknown as Table;
const organizationEarnings = prisma.organizationEarnings as unknown as Table;

const payment: Row = {
  id: "pay_1",
  amountPaise: 100_000,
  appointmentId: null,
  refundOwedKey: null,
  refunds: [],
};

function seedWithRefund(refund: Row) {
  payment.refunds = [refund];
  seedEarnings({ expertEarnings, organizationEarnings }, "PENDING", payment);
}

beforeEach(() => vi.clearAllMocks());

it.each([
  ["a PENDING refund", { status: "PENDING", cascadedAt: null }, 0],
  [
    "a SUCCEEDED refund whose cascade has not run",
    { status: "SUCCEEDED", cascadedAt: null },
    0,
  ],
  [
    "a SUCCEEDED refund already cascaded",
    { status: "SUCCEEDED", cascadedAt: new Date("2026-09-01") },
    1,
  ],
  ["a FAILED refund", { status: "FAILED", cascadedAt: null }, 1],
  [
    "a zero-amount credit restoration",
    { status: "SUCCEEDED", cascadedAt: null, amountPaise: 0 },
    1,
  ],
])("%s on the payment releases %#: both arms agree", async (_l, refund, n) => {
  seedWithRefund({ amountPaise: 5_000, ...refund });

  const out = await releaseEarningsFromHold();

  expect(out).toMatchObject({
    releasedCount: n,
    organizationEarningsReleased: n,
  });
  expect(expertEarnings.rows[0].status).toBe(n ? "READY" : "PENDING");
  expect(organizationEarnings.rows[0].status).toBe(n ? "READY" : "PENDING");
});

it("the claim also keeps an earning whose booking owes a miss PENDING", async () => {
  seedWithRefund({ amountPaise: 5_000, status: "FAILED", cascadedAt: null });
  await releaseEarningsFromHold();
  const claim = expertEarnings.updateMany.mock.calls[0][0];
  expect((claim.where as { payment: { OR: unknown } }).payment.OR).toEqual([
    { appointmentId: null },
    {
      appointment: {
        AND: [
          {
            occurrences: {
              none: expect.objectContaining({ seatsSettledAt: null }),
            },
          },
          {
            occurrences: {
              none: expect.objectContaining({ completionStatus: "UNVERIFIED" }),
            },
          },
          {
            occurrences: {
              none: expect.objectContaining({
                outcome: "LEARNER_ABSENT",
                outcomeConfirmedAt: null,
              }),
            },
          },
        ],
      },
    },
  ]);
});
