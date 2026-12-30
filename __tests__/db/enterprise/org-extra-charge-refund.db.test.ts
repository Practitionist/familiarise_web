/**
 * A booking with a session past the limit that the organisation pays on an invoice line of its own, ₹10,000.00 and
 * ₹1,800.00 GST, refunded, on real Postgres: an issued invoice is credited the refunded part with its GST in the
 * refund's own step, one note for each refund, and what is not billed yet is billed only for the rest.
 */
import { describe, expect, it } from "vitest";

import "./harness-overage-door";
import { outstandingPaiseByInvoice } from "../../../lib/payments/billing/invoice-balance";
import { recordBankTransferReceipt } from "../../../lib/payments/billing/org-invoice-settlement";
import { voidOrgInvoice } from "../../../lib/payments/billing/org-invoice-void";
import { coverWithGoodwill } from "../../../lib/payments/operations/goodwill-cost";
import { mintInvoiceRefundCreditNote } from "../../../lib/payments/operations/refund";
import { reverseBookingUtilization } from "../../../lib/api/organizations/program-helpers";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  EXTRA,
  EXTRA_CHARGE,
  EXTRA_GST,
  SEAT,
  seedOrgChargedSeat,
  type OrgChargedSeat,
} from "../booking/harness-overage";
import {
  addressedOrg,
  amountsOn,
  bill,
  findingsOf,
  notesOn,
  refund,
  startedRefund,
} from "./harness-member-charge";

runAsRegisteredPlatform();

const HALF = { totalPaise: 590_000, gstPaise: 90_000, isCommercial: false };

/** The seat, its organisation able to be billed; an invoice-funded one is billed before the extra session. */
async function seedSeat(
  rail: Parameters<typeof seedOrgChargedSeat>[0] = "LICENSE",
  { sessions = 4, issues = true } = {},
) {
  return seedOrgChargedSeat(rail, {
    sessions,
    beforeCharge: async (seat) => {
      await addressedOrg(seat, issues);
      if (rail === "INVOICE_ACCRUAL") await bill(seat);
    },
  });
}

/** The seat with its ₹11,800.00 on an invoice of its own, drawn on a ₹20,000.00 purchase order. */
async function billedSeat(...args: Parameters<typeof seedSeat>) {
  const seat = await seedSeat(...args);
  const order = await prisma.purchaseOrder.create({
    data: {
      organizationId: seat.orgId,
      poNumber: "PO-1",
      poDate: new Date("2026-04-01T00:00:00Z"),
      totalAmountPaise: 2_000_000,
      remainingAmountPaise: 2_000_000,
    },
  });
  const { invoiceId, totalPaise } = await bill(seat);
  expect(totalPaise).toBe(EXTRA_CHARGE);
  return { ...seat, invoiceId: invoiceId!, orderId: order.id };
}
type BilledSeat = Awaited<ReturnType<typeof billedSeat>>;

/** What the books say of the extra charge: what the organisation owes, and the fee and GST it brings. */
async function booksOfCharge({ chargeId }: Pick<OrgChargedSeat, "chargeId">) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId: chargeId } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const net = (kind: string) =>
    entries
      .filter((e) => e.account.kind === kind)
      .reduce(
        (sum, e) =>
          sum + Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1),
        0,
      );
  return {
    owed: net("ORG_RECEIVABLE"),
    fee: 0 - net("PLATFORM_FEE"),
    gst: 0 - net("GST_PAYABLE"),
  };
}

/** What the invoice still asks for, and what is left to draw on its purchase order. */
async function standing(seat: BilledSeat) {
  const invoice = { id: seat.invoiceId, totalPaise: EXTRA_CHARGE };
  const owed = await outstandingPaiseByInvoice(prisma, [invoice]);
  const order = await prisma.purchaseOrder.findUniqueOrThrow({
    where: { id: seat.orderId },
    select: { remainingAmountPaise: true },
  });
  return {
    asks: owed.get(seat.invoiceId),
    order: Number(order.remainingAmountPaise),
  };
}

