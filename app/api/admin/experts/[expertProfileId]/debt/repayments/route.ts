/**
 * POST /api/admin/experts/[expertProfileId]/debt/repayments
 *
 * An administrator records the expert's bank transfer to the platform: `Dr CASH / Cr EXPERT_RECEIVABLE`,
 * once per bank reference (UTR), never more than is owed. ADMIN, step-up, a reason, one ops log row with
 * the amount owed before and after.
 */
import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { BANK_REFERENCE } from "@/lib/backoffice/bank-reference";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  recordExpertDebtRepaymentTx,
  runExpertDebtDoor,
} from "@/lib/payments/payouts/expert-debt";

export const POST = withOpsAction(
  "payouts.manage",
  "expertDebt.repay",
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
  },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      await assertMoneyOpsBudget(actor.userId);
      if (new Date(`${body.receivedOn}T00:00:00Z`) > new Date()) {
        throw new OpsRefusal(
          "RECEIVED_IN_FUTURE",
          "The date the transfer was received cannot be in the future.",
          400,
        );
      }
      return runExpertDebtDoor(
        tx,
        params.expertProfileId,
        "recorded",
        (expertProfileId) =>
          recordExpertDebtRepaymentTx(tx, {
            expertProfileId,
            amountPaise: body.amountPaise,
            bankReference: body.bankReference,
            receivedOn: body.receivedOn,
          }),
      );
    },
  },
  {
    stepUp: true,
    serializable: true,
    strictBody: true,
  },
);
