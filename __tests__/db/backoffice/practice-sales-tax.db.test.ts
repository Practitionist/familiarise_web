/**
 * A sale from before the go-live moment, and every sale while no moment is set, is a test: it gets no tax invoice, no
 * number of the series, no credit note and no line in the GST register. On real Postgres, from a registered platform.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { seedHost, seedLearner, seedOneToOne } from "../booking/harness";

const mockUpload = vi.hoisted(() => ({ body: "" }));
vi.mock("../../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: async (o: { body: Buffer }) => {
    mockUpload.body = o.body.toString("utf8");
  },
}));

import { runGstOutwardRegisterExport } from "../../../jobs/compliance/gst-outward-register-export";
import { readLearnerPaymentDetail } from "../../../lib/data/learner-payment-detail";
import {
  mintConsumerCreditNote,
  mintConsumerInvoice,
} from "../../../lib/payments/billing/consumer-invoice";
import { healConsumerInvoices } from "../../../lib/payments/billing/consumer-invoice-healer";
import prisma from "../../../lib/prisma";
import { REGISTERED_TEST_GSTIN } from "../../fixtures/gst-registered";

/** The moment, in a month no other suite writes to. */
const MOMENT = "2033-05-10T12:00:00+05:30";
const PERIOD = "2033-05";
const BEFORE = new Date("2033-05-09T12:00:00+05:30");
const AFTER = new Date("2033-05-11T12:00:00+05:30");

beforeEach(() => {
  vi.stubEnv("PLATFORM_GSTIN", REGISTERED_TEST_GSTIN);
  vi.stubEnv("PAYMENTS_LIVE_FROM", MOMENT);
});
afterEach(() => vi.unstubAllEnvs());

/** A registered ₹1,180.00 sale paid at `paidAt`, ₹180.00 of it GST. */
async function sale(paidAt: Date) {
  const startsAt = new Date(AFTER.getTime() + Math.random() * 1e9);
  const learner = await seedLearner();
  const { payment } = await seedOneToOne(
    "consultation",
    await seedHost(),
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 118_000 },
    },
  );
  await prisma.payment.update({
    where: { id: payment!.id },
    data: {
      taxAmountPaise: BigInt(18_000),
      gstRegime: "REGISTERED",
      createdAt: paidAt,
      capturedAt: paidAt,
    },
  });
  return { paymentId: payment!.id, learner };
}
const mint = (paymentId: string) =>
  prisma.$transaction((tx) => mintConsumerInvoice(tx, { paymentId }));
const counter = async () =>
  (await prisma.platformInvoiceCounter.findMany()).reduce(
    (sum, c) => sum + c.nextSeq,
    0,
  );
/** An invoice numbered before the switch, as if the platform had been registered without a moment set. */
async function numbered(paidAt: Date) {
  const { paymentId } = await sale(AFTER);
  await mint(paymentId);
  await prisma.payment.update({
    where: { id: paymentId },
    data: { createdAt: paidAt, capturedAt: paidAt },
  });
  const { invoiceNumber } = await prisma.consumerInvoice.update({
    where: { paymentId },
    data: { issuedAt: paidAt, suppliedAt: paidAt },
  });
  return { paymentId, invoiceNumber };
}

it.each([
  ["from before the moment", MOMENT, BEFORE],
  ["while no moment is set", "", AFTER],
  ["under a wrong setting, until it is right", "10 May", AFTER],
])("a sale %s takes no number and no invoice", async (_, moment, paidAt) => {
  const { paymentId } = await sale(paidAt);
  vi.stubEnv("PAYMENTS_LIVE_FROM", moment);
  const before = await counter();
  expect(await mint(paymentId)).toEqual({ consumerInvoiceId: null });
  expect(await counter()).toBe(before);
});

/** Ordered before the moment and recorded after it, with the time Razorpay signed the capture with. */
async function recordedLate(signedAt: Date) {
  const placed = await sale(AFTER);
  const gatewayPaymentId = `pay_${randomUUID()}`;
  await prisma.payment.update({
    where: { id: placed.paymentId },
    data: { createdAt: BEFORE, gatewayPaymentId },
  });
  await prisma.webhookEvent.create({
    data: {
      provider: "RAZORPAY",
      eventId: `payment.captured:${gatewayPaymentId}:${randomUUID()}`,
      eventType: "payment.captured",
      signature: "signed",
      receivedAt: AFTER,
      payload: {
        event: "payment.captured",
        created_at: signedAt.getTime() / 1000,
      },
    },
  });
  return placed;
}
const minutesFromMoment = (n: number) =>
  new Date(new Date(MOMENT).getTime() + n * 60_000);

