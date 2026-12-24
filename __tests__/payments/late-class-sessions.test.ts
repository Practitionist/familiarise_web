// @vitest-environment node
/**
 * A class payment taken after its hold lapsed keeps the seat, and gives back
 * only the sold sessions that had started when the gateway took the money.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
const stampOwedOrHeld = vi.hoisted(() => vi.fn());
vi.mock("@/lib/payments/operations/refund-owed", () => ({ stampOwedOrHeld }));

import type { OccurrenceCompletionStatus } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import {
  oweStartedSessions,
  startedBeforePayment,
} from "@/lib/payments/webhooks/late-class-sessions";
import { CaptureTimeUnknownError } from "@/lib/payments/webhooks/capture-time";
import {
  refundNoticeKind,
  refundNote,
} from "@/lib/payments/operations/refund-cause";

const NOW = new Date("2026-12-23T10:30:00.000Z");
const at = (minutesFromNow: number) =>
  new Date(NOW.getTime() + minutesFromNow * 60_000);
const row = (
  ordinal: number,
  minutesFromNow: number,
  completionStatus: OccurrenceCompletionStatus = "SCHEDULED",
) => ({
  id: `occ-${ordinal}`,
  ordinal,
  startsAt: at(minutesFromNow),
  completionStatus,
  hostCancelledAt: null as Date | null,
  voidedAt: null as Date | null,
});
const CLASS = [row(1, -120), row(2, -10), row(3, 60 * 24), row(4, 60 * 48)];
const paid = (minutesFromNow: number) => ({
  now: NOW,
  paidAt: () => at(minutesFromNow),
});
const numbers = (rows: { ordinal: number }[]) => rows.map((r) => r.ordinal);

describe("the sold sessions that had started when the money was taken", () => {
  it.each([
    ["one minute after its start", -9, [2]],
    ["at the very instant it starts", -10, [2]],
    ["one minute before it", -11, []],
  ])("reads session 2 paid %s", (_label, minutes, expected) => {
    expect(
      numbers(startedBeforePayment(CLASS, [2, 3, 4], paid(minutes))),
    ).toEqual(expected);
  });

  it("answers every one that started, earliest first, and none the seat was not sold", () => {
    expect(
      numbers(
        startedBeforePayment(
          [CLASS[1], CLASS[0], CLASS[2]],
          [1, 2, 3],
          paid(0),
        ),
      ),
    ).toEqual([1, 2]);
    expect(numbers(startedBeforePayment(CLASS, [2, 3, 4], paid(0)))).toEqual([
      2,
    ]);
  });

  it("leaves a session cancelled or voided before the payment to its own make-up or refund", () => {
    const rows = [
      { ...row(2, -10, "CANCELLED"), hostCancelledAt: at(-30) },
      { ...row(3, -8, "VOIDED"), voidedAt: at(-6) },
      row(4, -5, "RESCHEDULED"),
    ];
    expect(startedBeforePayment(rows, [2, 3, 4], paid(-4))).toEqual([]);
  });

  it("counts a session voided only after the payment, which had started all the same", () => {
    const rows = [
      { ...row(2, -10, "VOIDED"), voidedAt: at(-3) },
      row(3, 60 * 24),
    ];
    expect(numbers(startedBeforePayment(rows, [2, 3], paid(-4)))).toEqual([2]);
  });

  it("decides nothing while no proof of the capture time exists", () => {
    const unproven = {
      now: NOW,
      paidAt: () => {
        throw new CaptureTimeUnknownError("order-1");
      },
    };
    expect(() => startedBeforePayment(CLASS, [2, 3, 4], unproven)).toThrow(
      CaptureTimeUnknownError,
    );
    // A session still ahead needs no proof.
    expect(startedBeforePayment(CLASS, [3, 4], unproven)).toEqual([]);
  });
});

describe("what the capture owes for them", () => {
  const tx = {} as Tx;
  const payment = {
    id: "pay-1",
    amountPaise: 100_000,
    paymentIntent: "order_1",
  };
  const owe = (
    over: Partial<typeof payment> = {},
    started = [CLASS[1]],
    sold = [2, 3, 4],
  ) => oweStartedSessions(tx, { ...payment, ...over }, { started, sold });

  beforeEach(() => {
    stampOwedOrHeld.mockReset().mockResolvedValue(null);
  });

  it("owes one session's share, rounded down, under the session's own key", async () => {
    const marker = await owe();

    expect(marker).toMatchObject({
      paymentId: "pay-1",
      amountPaise: 33_333,
      key: "occ:occ-2:pay:pay-1",
    });
    expect(stampOwedOrHeld).toHaveBeenCalledExactlyOnceWith(tx, marker);
  });

  it("owes each of several under its own key and drives the first, which holds the payment", async () => {
    stampOwedOrHeld
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ heldKey: "occ:occ-1:pay:pay-1" });

    const marker = await owe({}, [CLASS[0], CLASS[1]], [1, 2, 3, 4]);

    expect(marker?.key).toBe("occ:occ-1:pay:pay-1");
    expect(
      stampOwedOrHeld.mock.calls.map(([, m]) => [m.key, m.amountPaise]),
    ).toEqual([
      ["occ:occ-1:pay:pay-1", 25_000],
      ["occ:occ-2:pay:pay-1", 25_000],
    ]);
  });

  it.each([
    ["a seat bought with a session credit", { paymentIntent: "free_abc" }],
    ["a seat that cost nothing", { amountPaise: 0 }],
  ])("owes nothing on %s", async (_label, over) => {
    expect(await owe(over)).toBeNull();
    expect(stampOwedOrHeld).not.toHaveBeenCalled();
  });

  it("tells the learner which session it is for, in the refund notice they already get", async () => {
    const marker = await owe();
    expect(refundNote(marker?.reason, 33_333)).toBe(
      "Session 2 had already started when your payment went through, so we returned its share. You keep your seat for the rest of the class.",
    );
    // The bell follows the learner's own switches; the receipt email always goes.
    expect(refundNoticeKind(marker?.reason)).toBeNull();
  });
});
