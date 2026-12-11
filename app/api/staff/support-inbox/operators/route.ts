/**
 * GET /api/staff/support-inbox/operators: every account a case can be assigned
 * to, id and name only, unpaged, for the assignee pickers.
 */

import { NextResponse } from "next/server";

import { supportError } from "@/lib/api/support-http";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readAssignableOperators } from "@/lib/support/case-read";

export async function GET() {
  const auth = await requireBackofficeSurface("tickets.manage");
  if (auth.error) return auth.error;
  try {
    return NextResponse.json(
      { operators: await readAssignableOperators() },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: "staff.support-inbox", action: "operators" },
    });
  }
}
