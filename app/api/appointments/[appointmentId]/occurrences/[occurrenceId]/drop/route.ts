import { dropSessionToPlan } from "@/lib/booking/session-drop";
import { planSessionDoor } from "@/lib/booking/plan-session-door";
import { SessionDropSchema } from "@/schemas/appointments";

/**
 * POST — the plan's expert drops one upcoming session back to the plan ("I
 * can't make this session"). A repeated `Idempotency-Key` replays the first answer.
 */
export const POST = planSessionDoor({
  op: "session-drop",
  schema: SessionDropSchema,
  act: ({ appointmentId, occurrenceId, actor, body }) =>
    dropSessionToPlan({
      appointmentId,
      occurrenceId,
      actorUserId: actor.id,
      expertProfileId: actor.expertProfileId ?? null,
      acceptsStrike: body.acceptsStrike,
    }),
});
