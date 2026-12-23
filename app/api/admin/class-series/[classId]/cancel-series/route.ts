import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { hostedForClass } from "@/lib/backoffice/class-doors";
import { runPlatformCancel } from "@/app/api/staff/appointments/platform-cancel";

const CancelAnswer = z.record(z.string(), z.unknown()).catch({});

/**
 * Cancel the whole series with refunds, behind the typed CANCEL and a fresh sign-in. It is the platform cancel
 * of the class's booking, under the same limits; its row records what the seats were refunded.
 */
export const POST = withOpsAction(
  "classSeries.money",
  "class.cancel-series",
  requiredConfirmShape(TYPED_CONFIRM_WORDS.cancel),
  {
    mode: "gateway",
    target: ({ params }) => ({ kind: "Class", id: params.classId }),
    run: async ({ params, body, actor, opsActionId }, recordIntent) => {
      const hosted = await hostedForClass(params.classId);
      const appointmentId = hosted.appointment.id;
      const { payload, release } = await runPlatformCancel(
        appointmentId,
        {
          reason: "OTHER",
          notes: `ops: ${body.reason}`,
          expectedRefundPaise: 0,
        },
        { actor, opsActionId, recordIntent },
      );
      const answer = CancelAnswer.parse(payload);
      return {
        target: { kind: "Class", id: params.classId },
        after: { appointmentId, eventRefund: summarize(answer.eventRefund) },
        response: answer,
        afterCommit: release,
      };
    },
  },
  { stepUp: true },
);

function summarize(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const n = (k: string) => (typeof r[k] === "number" ? (r[k] as number) : 0);
  return {
    refundsIssued: n("refundsIssued"),
    refundedPaise: n("refundedPaise"),
    committedPaise: n("committedPaise"),
    committedPendingPaise: n("committedPendingPaise"),
    failures: Array.isArray(r.failures) ? r.failures.length : 0,
  };
}
