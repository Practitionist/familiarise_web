import type { NextRequest, NextResponse } from "next/server";
import { undoEmailChange } from "@/lib/auth/email-change";
import {
  EMAIL_CHANGE_REFUSALS,
  emailChangeUndoBodySchema,
} from "@/lib/auth/email-change-contract";
import {
  badRequest,
  emailChangeAnswer,
  emailChangeFailed,
} from "@/lib/auth/email-change-response";
import {
  applyRateLimit,
  emailChangeUndoLimiter,
  getClientIp,
} from "@/lib/rate-limit";

/** POST /api/user/email-change/undo — the single-use token mailed to the old address is the key. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const limited = await applyRateLimit(
      emailChangeUndoLimiter,
      `undo:${getClientIp(req)}`,
    );
    if (limited) return limited;
    const parsed = emailChangeUndoBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) {
      return badRequest(EMAIL_CHANGE_REFUSALS.UNDO_LINK_INVALID.error);
    }
    const answer = await undoEmailChange(parsed.data.token);
    if (typeof answer === "string") return emailChangeAnswer(answer);
    return emailChangeAnswer(null, answer ?? {});
  } catch (error) {
    return emailChangeFailed(error, "email-change-undo");
  }
}
