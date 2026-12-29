/** The double-entry ledger behind the screens, in paise. */
import type { LedgerAccountKind, Prisma, PrismaClient } from "@prisma/client";

type Line = {
  direction: "DEBIT" | "CREDIT";
  amountPaise: bigint;
};

const debitsLessCredits = (lines: Line[]): number =>
  lines.reduce(
    (sum, { direction, amountPaise }) =>
      sum + (direction === "DEBIT" ? 1 : -1) * Number(amountPaise),
    0,
  );

/** What the platform owes the holder of this account: an expert's pay, or an organisation's wallet. */
export async function owedTo(
  db: PrismaClient,
  account: {
    kind: LedgerAccountKind;
    expertProfileId?: string;
    organizationId?: string;
  },
): Promise<number> {
  const lines = await db.ledgerEntry.findMany({
    where: { account },
    select: { direction: true, amountPaise: true },
  });
  return 0 - debitsLessCredits(lines);
}

export const owedToExpert = (db: PrismaClient, expertProfileId: string) =>
  owedTo(db, { kind: "EXPERT_PAYABLE", expertProfileId });

/**
 * The journals this filter finds, added up by account: debits are positive and credits negative,
 * so a balanced journal adds up to zero.
 */
export async function journal(
  db: PrismaClient,
  where: Prisma.LedgerTransactionWhereInput,
): Promise<Partial<Record<LedgerAccountKind, number>>> {
  const lines = await db.ledgerEntry.findMany({
    where: { transaction: where },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const kinds = new Set(lines.map((line) => line.account.kind));
  return Object.fromEntries(
    [...kinds].map((kind) => [
      kind,
      debitsLessCredits(lines.filter((line) => line.account.kind === kind)),
    ]),
  );
}
