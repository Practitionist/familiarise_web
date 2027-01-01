import { OccurrenceOutcome } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  assertGroupVoidConfirmed,
  readVoidImpact,
} from "@/lib/backoffice/group-void";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { decideWithinStaffLimit } from "@/lib/backoffice/session-refund-limit";
import { typedConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { overturnSessionOutcome } from "@/lib/backoffice/session-outcomes";

/** How many paid seats a void of this session refunds or leaves to a person, for the dialogs that ask REFUND. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ occurrenceId: string }> },
) {
  const auth = await requireBackofficeSurface("classSeries.support");
  if (auth.error) return auth.error;
  const { occurrenceId } = await params;
  const malformed = malformedIdResponse(occurrenceId);
  if (malformed) return malformed;
  const impact = await readVoidImpact(occurrenceId);
  return impact
    ? NextResponse.json(impact, { headers: { "Cache-Control": "no-store" } })
    : NextResponse.json({ error: "No such session." }, { status: 404 });
}

/**
 * Overturn one past session's outcome (D7: a learner who could
 * not get in; an INCONCLUSIVE verdict decided by a human). Refused once a
 * void's make-up or refund has happened; runs under the appointment lock.
 * What it can refund counts toward a staff member's refund limits.
 */
export const POST = withOpsAction(
  "classSeries.support",
  "session.set-outcome",
  { outcome: z.nativeEnum(OccurrenceOutcome), ...typedConfirmShape },
  {
    mode: "gateway",
    target: ({ params }) => ({
      kind: "AppointmentOccurrence",
      id: params.occurrenceId,
    }),
    run: async ({ params, body, actor }, recordIntent) => {
      const occurrenceId = params.occurrenceId;
      const { outcome } = body;
      const { result, release } = await decideWithinStaffLimit(
        { actor, recordIntent },
        { occurrenceId, decision: outcome },
        (assertInTx) =>
          overturnSessionOutcome({
            occurrenceId,
            outcome,
            actorUserId: actor.userId,
            assertInTx,
          }),
      );
      return {
        target: { kind: "AppointmentOccurrence", id: occurrenceId },
        correlationId: `session:${occurrenceId}`,
        before: result.before,
        after: result.after,
        response: { result: result.after },
        afterCommit: release,
      };
    },
  },
  {
    // Voiding a class or webinar session, or confirming its void, can refund every seat.
    precheck: ({ params, body }) =>
      assertGroupVoidConfirmed({
        occurrenceId: params.occurrenceId,
        outcome: body.outcome,
        confirm: body.confirm,
      }),
  },
);
