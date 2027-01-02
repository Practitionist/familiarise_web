import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { withIdempotency } from "@/lib/api/idempotency";
import { requireApiAuth, resolveEventHostActor } from "@/lib/auth-helpers";
import {
  answerClassMove,
  hostedClassOrRefusal,
} from "@/lib/booking/class-move-route";
import { moveClassSessions } from "@/lib/booking/class-session-move";
import { readHostedClass } from "@/lib/booking/class-sessions";
import {
  readAddedSessions,
  readMovedSessions,
  readSeatAddedSessions,
  readSeatMovedSessions,
} from "@/lib/booking/moved-session-share";
import { readSeatOrder } from "@/lib/booking/seat-session-refund";
import { MOVES_SHOWN } from "@/lib/booking/session-moves";
import prisma from "@/lib/prisma";
import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

// A notice names at most this many moves, and it must name every one.
const BodySchema = z.object({
  moves: z
    .array(
      z.object({
        occurrenceId: z.string().uuid(),
        startsAt: z.string().datetime(),
      }),
    )
    .min(1)
    .max(MOVES_SHOWN),
});

type Params = Promise<{ appointmentId: string }>;

/**
 * GET — the class's sessions the host moved one by one, each with its old
 * start. A seat holder gets only those moved after they bought, with their own
 * share of each; the host side gets every one and no money. `added` is the same
 * for the dates the host added after the sale.
 */
export async function GET(_request: Request, { params }: { params: Params }) {
  const { appointmentId } = await params;
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const hosted = await readHostedClass(appointmentId);
  if (!hosted.found) {
    return NextResponse.json({ error: "Class not found" }, { status: 404 });
  }
  const order = await readSeatOrder(
    prisma,
    appointmentId,
    auth.session.user.id,
  );
  if (!order.seat) {
    const host = await resolveEventHostActor(
      auth.session,
      "class",
      hosted.cls.id,
    );
    if (!host) {
      return NextResponse.json({ error: "Class not found" }, { status: 404 });
    }
  }
  const sessions = order.seat
    ? await readSeatMovedSessions(prisma, appointmentId, order)
    : (await readMovedSessions(prisma, appointmentId)).map((s) => ({
        occurrenceId: s.id,
        ordinal: s.ordinal,
        movedFrom: s.movedFrom,
        share: null,
      }));
  const added = order.seat
    ? await readSeatAddedSessions(prisma, appointmentId, order)
    : (await readAddedSessions(prisma, appointmentId)).map((s) => ({
        occurrenceId: s.id,
        ordinal: s.ordinal,
        startsAt: s.startsAt,
        outsideUsualDays: s.outsidePromise,
        giveBackUntil: null,
        share: null,
      }));
  return NextResponse.json(withAmountCurrency({ sessions, added }), {
    headers: { "Cache-Control": "private, no-store" },
  });
}

/**
 * POST { moves: [{ occurrenceId, startsAt }] } — move the chosen sessions of a
 * sold class, all or none, with one notice naming every old and new time. Each
 * session moves once by this door.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Params },
) {
  const { appointmentId } = await params;
  const gate = await hostedClassOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  const userId = gate.session.user.id;
  return await withIdempotency(
    request,
    // The same list again answers the first move and writes nothing.
    { scope: `class.move-sessions:${appointmentId}`, userId, rerunSafe: true },
    (rawBody) =>
      answerClassMove(
        { appointmentId, userId, op: "class-session-move" },
        async () => {
          const body = BodySchema.safeParse(rawBody);
          if (!body.success) {
            return NextResponse.json(
              {
                error: `Send one to ${MOVES_SHOWN} sessions, each with its new start time (ISO 8601).`,
              },
              { status: 400 },
            );
          }
          return NextResponse.json(
            await moveClassSessions({
              hosted: gate.hosted,
              moves: body.data.moves.map((m) => ({
                occurrenceId: m.occurrenceId,
                startsAt: new Date(m.startsAt),
              })),
              actorUserId: userId,
              viewer: await getViewerZone(),
            }),
          );
        },
      ),
  );
}
