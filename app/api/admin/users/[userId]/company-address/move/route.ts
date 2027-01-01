import { z } from "zod";

import { ADDRESS_MOVE_ACTION } from "@/lib/auth/company-address-record";
import {
  assertMoveCode,
  moveCompanyAddress,
} from "@/lib/auth/company-address-move";
import { stampSessionEnds } from "@/lib/auth/session-access-log";
import {
  assertFactsAndCall,
  identityCheckShape,
} from "@/lib/backoffice/identity-check";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";

/**
 * POST /api/admin/users/[userId]/company-address/move — with the code the person read back from the
 * new address. The staff log names neither address.
 */
export const POST = withOpsAction(
  "compliance.manage",
  ADDRESS_MOVE_ACTION,
  {
    email: z.string().trim().toLowerCase().email().max(320),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Enter the 6-digit code."),
    ...identityCheckShape,
  },
  {
    mode: "tx",
    run: async (tx, { params, body }) => {
      const { userId } = params;
      const { kind, organizationId, oldAddressHash, ended, notices } =
        await moveCompanyAddress(tx, {
          userId,
          to: body.email,
          code: body.code,
          facts: body.facts ?? [],
        });
      return {
        target: { kind: "User", id: userId },
        after: {
          kind,
          organizationId,
          facts: body.facts ?? [],
          oldAddressHash,
        },
        correlationId: `user:${userId}`,
        response: { moved: true, kind },
        afterCommit: async () => {
          await stampSessionEnds(ended);
          await flushNotificationsAfter(notices, "company-address-move");
        },
      };
    },
  },
  {
    stepUp: true,
    reasonWithoutEmail: true,
    strictBody: true,
    precheck: async ({ params, body }) => {
      assertFactsAndCall(body, "Check two facts and make a video call first.");
      await assertMoveCode(params.userId, body.email, body.code);
    },
  },
);
