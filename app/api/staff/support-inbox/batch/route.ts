/**
 * POST /api/staff/support-inbox/batch: one inbox action (assign, set priority,
 * close) on up to 25 cases. Each case goes through the single-case write and
 * answers with its own outcome.
 */

import { NextResponse, type NextRequest } from "next/server";

import { supportError } from "@/lib/api/support-http";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { isFreshSession } from "@/lib/auth/step-up";
import { runInboxBatch } from "@/lib/support/case-batch";
import { inboxBatchSchema } from "@/schemas/backoffice/support-inbox";

const ROUTE = "staff.support-inbox.batch";

export async function POST(req: NextRequest) {
  const auth = await requireBackofficeSurface("tickets.manage");
  if (auth.error) return auth.error;
  const parsed = inboxBatchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return supportError({
      status: 400,
      code: "VALIDATION_FAILED",
      detail: parsed.error.flatten(),
      context: { route: ROUTE },
    });
  }
  try {
    const results = await runInboxBatch(parsed.data, {
      id: auth.session.user.id,
      actorRole: String(auth.session.user.role ?? "UNKNOWN"),
      freshSession: isFreshSession(auth.session.session),
    });
    return NextResponse.json(
      { results },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: ROUTE, action: parsed.data.action.type },
    });
  }
}
