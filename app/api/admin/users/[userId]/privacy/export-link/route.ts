import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { sendNotice } from "@/lib/compliance/erasure/notices";
import { sendExportLink } from "@/lib/compliance/locked-out-rights";

/**
 * POST /api/admin/users/[userId]/privacy/export-link — mails the account's own address a link to a
 * copy of its data. Reading that mailbox is the identity check, so no other address is accepted.
 */
export const POST = withOpsAction(
  "compliance.manage",
  "privacy.export-link",
  {},
  {
    mode: "tx",
    run: async (tx, { params }) => {
      const notice = await sendExportLink(tx, params.userId);
      return {
        target: { kind: "User", id: params.userId },
        response: { sent: true },
        afterCommit: () => sendNotice(notice),
      };
    },
  },
  { stepUp: true, reasonWithoutEmail: true, strictBody: true },
);
