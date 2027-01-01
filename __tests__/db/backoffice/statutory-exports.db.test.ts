/**
 * The two statutory exports on real Postgres: the GST register stamps only the
 * documents its file carries, and the TDS return draft files each deduction and
 * reversal once, under the section it was withheld in.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";

const mockUpload = vi.hoisted(() => ({
  stored: new Map<string, string>(),
  /** Runs while the file is being uploaded. */
  during: null as (() => Promise<unknown>) | null,
}));
vi.mock("../../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: async (o: {
    storagePath: string;
    body: Buffer;
  }) => {
    const during = mockUpload.during;
    mockUpload.during = null;
    await during?.();
    mockUpload.stored.set(o.storagePath, o.body.toString("utf8"));
  },
  readPrivateFinanceObject: async (path: string) => {
    const body = mockUpload.stored.get(path);
    return body ? Buffer.from(body) : null;
  },
}));

import { runGstOutwardRegisterExport } from "../../../jobs/compliance/gst-outward-register-export";
import { runTdsReturnDraftExport } from "../../../jobs/compliance/tds-26q-draft-export";
import { mintConsumerInvoice } from "../../../lib/payments/billing/consumer-invoice";
import { recordTdsReversal } from "../../../lib/payments/tax/tds-service";
import prisma from "../../../lib/prisma";
import { runOnRealMoney } from "../../fixtures/gst-registered";

runOnRealMoney();

const OLD_GSTIN = process.env.PLATFORM_GSTIN;
beforeAll(() => {
  process.env.PLATFORM_GSTIN = "06AAFCF1234Q1ZN";
});
afterAll(() => {
  if (OLD_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
  else process.env.PLATFORM_GSTIN = OLD_GSTIN;
});
beforeEach(() => mockUpload.stored.clear());

/** A month no other suite writes to. */
const GST_PERIOD = "2031-05";
const inPeriod = new Date("2031-05-10T06:00:00Z");

/** A registered ₹1,180 sale paid in the period, ₹180 of it GST. */
async function seedSale() {
  const startsAt = futureAt(3, 10);
  const booking = await seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 118_000 },
    },
  );
  if (!booking.payment) throw new Error("the sale has no payment");
  await prisma.payment.update({
    where: { id: booking.payment.id },
    data: {
      taxAmountPaise: BigInt(18_000),
      gstRegime: "REGISTERED",
      createdAt: inPeriod,
    },
  });
  return booking.payment.id;
}

/** The invoice of a new sale, issued in the period. */
async function seedInvoice() {
  const paymentId = await seedSale();
  await prisma.$transaction((tx) => mintConsumerInvoice(tx, { paymentId }));
  return prisma.consumerInvoice.update({
    where: { paymentId },
    data: { issuedAt: inPeriod },
    select: { id: true, invoiceNumber: true },
  });
}
const stampOf = async (id: string) =>
  (await prisma.consumerInvoice.findUniqueOrThrow({ where: { id } }))
    .gstr1ExportedAt;

it("a document issued while the register uploads waits for the next run, which files it without moving the first one's stamp", async () => {
  const first = await seedInvoice();
  let late = first;
  mockUpload.during = async () => {
    late = await seedInvoice();
  };
  const run = await runGstOutwardRegisterExport({
    limit: 1,
    period: GST_PERIOD,
  });
  const csv = () => mockUpload.stored.get(run.storagePath) ?? "";
  const firstStamp = await stampOf(first.id);
  expect(firstStamp).not.toBeNull();
  expect(csv()).not.toContain(late.invoiceNumber);
  expect(await stampOf(late.id)).toBeNull();

  await runGstOutwardRegisterExport({ limit: 1, period: GST_PERIOD });
  expect(csv().split(first.invoiceNumber)).toHaveLength(2);
  expect(csv().split(late.invoiceNumber)).toHaveLength(2);
  expect(await stampOf(first.id)).toEqual(firstStamp);
  expect(await stampOf(late.id)).not.toBeNull();
}, 60_000);

it("the register run counts the period's payments its bounded healer left without an invoice", async () => {
  await seedSale();
  await seedSale();
  const run = () =>
    runGstOutwardRegisterExport({ limit: 1, period: GST_PERIOD });
  expect(await run()).toMatchObject({ mintedByHealer: 1, withoutInvoice: 1 });
  expect(await run()).toMatchObject({ mintedByHealer: 1, withoutInvoice: 0 });
}, 60_000);

