/**
 * @vitest-environment node
 */

// Invariant: a payment sold while unregistered (or unstamped) never gets a tax invoice, and the daily
// turnover alarm reports once at ₹15 lakh of financial-year turnover.

import { expect, it, vi } from "vitest";
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: (...a: unknown[]) => mockReport(...a),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import {
  CONSUMER_INVOICEABLE_PAYMENT_WHERE,
  mintConsumerInvoice,
} from "@/lib/payments/billing/consumer-invoice";
import { checkGstRegistrationTurnover } from "@/lib/compliance/gst-turnover";
import type { Db, Tx } from "@/lib/prisma";
import { matchesWhere, type Row, type Where } from "../fixtures/mem-db.vt";

it.each(["UNREGISTERED", null])(
  "never mints, and never cohorts, a payment stamped %s",
  async (gstRegime) => {
    const allocate = vi.fn();
    const tx = {
      consumerInvoice: { findUnique: async () => null, create: allocate },
      consumerInvoiceCounter: { upsert: allocate },
      payment: {
        findUnique: async () => ({
          id: "pay_1",
          amountPaise: 100_000,
          taxAmountPaise: 0,
          currency: "INR",
          paymentStatus: "SUCCEEDED",
          deletedAt: null,
          buyerCountry: "IN",
          gstRegime,
          consumerStateCode: "06",
          billableToOrgInvoiceId: null,
          createdAt: new Date("2026-11-09T10:00:00Z"),
          userId: "user_1",
          legs: [{ source: "CARD" }],
          creditUsages: [],
          digitalProductPurchase: null,
          refunds: [],
          user: {
            id: "user_1",
            name: "Priya",
            email: "priya@example.com",
            address: null,
            city: null,
            learnerProfile: { billingStateCode: "06" },
          },
        }),
      },
    } as unknown as Tx;

    await expect(
      mintConsumerInvoice(tx, { paymentId: "pay_1" }),
    ).resolves.toEqual({ consumerInvoiceId: null });
    expect(allocate).not.toHaveBeenCalled();
    expect(CONSUMER_INVOICEABLE_PAYMENT_WHERE.gstRegime).toBe("REGISTERED");
  },
);

/** Aggregates for one financial year: charged cash, credit still spent, cash refunded. */
function turnoverDb(sums: {
  charged: number;
  credits: number;
  refunded: number;
}) {
  const wheres: unknown[] = [];
  const db = {
    payment: {
      aggregate: async (args: { where: unknown }) => {
        wheres.push(args.where);
        return { _sum: { amountPaise: sums.charged, taxAmountPaise: 0 } };
      },
    },
    referralCreditUsage: {
      aggregate: async () => ({ _sum: { amountPaise: sums.credits } }),
    },
    refund: {
      aggregate: async () => ({ _sum: { amountPaise: sums.refunded } }),
    },
  } as unknown as Db;
  return { db, wheres };
}

const now = new Date("2027-01-10T04:00:00Z");

it("reports turnover once it reaches ₹15 lakh, net of refunds, plus credits", async () => {
  const quiet = turnoverDb({
    charged: 100_000_000,
    credits: 6_000_000,
    refunded: 8_000_000,
  });
  await expect(
    checkGstRegistrationTurnover(quiet.db, now),
  ).resolves.toMatchObject({ turnoverPaise: 98_000_000, alarmed: false });
  expect(mockReport).not.toHaveBeenCalled();
  // Sold in the year by capture time, or by creation for rails confirmed at checkout.
  expect(quiet.wheres[0]).toMatchObject({
    OR: [
      { capturedAt: { gte: new Date("2026-03-31T18:30:00Z") } },
      {
        capturedAt: null,
        createdAt: { gte: new Date("2026-03-31T18:30:00Z") },
      },
    ],
  });

  const loud = await checkGstRegistrationTurnover(
    turnoverDb({
      charged: 154_000_000,
      credits: 6_000_000,
      refunded: 8_000_000,
    }).db,
    now,
  );
  expect(loud).toMatchObject({
    turnoverPaise: 152_000_000,
    alarmed: true,
    financialYearStart: new Date("2026-03-31T18:30:00Z"),
  });
  expect(mockReport).toHaveBeenCalledTimes(1);
  expect(String(mockReport.mock.calls[0][0])).toMatch(/₹20,00,000/);
});

