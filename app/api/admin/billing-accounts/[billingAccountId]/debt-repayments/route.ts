/**
 * POST /api/admin/billing-accounts/[billingAccountId]/debt-repayments
 *
 * An administrator records an organisation's bank transfer for a wallet top-up its bank took back:
 * `Dr CASH / Cr ORG_RECEIVABLE`, once per bank reference (UTR), never more than is owed. ADMIN, step-up, a reason,
 * the word APPROVE from ₹10,000, and one ops log row with the amount owed before and after.
 */
import { z } from "zod";

import { BANK_REFERENCE } from "@/lib/backoffice/bank-reference";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { istDateKey } from "@/lib/compliance/ist-period";
import { recordWalletDebtRepaymentTx } from "@/lib/payments/billing/wallet-debt-repayment";
import { needsTypedConfirm, TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { idSchema } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payments.manage",
  "wallet.record-repayment",
  {
    amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    bankReference: z
      .string()
      .trim()
      .regex(
        BANK_REFERENCE,
        "bankReference is the bank's reference (UTR): 6 to 35 letters and digits.",
      ),
    receivedOn: z.string().date(),
    ...typedConfirmShape,
  },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      const { amountPaise, bankReference, receivedOn } = body;
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.approve,
        needsTypedConfirm(amountPaise),
      );
      if (receivedOn > istDateKey(new Date())) {
        throw new OpsRefusal(
          "RECEIVED_IN_FUTURE",
          "The date the transfer arrived cannot be in the future.",
          400,
        );
      }
      const accountId = idSchema.safeParse(params.billingAccountId);
      if (!accountId.success) {
        throw new OpsRefusal("INVALID_ID", "Not a billing account id.", 400);
      }
      const account = await tx.billingAccount.findUnique({
        where: { id: accountId.data },
        select: { id: true, ownerOrgId: true },
      });
      if (!account) {
        throw new OpsRefusal("NOT_FOUND", "Billing account not found.", 404);
      }
      const { status, owedBeforePaise, owedAfterPaise, transactionId } =
        await recordWalletDebtRepaymentTx(tx, {
          organizationId: account.ownerOrgId,
          amountPaise,
          bankReference,
          receivedOn,
          actorUserId: actor.userId,
        });
      return {
        target: { kind: "BillingAccount", id: account.id },
        before: { owedPaise: owedBeforePaise },
        after: {
          owedPaise: owedAfterPaise,
          status,
          transactionId,
          bankReference: bankReference.toUpperCase(),
          receivedOn,
        },
        response: { status, owedBeforePaise, owedAfterPaise, transactionId },
      };
    },
  },
  {
    stepUp: true,
    serializable: true,
    strictBody: true,
    // Once for the request: a retry of the transaction does not count again.
    precheck: ({ actor }) => assertMoneyOpsBudget(actor.userId),
  },
);
