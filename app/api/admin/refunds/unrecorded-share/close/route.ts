import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { closeUnrecordedShareNothingOwed } from "@/lib/backoffice/unrecorded-share";

/** "Nothing owed" on a row left to a person: no money moves, and the row closes with the operator's reason. */
export const POST = withOpsAction(
  "refunds.manage",
  "refund.unrecorded-share.close",
  { rowId: z.string().uuid(), paymentId: z.string().min(1) },
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const result = await closeUnrecordedShareNothingOwed(tx, {
        rowId: body.rowId,
        paymentId: body.paymentId,
        initiatedByUserId: actor.userId,
        reason: body.reason,
      });
      return {
        target: { kind: "Payment", id: result.paymentId },
        after: result,
        response: { result },
      };
    },
  },
  { stepUp: true },
);
