/**
 * @jest-environment node
 */

/**
 * What a payment already got back for sessions it will not be delivered counts
 * a refund by the obligation it paid: its own key, or for a hand refund what its
 * record says it settled or paid; never its outer key alone. An ₹8,000 seat.
 */
import { occurrenceRefundsPaise } from "@/lib/booking/class-series";
import type { Tx } from "@/lib/prisma";

const PAY = "pay-1";

type Row = {
  paymentId: string;
  dedupeKey: string | null;
  amountPaise: number;
  metadata: unknown;
};

const read = (rows: Row[]) =>
  occurrenceRefundsPaise(
    { refund: { findMany: async () => rows } } as unknown as Pick<Tx, "refund">,
    PAY,
  );

const hand = (amountPaise: number, metadata: unknown): Row => ({
  paymentId: PAY,
  dedupeKey: `admin-refund:ops:${PAY}:k-${amountPaise}`,
  amountPaise,
  metadata,
});

describe("occurrenceRefundsPaise", () => {
  it("counts a refund under a session, seat or admin whole-event key, and not an incident's, whose session left the plan", async () => {
    expect(
      await read([
        {
          paymentId: PAY,
          dedupeKey: `occ:o-3:pay:${PAY}`,
          amountPaise: 100_000,
          metadata: null,
        },
        {
          paymentId: PAY,
          dedupeKey: `admin-event-refund:cls-1:pay:${PAY}`,
          amountPaise: 200_000,
          metadata: null,
        },
        {
          paymentId: PAY,
          dedupeKey: "incident:inc-1:o-2:u-1",
          amountPaise: 100_000,
          metadata: null,
        },
      ]),
    ).toBe(300_000);
  });

  it("counts ₹6,000 an operator sent by hand to settle the admin door's owed refund", async () => {
    expect(
      await read([
        hand(600_000, {
          settledOwed: {
            key: `admin-event-refund:cls-1:pay:${PAY}`,
            reason: "ops",
            owedPaise: null,
            settledPaise: 600_000,
            stillOwedPaise: 0,
            note: "settled by hand",
          },
        }),
      ]),
    ).toBe(600_000);
  });

  it("counts only the ₹4,000 a ₹5,000 hand refund settled for a session, not the rest", async () => {
    expect(
      await read([
        hand(500_000, {
          settledOwed: {
            key: `occ:o-3:pay:${PAY}`,
            reason: "ops",
            owedPaise: null,
            settledPaise: 400_000,
            stillOwedPaise: 0,
            note: "settled by hand",
          },
        }),
      ]),
    ).toBe(400_000);
  });

  it("does not count a hand refund that settled another obligation, or one with no record", async () => {
    expect(
      await read([
        hand(100_000, {
          settledOwed: {
            key: `cancel:appt-1:${PAY}`,
            reason: "ops",
            owedPaise: null,
            settledPaise: 100_000,
            stillOwedPaise: 0,
            note: "settled by hand",
          },
        }),
        hand(200_000, null),
      ]),
    ).toBe(0);
  });
});
