import { z } from "zod";

import { assertMoneyDoorsOpen } from "@/lib/backoffice/maintenance-gate";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { WaiveChargeSchema } from "@/schemas/support-charge-waive";
import { UserRoleEnum } from "@/schemas/user";
import { CaseActionError, performCaseAction } from "./case-actions";
import { lockStaffRefunds } from "./money-policy";
import { WAIVE_CHARGE_ACTION } from "./staff-refund-limits";

const Params = z.object({ caseId: z.string().min(1).max(64) });

/** What the waiver did not give up leaves the staff limit again. */
function releaseReservation(error: unknown): never {
  if (error instanceof CaseActionError)
    throw new OpsRefusal(error.code, error.message, error.status, undefined, {
      reservedPaise: 0,
    });
  if (error instanceof OpsRefusal)
    throw new OpsRefusal(
      error.code,
      error.message,
      error.httpStatus,
      error.detail,
      { reservedPaise: 0 },
    );
  throw error;
}

/** Lets a member off an extra charge they have not paid: step-up, a reason, the audit log, and the staff refund limits. */
export const waiveMemberChargeDoor = withOpsAction(
  "supportRefunds.executeBounded",
  WAIVE_CHARGE_ACTION,
  WaiveChargeSchema.shape,
  {
    mode: "gateway",
    target: ({ body }) => ({ kind: "OverageEvent", id: body.overageEventId }),
    run: async ({ body, actor, params, opsActionId }, recordIntent) => {
      await assertMoneyOpsBudget(actor.userId);
      await assertMoneyDoorsOpen();
      const { caseId } = Params.parse(params);
      const operator = {
        userId: actor.userId,
        role: UserRoleEnum.parse(actor.role),
      };
      const release = await lockStaffRefunds(operator, body.overageEventId);
      try {
        // Its own row holds the amount before anything changes, so a second door counts it.
        await recordIntent({ caseId, reservedPaise: body.expectedPaise });
        const { movedPaise } = z
          .object({ movedPaise: z.number() })
          .parse(
            await performCaseAction(
              caseId,
              { ...operator, reservingOpsActionId: opsActionId },
              body,
            ).catch(releaseReservation),
          );
        return {
          target: { kind: "OverageEvent", id: body.overageEventId },
          after: { caseId, movedPaise, reservedPaise: 0 },
          response: { data: { overageEventId: body.overageEventId } },
        };
      } finally {
        await release();
      }
    },
  },
  { stepUp: true },
);
