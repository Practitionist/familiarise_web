import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { sendNotice } from "@/lib/compliance/erasure/notices";
import { sendIdentityCode } from "@/lib/compliance/locked-out-rights";

/** POST /api/admin/users/[userId]/privacy/identity-code — mails the account's address a code to read back to staff. */
export const POST = withOpsAction(
  "compliance.manage",
  "privacy.identity-code",
  {},
  {
    mode: "tx",
    run: async (tx, { params }) => {
      const notice = await sendIdentityCode(tx, params.userId);
      return {
        target: { kind: "User", id: params.userId },
        response: { sent: true },
        afterCommit: () => sendNotice(notice),
      };
    },
  },
  { stepUp: true, reasonWithoutEmail: true, strictBody: true },
);
