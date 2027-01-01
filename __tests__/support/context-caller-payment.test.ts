/**
 * @vitest-environment node
 */

/**
 * The support context's payment is the one that funded the caller's live seat,
 * else their newest own capture: on a group session every attendee has one, and
 * the refund escalation is sized from it.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    recording: { findFirst: vi.fn(async () => null) },
    orgMembership: { findFirst: vi.fn(async () => null) },
    appointmentParticipant: { findUnique: vi.fn(async () => null) },
    payment: { findFirst: vi.fn(async () => null) },
  },
}));

import prisma from "@/lib/prisma";
import { PAID_BY_MEMBER_WHERE } from "@/lib/payments/billing/paid-by-member";
import { buildSupportContext } from "@/lib/support/context";
import { decideEscalation } from "@/lib/support/escalation";

const mockPrisma = prisma as unknown as {
  appointment: { findUnique: Mock };
  payment: { findFirst: Mock };
};

const FUTURE_START = new Date(Date.now() + 3 * 86_400_000);
const FUTURE_END = new Date(FUTURE_START.getTime() + 60 * 60_000);

type PaymentsArg = { where?: { userId?: string } };

function webinar(
  payments: { id: string; amountPaise: number }[],
  participants: { paymentId: string | null }[] = [],
) {
  return {
    id: "appt1",
    appointmentType: "WEBINAR",
    organizationId: null,
    cancellationPolicy: null,
    occurrences: [
      {
        id: "slot-a",
        startsAt: FUTURE_START,
        endsAt: FUTURE_END,
        isTentative: false,
        completionStatus: "SCHEDULED",
      },
    ],
    payments,
    participants: participants.map((seat) => ({
      createdAt: new Date(),
      holdStartedAt: null,
      sessionsSold: null,
      payment: null,
      ...seat,
    })),
    consultation: null,
    mentorship: null,
    trial: null,
    webinar: {
      webinarPlan: {
        title: "W",
        expertProfile: { userId: "u-owner" },
        collaborators: [],
      },
    },
    class: null,
  };
}

/** Returns each attendee's own capture when the read filters by payer; the first attendee's otherwise. */
function honourPayerFilter() {
  mockPrisma.appointment.findUnique.mockImplementation(
    async (args: { select: { payments: PaymentsArg } }) => {
      const payer = args.select.payments.where?.userId;
      if (payer === "u-learner-2") {
        return webinar([{ id: "pay-2", amountPaise: 400_00 }]);
      }
      if (payer === undefined || payer === "u-learner-1") {
        return webinar([{ id: "pay-1", amountPaise: 5000_00 }]);
      }
      return webinar([]);
    },
  );
}

const refundTurn = {
  messages: [],
  nextNodeId: null,
  actions: [{ kind: "OFFER_CANCEL_REFUND" as const, refundPct: 100 }],
  resolved: false,
  escalate: false,
};

beforeEach(() => {
  mockPrisma.payment.findFirst.mockReset();
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  mockPrisma.appointment.findUnique.mockReset();
  mockPrisma.appointment.findUnique.mockResolvedValue(webinar([]));
});

it("reads only the caller's own payment on a group session", async () => {
  await buildSupportContext("t", "appt1", "u-learner-2");
  expect(
    mockPrisma.appointment.findUnique.mock.calls[0][0].select.payments.where,
  ).toEqual({
    userId: "u-learner-2",
    paymentStatus: "SUCCEEDED",
    // Or one of ₹0 whose price they paid themselves past their organisation's limit.
    OR: [{ amountPaise: { gt: 0 } }, PAID_BY_MEMBER_WHERE],
  });
  // A learner who left and bought again is sized from the newer payment.
  expect(
    mockPrisma.appointment.findUnique.mock.calls[0][0].select.payments.orderBy,
  ).toEqual({ createdAt: "desc" });
});

it("sizes an organisation-funded seat from the payment that funded it", async () => {
  mockPrisma.appointment.findUnique.mockResolvedValue(
    webinar([], [{ paymentId: "pay-org" }]),
  );
  mockPrisma.payment.findFirst.mockResolvedValue({
    id: "pay-org",
    amountPaise: 2000_00,
    paymentIntent: "ORG_WALLET",
  });

  const ctx = await buildSupportContext("t", "appt1", "u-learner-2");

  expect(ctx?.paymentId).toBe("pay-org");
  expect(ctx?.paymentAmountPaise).toBe(2000_00);
  expect(mockPrisma.payment.findFirst.mock.calls[0][0].where).toEqual({
    id: { in: ["pay-org"] },
    paymentStatus: "SUCCEEDED",
    OR: [{ amountPaise: { gt: 0 } }, PAID_BY_MEMBER_WHERE],
  });
  expect(decideEscalation(ctx!, refundTurn, "yes")).toEqual({
    escalate: true,
    reason: "high_value_refund",
  });
});

it("sizes a re-bought seat from the live seat's payment, not the first one", async () => {
  mockPrisma.appointment.findUnique.mockResolvedValue(
    webinar(
      [{ id: "pay-first", amountPaise: 300_00 }],
      [{ paymentId: "pay-again" }],
    ),
  );
  mockPrisma.payment.findFirst.mockResolvedValue({
    id: "pay-again",
    amountPaise: 800_00,
    paymentIntent: "BOOKING",
  });

  const ctx = await buildSupportContext("t", "appt1", "u-learner-2");

  expect(ctx?.paymentId).toBe("pay-again");
  expect(ctx?.paymentAmountPaise).toBe(800_00);
});

it("falls back to the caller's own capture when the seat's payment is not a paid one", async () => {
  mockPrisma.appointment.findUnique.mockResolvedValue(
    webinar(
      [{ id: "pay-own", amountPaise: 600_00 }],
      [{ paymentId: "pay-free" }],
    ),
  );

  const ctx = await buildSupportContext("t", "appt1", "u-learner-2");

  expect(ctx?.paymentId).toBe("pay-own");
});

it("sizes the high-value refund escalation from the caller's payment", async () => {
  honourPayerFilter();
  const ctx = await buildSupportContext("t", "appt1", "u-learner-2");
  expect(ctx?.paymentAmountPaise).toBe(400_00);
  expect(ctx?.paymentId).toBe("pay-2");

  const d = decideEscalation(
    ctx!,
    {
      messages: [],
      nextNodeId: null,
      actions: [{ kind: "OFFER_CANCEL_REFUND", refundPct: 100 }],
      resolved: false,
      escalate: false,
    },
    "yes",
  );
  expect(d.escalate).toBe(false);
});

it("has no payment for a host's own case", async () => {
  honourPayerFilter();
  const ctx = await buildSupportContext("t", "appt1", "u-owner");
  expect(ctx?.paymentAmountPaise).toBeNull();
});
