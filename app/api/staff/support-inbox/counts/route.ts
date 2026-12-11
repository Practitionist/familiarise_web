/**
 * GET /api/staff/support-inbox/counts: the count beside every inbox tab and
 * chip, each counted by the predicate its list uses.
 */

import { NextResponse } from "next/server";

import { supportError } from "@/lib/api/support-http";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readInboxCounts } from "@/lib/support/case-read";

export async function GET() {
  const auth = await requireBackofficeSurface("tickets.manage");
  if (auth.error) return auth.error;
  try {
    return NextResponse.json(
      { counts: await readInboxCounts(auth.session.user.id) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: "staff.support-inbox", action: "counts" },
    });
  }
}
