/**
 * Completed expert payouts and the expert's ledger as a money test reads them:
 * a payout with its journal, each clawback booked against it, and the balance
 * of the expert's payable or receivable account.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";

/** A payout of `amountPaise` the bank completed with no tax withheld, and its ledger journal. */
export async function seedCompletedPayout(
  consultantProfileId: string,
  amountPaise: number,
) {
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId: consultantProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_dbtier_${randomUUID()}`,
      amountPaise: BigInt(amountPaise),
      netAmountPaise: BigInt(amountPaise),
      status: "COMPLETED",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      processedAt: new Date(),
    },
    select: { id: true },
  });
  await postLedgerTxn(prisma, {
    idempotencyKey: `payout:${payout.id}`,
    kind: "PAYOUT",
    payoutId: payout.id,
    postings: [
      {
        account: {
          kind: "EXPERT_PAYABLE",
          expertProfileId: consultantProfileId,
        },
        direction: "DEBIT",
        amountPaise,
      },
      { account: { kind: "CASH" }, direction: "CREDIT", amountPaise },
    ],
  });
  return payout.id;
}

/** Each journal matching `where`, as its sorted "<side> <account> <paise>" lines. */
export async function journals(where: Prisma.LedgerTransactionWhereInput) {
  const rows = await prisma.ledgerTransaction.findMany({
    where,
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  return rows.map((row) =>
    row.entries
      .map((e) => `${e.direction} ${e.account.kind} ${Number(e.amountPaise)}`)
      .sort(),
  );
}

export const clawbacksAgainst = (payoutId: string) =>
  journals({ payoutId, idempotencyKey: { startsWith: "clawback:" } });

/** The expert's balance on `kind`, read on the side the account normally carries, in paise. */
export async function balancePaise(
  kind: "EXPERT_PAYABLE" | "EXPERT_RECEIVABLE",
  consultantProfileId: string,
) {
  const normal = kind === "EXPERT_RECEIVABLE" ? "DEBIT" : "CREDIT";
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind, expertProfileId: consultantProfileId } },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (total, e) =>
      total + (e.direction === normal ? 1 : -1) * Number(e.amountPaise),
    0,
  );
}

/** The receivable a clawback of `paise` books against one payout. */
export const clawback = (paise: number) => [
  `CREDIT EXPERT_PAYABLE ${paise}`,
  `DEBIT EXPERT_RECEIVABLE ${paise}`,
];
