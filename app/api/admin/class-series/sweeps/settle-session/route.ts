import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { settleCancelledSessionForOne } from "@/scripts/appointments/settle-cancelled-sessions";

/** Runs the 14-day make-up sweep for one host-cancelled session; it refunds every seat, so REFUND is typed. */
export const POST = withOpsAction(
  "classSeries.money",
  "sweep.settle-session",
  {
    occurrenceId: z.string().min(1),
    ...requiredConfirmShape(TYPED_CONFIRM_WORDS.refund),
  },
  {
    mode: "gateway",
    target: ({ body }) => ({
      kind: "AppointmentOccurrence",
      id: body.occurrenceId,
    }),
    run: async ({ body, actor }) => {
      await assertMoneyOpsBudget(actor.userId);
      const result = await settleCancelledSessionForOne(body.occurrenceId);
      return {
        target: { kind: "AppointmentOccurrence", id: body.occurrenceId },
        after: {
          scanned: result.scanned,
          stamped: result.stamped,
          refunded: result.refunded,
          errors: result.errors,
        },
        response: { result },
      };
    },
  },
);
