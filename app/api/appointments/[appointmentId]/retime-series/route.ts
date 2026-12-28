import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { withIdempotency } from "@/lib/api/idempotency";
import {
  answerClassMove,
  hostedClassOrRefusal,
} from "@/lib/booking/class-move-route";
import {
  movableClassSessions,
  retimeClassSeries,
} from "@/lib/booking/class-retime";
import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { MAX_ALLOCATION_SLOTS } from "@/schemas/slotAllocation/validationSchemas";

const BodySchema = z.object({
  starts: z.array(z.string().datetime()).min(1).max(MAX_ALLOCATION_SLOTS),
});

type Params = Promise<{ appointmentId: string }>;

/**
 * GET — how many upcoming sessions a series move would touch (those at least
 * 24 hours away) and how long each is, so the host's picker asks for exactly
 * that many times.
 */
export async function GET(_request: Request, { params }: { params: Params }) {
  const { appointmentId } = await params;
  const gate = await hostedClassOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  const movable = await movableClassSessions(appointmentId);
  return NextResponse.json(movable, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

/**
 * POST { starts } — move every class session at least 24 hours away to the
 * given starts, in order. Attendees are told and may leave with a full
 * refund until `retimeDeadlineAt`; nobody's exit-right count changes. A repeated
 * `Idempotency-Key` replays the first answer instead of moving twice.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Params },
) {
  const { appointmentId } = await params;
  const gate = await hostedClassOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  return await withIdempotency(
    request,
    {
      scope: `class.retime-series:${appointmentId}`,
      userId: gate.session.user.id,
      // The move records the operation's id, so a second run answers as the first did and moves nothing.
      rerunSafe: true,
    },
    (rawBody, operationId) =>
      answerClassMove(
        {
          appointmentId,
          userId: gate.session.user.id,
          op: "class-series-retime",
        },
        async () => {
          const body = BodySchema.safeParse(rawBody);
          if (!body.success) {
            return NextResponse.json(
              { error: "Send the new start times as ISO 8601 strings." },
              { status: 400 },
            );
          }
          return NextResponse.json(
            await retimeClassSeries({
              hosted: gate.hosted,
              starts: body.data.starts.map((iso) => new Date(iso)),
              actorUserId: gate.session.user.id,
              viewer: await getViewerZone(),
              operationId,
            }),
          );
        },
      ),
  );
}
