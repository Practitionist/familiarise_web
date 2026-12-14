import { returnSessionToPlan } from "@/lib/booking/session-return";
import { planSessionDoor } from "@/lib/booking/plan-session-door";
import { SessionReturnSchema } from "@/schemas/appointments";

/**
 * POST — the consultee returns one live subscription session to the plan
 * (D8/D9). A repeated `Idempotency-Key` replays the first answer.
 */
export const POST = planSessionDoor({
  op: "session-return",
  schema: SessionReturnSchema,
  act: ({ appointmentId, occurrenceId, actor }) =>
    returnSessionToPlan({
      appointmentId,
      occurrenceId,
      actorUserId: actor.id,
      learnerProfileId: actor.learnerProfileId ?? null,
    }),
});
