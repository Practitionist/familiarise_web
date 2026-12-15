/**
 * POST /api/admin/experts/[expertProfileId]/debt/repayments
 *
 * An administrator records the expert's bank transfer to the platform: `Dr CASH / Cr EXPERT_RECEIVABLE`,
 * once per bank reference (UTR), never more than is owed. ADMIN, step-up, a reason, one ops log row with
 * the amount owed before and after; above ₹25,000 a second administrator approves while two are active.
 */
import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  opsExpertDebtTarget,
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
        /^[A-Za-z0-9]{6,35}$/,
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
    secondApprover: {
      route: "/api/admin/experts/[expertProfileId]/debt/repayments",
      target: ({ params }) => opsExpertDebtTarget(params),
      amountPaise: (body) => body.amountPaise,
    },
  },
);
