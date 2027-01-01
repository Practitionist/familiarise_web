/**
 * The two statutory exports on real Postgres: the GST register stamps only the
 * documents its file carries, and the TDS return draft files each deduction and
 * reversal once, under the section it was withheld in. The TDS tab shows the
 * same amount credited as the draft.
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

vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "", role: "ADMIN" } },
  }),
}));
vi.mock("@/lib/feature-flags", async (original) => ({
  ...(await original<typeof import("@/lib/feature-flags")>()),
  ENABLE_TDS_ADMIN_VIEW: true,
}));

import { NextRequest } from "next/server";
import { z } from "zod";
import { GET as tdsTab } from "../../../app/api/admin/tds/route";
import { runGstOutwardRegisterExport } from "../../../jobs/compliance/gst-outward-register-export";
import { runTdsReturnDraftExport } from "../../../jobs/compliance/tds-26q-draft-export";
import { isPastGstCreditNoteCutoff } from "../../../lib/compliance/gst-credit-note-cutoff";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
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

/** A registered ₹1,180 sale, ₹180 of it GST; paid in the period unless `dates` says otherwise. */
async function seedSale(
  dates: { createdAt: Date; capturedAt?: Date } = { createdAt: inPeriod },
) {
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
      ...dates,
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

it("a sale belongs to the India month it was captured in, or created in when it has no capture time", async () => {
  const ist = (at: string) => new Date(`${at}+05:30`);
  const run = (period: string) =>
    runGstOutwardRegisterExport({ limit: 50, period });
  const missing = async () => ({
    december: (await run("2017-12")).withoutInvoice,
    january: (await run("2018-01")).withoutInvoice,
    february: (await run("2018-02")).withoutInvoice,
  });
  const before = await missing();
  const openedInDecember = ist("2017-12-31T23:59:00");
  /** Refunded before the repair, so the minter leaves it to a person and it stays counted. */
  const refundedSale = async (dates: Parameters<typeof seedSale>[0]) => {
    const paymentId = await seedSale(dates);
    await prisma.refund.create({
      data: {
        paymentId,
        refundId: `rfnd_dbtier_${randomUUID()}`,
        amountPaise: 118_000,
        status: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
      },
    });
  };
  for (const capturedAt of [
    // The first and the last instant of January in India, and one between.
    ist("2018-01-01T00:00:00"),
    ist("2018-01-01T00:01:00"),
    ist("2018-01-31T23:59:59.999"),
  ]) {
    await refundedSale({ createdAt: openedInDecember, capturedAt });
  }
  await refundedSale({
    createdAt: openedInDecember,
    capturedAt: ist("2018-02-01T00:00:00"),
  });
  await refundedSale({ createdAt: openedInDecember });
  const after = await missing();
  expect({
    december: after.december - before.december,
    january: after.january - before.january,
    february: after.february - before.february,
  }).toEqual({ december: 1, january: 3, february: 1 });

  // One nobody refunded is invoiced by January's run, as a January supply.
  const capturedAt = ist("2018-01-01T00:01:00");
  const paymentId = await seedSale({ createdAt: openedInDecember, capturedAt });
  expect((await run("2017-12")).mintedByHealer).toBe(0);
  expect((await run("2018-01")).mintedByHealer).toBe(1);
  expect(
    await prisma.consumerInvoice.findUniqueOrThrow({
      where: { paymentId },
      select: { suppliedAt: true },
    }),
  ).toEqual({ suppliedAt: capturedAt });
}, 60_000);

it("a capture signed in January and processed in February is January's, whether repaired or left to a person", async () => {
  const ist = (at: string) => new Date(`${at}+05:30`);
  const run = (period: string) =>
    runGstOutwardRegisterExport({ limit: 50, period });
  const signedAt = ist("2016-01-31T23:50:00");
  const lateSale = async () => {
    const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
    const paymentId = await seedSale({
      createdAt: ist("2016-01-31T23:45:00"),
      capturedAt: ist("2016-02-01T09:00:00"),
    });
    await prisma.payment.update({
      where: { id: paymentId },
      data: { gatewayPaymentId },
    });
    await prisma.webhookEvent.create({
      data: {
        provider: "RAZORPAY",
        eventId: `payment.captured:${gatewayPaymentId}:evt_dbtier`,
        eventType: "payment.captured",
        signature: "signed",
        receivedAt: ist("2016-02-01T09:00:00"),
        payload: {
          event: "payment.captured",
          created_at: signedAt.getTime() / 1_000,
        },
      },
    });
    return paymentId;
  };
  const refunded = await lateSale();
  const missing = async () => [
    (await run("2016-01")).withoutInvoice,
    (await run("2016-02")).withoutInvoice,
  ];
  await prisma.refund.create({
    data: {
      paymentId: refunded,
      refundId: `rfnd_dbtier_${randomUUID()}`,
      amountPaise: 118_000,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
    },
  });
  const [january, february] = await missing();
  expect(january).toBeGreaterThanOrEqual(1);
  expect(february).toBe(0);

  const paymentId = await lateSale();
  expect((await run("2016-02")).mintedByHealer).toBe(0);
  expect((await run("2016-01")).mintedByHealer).toBe(1);
  expect(
    await prisma.consumerInvoice.findUniqueOrThrow({
      where: { paymentId },
      select: { suppliedAt: true },
    }),
  ).toEqual({ suppliedAt: signedAt });
}, 60_000);

it("a refund takes back in the ledger the GST its credit note takes back, by the invoice's supply date", async () => {
  // Opened on the last evening of a year whose notes are closed, captured on the first day of one still open.
  const thisYear = new Date().getUTCFullYear();
  const closed = isPastGstCreditNoteCutoff(
    new Date(`${thisYear}-03-31T12:00Z`),
  );
  const year = closed ? thisYear : thisYear - 1;
  const paymentId = await seedSale({
    createdAt: new Date(`${year}-03-31T23:59:00+05:30`),
    capturedAt: new Date(`${year}-04-01T00:01:00+05:30`),
  });
  await prisma.$transaction((tx) => mintConsumerInvoice(tx, { paymentId }));
  await postLedgerTxn(prisma, {
    idempotencyKey: `booking:${paymentId}`,
    kind: "BOOKING",
    paymentId,
    postings: [
      { account: { kind: "CASH" }, direction: "DEBIT", amountPaise: 118_000 },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: 100_000,
      },
      {
        account: { kind: "GST_PAYABLE" },
        direction: "CREDIT",
        amountPaise: 18_000,
      },
    ],
  });
  const refund = await prisma.refund.create({
    data: {
      paymentId,
      refundId: `rfnd_dbtier_${randomUUID()}`,
      amountPaise: 118_000,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
    },
  });
  await prisma.$transaction((tx) =>
    applyRefundCascade(tx, {
      paymentId,
      refundId: refund.id,
      amountPaise: 118_000,
      reason: "cancelled",
      initiatedByUserId: null,
    }),
  );

  const note = await prisma.consumerCreditNote.findUniqueOrThrow({
    where: { refundId: refund.id },
  });
  const gst = await prisma.ledgerEntry.findMany({
    where: {
      transaction: { idempotencyKey: `refund:${refund.id}` },
      account: { kind: "GST_PAYABLE" },
    },
    select: { direction: true, amountPaise: true },
  });
  const noteTax =
    Number(note.cgstPaise) + Number(note.sgstPaise) + Number(note.igstPaise);
  expect(noteTax).toBe(18_000);
  expect(gst.map((e) => [e.direction, Number(e.amountPaise)])).toEqual([
    ["DEBIT", noteTax],
  ]);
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

const tab = async (query: string) =>
  (
    await tdsTab(new NextRequest(`http://localhost/api/admin/tds?${query}`))
  ).json() as Promise<unknown>;
const quarterTab = z.object({
  rows: z.array(z.object({ creditedPaise: z.number(), tdsPaise: z.number() })),
});
const yearTab = z.object({
  experts: z.array(z.object({ totalCredited: z.number() })),
});
const summaryTab = z.object({
  quarters: z.array(z.object({ totalAmountCredited: z.number() })),
});

it("the TDS tab credits what the draft credits: a refund this year on last year's payout brings none of last year's credit", async () => {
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
  const who = `fy=${financialYear}&q=${encodeURIComponent(name)}`;

  const shown = quarterTab.parse(
    await tab(`view=quarter&quarter=${quarter}&${who}`),
  );
  expect(shown.rows).toEqual([{ creditedPaise: 0, tdsPaise: -1_000 }]);
  expect(yearTab.parse(await tab(`view=experts&${who}`)).experts).toEqual([
    { totalCredited: 0 },
  ]);
}, 60_000);

it("the TDS tab credits what the draft credits: a refunded payout and the one after it, before and after the filing", async () => {
  const period = { financialYear: "2045-46", quarter: 2 };
  const { expertProfileId, name } = await seedDeductee();
  const who = `fy=${period.financialYear}&q=${encodeURIComponent(name)}`;
  /** The year's total of each quarter, everyone in it. */
  const totals = async () =>
    summaryTab
      .parse(await tab(`fy=${period.financialYear}`))
      .quarters.map((q) => q.totalAmountCredited);
  const before = await totals();
  const line = { section: "194O", tdsPaise: 1_000, rateBps: 10 };
  const payoutId = await seedDeduction(expertProfileId, {
    ...line,
    period,
    amountPaise: 1_000_000,
    creditedToDatePaise: 1_000_000,
  });
  await prisma.tDSRecord.create({
    data: {
      ...period,
      expertProfileId,
      payoutId,
      cumulativeAmountCreditedPaise: 1_000_000,
      tdsAmountPaise: -1_000,
      tdsRateBps: 10,
      tdsSection: "194O",
      isReversal: true,
    },
  });
  await seedDeduction(expertProfileId, {
    ...line,
    period,
    amountPaise: 400_000,
    tdsPaise: 400,
    creditedToDatePaise: 400_000,
  });
  await seedDeduction(expertProfileId, {
    ...line,
    period: { ...period, quarter: 3 },
    amountPaise: 300_000,
    tdsPaise: 300,
    creditedToDatePaise: 700_000,
  });

  const credited = (await filedLines(period, name)).map((cells) => cells[1]);
  expect(credited).toEqual(["0", "400000"]);
  const shown = async () => ({
    quarter: quarterTab.parse(await tab(`view=quarter&quarter=2&${who}`)).rows,
    year: yearTab.parse(await tab(`view=experts&${who}`)).experts,
    quarters: (await totals()).map((total, i) => total - before[i]),
  });
  const expected = {
    quarter: [{ creditedPaise: 400_000, tdsPaise: 400 }],
    year: [{ totalCredited: 700_000 }],
    quarters: [0, 400_000, 300_000, 0],
  };
  expect(await shown()).toEqual(expected);

  // The tab keeps showing a credit once it is filed.
  await prisma.tDSRecord.updateMany({
    where: { expertProfileId, ...period },
    data: { isReportedInForm26Q: true },
  });
  expect(await shown()).toEqual(expected);
}, 60_000);
