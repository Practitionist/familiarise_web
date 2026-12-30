/**
 * A ₹3,000 booking whose member never paid their ₹600, refunded after the organisation was charged for that ₹600,
 * on real Postgres: money already on an issued invoice comes back as credit notes in the refund's own step, and money
 * the wallet could not cover stops being owed. Both follow the refunded part, once, and never pass the ₹600.
 */
import { describe, expect, it } from "vitest";

import "./harness-overage-door";
import { readWalletDebt } from "../../../lib/payments/ledger/wallet-debt";
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  BASE,
  CARVED,
  SEAT,
  seedJournalledSeat,
  type CarvedSeat,
} from "../booking/harness-overage";
import {
  addressedOrg,
  amountsOn,
  bill,
  booksOf,
  fail,
  findingsOf,
  notesOn,
  pay,
  refund,
  retry,
  startedRefund,
} from "./harness-member-charge";
import {
  creditedTopUp,
  expectWalletAgrees,
  RUPEE,
  spend,
  walletOf,
} from "./harness-receipt-disputes";

runAsRegisteredPlatform();

/** ₹2,400 on the first invoice and, after the member's charge failed, ₹600 on the second. */
async function billedTwice(issues = true, sessions = 4) {
  const seat = await seedJournalledSeat("INVOICE_ACCRUAL", sessions);
  await addressedOrg(seat, issues);
  const first = await bill(seat);
  await fail(seat);
  const second = await bill(seat);
  expect([first.totalPaise, second.totalPaise]).toEqual([CARVED, BASE]);
  return {
    ...seat,
    bookingInvoice: first.invoiceId!,
    baseInvoice: second.invoiceId!,
  };
}

const warnings = (seat: CarvedSeat) =>
  prisma.systemEvent.count({
    where: { message: { contains: seat.parentId, startsWith: "OVERAGE_BASE" } },
  });

describe("the unpaid ₹600 is already on an issued invoice when the booking is refunded", () => {
  it("in full: that invoice is credited ₹600 at once, beside the booking's own note", async () => {
    const seat = await billedTwice();
    await refund(seat);

    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE]);
    expect(await amountsOn(seat.bookingInvoice)).toEqual([CARVED]);
    expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
    expect(await warnings(seat)).toBe(0);
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("in two halves: one note for each, together the ₹600", async () => {
    const seat = await billedTwice();
    await refund(seat, CARVED / 2);
    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE / 2]);
    expect(await booksOf(seat)).toEqual({
      org: SEAT / 2,
      discount: 0,
      fee: -SEAT / 2,
    });
    await refund(seat);
    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE / 2, BASE / 2]);
    expect((await booksOf(seat)).org).toBe(0);
    expect(await warnings(seat)).toBe(0);
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("told twice of the same refund: one note", async () => {
    const seat = await billedTwice();
    await refund(seat, CARVED / 2);
    const { id: refundId } = await prisma.refund.findFirstOrThrow({
      where: { paymentId: seat.parentId },
      select: { id: true },
    });
    await prisma.$transaction((tx) =>
      applyRefundCascade(tx, {
        paymentId: seat.parentId,
        refundId,
        amountPaise: CARVED / 2,
        reason: "the learner left",
      }),
    );
    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE / 2]);
  });

  it("by half, and the member then pays: the other half is credited too, never more", async () => {
    const seat = await billedTwice();
    await refund(seat, CARVED / 2);
    await pay(seat);
    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE / 2, BASE / 2]);
    expect((await booksOf(seat)).org).toBe(CARVED / 2);
    await refund(seat);
    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE / 2, BASE / 2]);
  });

  it("by half, for a booking of one session: half is credited, and the organisation bears the rest of it", async () => {
    const seat = await billedTwice(true, 1);
    await refund(seat, CARVED / 2);
    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE / 2]);
    expect((await booksOf(seat)).org).toBe(SEAT / 2);
    expect(await warnings(seat)).toBe(0);
    expect(await findingsOf(seat)).toEqual([]);
    await refund(seat);
    expect(await amountsOn(seat.baseInvoice)).toEqual([BASE / 2, BASE / 2]);
  });

  it("by half, by a refund that started before the charge failed: it was billed only the other half, and stays so", async () => {
    const seat = await seedJournalledSeat("INVOICE_ACCRUAL");
    await addressedOrg(seat, true);
    await bill(seat);
    const settle = await startedRefund(seat, CARVED / 2);
    await fail(seat);
    const { invoiceId, totalPaise } = await bill(seat);
    expect(totalPaise).toBe(BASE / 2);
    await settle();
    expect(await amountsOn(invoiceId!)).toEqual([]);
    expect((await booksOf(seat)).org).toBe(SEAT / 2);
  });

  it("while that invoice is a draft: no note, and the line is lowered", async () => {
    const seat = await billedTwice(false);
    await refund(seat, CARVED / 2);
    expect(await amountsOn(seat.baseInvoice)).toEqual([]);
    expect((await booksOf(seat)).org).toBe(SEAT / 2);
  });

  it("past the GST cut-off: the note is a commercial one", async () => {
    const seat = await billedTwice();
    await prisma.organizationInvoice.update({
      where: { id: seat.baseInvoice },
      data: { billingCycleStart: new Date("2024-05-01T00:00:00Z") },
    });
    await refund(seat);
    const notes = await notesOn(seat.baseInvoice);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      totalPaise: BASE,
      isCommercial: true,
      reason: expect.stringMatching(/^Commercial credit note/),
    });
  });

  it("a booking and its ₹600 on one invoice: each line is credited its own part", async () => {
    const seat = await seedJournalledSeat("INVOICE_ACCRUAL");
    await addressedOrg(seat, true);
    await refund(seat, CARVED / 2);
    await fail(seat);
    const { invoiceId, totalPaise } = await bill(seat);
    expect(totalPaise).toBe(SEAT / 2);
    await refund(seat);
    expect((await amountsOn(invoiceId!)).sort((a, b) => a - b)).toEqual([
      BASE / 2,
      CARVED / 2,
    ]);
    expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
  });
});

