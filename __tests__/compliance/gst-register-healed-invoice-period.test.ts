/**
 * @vitest-environment node
 *
 * A consumer invoice the register's healer mints late is issued on the day of
 * the mint, not back-dated into the month of the payment, so it belongs to the
 * register of the month it was issued in. A capped healer that leaves payments
 * of an exported month un-invoiced therefore leaves nothing out of that month's file.
 */
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../../lib/pdf/supplier", async () => ({
  ...(await vi.importActual<typeof import("../../lib/pdf/supplier")>(
    "../../lib/pdf/supplier",
  )),
  getPlatformSupplier: () => ({
    name: "Practitionist (OPC) Private Limited",
    gstin: "06AABCU9603R1ZM",
    address: "Gurgaon, Haryana",
  }),
}));

import { mintConsumerInvoice } from "../../lib/payments/billing/consumer-invoice";
import { istMonthStart, nextMonthStart } from "../../lib/compliance/ist-period";
import { runOnRealMoney } from "../fixtures/gst-registered";

runOnRealMoney();

afterEach(() => vi.useRealTimers());

it("an October payment healed on 2 November is issued on 2 November with October as its supply date", async () => {
  vi.useFakeTimers().setSystemTime(new Date("2027-11-02T04:45:00Z"));
  const paidAt = new Date("2027-10-20T06:00:00Z");
  const create = vi.fn(async function () {
    return { id: "inv_1" };
  });
  const tx = {
    consumerInvoice: { findUnique: vi.fn(async () => null), create },
    platformInvoiceCounter: {
      upsert: vi.fn(async function () {
        return { nextSeq: 2 };
      }),
    },
    payment: {
      findUnique: vi.fn(async function () {
        return {
          id: "pay_oct",
          amountPaise: 118_000,
          taxAmountPaise: 18_000,
          currency: "INR",
          paymentStatus: "SUCCEEDED",
          deletedAt: null,
          buyerCountry: "IN",
          gstRegime: "REGISTERED",
          consumerStateCode: "06",
          billableToOrgInvoiceId: null,
          createdAt: paidAt,
          userId: "usr_1",
          legs: [{ source: "CARD" }],
          creditUsages: [],
          refunds: [],
          user: {
            id: "usr_1",
            name: "A Buyer",
            email: "buyer@example.com",
            address: null,
            city: null,
            learnerProfile: null,
          },
        };
      }),
    },
  } as unknown as Parameters<typeof mintConsumerInvoice>[0];

  await mintConsumerInvoice(tx, { paymentId: "pay_oct" });

  const [[{ data }]] = create.mock.calls as unknown as [
    [{ data: { issuedAt: Date; suppliedAt: Date } }],
  ];
  const october = istMonthStart("2027-10");
  expect(data.suppliedAt).toEqual(paidAt);
  expect(data.issuedAt).toEqual(new Date("2027-11-02T04:45:00Z"));
  expect(data.issuedAt >= nextMonthStart(october)).toBe(true);
});
