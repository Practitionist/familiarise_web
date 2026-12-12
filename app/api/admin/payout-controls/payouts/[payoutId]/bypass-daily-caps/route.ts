/**
 * POST /api/admin/payout-controls/payouts/[payoutId]/bypass-daily-caps — an admin lets one
 * approved expert payout go out over both daily caps on the next run. The stop switch, a
 * pause and the live-payouts flag still hold it. Fresh sign-in, a reason, one ops log row,
 * and who and when on the payout.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { bypassDailyPayoutCaps } from "@/lib/payments/payouts/payout-controls";
import { isId } from "@/schemas/common/id";

export const POST = withOpsAction(
  "payouts.manage",
  "payouts.dailyCapBypass",
  {},
  {
    mode: "tx",
    run: async (tx, { params, actor }) => {
      const payoutId = params.payoutId;
      if (!isId(payoutId))
        throw new OpsRefusal("INVALID_ID", "Invalid id", 400);
      const bypassedAt = new Date();
      const payout = await bypassDailyPayoutCaps(
        tx,
        payoutId,
        actor.userId,
        bypassedAt,
      );
      return {
        target: { kind: "ConsultantPayout", id: payoutId },
        before: { status: "APPROVED", dailyCapBypassed: false },
        after: {
          dailyCapBypassed: true,
          bypassedAt: bypassedAt.toISOString(),
          ...payout,
        },
        response: { payoutId, dailyCapBypassedAt: bypassedAt },
      };
    },
  },
  { stepUp: true, strictBody: true },
);
