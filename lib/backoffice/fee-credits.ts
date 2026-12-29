/**
 * What staff must send by hand: bank fees a payee had paid that no longer stand, and pay for a session taken back from
 * them that a corrected ruling gave back. Read from the books each time, so the
 * figure is what we owe now and the item stays, at any age, until the transfer is recorded or a debt used the money.
 */
import type { PrismaLike } from "@/lib/prisma";
import {
  type FeeCredit,
  payeesOfLiftedFees,
  readFeeCredit,
} from "@/lib/payments/payouts/fee-debt";
import type { ClawbackPayee } from "@/lib/payments/payouts/clawback-recovery";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { formatCurrencyAmount } from "@/utils/formatting";

async function payeeName(
  db: PrismaLike,
  payee: ClawbackPayee,
): Promise<string> {
  if (payee.rail === "ORG") {
    const org = await db.organization.findUnique({
      where: { id: payee.organizationId },
      select: { name: true },
    });
    return org?.name ?? "An organisation";
  }
  const expert = await db.expertProfile.findUnique({
    where: { id: payee.expertProfileId },
    select: { user: { select: { name: true } } },
  });
  return expert?.user.name ?? "An expert";
}

const FEE =
  "a bank fee on a disputed payment that they had already paid and no longer owe";
const SESSION_PAY =
  "pay for a session that we had taken back from them, before a corrected ruling said the session was lost on our side";

const reasonOf = ({ fee, sessionPay }: FeeCredit["of"]) =>
  [...(fee ? [FEE] : []), ...(sessionPay ? [SESSION_PAY] : [])].join(", and ");

export async function readFeeCreditItems(db: PrismaLike) {
  const items = [];
  for (const payee of await payeesOfLiftedFees(db)) {
    const { duePaise, since, of } = await readFeeCredit(db, payee);
    if (duePaise === 0 || since === null) continue;
    const name = await payeeName(db, payee);
    const payeeId =
      payee.rail === "EXPERT" ? payee.expertProfileId : payee.organizationId;
    items.push({
      id: `fee-credit:${payeeId}`,
      message: `We owe ${name} ${formatCurrencyAmount(duePaise, SETTLEMENT_CURRENCY)}: ${reasonOf(of)}. Send it by bank transfer, then press I sent it. Until then it comes off anything they owe us next.`,
      createdAt: since,
      paymentId: null,
      occurrenceId: null,
      unitPaise: null,
      kind: "fee-credit" as const,
      caseId: null,
      creditPlan: false,
      feeCredit: { rail: payee.rail, payeeId, name, amountPaise: duePaise },
    });
  }
  return items;
}
