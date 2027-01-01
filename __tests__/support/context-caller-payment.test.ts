/**
 * @vitest-environment node
 */

/**
 * The support context's payment is the caller's own capture: on a group session
 * every attendee has one, and the refund escalation is sized from it.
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
  },
}));

import prisma from "@/lib/prisma";
import { PAID_BY_MEMBER_WHERE } from "@/lib/payments/billing/paid-by-member";
import { buildSupportContext } from "@/lib/support/context";
import { decideEscalation } from "@/lib/support/escalation";

const mockPrisma = prisma as unknown as {
  appointment: { findUnique: Mock };
};

const FUTURE_START = new Date(Date.now() + 3 * 86_400_000);
const FUTURE_END = new Date(FUTURE_START.getTime() + 60 * 60_000);

type PaymentsArg = { where?: { userId?: string } };

function webinar(payments: { id: string; amountPaise: number }[]) {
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
    participants: [],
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

beforeEach(() => {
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
