/**
 * POST /api/admin/payout-controls/experts/[expertProfileId]/resume — an admin lifts an
 * expert's pause: approved payouts go on the next run and what accrued is paid by the next
 * batch or "Get paid now". Fresh sign-in, a reason and one ops log row.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { resumeExpertPayouts } from "@/lib/payments/payouts/payout-controls";
import { isId } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payouts.manage",
  "payouts.expertResume",
  {},
  {
    mode: "tx",
    run: async (tx, { params }) => {
      const expertProfileId = params.expertProfileId;
      if (!isId(expertProfileId)) {
        throw new OpsRefusal("INVALID_ID", "Invalid id", 400);
      }
      const { pausedAt } = await resumeExpertPayouts(tx, expertProfileId);
      const resumedAt = new Date();
      return {
        target: { kind: "ExpertProfile", id: expertProfileId },
        before: { paused: true, pausedAt: pausedAt.toISOString() },
        after: { paused: false },
        response: { expertProfileId, resumedAt },
      };
    },
  },
  { stepUp: true, strictBody: true },
);