/** A quarter no other suite writes to. */
const TDS_PERIOD = { financialYear: "2044-45", quarter: 1 };

/** An expert named uniquely, so their lines can be picked out of a shared quarter's file. */
async function seedDeductee() {
  const host = await seedHost();
  const name = `Deductee ${randomUUID()}`;
  await prisma.user.update({ where: { id: host.userId }, data: { name } });
  return { ...host, name };
}

/** A completed payout and the record of what it withheld. */
async function seedDeduction(
  expertProfileId: string,
  over: {
    period: { financialYear: string; quarter: number };
    section: string;
    amountPaise: number;
    tdsPaise: number;
    rateBps: number;
    creditedToDatePaise: number;
    filed?: boolean;
  },
) {
  const { id: payoutId } = await prisma.expertPayout.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_dbtier_${randomUUID()}`,
      amountPaise: over.amountPaise,
      tdsAmountPaise: over.tdsPaise,
      netAmountPaise: over.amountPaise - over.tdsPaise,
      status: "COMPLETED",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      processedAt: new Date(),
    },
    select: { id: true },
  });
  await prisma.tDSRecord.create({
    data: {
      ...over.period,
      expertProfileId,
      payoutId,
      cumulativeAmountCreditedPaise: over.creditedToDatePaise,
      tdsAmountPaise: over.tdsPaise,
      tdsRateBps: over.rateBps,
      tdsSection: over.section,
      isReportedInForm26Q: over.filed ?? false,
    },
  });
  return payoutId;
}

/** One deductee's lines in the exported file: section, credited, withheld, reversal. */
async function filedLines(
  period: { financialYear: string; quarter: number },
  name: string,
) {
  const { storagePath } = await runTdsReturnDraftExport(period);
  return (mockUpload.stored.get(storagePath) ?? "")
    .split("\n")
    .map((line) => line.split(","))
    .filter((cells) => cells[2] === name)
    .map((cells) => [cells[3], cells[5], cells[6], cells[9]])
    .sort();
}

it("files one line per section of a deductee, and a reversal under its original's section", async () => {
  const { expertProfileId, name } = await seedDeductee();
  await seedDeduction(expertProfileId, {
    period: TDS_PERIOD,
    section: "194O",
    amountPaise: 1_000_000,
    tdsPaise: 1_000,
    rateBps: 10,
    creditedToDatePaise: 1_000_000,
  });
  const payoutId = await seedDeduction(expertProfileId, {
    period: TDS_PERIOD,
    section: "194J",
    amountPaise: 200_000,
    tdsPaise: 20_000,
    rateBps: 1_000,
    creditedToDatePaise: 1_200_000,
  });
  await prisma.$transaction((tx) =>
    recordTdsReversal(tx, { payoutId, expertProfileId }),
  );

  expect(await filedLines(TDS_PERIOD, name)).toEqual([
    ["194J", "0", "-20000", "true"],
    ["194J", "0", "20000", "false"],
    ["194O", "1000000", "1000", "false"],
  ]);
}, 60_000);

it("a refund this year on a payout filed last year files its reversal and no credit", async () => {
  const { expertProfileId, name } = await seedDeductee();
  const payoutId = await seedDeduction(expertProfileId, {
    period: { financialYear: "2025-26", quarter: 4 },
    section: "194O",
    amountPaise: 1_000_000,
    tdsPaise: 1_000,
    rateBps: 10,
    creditedToDatePaise: 80_000_000,
    filed: true,
  });
  await prisma.$transaction((tx) =>
    recordTdsReversal(tx, { payoutId, expertProfileId }),
  );
  const { financialYear, quarter } = await prisma.tDSRecord.findFirstOrThrow({
    where: { payoutId, isReversal: true },
  });

  expect(await filedLines({ financialYear, quarter }, name)).toEqual([
    ["194O", "0", "-1000", "true"],
    ["194O", "0", "0", "false"],
  ]);
}, 60_000);

it("a deductee whose records are all filed is not on a later export of the quarter", async () => {
  const { expertProfileId, name } = await seedDeductee();
  await seedDeduction(expertProfileId, {
    period: TDS_PERIOD,
    section: "194O",
    amountPaise: 1_000_000,
    tdsPaise: 1_000,
    rateBps: 10,
    creditedToDatePaise: 1_000_000,
    filed: true,
  });
  expect(await filedLines(TDS_PERIOD, name)).toEqual([]);
}, 60_000);
