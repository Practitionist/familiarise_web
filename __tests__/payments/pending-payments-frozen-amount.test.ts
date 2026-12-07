/**
 * @jest-environment node
 */

/**
 * #1182 — pending-payments quotes the FROZEN Payment.amount, not the plan.
 *
 * An approval-pending item's charge was fixed onto its Payment row when the
 * pay-link was minted; the plan's price stays mutable underneath. Quoting the
 * plan meant a consultant who repriced after accepting turned this widget
 * into a number the gateway would not honour. Mirrors #1180's rule on the
 * trial checkout page: frozen payment first, plan only as the pre-mint quote.
 */

import { GET } from "../../app/api/dashboard/consultee/[consulteeId]/pending-payments/route";
import { requireApiAuth } from "@/lib/auth-helpers";
import prisma from "@/lib/prisma";

jest.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: jest.fn(),
  isPrivileged: jest.fn(() => false),
  forbiddenResponse: jest.fn(
    (message: string) =>
      new Response(JSON.stringify({ error: message }), { status: 403 }),
  ),
}));

// #1675 — the lapsed-link read rides the same route; not this pin's subject.
jest.mock("../../lib/data/lapsed-pay-links", () => ({
  __esModule: true,
  readLapsedPayLinks: jest.fn().mockResolvedValue([]),
}));

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consulteeProfile: { findUnique: jest.fn() },
    consultation: { findMany: jest.fn() },
    subscription: { findMany: jest.fn() },
    payment: { findMany: jest.fn() },
    trial: { findMany: jest.fn() },
  },
}));

const mockedAuth = requireApiAuth as jest.Mock;
const mockedConsultations = prisma.consultation.findMany as jest.Mock;
const mockedSubscriptions = prisma.subscription.findMany as jest.Mock;
const mockedGatewayPayments = prisma.payment.findMany as jest.Mock;
const mockedTrials = prisma.trial.findMany as jest.Mock;

// Stamps sit ahead of now: #1703 drops a lapsed link from the payable list,
// and these pins are about the amount, not the deadline.
const approvedAt = new Date(Date.now() + 60 * 60 * 1000);
const dueAt = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);

function frozenPayment(amount: number, currency = "INR") {
  return [{ amountPaise: amount, currency }];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedAuth.mockResolvedValue({
    session: {
      user: { id: "user-1", role: "USER", consulteeProfileId: "consultee-1" },
    },
  });
  mockedConsultations.mockResolvedValue([]);
  mockedSubscriptions.mockResolvedValue([]);
  mockedGatewayPayments.mockResolvedValue([]);
  mockedTrials.mockResolvedValue([]);
  (prisma.consulteeProfile.findUnique as jest.Mock).mockResolvedValue({
    id: "consultee-1",
    userId: "user-1",
  });
});