/** Rows as checkout writes them, behind the three aggregates the check reads; any other method is absent. */
function railsDb(payments: Row[], usages: Row[], refunds: Row[]) {
  const sum = (rows: Row[], where: Where, fields: Record<string, true>) => ({
    _sum: Object.fromEntries(
      Object.keys(fields).map((f) => [
        f,
        rows
          .filter((r) => matchesWhere(r, where))
          .reduce((n, r) => n + Number(r[f]), 0),
      ]),
    ),
  });
  const withPayment = (r: Row) => ({
    ...r,
    payment: payments.find((p) => p.id === r.paymentId),
  });
  type Args = { where: Where; _sum: Record<string, true> };
  return {
    payment: { aggregate: async (a: Args) => sum(payments, a.where, a._sum) },
    referralCreditUsage: {
      aggregate: async (a: Args) =>
        sum(usages.map(withPayment), a.where, a._sum),
    },
    refund: {
      aggregate: async (a: Args) =>
        sum(refunds.map(withPayment), a.where, a._sum),
    },
  } as unknown as Db;
}

it("counts every rail confirmed at checkout and leaves out only development mock payments", async () => {
  const sold = new Date("2026-11-01T10:00:00Z");
  const row = (over: Row): Row => ({
    paymentStatus: "SUCCEEDED",
    deletedAt: null,
    capturedAt: null,
    createdAt: sold,
    taxAmountPaise: 0,
    ...over,
  });
  const db = railsDb(
    [
      // A gateway capture: ₹1,000 plus ₹180 GST.
      row({
        id: "card",
        paymentMethod: "CARD",
        paymentIntent: "order_live1",
        isMockPayment: false,
        capturedAt: sold,
        amountPaise: 118_000,
        taxAmountPaise: 18_000,
      }),
      // Checkout's no-instrument sales now store no mock flag: ₹300 by wallet, and a licensed seat.
      row({
        id: "wallet-now",
        paymentMethod: "NONE",
        paymentIntent: "org_wallet_2",
        isMockPayment: false,
        amountPaise: 35_400,
        taxAmountPaise: 5_400,
      }),
      row({
        id: "licence-now",
        paymentMethod: "NONE",
        paymentIntent: "org_license_2",
        isMockPayment: false,
        amountPaise: 118_000,
        legs: [{ source: "LICENSE", amountPaise: 0 }],
      }),
      // Older wallet and invoice bookings: no instrument, stored with the mock flag.
      row({
        id: "wallet",
        paymentMethod: "NONE",
        paymentIntent: "org_wallet_1",
        isMockPayment: true,
        amountPaise: 59_000,
        taxAmountPaise: 9_000,
      }),
      row({
        id: "invoice",
        paymentMethod: "NONE",
        paymentIntent: "org_invoice_1",
        isMockPayment: true,
        amountPaise: 23_600,
        taxAmountPaise: 3_600,
      }),
      // A ₹300 booking paid wholly with referral credit.
      row({
        id: "credits",
        paymentMethod: "NONE",
        paymentIntent: "free_1",
        isMockPayment: true,
        amountPaise: 0,
      }),
      // A licensed seat: no instrument either, but the licence invoice is the sale.
      row({
        id: "licence",
        paymentMethod: "NONE",
        paymentIntent: "org_license_1",
        isMockPayment: true,
        amountPaise: 118_000,
        legs: [{ source: "LICENSE", amountPaise: 0 }],
      }),
      // The dev Mock Pay button: no gateway, no sale.
      row({
        id: "mock",
        paymentMethod: "CARD",
        paymentIntent: "order_mock_1",
        isMockPayment: true,
        amountPaise: 500_000,
      }),
    ],
    [{ paymentId: "credits", amountPaise: 30_000 }],
    [
      { paymentId: "wallet", status: "SUCCEEDED", amountPaise: 10_000 },
      { paymentId: "mock", status: "SUCCEEDED", amountPaise: 200_000 },
    ],
  );
  // ₹1,000 + ₹300 + ₹500 − ₹100 refunded + ₹200 + ₹300 credit.
  await expect(checkGstRegistrationTurnover(db, now)).resolves.toMatchObject({
    turnoverPaise: 220_000,
  });
});

it("counts a fully refunded ₹900 cash + ₹100 credit sale as zero", async () => {
  // The refund returns the ₹900 cash; reverseCreditsForPayment deletes the ₹100 usage row.
  const { db } = turnoverDb({ charged: 90_000, credits: 0, refunded: 90_000 });
  await expect(checkGstRegistrationTurnover(db, now)).resolves.toMatchObject({
    turnoverPaise: 0,
  });
});
