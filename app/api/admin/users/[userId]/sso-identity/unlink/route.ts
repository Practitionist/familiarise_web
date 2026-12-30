import { z } from "zod";

import { stampSessionEnds } from "@/lib/auth/session-access-log";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { unlinkSsoIdentity } from "@/lib/sso/unlink-identity";

/**
 * POST /api/admin/users/[userId]/sso-identity/unlink — an owner asked in a support case, and the
 * operator confirms that the account and the new company sign-in are the same person.
 */
export const POST = withOpsAction(
  "users.unlinkSso",
  "user.unlink-sso-identity",
  {
    providerId: z.string().min(1).max(200),
    caseReference: z.string().trim().min(1).max(20),
    samePerson: z.literal(true, {
      errorMap: () => ({
        message:
          "Only the same person's sign-in can be removed. Somebody else needs an account of their own.",
      }),
    }),
  },
  {
    mode: "tx",
    run: async (tx, { params, body }) => {
      const { organizationId, caseId, ended, notices } =
        await unlinkSsoIdentity(tx, {
          userId: params.userId,
          providerId: body.providerId,
          caseReference: body.caseReference,
        });
      return {
        target: { kind: "User", id: params.userId },
        before: { providerId: body.providerId },
        after: { organizationId, caseId, samePerson: true },
        correlationId: `user:${params.userId}`,
        response: { unlinked: true },
        afterCommit: async () => {
          await stampSessionEnds(ended);
          await flushNotificationsAfter(notices, "sso-identity-unlinked");
        },
      };
    },
  },
  { stepUp: true, strictBody: true },
);
