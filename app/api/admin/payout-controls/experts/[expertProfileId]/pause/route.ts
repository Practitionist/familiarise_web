/**
 * POST …/experts/[expertProfileId]/pause — an admin pauses one expert's payouts: none is minted, approved or sent,
 * and nothing is rejected. No fresh sign-in, so the brake is never slowed; a reason and one ops log row.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  pauseExpertPayouts,
  payoutsOnTheirWay,
} from "@/lib/payments/payouts/payout-controls";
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
      // The pause's write waited for this expert's marks in progress, so the list holds every one before it.
      const onTheirWay = await payoutsOnTheirWay(tx, expertProfileId);
      return {
        target: { kind: "ExpertProfile", id: expertProfileId },
        before: { paused: false, ...open },
        after: {
          paused: true,
          pausedAt: pausedAt.toISOString(),
          ...open,
          onTheirWay: { ...onTheirWay },
        },
        response: { expertProfileId, pausedAt, ...open, onTheirWay },
      };
    },
  },
  { strictBody: true },
);
