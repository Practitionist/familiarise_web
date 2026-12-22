/**
 * @jest-environment node
 */

/**
 * The pay-link sweep's lapse repeats "no order still live" inside the request
 * CAS, beside the money predicate rather than over it, so a link reissued after
 * the cohort read matches zero rows. A lapse by a party (Withdraw) carries no
 * such clause: it ends a live link on purpose. The real-Postgres race is
 * `__tests__/db/booking/lapse-sweep-reissued-pay-link.db.test.ts`.
 */

jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("../../lib/booking/expiry-notices", () => ({
  notifyConsulteeRequestExpired: jest.fn(),
}));
jest.mock("../../scripts/payments/cleanup-abandoned-payments", () => ({
  cancelPaymentIntent: jest.fn(),
}));

import type { Tx } from "../../lib/prisma";
import { lapseApprovedRequest } from "../../lib/booking/lapse-approved-request";

const AT = new Date("2026-12-16T10:00:00.000Z");
const LIVE_ORDER_CLAUSE = {
  NOT: {
    appointment: {
      payments: {
        some: {
          paymentStatus: "PENDING",
          OR: [{ expiresAt: null }, { expiresAt: { gte: AT } }],
        },
      },
    },
  },
};

/** The request CAS lands; no wrapper is found, so the lapse stops after it. */
function fakeTx() {
  const model = () => ({
    findUnique: jest.fn(async () => ({
      status: "APPROVED_PENDING_PAYMENT",
      appointment: null,
    })),
    updateMany: jest.fn(async () => ({ count: 1 })),
  });
  return {
    consultation: model(),
    mentorship: model(),
    appointment: { findFirst: jest.fn(async () => null) },
    bookingStatusHistory: { create: jest.fn(async () => ({})) },
  };
}

const casWhere = (m: { updateMany: jest.Mock }) =>
  (m.updateMany.mock.calls[0] as [{ where: Record<string, unknown> }])[0].where;

describe("the pay-link sweep's lapse CAS", () => {
  it("a consultation keeps the money predicate and adds the live-order clause", async () => {
    const tx = fakeTx();
    await lapseApprovedRequest(tx as unknown as Tx, {
      kind: "consultation",
      id: "c-1",
      reason: "PAYMENT_LAPSED",
      actorUserId: null,
      lapsedAt: AT,
    });
    expect(casWhere(tx.consultation)).toEqual({
      id: "c-1",
      ...LIVE_ORDER_CLAUSE,
      appointment: { payments: { none: { paymentStatus: "SUCCEEDED" } } },
      status: { in: ["APPROVED_PENDING_PAYMENT"] },
    });
  });

  it("a subscription keeps its OR money predicate and adds the live-order clause", async () => {
    const tx = fakeTx();
    await lapseApprovedRequest(tx as unknown as Tx, {
      kind: "subscription",
      id: "m-1",
      reason: "PAYMENT_LAPSED",
      actorUserId: null,
      lapsedAt: AT,
    });
    expect(casWhere(tx.mentorship)).toEqual({
      id: "m-1",
      ...LIVE_ORDER_CLAUSE,
      OR: [
        { appointment: null },
        {
          appointment: {
            payments: { none: { paymentStatus: "SUCCEEDED" } },
          },
        },
      ],
      status: { in: ["APPROVED_PENDING_PAYMENT"] },
    });
  });

  it("a Withdraw, which ends a live link on purpose, carries no live-order clause", async () => {
    const tx = fakeTx();
    await lapseApprovedRequest(tx as unknown as Tx, {
      kind: "consultation",
      id: "c-1",
      reason: "WITHDRAWN_BY_CONSULTANT",
      actorUserId: "u-1",
    });
    expect(casWhere(tx.consultation)).not.toHaveProperty("NOT");
  });
});
