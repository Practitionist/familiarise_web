import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { sendNotice } from "@/lib/compliance/erasure/notices";
import { warnHolderAgain } from "@/lib/compliance/locked-out-rights";

/**
 * POST /api/admin/users/[userId]/privacy/erasure-warning — mails the holder once more about a request
 * staff opened, when the first mail never left us. The 7 days start again.
 */
export const POST = withOpsAction(
  "compliance.manage",
  "erasure.warn-again",
  { requestId: z.uuid() },
  {
    mode: "tx",
    run: async (tx, { params, body }) => {
      const { processAfter, notice } = await warnHolderAgain(tx, {
        userId: params.userId,
        requestId: body.requestId,
      });
      return {
        target: { kind: "ErasureRequest", id: body.requestId },
        after: {
          accountId: params.userId,
          processAfter: processAfter.toISOString(),
        },
        response: { processAfter },
        afterCommit: () => sendNotice(notice),
      };
    },
  },
  { stepUp: true, reasonWithoutEmail: true, strictBody: true },
);
