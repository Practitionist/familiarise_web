/**
 * An organisation's bank transfer that pays what lost disputes left its wallet owing: `Dr CASH / Cr ORG_RECEIVABLE`,
 * once per bank reference, whoever it was recorded for, and never more than is owed. `readWalletDebt` counts it, so
 * the pause on new bookings ends with the debt. Runs inside the door's Serializable transaction.
 */
import type { Tx } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { rosterForOrg, VISIBILITY_ROLES } from "@/lib/novu/org-workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
} from "@/lib/payments/ledger/post";
import {
  disputeDebtPaise,
  walletDebtRepaymentKey,
} from "@/lib/payments/ledger/wallet-debt";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { lockOrgMoney } from "@/lib/payments/wallet-dispute";
import { getAppUrl } from "@/lib/url";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface WalletDebtRepayment {
  status: "recorded" | "replayed";
  owedBeforePaise: number;
  owedAfterPaise: number;
  transactionId: string;
}

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

/** What the organisation's owners and managers read once a transfer is recorded. */
export const repaymentReceivedMessage = (
  paidPaise: number,
  leftPaise: number,
) =>
  `We received your bank transfer of ${inr(paidPaise)} for the wallet top-up your bank took back. ${
    leftPaise > 0
      ? `Your organisation still owes ${inr(leftPaise)}.`
      : "Your organisation owes nothing more for it."
  }`;

export async function recordWalletDebtRepaymentTx(
  tx: Tx,
  input: {
    organizationId: string;
    amountPaise: number;
    bankReference: string;
    receivedOn: string;
    actorUserId: string;
  },
): Promise<WalletDebtRepayment> {
  const { organizationId, amountPaise } = input;
  const reference = input.bankReference.trim().toUpperCase();
  const idempotencyKey = walletDebtRepaymentKey(reference);
  // Locked before the debt is read, so a top-up or another transfer pays it first or waits.
  await lockOrgMoney(tx, organizationId);
  const owedBeforePaise = await disputeDebtPaise(tx, organizationId);
  const known = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: { id: true },
  });
  if (!known) {
    if (owedBeforePaise <= 0) {
      throw new OpsRefusal(
        "NOTHING_OWED",
        "This organisation owes nothing for a top-up its bank took back, so there is nothing to record.",
      );
    }
    if (amountPaise > owedBeforePaise) {
      throw new OpsRefusal(
        "EXCEEDS_OWED",
        `This is more than they owe. Record at most ${inr(owedBeforePaise)}.`,
      );
    }
    const onInvoice = await tx.organizationInvoiceReceipt.findFirst({
      where: { reference, method: "BANK_TRANSFER" },
      select: { id: true },
    });
    if (onInvoice) throw referenceReused();
  }
  let posted: { transactionId: string; created: boolean };
  try {
    posted = await postLedgerTxn(
      tx,
      {
        idempotencyKey,
        kind: "TOPUP",
        description: `Wallet top-up taken back by the bank, repaid by bank transfer ${reference} received ${input.receivedOn}`,
        postings: [
          { account: { kind: "CASH" }, direction: "DEBIT", amountPaise },
          {
            account: { kind: "ORG_RECEIVABLE", organizationId },
            direction: "CREDIT",
            amountPaise,
          },
        ],
      },
      { replayConflictExpected: true },
    );
  } catch (err) {
    if (err instanceof LedgerReplayConflictError) throw referenceReused();
    throw err;
  }
  const { transactionId, created } = posted;
  if (!created) {
    return {
      status: "replayed",
      owedBeforePaise,
      owedAfterPaise: owedBeforePaise,
      transactionId,
    };
  }
  const owedAfterPaise = owedBeforePaise - amountPaise;
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: `__admin_stub_${input.actorUserId}`,
      category: "WALLET",
      action: AUDIT_ACTIONS.WALLET.WALLET_DEBT_REPAID,
      description: `Bank transfer ${reference} of ${inr(amountPaise)} paid what the organisation owed for a wallet top-up its bank took back; ${inr(owedAfterPaise)} is left`,
      details: { utr: reference, amountPaise, owedAfterPaise },
    },
  });
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
    recipients: await rosterForOrg(organizationId, VISIBILITY_ROLES, tx),
    payload: {
      title: "We received your bank transfer",
      content: repaymentReceivedMessage(amountPaise, owedAfterPaise),
      linkUrl: `${getAppUrl()}/dashboard/organization/${organizationId}/billing`,
    },
    dedupeKey: `wallet-debt-repayment:${transactionId}`,
    entityRef: `orgDebt:${organizationId}`,
  });
  return { status: "recorded", owedBeforePaise, owedAfterPaise, transactionId };
}

const referenceReused = () =>
  new OpsRefusal(
    "REFERENCE_REUSED",
    "This bank reference is already recorded for another payment.",
  );
