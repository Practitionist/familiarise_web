/**
 * @vitest-environment node
 *
 * An approved unpaid booking has an approval row and its own open order; the learner owes it once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const rows = vi.hoisted(() => ({
  consultations: [] as object[],
  mentorships: [] as object[],
  trials: [] as object[],
  payments: [] as object[],
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: {
      user: { id: "user-1", role: "USER", learnerProfileId: "learner-1" },
    },
  }),
  isPrivileged: () => false,
  forbiddenResponse: undefined,
}));
vi.mock("@/lib/data/lapsed-pay-links", () => ({
  readLapsedPayLinks: async () => [],
}));
vi.mock("@/lib/data/consultee-payments", () => ({
  readConsulteeFailedRefunds: async () => [],
}));
vi.mock("@/lib/prisma", () => ({
  default: {
    learnerProfile: {
      findUnique: async () => ({ id: "learner-1", userId: "user-1" }),
    },
    consultation: { findMany: async () => rows.consultations },
    mentorship: { findMany: async () => rows.mentorships },
    trial: { findMany: async () => rows.trials },
    payment: { findMany: async () => rows.payments },
  },
}));

import { GET } from "@/app/api/dashboard/consultee/[consulteeId]/pending-payments/route";

const HOUR = 60 * 60 * 1000;
const updatedAt = new Date(Date.now() - HOUR);
const expiresAt = new Date(Date.now() + 10 * HOUR);
const expertProfile = { user: { name: "Asha Rao" } };

/** The booking's own order, as the open-orders read returns it. */
const order = (id: string, appointmentId: string, amountPaise = 211_281) => ({
  id,
  appointmentId,
  amountPaise,
  expiresAt,
  createdAt: updatedAt,
  creditUsages: [],
  appointment: { appointmentType: "CONSULTATION" },
});
const approved = (id: string, plan: object) => ({
  id,
  updatedAt,
  pendingPaymentUrl: `order_${id}`,
  appointment: {
    id: `appt-${id}`,
    payments: [
      {
        id: `pay-${id}`,
        paymentStatus: "PENDING",
        amountPaise: 211_281,
        expiresAt,
      },
    ],
  },
  ...plan,
});

async function read() {
  const res = await GET(new Request("http://localhost/api"), {
    params: Promise.resolve({ consulteeId: "learner-1" }),
  });
  return res.json();
}

beforeEach(() => {
  rows.consultations = [
    approved("cons", {
      consultationPlan: { title: "Chat", pricePaise: 1, expertProfile },
    }),
  ];
  rows.mentorships = [
    approved("ment", {
      mentorshipPlan: { title: "Plan", pricePaise: 1, expertProfile },
    }),
  ];
  rows.trials = [
    {
      id: "trial",
      updatedAt,
      paymentDueAt: expiresAt,
      pendingPaymentUrl: "/checkout/pay/pay-trial",
      appointment: { id: "appt-trial" },
      payment: { amountPaise: 211_281 },
      mentorshipPlan: { title: "Plan", trialPricePaise: 1, expertProfile },
    },
  ];
  rows.payments = [
    order("pay-cons", "appt-cons"),
    order("pay-ment", "appt-ment"),
    order("pay-trial", "appt-trial"),
    order("pay-seat", "appt-seat"),
  ];
});

describe("a learner's pending payments", () => {
  it("lists a consultation, a mentorship and a paid trial once each, with their pay link and cancel", async () => {
    const { pendingPayments, count } = await read();

    expect(count).toBe(4);
    const approvals = pendingPayments.filter(
      (p: { source: string }) => p.source === "approval_pending",
    );
    expect(approvals).toEqual([
      expect.objectContaining({
        id: "cons",
        appointmentId: "appt-cons",
        paymentUrl: "/checkout/pay/pay-cons",
      }),
      expect.objectContaining({
        id: "ment",
        appointmentId: "appt-ment",
        paymentUrl: "/checkout/pay/pay-ment",
      }),
      expect.objectContaining({
        id: "trial",
        appointmentId: "appt-trial",
        paymentUrl: "/checkout/pay/pay-trial",
      }),
    ]);
    expect(
      pendingPayments.filter(
        (p: { source: string }) => p.source === "gateway_pending",
      ),
    ).toEqual([expect.objectContaining({ id: "pay-seat" })]);
  });
});
