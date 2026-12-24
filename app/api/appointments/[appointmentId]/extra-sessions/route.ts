import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { withIdempotency } from "@/lib/api/idempotency";
import { requireApiAuth, resolveEventHostActor } from "@/lib/auth-helpers";
import {
  answerClassMove,
  extraParentOrRefusal,
} from "@/lib/booking/class-move-route";
import {
  addExtraSession,
  readExtraSessions,
} from "@/lib/booking/extra-session-doors";
import { readExtraParent } from "@/lib/booking/extra-session-parent";
import { SOLD_LEARNER_SEAT } from "@/lib/booking/extra-session-seats";
import prisma from "@/lib/prisma";
import { loadRecordingViews } from "@/lib/stream/recording-slots";
import { getViewerZone } from "@/lib/time/viewer-zone-server";

const BodySchema = z.object({
  startsAt: z.string().datetime(),
  minutes: z.number().int().positive(),
});

type Params = Promise<{ appointmentId: string }>;

const notFound = () =>
  NextResponse.json({ error: "Booking not found" }, { status: 404 });

/**
 * GET — the free extra sessions of a class or mentorship in time order, cancelled
 * ones included, with how many it may have and has used. For its host side and its
 * learners; anyone else gets the same 404 as a booking that does not exist.
 */
export async function GET(_request: Request, { params }: { params: Params }) {
  const { appointmentId } = await params;
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const parent = await readExtraParent(appointmentId);
  if (!parent) return notFound();
  const seat = await prisma.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      userId: auth.session.user.id,
      ...SOLD_LEARNER_SEAT,
    },
    select: { id: true },
  });
  if (
    !seat &&
    !(await resolveEventHostActor(auth.session, parent.kind, parent.eventId))
  ) {
    return notFound();
  }
  const { extras, ...use } = await readExtraSessions(prisma, parent);
  // The same rule as the recordings page, so a link here always opens something to play.
  const views = await loadRecordingViews(
    extras.filter((extra) => extra.endsAt < new Date()).map(({ id }) => id),
    auth.session.user.id,
    new Date(),
    new Set(["EXTRA_SESSION"]),
  );
  return NextResponse.json(
    {
      ...use,
      extras: extras.map((extra) => ({
        ...extra,
        hasRecording:
          views
            .get(extra.id)
            ?.view.slots.some((slot) => slot.parts.length > 0) ?? false,
      })),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

/** POST { startsAt, minutes } — the host adds one free extra session to a sold class or mentorship and its learners are told. */
export async function POST(
  request: NextRequest,
  { params }: { params: Params },
) {
  const { appointmentId } = await params;
  const gate = await extraParentOrRefusal(appointmentId);
  if ("refusal" in gate) return gate.refusal;
  const userId = gate.session.user.id;
  return await withIdempotency(
    request,
    // The same time again answers with the extra already there and writes nothing.
    {
      scope: `booking.extra-sessions:${appointmentId}`,
      userId,
      rerunSafe: true,
    },
    (rawBody) =>
      answerClassMove(
        {
          appointmentId,
          userId,
          op: "extra-session-add",
          failed: "Couldn't add the extra session. Try again in a moment.",
        },
        async () => {
          const body = BodySchema.safeParse(rawBody);
          if (!body.success) {
            return NextResponse.json(
              {
                error:
                  "Send the start time (ISO 8601) and the length in minutes.",
              },
              { status: 400 },
            );
          }
          return NextResponse.json(
            await addExtraSession({
              parent: gate.parent,
              startsAt: new Date(body.data.startsAt),
              minutes: body.data.minutes,
              actorUserId: userId,
              viewer: await getViewerZone(),
            }),
          );
        },
      ),
  );
}