async function getPendingPayments() {
  const res = await GET(new Request("http://localhost/api"), {
    params: Promise.resolve({ consulteeId: "consultee-1" }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).pendingPayments as Array<{
    id: string;
    type: string;
    amountPaise: number;
    currency: string;
  }>;
}

describe("pending-payments quotes the frozen Payment.amount (#1182)", () => {
  it("an approval-pending consultation shows the minted amount after the plan was repriced", async () => {
    // Link minted at ₹3,500; the plan has since gone up to ₹4,000. The
    // gateway will charge the frozen figure, so that is what is quoted.
    mockedConsultations.mockResolvedValue([
      {
        id: "cons-1",
        updatedAt: approvedAt,
        pendingPaymentUrl: "order_123",
        appointment: { id: "appt-1", payment: frozenPayment(350_000) },
        consultationPlan: {
          title: "Career Clarity",
          pricePaise: 400_000,
          priceCurrency: "INR",
          consultantProfile: { user: { name: "Advisor" } },
        },
      },
    ]);

    const items = await getPendingPayments();

    const item = items.find((i) => i.id === "cons-1");
    expect(item?.amountPaise).toBe(350_000);
    expect(item?.currency).toBe("INR");
  });

  it("falls back to the plan price before any payment exists (the genuine pre-mint quote)", async () => {
    mockedConsultations.mockResolvedValue([
      {
        id: "cons-2",
        updatedAt: approvedAt,
        pendingPaymentUrl: null,
        appointment: { id: "appt-2", payment: [] },
        consultationPlan: {
          title: "Career Clarity",
          pricePaise: 400_000,
          priceCurrency: "INR",
          consultantProfile: { user: { name: "Advisor" } },
        },
      },
    ]);

    const items = await getPendingPayments();

    expect(items.find((i) => i.id === "cons-2")?.amountPaise).toBe(400_000);
  });

  it("an approval-pending subscription shows its appointment's frozen amount and currency", async () => {
    mockedSubscriptions.mockResolvedValue([
      {
        id: "sub-1",
        updatedAt: approvedAt,
        pendingPaymentUrl: "order_456",
        appointment: {
          id: "appt-s1",
          payment: frozenPayment(1_250_000),
        },
        subscriptionPlan: {
          title: "Weekly Mentoring",
          pricePaise: 999_999, // repriced down after acceptance
          priceCurrency: "INR",
          consultantProfile: { user: { name: "Mentor" } },
        },
      },
    ]);

    const items = await getPendingPayments();

    const item = items.find((i) => i.id === "sub-1");
    expect(item?.amountPaise).toBe(1_250_000);
    expect(item?.currency).toBe("INR");
  });

  it("a paid trial awaiting payment shows the frozen trial charge, not the current trialPricePaise", async () => {
    mockedTrials.mockResolvedValue([
      {
        id: "trial-1",
        updatedAt: approvedAt,
        paymentDueAt: dueAt,
        pendingPaymentUrl: "order_789",
        appointment: { id: "appt-t1" },
        payment: { amountPaise: 100_000, currency: "INR" },
        subscriptionPlan: {
          title: "Deep Dive",
          trialPricePaise: 200_000, // repriced after acceptance
          priceCurrency: "INR",
          consultantProfile: { user: { name: "Guide" } },
        },
      },
    ]);

    const items = await getPendingPayments();

    expect(items.find((i) => i.id === "trial-1")?.amountPaise).toBe(100_000);
  });

  it("a free trial (no payment ever minted) still quotes zero via the plan fallback", async () => {
    mockedTrials.mockResolvedValue([
      {
        id: "trial-free",
        updatedAt: approvedAt,
        paymentDueAt: null,
        pendingPaymentUrl: null,
        appointment: { id: "appt-t2" },
        payment: null,
        subscriptionPlan: {
          title: "Taster",
          trialPricePaise: 0,
          priceCurrency: "INR",
          consultantProfile: { user: { name: "Guide" } },
        },
      },
    ]);

    const items = await getPendingPayments();

    expect(items.find((i) => i.id === "trial-free")?.amountPaise).toBe(0);
  });
});

describe("pending-payments join-loads its four reads", () => {
  it("each read opts into one-statement join loading and the Payment read selects no Decimal column", async () => {
    await getPendingPayments();

    for (const mocked of [
      mockedConsultations,
      mockedSubscriptions,
      mockedGatewayPayments,
      mockedTrials,
    ]) {
      expect(mocked.mock.calls[0][0].relationLoadStrategy).toBe("join");
    }
    const paymentArgs = mockedGatewayPayments.mock.calls[0][0];
    expect(paymentArgs.include).toBeUndefined();
    expect(paymentArgs.select).not.toHaveProperty("exchangeRateAtCheckout");
  });
});

describe("pending-payments names the referral credit a cancel gives back", () => {
  const later = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const earlier = new Date(Date.now() - 60 * 1000);
  const usage = (
    amount: number,
    credit: { state: string; expiresAt: Date | null; reversedAt: Date | null },
  ) => ({ amountPaise: amount, credit });

  it("sums only the usages a buyer cancel returns to the balance", async () => {
    mockedGatewayPayments.mockResolvedValue([
      {
        id: "pay-1",
        amountPaise: 279_000,
        currency: "INR",
        expiresAt: later,
        createdAt: new Date(),
        appointment: null,
        creditUsages: [
          usage(20_000, {
            state: "VESTED",
            expiresAt: later,
            reversedAt: null,
          }),
          usage(5_000, { state: "VESTED", expiresAt: null, reversedAt: null }),
          usage(7_000, {
            state: "VESTED",
            expiresAt: earlier,
            reversedAt: null,
          }),
          usage(3_000, { state: "EXPIRED", expiresAt: null, reversedAt: null }),
          usage(1_000, {
            state: "VESTED",
            expiresAt: null,
            reversedAt: earlier,
          }),
        ],
      },
    ]);
    const items = await getPendingPayments();
    const select = mockedGatewayPayments.mock.calls[0][0].select;
    expect(select.creditUsages).toEqual({
      select: {
        amountPaise: true,
        credit: {
          select: { state: true, expiresAt: true, reversedAt: true },
        },
      },
    });
    expect(items[0]).toMatchObject({
      id: "pay-1",
      source: "gateway_pending",
      referralCreditPaise: 25_000,
    });
  });
});
