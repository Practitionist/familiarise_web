/**
 * @vitest-environment node
 */

/**
 * A hand refund records the session it settled in its metadata, not its key. The
 * Ops class panel's figure and the held-seat queue count it as the session refund
 * doors do. An ₹8,000 seat, ₹1,000 a session.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const occurrences: { id: string; appointmentId: string; ordinal: number }[] =
  vi.hoisted(() => []);
const payments: unknown[] = vi.hoisted(() => []);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentOccurrence: { findMany: async () => occurrences },
    payment: { findMany: async () => payments },
    appointmentParticipant: {
      findMany: async () => [
        { paymentId: "pay-1", sessionsSold: [1, 2, 3, 4, 5, 6, 7, 8] },
      ],
    },
  },
}));

import { sessionRefundedPaise } from "../../lib/backoffice/class-series-read";
import { dropRefundedSessions } from "../../lib/backoffice/needs-human";

const PAY = "pay-1";
const occKey = (occurrenceId: string) => `occ:${occurrenceId}:pay:${PAY}`;

const handSettling = (
  key: string,
  settledPaise: number,
  amountPaise = 100_000,
) => ({
  dedupeKey: `admin-refund:ops:${PAY}:k-1`,
  amountPaise,
  metadata: {
    settledOwed: {
      key,
      reason: "session 3 not held",
      owedPaise: settledPaise,
      settledPaise,
      stillOwedPaise: 0,
      note: "settled by hand",
    },
  },
});

describe("sessionRefundedPaise (Ops class panel)", () => {
  it("counts a refund under a session or incident key in full", () => {
    expect(
      sessionRefundedPaise({
        id: PAY,
        refunds: [
          { dedupeKey: occKey("o-3"), amountPaise: 100_000, metadata: null },
          {
            dedupeKey: "incident:inc-1:o-2:u-1",
            amountPaise: 100_000,
            metadata: null,
          },
        ],
      }),
    ).toBe(200_000);
  });

  it("counts the part of a hand refund recorded for a session, not ₹0", () => {
    expect(
      sessionRefundedPaise({
        id: PAY,
        refunds: [handSettling(occKey("o-3"), 100_000)],
      }),
    ).toBe(100_000);
  });

  it("counts a hand refund's paid top-up held for a session door", () => {
    expect(
      sessionRefundedPaise({
        id: PAY,
        refunds: [
          {
            dedupeKey: `admin-refund:ops:${PAY}:k-2`,
            amountPaise: 150_000,
            metadata: {
              paysTopUps: [
                {
                  ref: `owed-already-held:${PAY}:${occKey("o-4")}`,
                  paise: 100_000,
                },
              ],
            },
          },
        ],
      }),
    ).toBe(100_000);
  });

  it("leaves out a plain hand refund, a seat release and another payment's session", () => {
    expect(
      sessionRefundedPaise({
        id: PAY,
        refunds: [
          {
            dedupeKey: `admin-refund:ops:${PAY}:k-3`,
            amountPaise: 50_000,
            metadata: null,
          },
          {
            dedupeKey: `seat-leave:ap-1:pay:${PAY}`,
            amountPaise: 600_000,
            metadata: null,
          },
          {
            dedupeKey: "occ:o-3:pay:pay-2",
            amountPaise: 100_000,
            metadata: null,
          },
        ],
      }),
    ).toBe(0);
  });
});

describe("dropRefundedSessions (held paid seat)", () => {
  const item = {
    id: "evt-1",
    paymentId: PAY,
    occurrenceId: "o-3",
    unitPaise: 100_000,
  };

  beforeEach(() => {
    occurrences.length = 0;
    payments.length = 0;
    occurrences.push({ id: "o-3", appointmentId: "ap-1", ordinal: 3 });
  });

  it("keeps a held seat a person returned ₹250 of its ₹1,000 session to, for the ₹750 left", async () => {
    payments.push({
      id: PAY,
      amountPaise: 800_000,
      refundOwedKey: null,
      refunds: [
        {
          dedupeKey: "ops:k-1",
          amountPaise: 25_000,
          metadata: { paysSession: { key: occKey("o-3"), paise: 25_000 } },
        },
      ],
    });
    expect(await dropRefundedSessions([item])).toEqual([
      { ...item, unitPaise: 75_000 },
    ]);
  });

  it("keeps a held seat whose session has no refund", async () => {
    payments.push({ id: PAY, refundOwedKey: null, refunds: [] });
    expect(await dropRefundedSessions([item])).toEqual([item]);
  });

  it("drops a held seat once a refund under its own key is live", async () => {
    payments.push({
      id: PAY,
      refundOwedKey: null,
      refunds: [
        { dedupeKey: occKey("o-3"), amountPaise: 100_000, metadata: null },
      ],
    });
    expect(await dropRefundedSessions([item])).toEqual([]);
  });

  it("drops a held seat a hand refund settled, as the session door then refuses it", async () => {
    payments.push({
      id: PAY,
      refundOwedKey: null,
      refunds: [handSettling(occKey("o-3"), 100_000)],
    });
    expect(await dropRefundedSessions([item])).toEqual([]);
  });

  it("drops a held seat whose make-up carrying the same session number was refunded", async () => {
    occurrences.push({ id: "o-3b", appointmentId: "ap-1", ordinal: 3 });
    payments.push({
      id: PAY,
      refundOwedKey: null,
      refunds: [
        { dedupeKey: occKey("o-3b"), amountPaise: 100_000, metadata: null },
      ],
    });
    expect(await dropRefundedSessions([item])).toEqual([]);
  });

  it("keeps a held seat when a hand refund settled another session", async () => {
    payments.push({
      id: PAY,
      refundOwedKey: null,
      refunds: [handSettling(occKey("o-5"), 100_000)],
    });
    expect(await dropRefundedSessions([item])).toEqual([item]);
  });
});
