/**
 * GET /api/admin/incidents/affected?startsAt=&endsAt=: the sessions an outage
 * in that window would touch, counted before an admin declares it. Changes
 * nothing; gated like the declare door.
 */
import { NextResponse, type NextRequest } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readIncidentReach } from "@/lib/backoffice/incidents-read";
import { incidentWindowSchema } from "@/lib/booking/platform-incidents";

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("incidents.declare");
  if (auth.error) return auth.error;
  const window = incidentWindowSchema(new Date()).safeParse({
    startsAt: req.nextUrl.searchParams.get("startsAt") ?? undefined,
    endsAt: req.nextUrl.searchParams.get("endsAt") ?? undefined,
  });
  if (!window.success) {
    return NextResponse.json(
      {
        error: window.error.issues[0]?.message ?? "Invalid window.",
        code: "INVALID_WINDOW",
      },
      { status: 400 },
    );
  }
  return NextResponse.json(await readIncidentReach(window.data), {
    headers: { "Cache-Control": "no-store" },
  });
}
