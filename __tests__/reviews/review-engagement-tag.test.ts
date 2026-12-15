/**
 * @jest-environment node
 */

/**
 * The funding shapes a reviewed engagement can have, and whether each counts
 * toward the expert's score: only value above zero charged for the reviewer's
 * engagement, not covered by SUCCEEDED refunds, counts. The rows are the shape
 * `reviewEngagementSelect` reads.
 */
import type { Prisma } from "@prisma/client";

import {
  reviewEngagementTag,
  type reviewEngagementSelect,
} from "@/lib/reviews-engagement";

type Row = Prisma.ExpertReviewGetPayload<{
  select: typeof reviewEngagementSelect;
}>;
type Payment = Row["appointment"] extends infer A
  ? NonNullable<A> extends { payments: (infer P)[] }
    ? P
    : never
  : never;

const APPT = "appt-1";

function payment(over: Partial<Payment> = {}): Payment {
  return {
    appointmentId: APPT,
    paymentStatus: "SUCCEEDED",
    deletedAt: null,
    amountPaise: BigInt(100_000),
    originalAmountPaise: BigInt(100_000),
    legs: [],
    refunds: [],
    ...over,
  };
}

const refund = (
  paise: number,
  status: "SUCCEEDED" | "PENDING" = "SUCCEEDED",
) => ({
  amountPaise: BigInt(paise),
  status,
});

function oneToOne(payments: Payment[]): Row {
  return {
    appointmentId: APPT,
    track: "ONE_TO_ONE",
    appointment: { payments },
    learnerProfile: { user: { payments: [] } },
  };
}

function seat(own: Payment[]): Row {
  return {
    appointmentId: APPT,
    track: "GROUP",
    appointment: { payments: [] },
    learnerProfile: { user: { payments: own } },
  };
}

describe("which funding shapes count toward the score", () => {
  it.each<[string, Row, "FREE" | "REFUNDED" | null]>([
    ["a gateway payment above zero", oneToOne([payment()]), null],
    [
      "an organisation-funded booking (wallet or invoice: the amount is charged to the organisation)",
      oneToOne([payment()]),
      null,
    ],
    [
      "a booking covered by credits the learner held",
      oneToOne([
        payment({
          amountPaise: BigInt(0),
          legs: [{ source: "REFERRAL_CREDIT", amountPaise: BigInt(100_000) }],
        }),
      ]),
      null,
    ],
    [
      "a licensed organisation seat at a list price above zero",
      oneToOne([
        payment({
          amountPaise: BigInt(0),
          legs: [{ source: "LICENSE", amountPaise: BigInt(0) }],
        }),
      ]),
      null,
    ],
    [
      "a 100 percent promo",
      oneToOne([payment({ amountPaise: BigInt(0) })]),
      "FREE",
    ],
    [
      "a zero-priced plan",
      oneToOne([
        payment({ amountPaise: BigInt(0), originalAmountPaise: BigInt(0) }),
      ]),
      "FREE",
    ],
    ["a free trial with no payment", oneToOne([]), "FREE"],
    [
      "a payment that never settled",
      oneToOne([payment({ paymentStatus: "FAILED" })]),
      "FREE",
    ],
    [
      "a partly refunded payment",
      oneToOne([payment({ refunds: [refund(40_000)] })]),
      null,
    ],
    [
      "a fully refunded payment",
      oneToOne([payment({ refunds: [refund(60_000), refund(40_000)] })]),
      "REFUNDED",
    ],
    [
      "a refund still PENDING",
      oneToOne([payment({ refunds: [refund(100_000, "PENDING")] })]),
      null,
    ],
    [
      "the reviewer's own seat refunded while the event's other seats are not",
      seat([payment({ refunds: [refund(100_000)] })]),
      "REFUNDED",
    ],
    ["the reviewer's paid seat", seat([payment()]), null],
    [
      "a seat payment for another event",
      seat([payment({ appointmentId: "appt-2" })]),
      "FREE",
    ],
    [
      "a review with no booking on record",
      { ...oneToOne([]), appointmentId: null },
      null,
    ],
  ])("%s", (_shape, row, tag) => {
    expect(reviewEngagementTag(row)).toBe(tag);
  });
});
