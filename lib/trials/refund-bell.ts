import type { Tx } from "@/lib/prisma";
import { formatNotificationMoney } from "@/lib/novu/humanize";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { goHref } from "@/lib/dashboard/go";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { RequiredNoticeKind } from "@/lib/notifications/required-notices";

/** The learner hears a paid trial's refund has started; its settlement rings `refund-processed`. */
export function stageTrialRefundedBell(
  tx: Pick<Tx, "notificationOutbox">,
  trial: {
    id: string;
    consulteeUserId: string;
    planTitle: string;
    consultantName: string | null;
    /** The cancel came from the expert or staff, so the bell skips the learner's switches. */
    required?: RequiredNoticeKind;
    amountPaise: number;
  },
) {
  return stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.TRIAL_REFUNDED,
    recipients: [trial.consulteeUserId],
    payload: {
      planTitle: trial.planTitle,
      consultantName: trial.consultantName ?? "The consultant",
      // The recipient is always the learner.
      dashboardUrl: goHref("client", "payments"),
      refundStarted: true,
      amount: formatNotificationMoney(trial.amountPaise, SETTLEMENT_CURRENCY),
    },
    dedupeKey: `trial-refund:${trial.id}`,
    ...(trial.required ? { required: trial.required } : {}),
  });
}
