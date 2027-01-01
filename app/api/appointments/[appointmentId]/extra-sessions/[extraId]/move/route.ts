import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { withIdempotency } from "@/lib/api/idempotency";
import {
  answerClassMove,
  extraParentOrRefusal,
} from "@/lib/booking/class-move-route";
import { moveExtraSession } from "@/lib/booking/extra-session-doors";
import { getViewerZone } from "@/lib/time/viewer-zone-server";

const BodySchema = z.object({ startsAt: z.string().datetime() });

/**
 * POST { startsAt } — the host moves an extra session at least 24 hours ahead,
 * under the limits of adding one. It stays the same extra at the same length,
 * and its learners are told the old and the new time.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ appointmentId: string; extraId: string }> },
) {
  const { appointmentId, extraId } = await params;
  const gate = await extraParentOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  const userId = gate.session.user.id;
  return await withIdempotency(
    request,
    // The move records the operation's id, so a second run answers as the first did and moves nothing.
    { scope: `booking.extra-session-move:${extraId}`, userId, rerunSafe: true },
    (rawBody, operationId) =>
      answerClassMove(
        {
          appointmentId,
          userId,
          op: "extra-session-move",
          failed: "Couldn't move the extra session. Try again in a moment.",
        },
        async () => {
          const body = BodySchema.safeParse(rawBody);
          if (!body.success) {
            return NextResponse.json(
              { error: "Send the new start time (ISO 8601)." },
              { status: 400 },
            );
          }
          return NextResponse.json(
            await moveExtraSession({
              parent: gate.parent,
              extraId,
              startsAt: new Date(body.data.startsAt),
              actorUserId: userId,
              viewer: await getViewerZone(),
              operationId,
            }),
          );
        },
      ),
  );
}
