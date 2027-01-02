import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { withIdempotency } from "@/lib/api/idempotency";
import {
  answerClassMove,
  hostedClassOrRefusal,
} from "@/lib/booking/class-move-route";
import {
  addClassSessions,
  readClassDatesToAdd,
} from "@/lib/booking/class-session-add";
import { MOVES_SHOWN } from "@/lib/booking/session-moves";
import { getViewerZone } from "@/lib/time/viewer-zone-server";

// A notice lists at most this many dates, and it must name every one.
const BodySchema = z.object({
  starts: z.array(z.string().datetime()).min(1).max(MOVES_SHOWN),
});

/** GET: what the host's "Add dates" opens with, for the same people who may add them. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  const { appointmentId } = await params;
  const gate = await hostedClassOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  return NextResponse.json(await readClassDatesToAdd(gate.hosted), {
    headers: { "Cache-Control": "private, no-store" },
  });
}

/**
 * POST { starts: [ISO 8601] } — give sessions of a sold class that have no date
 * yet their dates, all or none, with one notice naming every one.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  const { appointmentId } = await params;
  const gate = await hostedClassOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  const userId = gate.session.user.id;
  return await withIdempotency(
    request,
    // The same list again answers the first add and writes nothing.
    { scope: `class.add-sessions:${appointmentId}`, userId, rerunSafe: true },
    (rawBody) =>
      answerClassMove(
        {
          appointmentId,
          userId,
          op: "class-session-add",
          failed: "Couldn't add the dates. Try again in a moment.",
        },
        async () => {
          const body = BodySchema.safeParse(rawBody);
          if (!body.success) {
            return NextResponse.json(
              {
                error: `Send one to ${MOVES_SHOWN} new start times (ISO 8601).`,
              },
              { status: 400 },
            );
          }
          const lost: { response: NextResponse | null } = { response: null };
          const answer = await addClassSessions({
            hosted: gate.hosted,
            starts: body.data.starts.map((start) => new Date(start)),
            actorUserId: userId,
            viewer: await getViewerZone(),
            stillHost: async () => {
              const again = await hostedClassOrRefusal(appointmentId);
              if ("refusal" in again) lost.response = again.refusal ?? null;
              return lost.response === null;
            },
          });
          return lost.response ?? NextResponse.json(answer);
        },
      ),
  );
}
