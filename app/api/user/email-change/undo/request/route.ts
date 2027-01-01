import type { NextRequest, NextResponse } from "next/server";
import { requestEmailChangeUndo } from "@/lib/auth/email-change";
import { emailChangeBodySchema } from "@/lib/auth/email-change-contract";
import {
  badRequest,
  emailChangeAnswer,
  emailChangeFailed,
  sendingStoppedAnswer,
} from "@/lib/auth/email-change-response";
import {
  applyRateLimit,
  emailChangeUndoLimiter,
  getClientIp,
} from "@/lib/rate-limit";

/**
 * POST /api/user/email-change/undo/request — signed out, because the old address no longer signs in.
 * It answers the same for every address and mails a link only to one that was replaced.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const limited = await applyRateLimit(
      emailChangeUndoLimiter,
      `request:${getClientIp(req)}`,
    );
    if (limited) return limited;
    const parsed = emailChangeBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) return badRequest("Enter a valid email address.");
    const stopped = await sendingStoppedAnswer();
    if (stopped) return stopped;

    requestEmailChangeUndo(parsed.data.email);
    return emailChangeAnswer(null);
  } catch (error) {
    return emailChangeFailed(error, "email-change-undo-request");
  }
}
