import type { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth-helpers";
import { requestEmailChange } from "@/lib/auth/email-change";
import { emailChangeBodySchema } from "@/lib/auth/email-change-contract";
import {
  badRequest,
  emailChangeAnswer,
  emailChangeFailed,
  sendingStoppedAnswer,
} from "@/lib/auth/email-change-response";
import { requireFreshSession } from "@/lib/auth/step-up";
import { applyRateLimit, emailChangeLimiter } from "@/lib/rate-limit";

/** POST /api/user/email-change — mails a code to the address the person wants to move to. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireApiAuth({ expectUser: true });
    if (auth.error) return auth.error;
    const stale = requireFreshSession(auth.session);
    if (stale) return stale;
    const userId = auth.session.user.id;

    const parsed = emailChangeBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) return badRequest("Enter a valid email address.");

    const limited = await applyRateLimit(emailChangeLimiter, userId);
    if (limited) return limited;
    const stopped = await sendingStoppedAnswer();
    if (stopped) return stopped;

    return emailChangeAnswer(
      await requestEmailChange(userId, parsed.data.email),
    );
  } catch (error) {
    return emailChangeFailed(error, "email-change-request");
  }
}
