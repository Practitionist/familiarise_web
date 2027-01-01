/**
 * POST /api/admin/dispute-fee-credits: an administrator records the bank transfer they made for a returned dispute fee,
 * or a session's pay a corrected ruling gave back, that the payee had already paid: `Dr receivable / Cr CASH`, once per bank reference.
 */
import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  assertSentTransfer,
  sentTransferShape,
} from "@/lib/backoffice/sent-transfer-door";
import { recordFeeSentTx } from "@/lib/payments/payouts/fee-debt";
import { idSchema } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payouts.manage",
  "disputeFeeCredit.sent",
  {
    rail: z.enum(["EXPERT", "ORG"]),
    /** The expert profile or the organisation the item names. */
    payeeId: idSchema,
    ...sentTransferShape,
  },
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const { rail, payeeId, amountPaise } = body;
      await assertSentTransfer(body, actor.userId);
      const recorded = await recordFeeSentTx(tx, {
        payee:
          rail === "EXPERT"
            ? { rail, expertProfileId: payeeId }
            : { rail, organizationId: payeeId },
        amountPaise,
        bankReference: body.bankReference,
        sentOn: body.sentOn,
      });
      const { status, dueBeforePaise, dueAfterPaise } = recorded;
      return {
        target: {
          kind: rail === "EXPERT" ? "ExpertProfile" : "Organization",
          id: payeeId,
        },
        before: { duePaise: dueBeforePaise },
        after: {
          duePaise: dueAfterPaise,
          status,
          amountPaise,
          bankReference: body.bankReference,
          sentOn: body.sentOn,
        },
        response: { status, amountPaise, duePaise: dueAfterPaise },
      };
    },
  },
  { stepUp: true, serializable: true, strictBody: true },
);
