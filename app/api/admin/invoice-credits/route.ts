/**
 * POST /api/admin/invoice-credits: an administrator records the bank transfer they made of an organisation's credit
 * that no next invoice will use: `Dr ORG_RECEIVABLE / Cr CASH`, once per bank reference.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  assertSentTransfer,
  sentTransferShape,
} from "@/lib/backoffice/sent-transfer-door";
import {
  attemptCreditNotices,
  stageCreditSentNotices,
} from "@/lib/payments/billing/credit-notices";
import { readCreditToSend } from "@/lib/payments/billing/invoice-balance";
import { recordCreditSentTx } from "@/lib/payments/billing/invoice-credit";
import { attemptSettledInvoiceNotices } from "@/lib/payments/billing/org-invoice-settlement";
import { idSchema } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payouts.manage",
  "invoiceCredit.sent",
  { organizationId: idSchema, ...sentTransferShape },
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const { organizationId, amountPaise, sentOn } = body;
      await assertSentTransfer(body, actor.userId);
      const bankReference = body.bankReference.toUpperCase();
      const before = await readCreditToSend(tx, organizationId);
      const { status, toSendPaise, settled } = await recordCreditSentTx(tx, {
        organizationId,
        amountPaise,
        bankReference,
        sentOn,
        reason: body.reason,
      });
      const notices =
        status === "recorded"
          ? await stageCreditSentNotices(tx, organizationId, {
              amountPaise,
              bankReference,
            })
          : null;
      return {
        target: { kind: "Organization", id: organizationId },
        before: { toSendPaise: before.toSendPaise },
        after: { toSendPaise, status, amountPaise, bankReference, sentOn },
        response: { status, amountPaise, toSendPaise },
        afterCommit: async () => {
          if (notices) await attemptCreditNotices(notices);
          for (const paid of settled) await attemptSettledInvoiceNotices(paid);
        },
      };
    },
  },
  { stepUp: true, serializable: true, strictBody: true },
);
