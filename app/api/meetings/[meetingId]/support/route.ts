import { NextResponse } from "next/server";

import { guardMeetingRoute } from "@/lib/meetings/route-guard";
import prisma from "@/lib/prisma";
import { meetingStageLimiter } from "@/lib/rate-limit";
import { caseKeyOf } from "@/lib/support/case-key";
import { PERSONA_PROFILE_SELECT, personaProfileIds } from "@/lib/auth/personas";

/**
 * GET /api/meetings/[meetingId]/support — this booking's support request page
 * in the caller's own dashboard: the host's expert tree, an attendee's client tree.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  const guard = await guardMeetingRoute(
    params,
    "admit to",
    meetingStageLimiter,
  );
  if (!guard.ok) return guard.response;
  const appointmentId = guard.access.appointment?.id;
  if (!appointmentId) {
    return NextResponse.json(
      { error: "This room has no booking to report on." },
      { status: 404 },
    );
  }
  const user = await prisma.user
    .findUnique({
      where: { id: guard.userId },
      select: PERSONA_PROFILE_SELECT,
      relationLoadStrategy: "join",
    })
    .then((row) => row && personaProfileIds(row));
  const key = caseKeyOf({ kind: "booking", id: appointmentId });
  const tree =
    guard.access.role === "host" && user?.expertProfileId
      ? `/dashboard/consultant/${user.expertProfileId}`
      : user?.learnerProfileId
        ? `/dashboard/consultee/${user.learnerProfileId}`
        : user?.expertProfileId
          ? `/dashboard/consultant/${user.expertProfileId}`
          : null;
  if (!tree) {
    return NextResponse.json(
      { error: "Open support from your dashboard." },
      { status: 404 },
    );
  }
  return NextResponse.json({ href: `${tree}/support/requests/${key}` });
}
