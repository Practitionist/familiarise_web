/**
 * Completed expert payouts and the expert's ledger as a money test reads them:
 * a payout with its journal, each clawback booked against it, and the balance
 * of the expert's payable or receivable account.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import {
  getIndianFinancialYear,
  getIndianFYQuarter,
} from "../../../lib/payments/tax/tds-service";

/**
 * A payout of `amountPaise` the bank completed, and its ledger journal. With
 * `tds`, it withheld `tds.paise` at `tds.rateBps` under 194-O and sent the rest.
 */
export async function seedCompletedPayout(
  expertProfileId: string,
  amountPaise: number,
  tds?: { paise: number; rateBps: number },
) {
  const tdsPaise = tds?.paise ?? 0;
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_dbtier_${randomUUID()}`,
      amountPaise: BigInt(amountPaise),
      tdsAmountPaise: BigInt(tdsPaise),
      netAmountPaise: BigInt(amountPaise - tdsPaise),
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
          expertProfileId,
        },
        direction: "DEBIT",
        amountPaise,
      },
      {
        account: { kind: "CASH" },
        direction: "CREDIT",
        amountPaise: amountPaise - tdsPaise,
      },
      ...(tds
        ? [
            {
              account: { kind: "TDS_PAYABLE" as const },
              direction: "CREDIT" as const,
              amountPaise: tdsPaise,
            },
          ]
        : []),
    ],
  });
  if (tds) {
    await prisma.tDSRecord.create({
      data: {
        expertProfileId,
        payoutId: payout.id,
        financialYear: getIndianFinancialYear(),
        quarter: getIndianFYQuarter(),
        cumulativeAmountCreditedPaise: BigInt(amountPaise),
        tdsAmountPaise: BigInt(tdsPaise),
        tdsRateBps: tds.rateBps,
        tdsSection: "194O",
      },
    });
  }
  return payout.id;
}

/** The expert owes `paise` clawed back from an earlier completed payout. */
export async function seedDebt(expertProfileId: string, paise: number) {
  const payoutId = await seedCompletedPayout(expertProfileId, paise);
  await postLedgerTxn(prisma, {
    idempotencyKey: `clawback:rfnd_dbtier_${randomUUID()}:${payoutId}`,
    kind: "PAYOUT",
    payoutId,
    postings: [
      {
        account: { kind: "EXPERT_RECEIVABLE", expertProfileId },
        direction: "DEBIT",
        amountPaise: paise,
      },
      {
        account: { kind: "EXPERT_PAYABLE", expertProfileId },
        direction: "CREDIT",
        amountPaise: paise,
      },
    ],
  });
}

/** The tax withholding reversed on a payout so far, in paise (a positive figure). */
export async function tdsReversedPaise(payoutId: string) {
  const rows = await prisma.tDSRecord.findMany({
    where: { payoutId, isReversal: true },
    select: { tdsAmountPaise: true },
  });
  return rows.reduce((total, r) => total - Number(r.tdsAmountPaise), 0);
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
  expertProfileId: string,
) {
  const normal = kind === "EXPERT_RECEIVABLE" ? "DEBIT" : "CREDIT";
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind, expertProfileId } },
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
