/**
 * The ledger check compares a booking's cached earnings with every journal the
 * booking posted, so an organisation overage raises EARNINGS_LEDGER_DRIFT only
 * when the two really differ, whichever payment carries the surcharge.
 */
import { randomUUID } from "node:crypto";
import type { OverageChargeStatus } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";

import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import prisma from "../../../lib/prisma";
import { runReconcileLedgers } from "../../../scripts/reconcile/reconcile-ledgers";
import { seedConsultee } from "../booking/harness";
import { seedWalletMember } from "../booking/harness-overage";

const FEE = 100_000;
const SURCHARGE = 20_000;

afterAll(() => prisma.$disconnect());

const payment = (
  userId: string,
  organizationId: string,
  parentPaymentId?: string,
) =>
  prisma.payment.create({
    data: {
      amountPaise: BigInt(FEE),
      originalAmountPaise: BigInt(FEE),
      paymentMethod: "NONE",
      paymentIntent: `drift_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      organizationId,
      parentPaymentId,
      legs: { create: { source: "WALLET", amountPaise: BigInt(FEE) } },
    },
  });

/** A booking the platform kept in full, with an organisation overage on it. */
async function seedBooking({
  surchargeJournal,
  onChild = false,
  chargeStatus = "CHARGED",
}: {
  surchargeJournal: number;
  onChild?: boolean;
  chargeStatus?: OverageChargeStatus;
}) {
  const learner = await seedConsultee();
  const { orgId } = await seedWalletMember(learner.userId, 1_000_000);
  const { id: programAssignmentId } =
    await prisma.programAssignment.findFirstOrThrow({
      where: { program: { contract: { organizationId: orgId } } },
    });
  const parent = await payment(learner.userId, orgId);
  const child = onChild && (await payment(learner.userId, orgId, parent.id));
  const utilization = await prisma.bookingUtilization.create({
    data: {
      programAssignmentId,
      paymentId: parent.id,
      priceAtBookingPaise: FEE,
      wasOverage: true,
    },
  });
  await prisma.overageEvent.create({
    data: {
      programAssignmentId,
      bookingUtilizationId: utilization.id,
      overageBehavior: "CHARGE_ORG",
      surchargePaise: SURCHARGE,
      marginalPaise: SURCHARGE,
      chargeStatus,
      paymentId: child ? child.id : parent.id,
    },
  });
  const journal = (key: string, amountPaise: number) =>
    prisma.$transaction((tx) =>
      postLedgerTxn(tx, {
        idempotencyKey: `${key}:${parent.id}`,
        kind: "BOOKING",
        paymentId: parent.id,
        postings: [
          {
            account: { kind: "WALLET", organizationId: orgId },
            direction: "DEBIT",
            amountPaise,
          },
          {
            account: { kind: "PLATFORM_FEE" },
            direction: "CREDIT",
            amountPaise,
          },
        ],
      }),
    );
  await journal("booking", FEE);
  if (surchargeJournal > 0) await journal("overage-accrual", surchargeJournal);
  await prisma.organizationEarnings.create({
    data: {
      organizationId: orgId,
      paymentId: parent.id,
      grossAmountPaise: FEE,
      platformFeePaise: 0,
      orgSharePaise: FEE,
      expertSharePaise: 0,
      status: "PENDING",
    },
  });
  return { orgId, paymentId: parent.id };
}

/** Every earnings drift the check reports for this organisation, read to the last step. */
async function driftOf(organizationId: string) {
  const scope = { scope: `org:${organizationId}`, organizationId };
  let report = await runReconcileLedgers(scope);
  while (report.summary.status === "RUNNING") {
    report = await runReconcileLedgers(scope);
  }
  expect(report.summary.status).toBe("COMPLETED");
  return report.findings
    .filter((finding) => finding.kind === "EARNINGS_LEDGER_DRIFT")
    .map(({ paymentId, deltaPaise }) => ({ paymentId, deltaPaise }));
}

describe("an organisation overage and the earnings check", () => {
  it("adds up the booking's journal and the one a later wallet overage posted", async () => {
    const { orgId } = await seedBooking({ surchargeJournal: SURCHARGE });
    expect(await driftOf(orgId)).toEqual([]);
  });

  it("still matches after a refund reversed the overage, whose journal stays", async () => {
    const { orgId } = await seedBooking({
      surchargeJournal: SURCHARGE,
      chargeStatus: "REVERSED",
    });
    expect(await driftOf(orgId)).toEqual([]);
  });

  it("leaves out an overage billed on a child payment, which has its own journal", async () => {
    const { orgId } = await seedBooking({
      surchargeJournal: 0,
      onChild: true,
      chargeStatus: "PENDING",
    });
    expect(await driftOf(orgId)).toEqual([]);
  });

  it("reports a booking once when its journals really are short", async () => {
    const { orgId, paymentId } = await seedBooking({
      surchargeJournal: SURCHARGE - 500,
    });
    expect(await driftOf(orgId)).toEqual([{ paymentId, deltaPaise: 500 }]);
  });
});
