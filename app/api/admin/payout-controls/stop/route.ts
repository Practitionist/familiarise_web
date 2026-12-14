/**
 * POST /api/admin/payout-controls/stop — an admin stops minting and sending on both rails; nothing is
 * rejected. No fresh sign-in, so the brake is never slowed; a reason and one ops log row. Once it commits,
 * only the payouts it lists as already on their way can start a gateway request.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import prisma from "@/lib/prisma";
import {
  ensurePayoutControlsRow,
  PAYOUT_CONTROLS_ID,
  payoutsOnTheirWay,
  setPayoutsStopped,
} from "@/lib/payments/payouts/payout-controls";

// Read committed: the list is read after the send-start lock, so it sees every mark committed before Stop.
export const POST = withOpsAction(
  "payouts.manage",
  "payoutControls.stop",
  {},
  {
    mode: "tx",
    run: async (tx) => {
      const { before, after } = await setPayoutsStopped(tx, true);
      const onTheirWay = await payoutsOnTheirWay(tx);
      return {
        target: { kind: "PlatformPayoutConfig", id: PAYOUT_CONTROLS_ID },
        before: { ...before },
        after: { ...after, onTheirWay: { ...onTheirWay } },
        response: { payoutsStopped: true, onTheirWay },
      };
    },
  },
  {
    strictBody: true,
    // The row exists before Stop's transaction, so a mint's share lock on it orders the two.
    precheck: async () => {
      await ensurePayoutControlsRow(prisma);
    },
  },
);
