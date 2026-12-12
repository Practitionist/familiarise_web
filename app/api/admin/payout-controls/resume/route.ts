/**
 * POST /api/admin/payout-controls/resume — an admin lifts the stop: the next batch mints
 * and the next run sends the approved payouts that waited. Fresh sign-in, a reason and
 * one ops log row.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  PAYOUT_CONTROLS_ID,
  setPayoutsStopped,
} from "@/lib/payments/payouts/payout-controls";

export const POST = withOpsAction(
  "payouts.manage",
  "payoutControls.resume",
  {},
  {
    mode: "tx",
    run: async (tx) => {
      const { before, after } = await setPayoutsStopped(tx, false);
      return {
        target: { kind: "PlatformPayoutConfig", id: PAYOUT_CONTROLS_ID },
        before: { ...before },
        after: { ...after },
        response: { payoutsStopped: false },
      };
    },
  },
  { stepUp: true, strictBody: true, serializable: true },
);
