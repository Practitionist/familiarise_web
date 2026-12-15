/**
 * POST /api/admin/experts/[expertProfileId]/debt/write-offs
 *
 * An administrator cancels part or all of an expert's debt: `Dr EXPERT_DEBT_WRITE_OFF / Cr EXPERT_RECEIVABLE`,
 * never more than is owed, under a key the dialog mints so a double-click replays. ADMIN, step-up, a reason,
 * one ops log row; above ₹25,000 a second administrator approves while two are active.
 */
import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import {
  opsExpertDebtTarget,
  runExpertDebtDoor,
  writeOffExpertDebtTx,
} from "@/lib/payments/payouts/expert-debt";

const KEY_REQUIRED_COPY =
  "idempotencyKey is required and must be a UUID — mint one per write-off dialog.";

export const POST = withOpsAction(
  "payouts.manage",
  "expertDebt.writeOff",
  {
    amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    idempotencyKey: z
      .string({ error: KEY_REQUIRED_COPY })
      .uuid(KEY_REQUIRED_COPY),
  },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      await assertMoneyOpsBudget(actor.userId);
      return runExpertDebtDoor(
        tx,
        params.expertProfileId,
        "written_off",
        (expertProfileId) =>
          writeOffExpertDebtTx(tx, {
            expertProfileId,
            amountPaise: body.amountPaise,
            idempotencyKey: body.idempotencyKey,
          }),
      );
    },
  },
  {
    stepUp: true,
    serializable: true,
    strictBody: true,
    secondApprover: {
      route: "/api/admin/experts/[expertProfileId]/debt/write-offs",
      target: ({ params }) => opsExpertDebtTarget(params),
      amountPaise: (body) => body.amountPaise,
    },
  },
);
