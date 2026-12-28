import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { DisputeStatus } from "@prisma/client";
import { isCheckViolation } from "../../lib/db/pg-errors";
import { isTransientTransactionAbort } from "../../lib/db/serializable-retry";
import prisma from "../../lib/prisma";
import type { Tx } from "../../lib/prisma";
import { gate } from "./booking/harness";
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
          paymentMethod: "CARD",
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
      "a closed ₹8,000 with no recorded figure counts in full",
      {
        paidPaise: rupees(8_000),
        disputes: [closedNoFigure],
        refundsPaise: [rupees(0.01)],
      },
    ],
    [
      "a lost ₹4,000 and a closed ₹6,000, neither with a figure, leave nothing",
      {
        paidPaise: rupees(10_000),
        disputes: mixed,
        refundsPaise: [rupees(0.01)],
      },
    ],
  ])("refuses the refund when %s", async (_name, c) => {
    expect(isCheckViolation(await capOn(c))).toBe(true);
  });
});

/** A SUCCEEDED ₹100 payment with one accrual leg, committed. */
async function seedPayment(): Promise<string> {
  const { id } = await prisma.payment.create({
    data: {
      amountPaise: rupees(100),
      originalAmountPaise: rupees(100),
      paymentMethod: "NONE",
      paymentIntent: `org_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyerId,
      legs: { create: { source: "INVOICE_ACCRUAL", amountPaise: rupees(100) } },
    },
    select: { id: true },
  });
  return id;
}

const refundOf = (
  paymentId: string,
  amountPaise: number,
  refundId = `internal_${randomUUID()}`,
  db: Pick<Tx, "refund"> = prisma,
) =>
  db.refund.create({
    data: {
      paymentId,
      amountPaise,
      refundId,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
    },
  });

/** The payment and its leg both go to `amountPaise`, so only the refunds can object. */
async function setAmount(
  tx: Pick<Tx, "payment" | "paymentLeg">,
  paymentId: string,
  amountPaise: number,
) {
  await tx.payment.update({ where: { id: paymentId }, data: { amountPaise } });
  await tx.paymentLeg.updateMany({
    where: { paymentId, source: "INVOICE_ACCRUAL" },
    data: { amountPaise },
  });
}

const cutTo = (paymentId: string, amountPaise: number) =>
  prisma
    .$transaction((tx) => setAmount(tx, paymentId, amountPaise))
    .then(
      () => null,
      (error: unknown) => error,
    );

const amountOf = async (id: string) =>
  Number(
    (
      await prisma.payment.findUniqueOrThrow({
        where: { id },
        select: { amountPaise: true },
      })
    ).amountPaise,
  );

describe("a payment's amount is never lowered below what was returned", () => {
  it("refuses ₹50 on ₹80 refunded, and allows ₹80", async () => {
    const id = await seedPayment();
    await refundOf(id, rupees(80));

    expect(isCheckViolation(await cutTo(id, rupees(50)))).toBe(true);
    expect(await amountOf(id)).toBe(rupees(100));
    expect(await cutTo(id, rupees(80))).toBeNull();
    // Raising it back is no cut.
    expect(await cutTo(id, rupees(100))).toBeNull();
  });

  it("counts a lost dispute, and not a failed refund", async () => {
    const id = await seedPayment();
    await prisma.refund.create({
      data: {
        paymentId: id,
        amountPaise: rupees(80),
        refundId: `internal_${randomUUID()}`,
        status: "FAILED",
        paymentGateway: "RAZORPAY",
      },
    });
    expect(await cutTo(id, rupees(70))).toBeNull();
    await prisma.dispute.create({
      data: {
        paymentId: id,
        amountPaise: rupees(60),
        status: "LOST",
        reason: "fraud",
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    expect(isCheckViolation(await cutTo(id, rupees(50)))).toBe(true);
  });

  it("still records a refund the gateway already made past the amount", async () => {
    const id = await seedPayment();
    expect(await cutTo(id, rupees(50))).toBeNull();
    await expect(
      refundOf(id, rupees(80), `rfnd_dbtier_${randomUUID()}`),
    ).resolves.toBeDefined();
    // The payment can still be written while over its cap, but never cut again.
    await expect(
      prisma.payment.update({ where: { id }, data: { description: "x" } }),
    ).resolves.toBeDefined();
    expect(isCheckViolation(await cutTo(id, rupees(40)))).toBe(true);
  });

  it.each([
    ["RepeatableRead", "internal"],
    ["Serializable", "internal"],
    // Recorded, never checked: the gateway has already paid it.
    ["RepeatableRead", "rfnd_dbtier"],
    ["Serializable", "rfnd_dbtier"],
  ] as const)(
    "makes a %s cut retry when an %s refund committed after its snapshot",
    async (isolationLevel, rail) => {
      const id = await seedPayment();
      const seen = gate();
      const cut = prisma
        .$transaction(
          async (tx) => {
            await tx.refund.count({ where: { paymentId: id } });
            await seen.park();
            await setAmount(tx, id, rupees(50));
          },
          { isolationLevel, timeout: 20_000 },
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      await seen.arrived;
      await refundOf(id, rupees(80), `${rail}_${randomUUID()}`);
      seen.open();

      expect(isTransientTransactionAbort(await cut)).toBe(true);
      expect(await amountOf(id)).toBe(rupees(100));
    },
  );
});
