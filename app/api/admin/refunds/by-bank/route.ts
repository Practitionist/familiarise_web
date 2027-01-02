/**
 * POST /api/admin/refunds/by-bank: an administrator records the transfer they made of a refund Razorpay would not
 * send, to an account or UPI ID in the payer's own name that the payer asked for. Once per bank reference, and never
 * while a refund of the payment is still on its way.
 */
import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  assertSentTransfer,
  sentTransferShape,
} from "@/lib/backoffice/sent-transfer-door";
import {
  afterBankRefund,
  recordBankRefundTx,
} from "@/lib/payments/operations/bank-refund";
import { idSchema } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payouts.manage",
  "refund.sentByBank",
  {
    paymentId: idSchema,
    /** The payer asked for it and gave an account or UPI ID in their own name; what they gave is never stored. */
    payerAsked: z.literal(true),
    ...sentTransferShape,
  },
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      await assertSentTransfer(body, actor.userId);
      const recorded = await recordBankRefundTx(tx, {
        paymentId: body.paymentId,
        amountPaise: body.amountPaise,
        bankReference: body.bankReference,
        sentOn: body.sentOn,
        actorUserId: actor.userId,
      });
      const { status, refundRowId } = recorded;
      const sent = {
        status,
        refundRowId,
        amountPaise: body.amountPaise,
        bankReference: body.bankReference.toUpperCase(),
        sentOn: body.sentOn,
      };
      return {
        target: { kind: "Payment", id: body.paymentId },
        before: {},
        after: sent,
        response: { status, amountPaise: body.amountPaise },
        afterCommit: () => afterBankRefund(recorded),
      };
    },
  },
  { stepUp: true, serializable: true, strictBody: true },
);
