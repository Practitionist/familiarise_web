/**
 * POST /api/admin/gateway-receivables: an operator records what became of money the bank took twice: Razorpay
 * returned it, or it is given up and the platform bears it. One answer closes it, in full.
 */
import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { settleGatewayReceivable } from "@/lib/payments/ledger/gateway-receivable";

export const POST = withOpsAction(
  "disputes.manage",
  "gatewayReceivable.settle",
  {
    /** The key the item in Refunds, Needs you carries. */
    ref: z.string().min(1).max(200),
    outcome: z.enum(["RECOVERED", "WRITTEN_OFF"]),
  },
  {
    mode: "tx",
    run: async (tx, { body }) => {
      const settled = await settleGatewayReceivable(tx, body);
      if (!settled) {
        throw new OpsRefusal(
          "NOT_FOUND",
          "Nothing is booked as owed back under this item.",
          404,
        );
      }
      if (settled.status === "conflict") {
        throw new OpsRefusal(
          "ALREADY_SETTLED",
          "Someone already recorded the other answer for this money. Refresh the list.",
        );
      }
      return {
        target: { kind: "GatewayReceivable", id: body.ref },
        before: { owedPaise: settled.amountPaise },
        after: {
          owedPaise: 0,
          outcome: body.outcome,
          amountPaise: settled.amountPaise,
          status: settled.status,
        },
        response: { status: settled.status, amountPaise: settled.amountPaise },
      };
    },
  },
  { stepUp: true, serializable: true },
);
