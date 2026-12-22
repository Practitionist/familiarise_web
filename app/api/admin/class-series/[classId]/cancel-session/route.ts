import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { hostedForClass } from "@/lib/backoffice/class-doors";
import { cancelClassSession } from "@/lib/booking/class-sessions";

/** Cancels one future session on the host's behalf (a miss) for every attendee, so CANCEL is typed. */
export const POST = withOpsAction(
  "classSeries.support",
  "class.cancel-session",
  {
    occurrenceId: z.string().min(1),
    ...requiredConfirmShape(TYPED_CONFIRM_WORDS.cancel),
  },
  {
    mode: "gateway",
    target: ({ body }) => ({
      kind: "AppointmentOccurrence",
      id: body.occurrenceId,
    }),
    run: async ({ params, body, actor }) => {
      const hosted = await hostedForClass(params.classId);
      const result = await cancelClassSession(
        hosted,
        body.occurrenceId,
        actor.userId,
      );
      return {
        target: { kind: "AppointmentOccurrence", id: body.occurrenceId },
        correlationId: `class:${params.classId}`,
        after: {
          misses: result.misses,
          exitRight: result.exitRight,
          makeUpBy: result.makeUpBy.toISOString(),
        },
        response: { result },
      };
    },
  },
);
