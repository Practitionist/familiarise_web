/**
 * @vitest-environment node
 */

// An expired 1:1 pay link whose hour was sold meanwhile: the pay page opens no
// order, says the time was taken and leads to the expert's page for another.

import { beforeEach, expect, it, vi } from "vitest";
import { projectRow } from "../fixtures/prisma-projection";

const mint = vi.hoisted(() => vi.fn());
vi.mock("@/lib/payments/operations/approval-payment", () => ({
  ApprovalTooCloseToStartError: class extends Error {},
  ApprovalWindowLapsedError: class extends Error {},
  createApprovalPaymentIntent: mint,
}));
vi.mock("@/lib/trials/pay-link", () => ({ remintTrialPayLink: vi.fn() }));
vi.mock("@/lib/email", () => ({}));
vi.mock("@/lib/novu", () => ({
  notifyPaymentLink: vi.fn(),
  notificationScope: vi.fn(),
}));
vi.mock("@/lib/booking/pay-link-persist", () => ({
  reconcileOrphanedPayLink: vi.fn(),
}));

type Row = Record<string, unknown>;
const consultation = {
  id: "cons-1",
  status: "APPROVED_PENDING_PAYMENT",
  pendingPaymentUrl: null,
  requestNotes: null,
  requestedBy: { user: { id: "buyer", name: "Kenji", email: "k@x.test" } },
  appointment: { id: "appt-1", organizationId: null, occurrences: [] },
  consultationPlan: {
    id: "plan-1",
    title: "Career talk",
    expertProfile: {
      id: "expert-1",
      verificationStatus: "VERIFIED",
      deletedAt: null,
      user: { name: "Priya" },
    },
  },
};
const payment = {
  id: "pay-1",
  userId: "buyer",
  deletedAt: null,
  paymentStatus: "PENDING",
  paymentGateway: "RAZORPAY",
  paymentIntent: "order_1",
  expiresAt: new Date(Date.now() - 60_000),
  appointmentId: "appt-1",
  user: { learnerProfile: { id: "lp-buyer", billingStateCode: null } },
  appointment: { consultation, mentorship: null, trial: null },
};
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findUnique: async (args: Row) => projectRow(payment, args),
      findFirst: async () => null,
    },
    consultation: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async (args: Row) => projectRow(consultation, args),
    },
  },
}));

import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { resolvePayPage, UNPAYABLE_MESSAGE } from "@/lib/payments/pay-page";

beforeEach(() => {
  mint.mockReset();
});

it("says the time was taken and offers the expert's page", async () => {
  mint.mockRejectedValue(new BookingRuleError("SCHEDULE_CONFLICT", "taken"));

  expect(await resolvePayPage("pay-1", "buyer")).toEqual({
    kind: "unpayable",
    doneHref: "/dashboard/learner/lp-buyer/appointments/appt-1",
    message: expect.stringMatching(
      /has since been booked\. No new payment was started\. You can pick another time\./,
    ),
    pickHref: "/explore/experts/expert-1",
  });
});

it("keeps the general answer for any other failed mint", async () => {
  mint.mockRejectedValue(new Error("gateway down"));

  expect(await resolvePayPage("pay-1", "buyer")).toEqual({
    kind: "unpayable",
    doneHref: "/dashboard/learner/lp-buyer/appointments/appt-1",
    message: UNPAYABLE_MESSAGE,
  });
});
