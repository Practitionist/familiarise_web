/**
 * @vitest-environment node
 */
/**
 * The parked seat row's sentences for a refund that went through after the
 * seat was released: an ₹8,000 seat whose ban sized ₹6,000 without a ₹1,000
 * hand refund, which failed at 09:00 and went through at 10:10.
 */
import { describe, expect, it } from "vitest";
import {
  refundsSoFarLine,
  seatShareRowMessage,
  type RowRefund,
  type SeatShareRow,
} from "../../lib/payments/operations/seat-share-row";

const PAYMENT = "pay_1";
const FAILED_AT = new Date("2026-12-06T03:30:00Z");
const AFTER = new Date("2026-12-06T04:00:00Z");

const lateRow = (heldPaise: number): SeatShareRow => ({
  paymentId: PAYMENT,
  appointmentId: "appt_1",
  cause: "moderation",
  bankFigurePaise: 0,
  balancePaise: 100_000,
  returnedPaise: 0,
  deliveredOccurrenceIds: [],
  refundIds: ["late"],
  late: {
    refundId: "late",
    refundPaise: 100_000,
    live: "processed",
    at: "2026-12-06T04:40:00Z",
    failedSince: FAILED_AT.toISOString(),
    heldPaise,
  },
});

const refund = (
  id: string,
  dedupeKey: string,
  paise: number,
  status: "SUCCEEDED" | "PENDING",
): RowRefund => ({
  id,
  dedupeKey,
  amountPaise: paise,
  status,
  metadata: null,
  createdAt: AFTER,
});

const handRefund = refund("late", "ops:hand", 100_000, "SUCCEEDED");
const releaseKey = `moderation:appt_1:${PAYMENT}`;

const render = (heldPaise: number, refunds: RowRefund[]) =>
  seatShareRowMessage(lateRow(heldPaise), {
    refunds,
    bankFigurePaise: 0,
    balancePaise: 100_000,
  });

describe("a late refund's row", () => {
  it("names the release's settled refund as already refunded", () => {
    const text = render(0, [
      handRefund,
      refund("r1", releaseKey, 600_000, "SUCCEEDED"),
    ]);
    expect(text).toContain(
      "records no purpose. ₹6000.00 was already refunded for the seat's undelivered sessions. Refunded so far: ₹1000.00 under ops:hand; ₹6000.00 under moderation:",
    );
    expect(text).not.toContain("pending at the gateway");
    expect(text).toMatch(
      /Work out what is still owed and refund it by hand\.$/,
    );
  });

  it("names a release refund still at the gateway as pending, never as refunded", () => {
    const text = render(0, [
      handRefund,
      refund("r1", releaseKey, 600_000, "PENDING"),
    ]);
    expect(text).toContain(
      "records no purpose. A ₹6000.00 refund for the seat's undelivered sessions is pending at the gateway. Check its final status before issuing another refund. Refunded so far: ₹1000.00 under ops:hand. Pending at the gateway: ₹6000.00 under moderation:",
    );
    expect(text).not.toContain("was already refunded");
  });

  it("names settled and pending release money separately", () => {
    const text = render(0, [
      handRefund,
      refund("r1", releaseKey, 400_000, "SUCCEEDED"),
      refund("r2", `${releaseKey}:restored:b`, 200_000, "PENDING"),
    ]);
    expect(text).toContain(
      "₹4000.00 was already refunded for the seat's undelivered sessions. A ₹2000.00 refund for the seat's undelivered sessions is pending at the gateway.",
    );
  });

  it("says a held share was held and not sent, and asks for only what is still owed", () => {
    const text = render(600_000, [handRefund]);
    expect(text).toContain(
      "records no purpose, so the ₹6000.00 owed for the seat's undelivered sessions was held and not sent. Refunded so far: ₹1000.00 under ops:hand.",
    );
    expect(text).toMatch(
      /Check what is still owed and refund only that amount\.$/,
    );
  });
});

describe("the refunded-so-far line", () => {
  it("lists nothing settled when every refund is still at the gateway", () => {
    expect(refundsSoFarLine([refund("r1", "ops:x", 30_000, "PENDING")])).toBe(
      "Refunded so far: nothing. Pending at the gateway: ₹300.00 under ops:x.",
    );
  });
});
