import { z } from "zod";

import { sendMoveCode } from "@/lib/auth/company-address-move";
import {
  assertFactsAndCall,
  identityCheckShape,
} from "@/lib/backoffice/identity-check";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { sendNotice } from "@/lib/compliance/erasure/notices";

/**
 * POST /api/admin/users/[userId]/company-address/code — mails a code to the new address of somebody
 * who left an organisation. Never to the old one, which the organisation controls. When the account
 * already moved once, the first call only records the move and tells the current address.
 */
export const POST = withOpsAction(
  "compliance.manage",
  "user.send-address-code",
  {
    email: z.string().trim().toLowerCase().email().max(320),
    ...identityCheckShape,
    /** Gives up an open request for another address, and with it the time it has waited. */
    replaceRequest: z.boolean().optional(),
  },
  {
    mode: "tx",
    run: async (tx, { params, body }) => {
      const { kind, readyAt, notice } = await sendMoveCode(
        tx,
        params.userId,
        body.email,
        body.facts ?? [],
        body.replaceRequest,
      );
      return {
        target: { kind: "User", id: params.userId },
        after: {
          kind,
          facts: body.facts ?? [],
          ...(readyAt ? { waitsUntil: readyAt.toISOString() } : {}),
        },
        response: readyAt
          ? { waitsUntil: readyAt, kind }
          : { sent: true, kind },
        afterCommit: () => sendNotice(notice),
      };
    },
  },
  {
    stepUp: true,
    reasonWithoutEmail: true,
    strictBody: true,
    precheck: async ({ body }) =>
      assertFactsAndCall(body, "Check two facts and make a video call first."),
  },
);
