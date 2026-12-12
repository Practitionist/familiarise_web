/**
 * POST /api/admin/payout-controls/experts/[expertProfileId]/pause — an admin pauses one
 * expert's payouts: none is minted, approved or sent; open ones stay where they are and
 * earnings keep accruing. No fresh sign-in, so the brake is never slowed; a reason and
 * one ops log row.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { pauseExpertPayouts } from "@/lib/payments/payouts/payout-controls";
import { isId } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payouts.manage",
  "payouts.expertPause",
  {},
  {
    mode: "tx",
    run: async (tx, { params }) => {
      const expertProfileId = params.expertProfileId;
      if (!isId(expertProfileId)) {
        throw new OpsRefusal("INVALID_ID", "Invalid id", 400);
      }
      const pausedAt = new Date();
      const open = await pauseExpertPayouts(tx, expertProfileId, pausedAt);
      return {
        target: { kind: "ExpertProfile", id: expertProfileId },
        before: { paused: false, ...open },
        after: { paused: true, pausedAt: pausedAt.toISOString(), ...open },
        response: { expertProfileId, pausedAt, ...open },
      };
    },
  },
  { strictBody: true },
);