it.each([
  ["one minute before the moment: a test", -1],
  ["one minute after it: real", 1],
])(
  "a capture signed %s, whenever we recorded it, and every reader says the same",
  async (_, minutes) => {
    await prisma.payment.updateMany({
      where: { consumerInvoice: null, gstRegime: "REGISTERED" },
      data: { gstRegime: "UNREGISTERED" },
    });
    const suppliedAt = minutesFromMoment(minutes);
    const isReal = minutes > 0;
    const { paymentId, learner } = await recordedLate(suppliedAt);
    const detail = () =>
      readLearnerPaymentDetail({
        paymentId,
        learnerId: learner.learnerProfileId,
        userId: learner.userId,
        viewerZone: "Asia/Kolkata",
      });
    // The register never counts the test as missing, and its repair mints only the real one.
    const before = await counter();
    expect(
      await runGstOutwardRegisterExport({ limit: 10, period: PERIOD }),
    ).toMatchObject({
      mintedByHealer: isReal ? 1 : 0,
      skippedByHealer: 0,
      withoutInvoice: 0,
    });
    const heal = await healConsumerInvoices({
      limit: 10,
      now: new Date(AFTER.getTime() + 86_400_000),
    });
    expect(heal).toMatchObject({ minted: 0, failed: 0 });
    if (!isReal) expect(await counter()).toBe(before);
    expect(
      await prisma.consumerInvoice.findUnique({
        where: { paymentId },
        select: { suppliedAt: true },
      }),
    ).toEqual(isReal ? { suppliedAt } : null);
    expect(await detail()).toMatchObject({ testPayment: !isReal });
  },
);

it("a real sale is invoiced", async () => {
  const { paymentId } = await sale(AFTER);
  expect((await mint(paymentId)).consumerInvoiceId).not.toBeNull();
});

it("the 6-hourly repair mints the real sale only and never reads the test", async () => {
  await prisma.payment.updateMany({
    where: { consumerInvoice: null, gstRegime: "REGISTERED" },
    data: { gstRegime: "UNREGISTERED" },
  });
  const test = await sale(BEFORE);
  const real = await sale(AFTER);
  const run = await healConsumerInvoices({
    limit: 10,
    now: new Date(AFTER.getTime() + 86_400_000),
  });
  expect(run).toMatchObject({ scanned: 1, minted: 1, declined: 0 });
  expect(
    await prisma.consumerInvoice.findMany({
      where: { paymentId: { in: [test.paymentId, real.paymentId] } },
      select: { paymentId: true },
    }),
  ).toEqual([{ paymentId: real.paymentId }]);
});

it("the register carries the real sale, counts no test as missing, and names a test that already had a number", async () => {
  await sale(BEFORE);
  const old = await numbered(BEFORE);
  const real = await numbered(AFTER);
  const run = await runGstOutwardRegisterExport({ limit: 10, period: PERIOD });
  expect(mockUpload.body).toContain(real.invoiceNumber);
  expect(mockUpload.body).not.toContain(old.invoiceNumber);
  expect(run).toMatchObject({
    withoutInvoice: 0,
    practiceDocuments: expect.arrayContaining([old.invoiceNumber]),
  });
  expect(run.practiceDocuments).not.toContain(real.invoiceNumber);
  // Left as it is for the accountant.
  expect(
    await prisma.consumerInvoice.findUniqueOrThrow({
      where: { paymentId: old.paymentId },
      select: { invoiceNumber: true, gstr1ExportedAt: true },
    }),
  ).toEqual({ invoiceNumber: old.invoiceNumber, gstr1ExportedAt: null });
});

it.each([
  ["no moment", ""],
  ["a wrong one", "10 May"],
])(
  "with live keys and %s the repair and the register fail, so a missing invoice is never silent",
  async (_, moment) => {
    vi.stubEnv("RAZORPAY_KEY_ID", "rzp_live_x");
    vi.stubEnv("PAYMENTS_LIVE_FROM", moment);
    await expect(healConsumerInvoices({ limit: 1 })).rejects.toThrow(
      "PAYMENTS_LIVE_FROM",
    );
    await expect(
      runGstOutwardRegisterExport({ limit: 1, period: PERIOD }),
    ).rejects.toThrow("PAYMENTS_LIVE_FROM");
  },
);

it.each([
  ["a test that already had a number gets no credit note", MOMENT, BEFORE, 0],
  ["a real sale gets one", MOMENT, AFTER, 1],
  ["an invoice nobody can judge now still gets one", "10 May", AFTER, 1],
])("on a refund, %s", async (_, moment, paidAt, notes) => {
  const { paymentId } = await numbered(paidAt);
  vi.stubEnv("PAYMENTS_LIVE_FROM", moment);
  const { id: refundId } = await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: 118_000,
      refundId: `rfnd_${randomUUID()}`,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
    },
  });
  await prisma.$transaction((tx) =>
    mintConsumerCreditNote(tx, {
      paymentId,
      amountPaise: 118_000,
      reason: "the learner left",
      refundId,
    }),
  );
  expect(
    await prisma.consumerCreditNote.count({
      where: { consumerInvoice: { paymentId } },
    }),
  ).toBe(notes);
});

it.each([
  ["a test", BEFORE, true],
  ["a real sale, ordered before the moment too", AFTER, false],
])("the buyer's page marks %s", async (_, paidAt, testPayment) => {
  const { paymentId, learner } = await sale(paidAt);
  await prisma.payment.update({
    where: { id: paymentId },
    data: { createdAt: BEFORE },
  });
  const detail = await readLearnerPaymentDetail({
    paymentId,
    learnerId: learner.learnerProfileId,
    userId: learner.userId,
    viewerZone: "Asia/Kolkata",
  });
  expect(detail).toMatchObject({ testPayment });
});
