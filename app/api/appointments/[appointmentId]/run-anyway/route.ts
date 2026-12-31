import { NextResponse } from "next/server";

import { requireApiAuth, resolveEventHostActor } from "@/lib/auth-helpers";
import { answerClassMove } from "@/lib/booking/class-move-route";
import { confirmMinSeats } from "@/lib/booking/min-seats";
import prisma from "@/lib/prisma";

/**
 * POST — the host runs a webinar or class that sold fewer seats than their
 * minimum. It only ever moves an asked event to confirmed, so it needs no body.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const { appointmentId } = await params;
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: { webinarId: true, classId: true },
  });
  const kind = appointment?.webinarId ? "webinar" : "class";
  const eventId = appointment?.webinarId ?? appointment?.classId;
  const host = eventId
    ? await resolveEventHostActor(auth.session, kind, eventId)
    : null;
  if (!eventId || (host !== "expert" && host !== "host-org")) {
    return NextResponse.json({ error: "Event not found" }, { status: 404 });
  }
  return answerClassMove(
    {
      appointmentId,
      userId: auth.session.user.id,
      op: "run-anyway",
      failed: "Couldn't save your decision. Try again in a moment.",
    },
    async () => {
      if (await confirmMinSeats(prisma, { kind, eventId }, new Date())) {
        return NextResponse.json({ confirmed: true });
      }
      return NextResponse.json(
        {
          error:
            "There is nothing to decide for this event any more. Refresh to see where it stands.",
          code: "MIN_SEATS_SETTLED",
        },
        { status: 409 },
      );
    },
  );
}
