import { NextResponse } from "next/server";
import { z } from "zod";

import {
  forbiddenResponse,
  isPrivileged,
  requireApiAuth,
} from "@/lib/auth-helpers";
import { openHoursFit } from "@/lib/booking/feasibility";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";

const QuerySchema = z.object({
  sessionMinutes: z.coerce.number().int().min(30).max(480),
});

/** How many sessions of one length the expert's open hours hold in a week, for their 1:1 editors. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ consultantId: string }> },
) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const { consultantId } = await params;
  const { user } = auth.session;
  if (user.expertProfileId !== consultantId && !isPrivileged(user.role)) {
    return forbiddenResponse();
  }
  const query = QuerySchema.safeParse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  if (!query.success) {
    return NextResponse.json(
      { error: "Send a session length in minutes." },
      { status: 400 },
    );
  }
  try {
    return NextResponse.json(
      await openHoursFit(prisma, {
        expertProfileId: consultantId,
        sessionMinutes: query.data.sessionMinutes,
      }),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    reportSentryError(error, { subsystem: "plans", op: "open-hours" });
    return NextResponse.json(
      { error: "Couldn't read your open hours" },
      { status: 500 },
    );
  }
}
