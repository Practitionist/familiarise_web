import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { decideSecondCheckTx } from "@/lib/compliance/erasure/second-check";

/**
 * POST /api/admin/users/[userId]/privacy/erasure-agreement — a second staff member agrees to a
 * deletion a colleague opened, or refuses it, which ends the request.
 */
export const POST = withOpsAction(
  "erasures.secondCheck",
  (body) => (body.agrees ? "erasure.agree" : "erasure.disagree"),
  {
    requestId: z.uuid(),
    agrees: z.boolean(),
    /** What the screen said about our email to the holder. */
    holderUnreachable: z.boolean(),
  },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      await decideSecondCheckTx(tx, {
        userId: params.userId,
        actorId: actor.userId,
        ...body,
      });
      return {
        target: { kind: "ErasureRequest", id: body.requestId },
        after: {
          accountId: params.userId,
          holderUnreachable: body.holderUnreachable,
        },
        response: { agreed: body.agrees },
      };
    },
  },
  { stepUp: true, reasonWithoutEmail: true, strictBody: true },
);
