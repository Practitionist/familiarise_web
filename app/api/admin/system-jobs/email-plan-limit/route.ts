/**
 * POST /api/admin/system-jobs/email-plan-limit — an admin sets the Resend
 * plan's limits, which are in force while no current usage read gives them.
 * ADMIN with a fresh session and a reason; one audited write through the
 * quota statement, so a lower limit holds tiers (or stops sending) at once
 * and a higher one releases held mail in tier order.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { planLimitShape } from "@/lib/email/plan-limit-shape";
import {
  announceQuota,
  recordQuotaUsage,
  releaseReservedMail,
} from "@/lib/email/sending-quota";
import { RESEND_ACCOUNT } from "@/lib/email/sending-stop";

export const dynamic = "force-dynamic";

export const POST = withOpsAction(
  "systemJobs.manage",
  "emailQuota.setPlanLimit",
  planLimitShape,
  {
    mode: "tx",
    run: async (tx, ctx) => {
      const now = new Date();
      const before = await tx.emailSendingStop.findUnique({
        where: { provider: RESEND_ACCOUNT },
        select: { dailyPlanLimit: true, monthlyPlanLimit: true },
      });
      const record = await recordQuotaUsage(
        tx,
        {
          read: false,
          plan: {
            daily: ctx.body.dailyLimit ?? null,
            monthly: ctx.body.monthlyLimit ?? null,
            opsActionId: ctx.opsActionId,
          },
        },
        now,
      );
      const released = await releaseReservedMail(tx, record, now);
      const inForce = {
        daily: record.usage.daily.limit,
        monthly: record.usage.monthly.limit,
      };
      return {
        target: { kind: "EmailSendingStop", id: RESEND_ACCOUNT },
        before: {
          dailyPlanLimit: before?.dailyPlanLimit ?? null,
          monthlyPlanLimit: before?.monthlyPlanLimit ?? null,
        },
        after: {
          dailyPlanLimit: ctx.body.dailyLimit ?? null,
          monthlyPlanLimit: ctx.body.monthlyLimit ?? null,
          inForce,
        },
        response: {
          inForce,
          released,
          stopped: record.stop !== null && record.stop.until > now,
        },
        afterCommit: () => announceQuota(record, now),
      };
    },
  },
  { stepUp: true, strictBody: true },
);
