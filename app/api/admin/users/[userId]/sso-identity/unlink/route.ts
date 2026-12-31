import { z } from "zod";

import { stampSessionEnds } from "@/lib/auth/session-access-log";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { unlinkSsoIdentity } from "@/lib/sso/unlink-identity";
import { idSchema } from "@/schemas/common/id";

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
      message:
        "Only the same person's sign-in can be removed. Somebody else needs an account of their own.",
    }),
  },
  {
    mode: "tx",
    run: async (tx, { params, body }) => {
      const userId = idSchema.safeParse(params.userId);
      if (!userId.success) {
        throw new OpsRefusal("INVALID_USER", "No such person.", 400);
      }
      const { organizationId, caseId, ended, notices } =
        await unlinkSsoIdentity(tx, {
          userId: userId.data,
          providerId: body.providerId,
          caseReference: body.caseReference,
        });
      return {
        target: { kind: "User", id: userId.data },
        before: { providerId: body.providerId },
        after: { organizationId, caseId, samePerson: true },
        correlationId: `user:${userId.data}`,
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
