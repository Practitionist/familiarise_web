/**
 * POST /api/admin/payout-controls/stop — an admin stops payouts on both rails: nothing is
 * minted and no approved payout is sent until resumed; nothing is rejected. No fresh
 * sign-in, so the brake is never slowed; a reason and one ops log row.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  PAYOUT_CONTROLS_ID,
  setPayoutsStopped,
} from "@/lib/payments/payouts/payout-controls";

export const POST = withOpsAction(
  "payouts.manage",
  "payoutControls.stop",
  {},
  {
    mode: "tx",
    run: async (tx) => {
      const { before, after } = await setPayoutsStopped(tx, true);
      return {
        target: { kind: "PlatformPayoutConfig", id: PAYOUT_CONTROLS_ID },
        before: { ...before },
        after: { ...after },
        response: { payoutsStopped: true },
      };
    },
  },
  { strictBody: true, serializable: true },
);
