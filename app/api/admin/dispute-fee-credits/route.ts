/**
 * POST /api/admin/dispute-fee-credits: an administrator records the bank transfer they made to an expert or an
 * organisation who had already paid a dispute fee the bank then gave back. `Dr receivable / Cr CASH`, once per bank
 * reference and never more than the fees given back; the item in Refunds, Needs you ends with it.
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
import { recordFeeSentTx } from "@/lib/payments/payouts/fee-debt";
import { needsTypedConfirm, TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { idSchema } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payouts.manage",
  "disputeFeeCredit.sent",
  {
    rail: z.enum(["EXPERT", "ORG"]),
    /** The expert profile or the organisation the item names. */
    payeeId: idSchema,
    amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    bankReference: z
      .string()
      .trim()
      .regex(
        BANK_REFERENCE,
        "bankReference is the bank's reference (UTR): 6 to 35 letters and digits.",
      ),
    sentOn: z.string().date(),
    ...typedConfirmShape,
  },
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const { rail, payeeId, amountPaise } = body;
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.pay,
        needsTypedConfirm(amountPaise),
      );
      await assertMoneyOpsBudget(actor.userId);
      if (new Date(`${body.sentOn}T00:00:00Z`) > new Date()) {
        throw new OpsRefusal(
          "SENT_IN_FUTURE",
          "The date you sent it cannot be in the future.",
          400,
        );
      }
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
