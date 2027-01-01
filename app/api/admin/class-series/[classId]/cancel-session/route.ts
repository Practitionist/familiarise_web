import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { hostedForClass } from "@/lib/backoffice/class-doors";
import { decideWithinStaffLimit } from "@/lib/backoffice/session-refund-limit";
import { cancelClassSession } from "@/lib/booking/class-sessions";

/**
 * Cancels one future session on the host's behalf (a miss) for every attendee, so CANCEL is typed. Every seat that gets
 * no make-up is refunded for it, which counts toward a staff member's refund limits.
 */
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
    run: async ({ params, body, actor }, recordIntent) => {
      const hosted = await hostedForClass(params.classId);
      const { occurrenceId } = body;
      const { result, release } = await decideWithinStaffLimit(
        { actor, recordIntent },
        { occurrenceId, decision: "CANCEL_SESSION" },
        (assertInTx) =>
          cancelClassSession(hosted, occurrenceId, actor.userId, assertInTx),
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
        afterCommit: release,
      };
    },
  },
);
