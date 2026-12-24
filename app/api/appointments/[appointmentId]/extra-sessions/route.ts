import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { withIdempotency } from "@/lib/api/idempotency";
import { requireApiAuth, resolveEventHostActor } from "@/lib/auth-helpers";
import {
  addClassExtraSession,
  readClassExtraSessions,
} from "@/lib/booking/class-extra-session";
import {
  answerClassMove,
  hostedClassOrRefusal,
} from "@/lib/booking/class-move-route";
import { readHostedClass } from "@/lib/booking/class-sessions";
import { SOLD_LEARNER_SEAT } from "@/lib/booking/extra-session-seats";
import prisma from "@/lib/prisma";
import { loadRecordingViews } from "@/lib/stream/recording-slots";
import { getViewerZone } from "@/lib/time/viewer-zone-server";

const BodySchema = z.object({
  startsAt: z.string().datetime(),
  minutes: z.number().int().positive(),
});

type Params = Promise<{ appointmentId: string }>;

const classNotFound = () =>
  NextResponse.json({ error: "Class not found" }, { status: 404 });

/**
 * GET — the class's free extra sessions in time order, cancelled ones included,
 * with how many it may have and has used. For the host side and the class's
 * learners; anyone else gets the same 404 as a class that does not exist.
 */
export async function GET(_request: Request, { params }: { params: Params }) {
  const { appointmentId } = await params;
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const hosted = await readHostedClass(appointmentId);
  if (!hosted.found) return classNotFound();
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
    !(await resolveEventHostActor(auth.session, "class", hosted.cls.id))
  ) {
    return classNotFound();
  }
  const { extras, ...use } = await readClassExtraSessions(
    prisma,
    appointmentId,
  );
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

/** POST { startsAt, minutes } — the host adds one free extra session to a sold class and its learners are told. */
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
    // The same time again answers with the extra already there and writes nothing.
    { scope: `class.extra-sessions:${appointmentId}`, userId, rerunSafe: true },
    (rawBody) =>
      answerClassMove(
        {
          appointmentId,
          userId,
          op: "class-extra-add",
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
            await addClassExtraSession({
              hosted: gate.hosted,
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
