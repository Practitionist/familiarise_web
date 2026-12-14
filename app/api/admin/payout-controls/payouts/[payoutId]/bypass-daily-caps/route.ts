/**
 * POST …/payouts/[payoutId]/bypass-daily-caps — an admin lets one approved payout go over both daily caps;
 * the stop switch, a pause and the live flag still hold it. Fresh sign-in, a reason, one ops log row.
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