const payInvoice = (seat: BilledSeat) =>
  prisma.$transaction((tx) =>
    recordBankTransferReceipt(tx, {
      organizationId: seat.orgId,
      invoiceId: seat.invoiceId,
      utr: `UTR${seat.chargeId.slice(-12)}`,
      amountPaise: EXTRA_CHARGE,
      receivedOn: new Date("2026-12-14T00:00:00Z"),
      recordedById: seat.userId,
      actorOrgMembershipId: null as never,
    }),
  );

const statusOf = async ({ eventId }: Pick<OrgChargedSeat, "eventId">) =>
  (
    await prisma.overageEvent.findUniqueOrThrow({
      where: { id: eventId },
      select: { chargeStatus: true },
    })
  ).chargeStatus;

const warnings = ({ parentId }: Pick<OrgChargedSeat, "parentId">) =>
  prisma.systemEvent.count({
    where: { message: { contains: parentId, startsWith: "OVERAGE_ACCRUAL" } },
  });

describe("goodwill on the booking is a gift to its payer, so the organisation still pays its ₹11,800.00", () => {
  const FULL = { owed: EXTRA_CHARGE, fee: EXTRA, gst: EXTRA_GST };
  const GIFT = SEAT / 6;

  it.each([
    ["a sixth of the price", GIFT],
    ["the whole price", SEAT],
  ])("on an issued invoice, after goodwill of %s", async (_, gift) => {
    const seat = await billedSeat("INVOICE_ACCRUAL");
    await refund(seat, gift, "GOODWILL");
    expect(await notesOn(seat.invoiceId)).toEqual([]);
    expect(await booksOfCharge(seat)).toEqual(FULL);
    expect((await standing(seat)).asks).toBe(EXTRA_CHARGE);
    await payInvoice(seat);
    expect((await standing(seat)).asks).toBe(0);
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("not billed yet: the next invoice bills all of it, even after goodwill of the whole price", async () => {
    const seat = await seedSeat("INVOICE_ACCRUAL");
    await refund(seat, SEAT, "GOODWILL");
    expect((await bill(seat)).totalPaise).toBe(EXTRA_CHARGE);
    expect(await booksOfCharge(seat)).toEqual(FULL);
  });

  it("a refund of half the price after it credits half, as it does without the goodwill", async () => {
    const seat = await billedSeat("INVOICE_ACCRUAL");
    await refund(seat, GIFT, "GOODWILL");
    await refund(seat, SEAT / 2);
    expect(await notesOn(seat.invoiceId)).toEqual([
      expect.objectContaining(HALF),
    ]);
  });

  it("a refund of the rest that leaves the goodwill as a gift: the charge keeps that part", async () => {
    const seat = await billedSeat("INVOICE_ACCRUAL");
    await refund(seat, GIFT, "GOODWILL");
    await refund(seat, SEAT - GIFT);
    expect((await standing(seat)).asks).toBe(Math.floor(EXTRA_CHARGE / 6));
    expect(await warnings(seat)).toBe(0);
    expect(await findingsOf(seat)).toEqual([]);
  });

  it.each(["before", "after"] as const)(
    "goodwill that covers money a close owed gives its part back too, %s the close's own refund",
    async (order) => {
      const seat = await billedSeat("INVOICE_ACCRUAL");
      await refund(seat, GIFT, "GOODWILL");
      const cover = () =>
        prisma.$transaction((tx) =>
          coverWithGoodwill(tx, {
            paymentId: seat.parentId,
            owedPaise: SEAT,
            sendsPaise: SEAT - GIFT,
            goodwillPaise: GIFT,
            key: "database-tier",
            reason: "the learner left",
          }),
        );
      if (order === "before") await cover();
      await refund(seat, SEAT - GIFT);
      if (order === "after") await cover();
      const credited = await amountsOn(seat.invoiceId);
      expect(credited).toHaveLength(2);
      expect(credited.reduce((a, b) => a + b, 0)).toBe(EXTRA_CHARGE);
      expect(await booksOfCharge(seat)).toEqual({ owed: 0, fee: 0, gst: 0 });
      expect(await statusOf(seat)).toBe("REVERSED");
      expect(await warnings(seat)).toBe(0);
    },
  );

  it("one gift that covers money owed in two parts: the first is credited once, and a person is told of the second", async () => {
    const seat = await billedSeat("INVOICE_ACCRUAL");
    await refund(seat, GIFT, "GOODWILL");
    const cover = (key: string) =>
      prisma.$transaction((tx) =>
        coverWithGoodwill(tx, {
          paymentId: seat.parentId,
          owedPaise: GIFT / 2,
          sendsPaise: 0,
          goodwillPaise: GIFT,
          key,
          reason: "a session was missed",
        }),
      );
    await cover("first");
    await cover("first");
    const credited = await amountsOn(seat.invoiceId);
    expect(credited).toEqual([Math.ceil(EXTRA_CHARGE / 12)]);
    expect(await warnings(seat)).toBe(0);
    await cover("second");
    expect(await amountsOn(seat.invoiceId)).toEqual(credited);
    expect(await warnings(seat)).toBe(1);
    expect(await findingsOf(seat)).toEqual([]);
  });
});

describe("the extra ₹11,800.00 is on an issued invoice when the booking is refunded", () => {
  it.each(["LICENSE", "INVOICE_ACCRUAL"] as const)(
    "in full: one note of ₹11,800.00 with its ₹1,800.00 GST (%s)",
    async (rail) => {
      const seat = await billedSeat(rail);
      expect(await booksOfCharge(seat)).toEqual({
        owed: EXTRA_CHARGE,
        fee: EXTRA,
        gst: EXTRA_GST,
      });
      await refund(seat);

      expect(await notesOn(seat.invoiceId)).toEqual([
        {
          totalPaise: EXTRA_CHARGE,
          gstPaise: EXTRA_GST,
          isCommercial: false,
          reason: "Session past the limit, refunded with its booking",
        },
      ]);
      expect(await booksOfCharge(seat)).toEqual({ owed: 0, fee: 0, gst: 0 });
      expect(await standing(seat)).toEqual({ asks: 0, order: 2_000_000 });
      expect(await statusOf(seat)).toBe("REVERSED");
      expect(await warnings(seat)).toBe(0);
      expect(await findingsOf(seat)).toEqual([]);
    },
  );

  it.each([4, 1])(
    "in two halves, for a booking of %i session(s): ₹5,900.00 with ₹900.00 GST each time",
    async (sessions) => {
      const seat = await billedSeat("LICENSE", { sessions });
      await refund(seat, SEAT / 2);
      expect(await notesOn(seat.invoiceId)).toEqual([
        expect.objectContaining(HALF),
      ]);
      expect(await booksOfCharge(seat)).toEqual({
        owed: EXTRA_CHARGE / 2,
        fee: EXTRA / 2,
        gst: EXTRA_GST / 2,
      });
      expect(await standing(seat)).toEqual({
        asks: EXTRA_CHARGE / 2,
        order: 2_000_000 - EXTRA_CHARGE / 2,
      });
      await refund(seat);
      expect(await notesOn(seat.invoiceId)).toEqual([
        expect.objectContaining(HALF),
        expect.objectContaining(HALF),
      ]);
      expect(await booksOfCharge(seat)).toEqual({ owed: 0, fee: 0, gst: 0 });
      expect(await standing(seat)).toEqual({ asks: 0, order: 2_000_000 });
      expect(await warnings(seat)).toBe(0);
      expect(await findingsOf(seat)).toEqual([]);
    },
  );

  it("in uneven parts: the notes add up to the charge and its GST, to the paisa", async () => {
    const seat = await billedSeat();
    await refund(seat, 99_999);
    await refund(seat, 100_001);
    await refund(seat);
    const notes = await notesOn(seat.invoiceId);
    expect(notes).toHaveLength(3);
    const sum = (key: "totalPaise" | "gstPaise") =>
      notes.reduce((total, note) => total + note[key], 0);
    expect([sum("totalPaise"), sum("gstPaise")]).toEqual([
      EXTRA_CHARGE,
      EXTRA_GST,
    ]);
    expect(await booksOfCharge(seat)).toEqual({ owed: 0, fee: 0, gst: 0 });
  });

  it("told twice of the refund: one note", async () => {
    const seat = await billedSeat("LICENSE");
    const settle = await startedRefund(seat, SEAT / 2);
    await settle();
    await settle();
    expect(await notesOn(seat.invoiceId)).toEqual([
      expect.objectContaining(HALF),
    ]);
  });

  it("after the organisation paid the invoice: the note is the same, and leaves it in credit", async () => {
    const seat = await billedSeat();
    await payInvoice(seat);
    expect(await statusOf(seat)).toBe("CHARGED");
    await refund(seat, SEAT / 2);
    expect(await amountsOn(seat.invoiceId)).toEqual([EXTRA_CHARGE / 2]);
    expect(await statusOf(seat)).toBe("CHARGED");
    await refund(seat);
    expect(await amountsOn(seat.invoiceId)).toEqual([
      EXTRA_CHARGE / 2,
      EXTRA_CHARGE / 2,
    ]);
    // The receipt is journalled on the invoice, so nothing left here is ₹11,800.00 in the organisation's favour.
    expect(await booksOfCharge(seat)).toEqual({ owed: 0, fee: 0, gst: 0 });
    expect(await statusOf(seat)).toBe("REVERSED");
    const invoice = await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: seat.invoiceId },
      select: { status: true },
    });
    expect(invoice.status).toBe("PAID");
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("past the GST cut-off: a commercial note without the GST, which stays owed", async () => {
    const seat = await billedSeat();
    await prisma.organizationInvoice.update({
      where: { id: seat.invoiceId },
      data: { billingCycleStart: new Date("2024-05-01T00:00:00Z") },
    });
    const commercial = {
      totalPaise: EXTRA / 2,
      gstPaise: 0,
      isCommercial: true,
      reason: expect.stringMatching(/^Commercial credit note/),
    };
    await refund(seat, SEAT / 2);
    expect(await notesOn(seat.invoiceId)).toEqual([commercial]);
    await refund(seat);
    expect(await notesOn(seat.invoiceId)).toEqual([commercial, commercial]);
    expect(await booksOfCharge(seat)).toEqual({
      owed: EXTRA_GST,
      fee: 0,
      gst: EXTRA_GST,
    });
    expect((await standing(seat)).asks).toBe(EXTRA_GST);
    expect(await warnings(seat)).toBe(0);
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("beside its own booking on one invoice: each line is credited its own part", async () => {
    const seat = await seedSeat("INVOICE_ACCRUAL");
    const { id: firstInvoice } =
      await prisma.organizationInvoice.findFirstOrThrow({
        where: { organizationId: seat.orgId },
        select: { id: true },
      });
    await prisma.$transaction((tx) =>
      voidOrgInvoice(tx, {
        organizationId: seat.orgId,
        invoiceId: firstInvoice,
        mode: "REBILL",
        reason: "wrong address",
        actorOrgMembershipId: null as never,
      }),
    );
    const { invoiceId, totalPaise } = await bill(seat);
    expect(totalPaise).toBe(SEAT + EXTRA_CHARGE);
    await refund(seat, SEAT / 2);
    await refund(seat);
    expect((await amountsOn(invoiceId!)).sort((a, b) => a - b)).toEqual([
      SEAT / 2,
      SEAT / 2,
      EXTRA_CHARGE / 2,
      EXTRA_CHARGE / 2,
    ]);
  });

  /** The organisation got `amountPaise` of the whole invoice back, for another reason. */
  const creditInvoice = (seat: BilledSeat, amountPaise: number) =>
    prisma.$transaction((tx) =>
      mintInvoiceRefundCreditNote(tx, {
        invoiceId: seat.invoiceId,
        gatewayRefundId: `rfnd_${seat.chargeId}`,
        amountPaise,
        reason: "invoice returned",
      }),
    );

  it("on an invoice partly credited for another reason: no note passes what it leaves, and a person is told", async () => {
    const seat = await billedSeat();
    await creditInvoice(seat, 800_000);
    await refund(seat);
    expect(await amountsOn(seat.invoiceId)).toEqual([800_000, 380_000]);
    expect((await booksOfCharge(seat)).owed).toBe(EXTRA_CHARGE - 380_000);
    expect(await warnings(seat)).toBe(1);
  });

  it("on an invoice already credited in full: no second note, and nobody is asked for one", async () => {
    const seat = await billedSeat();
    await payInvoice(seat);
    await creditInvoice(seat, EXTRA_CHARGE);
    await refund(seat);
    expect(await amountsOn(seat.invoiceId)).toEqual([EXTRA_CHARGE]);
    expect(await statusOf(seat)).toBe("REVERSED");
    expect(await warnings(seat)).toBe(0);
  });
});

describe("the extra ₹11,800.00 is not on an issued invoice when the booking is refunded", () => {
  it.each([
    ["in full", SEAT, 4, null],
    ["by half", SEAT / 2, 4, EXTRA_CHARGE / 2],
    ["by half, for a booking of one session", SEAT / 2, 1, EXTRA_CHARGE / 2],
  ])("%s: the next invoice asks for the rest", async (_l, back, n, billed) => {
    const seat = await seedSeat("LICENSE", { sessions: n });
    await refund(seat, back);
    expect((await booksOfCharge(seat)).owed).toBe(billed ?? 0);
    const invoice = await bill(seat);
    expect(invoice.invoiceId === null ? null : invoice.totalPaise).toBe(billed);
    expect(await findingsOf(seat)).toEqual([]);
    if (billed === null) return;
    await refund(seat);
    expect(await notesOn(invoice.invoiceId!)).toEqual([
      expect.objectContaining(HALF),
    ]);
    expect(await booksOfCharge(seat)).toEqual({ owed: 0, fee: 0, gst: 0 });
  });

  it("while the invoice is being raised: the invoice less its notes is what the organisation owes", async () => {
    for (let round = 0; round < 3; round++) {
      const seat = await seedSeat();
      const [invoice] = await Promise.all([bill(seat), refund(seat, SEAT / 2)]);
      const notes = await amountsOn(invoice.invoiceId!);
      expect(
        invoice.totalPaise - notes.reduce((sum, paise) => sum + paise, 0),
      ).toBe(EXTRA_CHARGE / 2);
      expect((await booksOfCharge(seat)).owed).toBe(EXTRA_CHARGE / 2);
    }
  });

  it("on a draft: no note, and the draft no longer equals its bookings", async () => {
    const seat = await billedSeat("LICENSE", { issues: false });
    await refund(seat, SEAT / 2);
    expect(await notesOn(seat.invoiceId)).toEqual([]);
    expect(await booksOfCharge(seat)).toEqual({
      owed: EXTRA_CHARGE / 2,
      fee: EXTRA / 2,
      gst: EXTRA_GST / 2,
    });
    expect(await warnings(seat)).toBe(0);
  });
});

it("a booking reversed with no refund: an unbilled charge is dropped, and a person is told of a billed one", async () => {
  const unbilled = await seedSeat();
  await prisma.$transaction((tx) =>
    reverseBookingUtilization(tx, { paymentId: unbilled.parentId }),
  );
  expect(await booksOfCharge(unbilled)).toEqual({ owed: 0, fee: 0, gst: 0 });
  expect((await bill(unbilled)).invoiceId).toBeNull();
  const seat = await billedSeat();
  await prisma.$transaction((tx) =>
    reverseBookingUtilization(tx, { paymentId: seat.parentId }),
  );
  expect(await notesOn(seat.invoiceId)).toEqual([]);
  expect(await warnings(seat)).toBe(1);
});
