/**
 * POST /api/admin/fee-schedules/[scheduleId]/approve — an ADMIN approves a proposed schedule at
 * once, its author included, after the typed confirm; compare-and-set on `approvedAt`.
 */
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { FEE_SCHEDULE_APPROVE_SHAPE } from "@/lib/backoffice/fee-schedule-approval";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";

export const POST = withOpsAction(
  "payments.manage",
  "feeSchedule.approve",
  FEE_SCHEDULE_APPROVE_SHAPE,
  {
    mode: "tx",
    run: async (tx, ctx) => {
      const id = ctx.params.scheduleId;
      const row = id
        ? await tx.platformFeeSchedule.findUnique({ where: { id } })
        : null;
      if (!row) {
        throw new OpsRefusal("NOT_FOUND", "Fee schedule not found.", 404);
      }
      const now = new Date();
      const approved = await tx.platformFeeSchedule.updateMany({
        where: { id: row.id, approvedAt: null },
        data: { approvedAt: now, checkerUserId: ctx.actor.userId },
      });
      if (approved.count !== 1) {
        throw new OpsRefusal(
          "ALREADY_APPROVED",
          "This fee schedule is already approved.",
          409,
        );
      }
      return {
        target: { kind: "PlatformFeeSchedule", id: row.id },
        response: {
          schedule: {
            ...row,
            approvedAt: now,
            checkerUserId: ctx.actor.userId,
          },
        },
        before: { approvedAt: null },
        after: {
          approvedAt: now.toISOString(),
          checkerUserId: ctx.actor.userId,
          selfApproval: row.makerUserId === ctx.actor.userId,
          marketplaceBps: row.marketplaceBps,
          ownLinkBps: row.ownLinkBps,
          effectiveFrom: row.effectiveFrom.toISOString(),
        },
      };
    },
  },
);
