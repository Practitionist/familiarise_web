/**
 * On a payout that recovers a debt, tax is withheld in full first, the expert keeps ₹250, and the debt takes
 * what is left: tax due at the send beyond what the mint reserved comes out of the recovery, never out of the
 * ₹250 and never carried. The preview quotes the same figures, and the ledger and the debt read agree.
 */
// First: the payout doubles must be registered before any module below loads.
import { describe, expect, it } from "vitest";
import "./harness-payout-mock-setup.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import { balancePaise, journals, seedCompletedPayout } from "./harness-payouts";
import { handleRazorpayPayoutWebhook } from "../../../app/api/webhooks/utils";
import {
  previewInstantPayout,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import { readExpertDebt } from "../../../lib/data/expert-debt";
import {
  clawbackRecoveredPaise,
  outstandingClawbackPaise,
} from "../../../lib/payments/payouts/clawback-recovery";
import { getIndianFinancialYear } from "../../../lib/payments/tax/tds-service";
import {
  deliverFailure,
  mintApproved,
  payoutOf,
  seedPayee,
  seedReadyEarning,
} from "./harness-payout-failures.vt";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks.vt";

const { createPayout } = razorpayX;

payoutDoublesForSuite();
openPayoutControlsForSuite();

const owed = (expertProfileId: string) =>
  outstandingClawbackPaise(prisma, { rail: "CONSULTANT", expertProfileId });

/** An expert with a verified PAN who owes ₹15,000 and has one ready earning of `grossPaise`, all theirs. */
async function indebtedExpert(
  grossPaise: number,
  taxEntityType: "INDIVIDUAL" | "PARTNERSHIP" = "INDIVIDUAL",
) {
  const { host, buyer } = await seedPayee();
  const expertProfileId = host.expertProfileId;
  await prisma.expertTaxInfo.create({
    data: {
      expertProfileId,
      panEncrypted: Buffer.from("dbtier-pan"),
      panLast4: "234F",
      isPanVerified: true,
      taxEntityType,
    },
  });
  const paidPayoutId = await seedCompletedPayout(expertProfileId, 1_500_000);
  await postLedgerTxn(prisma, {
    idempotencyKey: `clawback:rfnd_dbtier_${randomUUID()}:${paidPayoutId}`,
    kind: "PAYOUT",
    payoutId: paidPayoutId,
    postings: [
      {
        account: { kind: "EXPERT_RECEIVABLE", expertProfileId },
        direction: "DEBIT",
        amountPaise: 1_500_000,
      },
      {
        account: { kind: "EXPERT_PAYABLE", expertProfileId },
        direction: "CREDIT",
        amountPaise: 1_500_000,
      },
    ],
  });
  const earning = await seedReadyEarning(
    expertProfileId,
    buyer.userId,
    grossPaise,
  );
  await prisma.expertEarnings.update({
    where: { id: earning.id },
    data: { grossAmountPaise: BigInt(grossPaise), platformFeePaise: BigInt(0) },
  });
  return { expertProfileId, buyerUserId: buyer.userId };
}

/** What the send produced: tax, cash sent, what the debt kept, and any tax carried. */
async function sendFigures(payoutId: string) {
  createPayout.mockClear();
  expect(await processPayoutById(payoutId)).toMatchObject({ success: true });
  const row = await payoutOf(payoutId);
  const call = createPayout.mock.calls[0]?.[0] as
    { amount: number } | undefined;
  return {
    providerPayoutId: row.providerPayoutId ?? "",
    tax: Number(row.tdsAmountPaise),
    carried: Number(row.tdsCarryPaise),
    sent: call?.amount ?? 0,
    net: Number(row.netAmountPaise),
    debt: await clawbackRecoveredPaise(prisma, payoutId),
  };
}

describe("debt recovery gives way to tax and the ₹250", () => {
  it("₹15,000 owed, a ₹6,000 payout, PAN verification reset before the send: tax ₹300, expert ₹250, debt ₹5,450", async () => {
    const { expertProfileId } = await indebtedExpert(600_000);
    const payout = await mintApproved(expertProfileId);
    expect(await clawbackRecoveredPaise(prisma, payout.id)).toBe(574_400);
    await prisma.expertTaxInfo.update({
      where: { expertProfileId },
      data: { isPanVerified: false },
    });

    expect(await sendFigures(payout.id)).toMatchObject({
      tax: 30_000,
      carried: 0,
      sent: 25_000,
      net: 25_000,
      debt: 545_000,
    });
    expect(await owed(expertProfileId)).toBe(955_000);
  });

  it("the ₹5 lakh catch-up (₹4,98,000 earned, ₹7,000 gross, ₹505 due): tax in full, expert ₹250, debt the rest, and the preview quotes the same", async () => {
    const { expertProfileId, buyerUserId } = await indebtedExpert(700_000);
    const earlier = await seedReadyEarning(
      expertProfileId,
      buyerUserId,
      49_800_000,
    );
    await prisma.expertEarnings.update({
      where: { id: earlier.id },
      data: {
        status: "PAID",
        paidAt: new Date(),
        payoutId: await seedCompletedPayout(expertProfileId, 49_800_000),
        grossAmountPaise: BigInt(49_800_000),
        platformFeePaise: BigInt(0),
      },
    });

    const preview = await previewInstantPayout(expertProfileId);
    const payout = await mintApproved(expertProfileId);
    const sent = await sendFigures(payout.id);

    expect(sent).toMatchObject({
      tax: 50_500,
      carried: 0,
      sent: 25_000,
      debt: 624_500,
    });
    expect((await payoutOf(payout.id)).tdsCatchUpFy).toBe(
      getIndianFinancialYear(),
    );
    expect(preview).toMatchObject({
      payoutPaise: 700_000,
      tdsEstimatePaise: sent.tax,
      recoveryPaise: sent.debt,
      netPaise: sent.sent,
    });
  });

  it("tax due equal to what the mint reserved changes nothing: ₹5,744 to the debt, ₹250 sent", async () => {
    // A partnership has no ₹5 lakh exemption, so the ₹6 the mint reserved is the ₹6 due.
    const { expertProfileId } = await indebtedExpert(600_000, "PARTNERSHIP");
    const payout = await mintApproved(expertProfileId);

    expect(await sendFigures(payout.id)).toMatchObject({
      tax: 600,
      carried: 0,
      sent: 25_000,
      debt: 574_400,
    });
    expect(
      await prisma.ledgerTransaction.count({
        where: {
          payoutId: payout.id,
          idempotencyKey: { startsWith: "clawback-recovery-release:" },
        },
      }),
    ).toBe(0);
  });

  it("after a partial release the ledger, the completion journal and the debt read agree, and a failure releases only what the debt kept", async () => {
    const { expertProfileId } = await indebtedExpert(600_000);
    const payout = await mintApproved(expertProfileId);
    await prisma.expertTaxInfo.update({
      where: { expertProfileId },
      data: { isPanVerified: false },
    });
    const { providerPayoutId } = await sendFigures(payout.id);

    await handleRazorpayPayoutWebhook("payout.processed", {
      id: providerPayoutId,
      status: "processed",
      utr: "UTR0000001",
    });
    expect(await payoutOf(payout.id)).toMatchObject({ status: "COMPLETED" });
    const [completion] = await journals({
      idempotencyKey: `payout:${payout.id}`,
    });
    expect(completion).toContain("CREDIT CASH 25000");
    const debt = await readExpertDebt(prisma, expertProfileId);
    expect(debt.owedPaise).toBe(955_000);
    expect(debt.owedPaise).toBe(
      await balancePaise("EXPERT_RECEIVABLE", expertProfileId),
    );
    expect(
      debt.lines
        .filter((l) => l.payoutId === payout.id)
        .map((l) => [l.kind, l.paise]),
    ).toEqual([
      ["RECOVERED", 574_400],
      ["RELEASED", 29_400],
    ]);

    const second = await indebtedExpert(600_000);
    const failing = await mintApproved(second.expertProfileId);
    await prisma.expertTaxInfo.update({
      where: { expertProfileId: second.expertProfileId },
      data: { isPanVerified: false },
    });
    const failed = await sendFigures(failing.id);
    await deliverFailure(failed.providerPayoutId, { code: "imps_not_allowed" });
    expect(await owed(second.expertProfileId)).toBe(1_500_000);
    expect(await clawbackRecoveredPaise(prisma, failing.id)).toBe(0);
    expect(
      (await readExpertDebt(prisma, second.expertProfileId)).owedPaise,
    ).toBe(1_500_000);
  });
});