describe("the wallet could not cover the unpaid ₹600, and the booking is refunded", () => {
  /** ₹2,400 paid from the wallet, which holds `leftRupees` when the member's charge fails. */
  async function owingSeat(leftRupees = 0) {
    const seat = await seedJournalledSeat("WALLET");
    const held = await walletOf(seat);
    await spend(seat, held / RUPEE - leftRupees);
    await fail(seat);
    return seat;
  }
  const standing = async (seat: CarvedSeat) => ({
    wallet: await walletOf(seat),
    owed: (await readWalletDebt(prisma, seat.orgId)).totalPaise,
  });

  it("in full: it owes nothing and has its ₹2,400 back", async () => {
    const seat = await owingSeat();
    expect(await standing(seat)).toEqual({ wallet: 0, owed: BASE });
    await refund(seat);
    expect(await standing(seat)).toEqual({ wallet: CARVED, owed: 0 });
    expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
    await expectWalletAgrees(seat);
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("in halves: it owes half of the ₹600, then nothing", async () => {
    const seat = await owingSeat();
    await refund(seat, CARVED / 2);
    expect(await standing(seat)).toEqual({
      wallet: CARVED / 2,
      owed: BASE / 2,
    });
    expect(await booksOf(seat)).toEqual({
      org: SEAT / 2,
      discount: 0,
      fee: -SEAT / 2,
    });
    await refund(seat);
    expect(await standing(seat)).toEqual({ wallet: CARVED, owed: 0 });
    expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
  });

  it("with ₹100 of it covered: the wallet gets that back and the ₹500 is no longer owed", async () => {
    const seat = await owingSeat(100);
    expect(await standing(seat)).toEqual({ wallet: 0, owed: 50_000 });
    await refund(seat);
    expect(await standing(seat)).toEqual({ wallet: 250_000, owed: 0 });
    expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
  });

  it("after a top-up paid the ₹600: it goes back to the wallet, once", async () => {
    const seat = await owingSeat();
    await creditedTopUp(seat, 1_000);
    expect(await standing(seat)).toEqual({ wallet: 40_000, owed: 0 });
    await refund(seat, CARVED / 2);
    expect(await standing(seat)).toEqual({
      wallet: 40_000 + SEAT / 2,
      owed: 0,
    });
    await refund(seat);
    expect(await standing(seat)).toEqual({ wallet: 40_000 + SEAT, owed: 0 });
    expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
    await expectWalletAgrees(seat);
  });

  it("by half, and the member then retries, fails and pays: only what is still owed moves", async () => {
    const seat = await owingSeat();
    await refund(seat, CARVED / 2);
    await spend(seat, CARVED / 2 / RUPEE);
    await retry(seat);
    expect(await standing(seat)).toEqual({ wallet: 0, owed: 0 });
    await fail(seat);
    expect(await standing(seat)).toEqual({ wallet: 0, owed: BASE / 2 });
    await pay(seat);
    expect(await standing(seat)).toEqual({ wallet: 0, owed: 0 });
    await expectWalletAgrees(seat);
  });

  it("by half, by a refund that started before the charge failed: the other half is all it owes", async () => {
    const seat = await seedJournalledSeat("WALLET");
    await spend(seat, (await walletOf(seat)) / RUPEE);
    const settle = await startedRefund(seat, CARVED / 2);
    await fail(seat);
    expect(await standing(seat)).toEqual({ wallet: 0, owed: BASE / 2 });
    await settle();
    expect(await standing(seat)).toEqual({
      wallet: CARVED / 2,
      owed: BASE / 2,
    });
  });
});
