/**
 * @vitest-environment node
 */

/**
 * The funding shapes a reviewed engagement can have, and whether each counts
 * toward the expert's score: only value above zero charged for the reviewer's
 * engagement, not all of it returned (SUCCEEDED refunds, a chargeback lost, credits
 * given back), counts. The rows are the shape
 * `reviewEngagementSelect` reads.
 */
import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";

import {
  reviewEngagementTag,
  type reviewEngagementSelect,
} from "@/lib/reviews-engagement";
import { engagementPayment } from "../fixtures/review-engagement";

type Row = Prisma.ExpertReviewGetPayload<{
  select: typeof reviewEngagementSelect;
}>;
type Payment = Row["appointment"] extends infer A
  ? NonNullable<A> extends { payments: (infer P)[] }
    ? P
    : never
  : never;

const APPT = "appt-1";
const DECIDED = new Date("2026-12-01T00:00:00Z");

function payment(over: Partial<Payment> = {}): Payment {
  return { ...engagementPayment(APPT, BigInt(100_000)), ...over };
}

const refund = (
  paise: number,
  status: "SUCCEEDED" | "PENDING" = "SUCCEEDED",
) => ({
  amountPaise: BigInt(paise),
  status,
});

/** A dispute; a terminal one is decided unless `decidedAt` says it was decided before figures were stored. */
const dispute = (
  status: "LOST" | "WON" | "UNDER_REVIEW" | "CLOSED",
  deducted: number | null,
  decidedAt: Date | null = status === "UNDER_REVIEW" ? null : DECIDED,
) => ({
  amountPaise: BigInt(100_000),
  status,
  deductedAmountPaise: deducted === null ? null : BigInt(deducted),
  decidedAt,
});

/** Credits charged on a payment; `stillUsed` is what has not been given back. */
const credits = (charged: number, stillUsed: number[]) => ({
  legs: [{ source: "REFERRAL_CREDIT" as const, amountPaise: BigInt(charged) }],
  creditUsages: stillUsed.map((paise) => ({ amountPaise: BigInt(paise) })),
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
        payment({ amountPaise: BigInt(0), ...credits(100_000, [100_000]) }),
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
      "a payment lost to a chargeback for the whole amount",
      oneToOne([payment({ disputes: [dispute("LOST", 100_000)] })]),
      "REFUNDED",
    ],
    [
      "a partial chargeback lost plus a refund that together cover the amount",
      oneToOne([
        payment({
          disputes: [dispute("LOST", 60_000)],
          refunds: [refund(40_000)],
        }),
      ]),
      "REFUNDED",
    ],
    [
      "an open dispute",
      oneToOne([payment({ disputes: [dispute("UNDER_REVIEW", null)] })]),
      null,
    ],
    [
      "a won dispute",
      oneToOne([payment({ disputes: [dispute("WON", 0)] })]),
      null,
    ],
    [
      "a dispute decided with no deduction figure recorded",
      oneToOne([payment({ disputes: [dispute("CLOSED", null)] })]),
      null,
    ],
    [
      "a dispute lost before deduction figures were stored",
      oneToOne([payment({ disputes: [dispute("LOST", null, null)] })]),
      "REFUNDED",
    ],
    [
      "a credit-funded booking whose credits were all given back",
      oneToOne([payment({ amountPaise: BigInt(0), ...credits(100_000, []) })]),
      "REFUNDED",
    ],
    [
      "a credit-funded booking whose usage row is kept at zero once given back",
      oneToOne([
        payment({ amountPaise: BigInt(0), ...credits(100_000, [0, 0]) }),
      ]),
      "REFUNDED",
    ],
    [
      "a credit-funded booking whose credits were partly given back",
      oneToOne([
        payment({ amountPaise: BigInt(0), ...credits(100_000, [0, 40_000]) }),
      ]),
      null,
    ],
    [
      "money and credits, the money refunded but the credits still used",
      oneToOne([
        payment({
          amountPaise: BigInt(60_000),
          ...credits(40_000, [40_000]),
          refunds: [refund(60_000)],
        }),
      ]),
      null,
    ],
    [
      "money and credits, the credits given back but the money not refunded",
      oneToOne([
        payment({ amountPaise: BigInt(60_000), ...credits(40_000, []) }),
      ]),
      null,
    ],
    [
      "money and credits, both returned in full",
      oneToOne([
        payment({
          amountPaise: BigInt(60_000),
          ...credits(40_000, []),
          refunds: [refund(60_000)],
        }),
      ]),
      "REFUNDED",
    ],
    [
      "a review with no booking on record carries no tag (and does not count)",
      { ...oneToOne([]), appointmentId: null },
      null,
    ],
  ])("%s", (_shape, row, tag) => {
    expect(reviewEngagementTag(row)).toBe(tag);
  });
});
