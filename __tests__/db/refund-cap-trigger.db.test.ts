import { randomUUID } from "node:crypto";
import type { DisputeStatus } from "@prisma/client";
import { isCheckViolation } from "../../lib/db/pg-errors";
import prisma from "../../lib/prisma";
import { seedUser } from "./seed";

// The cap function pins search_path to public, so each case writes real rows and
// rolls them back after calling the installed function.
let buyerId: string;

beforeAll(async () => {
  ({ userId: buyerId } = await seedUser());
});

const rupees = (r: number): number => Math.round(r * 100);

type DisputeRow = {
  amountPaise: number;
  deductedAmountPaise: number | null;
  status: DisputeStatus;
};

type Case = {
  paidPaise: number;
  disputes: DisputeRow[];
  refundsPaise: number[];
};

const ROLLBACK = Symbol("rollback");

/** Runs the installed cap on the case's rows inside a transaction that never commits; returns its error, or null. */
async function capOn({ paidPaise, disputes, refundsPaise }: Case) {
  let outcome: unknown = null;
  await prisma
    .$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          amountPaise: BigInt(paidPaise),
          originalAmountPaise: BigInt(paidPaise),
          paymentMethod: "card",
          paymentIntent: `order_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          paymentStatus: "SUCCEEDED",
          userId: buyerId,
        },
        select: { id: true },
      });
      await tx.dispute.createMany({
        data: disputes.map((d) => ({
          paymentId: payment.id,
          amountPaise: BigInt(d.amountPaise),
          deductedAmountPaise:
            d.deductedAmountPaise === null
              ? null
              : BigInt(d.deductedAmountPaise),
          status: d.status,
          reason: "fraud",
          disputeId: `disp_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
        })),
      });
      await tx.refund.createMany({
        data: refundsPaise.map((amount) => ({
          paymentId: payment.id,
          amountPaise: BigInt(amount),
          status: "PENDING",
          refundId: `rfnd_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
        })),
      });
      outcome =
        await tx.$executeRaw`SELECT assert_payment_refunds_within_amount(${payment.id})`.then(
          () => null,
          (e: unknown) => e,
        );
      throw ROLLBACK;
    })
    .catch((e: unknown) => {
      if (e !== ROLLBACK) throw e;
    });
  return outcome;
}

const closedNoFigure: DisputeRow = {
  amountPaise: rupees(8_000),
  deductedAmountPaise: null,
  status: "CLOSED",
};
const closedThreeThousand: DisputeRow = {
  amountPaise: rupees(8_000),
  deductedAmountPaise: rupees(3_000),
  status: "CLOSED",
};
const lostPart: DisputeRow = {
  amountPaise: rupees(10_000),
  deductedAmountPaise: rupees(4_000),
  status: "LOST",
};
const mixed: DisputeRow[] = [
  { amountPaise: rupees(4_000), deductedAmountPaise: null, status: "LOST" },
  { amountPaise: rupees(6_000), deductedAmountPaise: null, status: "CLOSED" },
];

describe("payment_refunds_within_amount counts what the bank took on a dispute", () => {
  it.each<[string, Case]>([
    [
      "a closure with no recorded figure, which the deployed runtime reads as won",
      {
        paidPaise: rupees(8_000),
        disputes: [closedNoFigure],
        refundsPaise: [rupees(500)],
      },
    ],
    [
      "a closure with ₹3,000 taken leaves ₹5,000",
      {
        paidPaise: rupees(8_000),
        disputes: [closedThreeThousand],
        refundsPaise: [rupees(5_000)],
      },
    ],
    [
      "a closure recorded as nothing taken leaves the whole ₹8,000",
      {
        paidPaise: rupees(8_000),
        disputes: [{ ...closedNoFigure, deductedAmountPaise: 0 }],
        refundsPaise: [rupees(8_000)],
      },
    ],
    [
      "a part loss of ₹4,000 on ₹10,000 leaves ₹6,000",
      {
        paidPaise: rupees(10_000),
        disputes: [lostPart],
        refundsPaise: [rupees(6_000)],
      },
    ],
    [
      "a charge-refunded dispute counts its recorded deduction",
      {
        paidPaise: rupees(10_000),
        disputes: [
          {
            amountPaise: rupees(10_000),
            deductedAmountPaise: rupees(2_500),
            status: "CHARGE_REFUNDED",
          },
        ],
        refundsPaise: [rupees(7_500)],
      },
    ],
    [
      "a lost ₹4,000 and a closed ₹6,000, neither with a figure, leave ₹6,000",
      {
        paidPaise: rupees(10_000),
        disputes: mixed,
        refundsPaise: [rupees(6_000)],
      },
    ],
    [
      "a won dispute pulls nothing",
      {
        paidPaise: rupees(8_000),
        disputes: [
          { ...closedNoFigure, deductedAmountPaise: 0, status: "WON" },
        ],
        refundsPaise: [rupees(8_000)],
      },
    ],
    [
      "a dispute still under review pulls nothing",
      {
        paidPaise: rupees(8_000),
        disputes: [{ ...closedNoFigure, status: "UNDER_REVIEW" }],
        refundsPaise: [rupees(8_000)],
      },
    ],
  ])("allows the refund when %s", async (_name, c) => {
    expect(await capOn(c)).toBeNull();
  });

  it.each<[string, Case]>([
    [
      "it exceeds the ₹5,000 a ₹3,000 closure left",
      {
        paidPaise: rupees(8_000),
        disputes: [closedThreeThousand],
        refundsPaise: [rupees(5_000.01)],
      },
    ],
    [
      "a lost ₹8,000 with no recorded figure counts in full",
      {
        paidPaise: rupees(8_000),
        disputes: [{ ...closedNoFigure, status: "LOST" }],
        refundsPaise: [rupees(0.01)],
      },
    ],
    [
      "it exceeds the ₹6,000 a part loss left",
      {
        paidPaise: rupees(10_000),
        disputes: [lostPart],
        refundsPaise: [rupees(6_000.01)],
      },
    ],
    [
      "it exceeds the ₹6,000 two mixed disputes left",
      {
        paidPaise: rupees(10_000),
        disputes: mixed,
        refundsPaise: [rupees(6_000.01)],
      },
    ],
    [
      "refunds beside a closure with no figure exceed the ₹8,000 paid",
      {
        paidPaise: rupees(8_000),
        disputes: [closedNoFigure],
        refundsPaise: [rupees(5_000), rupees(3_000.01)],
      },
    ],
  ])("refuses the refund when %s", async (_name, c) => {
    expect(isCheckViolation(await capOn(c))).toBe(true);
  });
});
