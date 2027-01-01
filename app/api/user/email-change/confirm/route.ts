import type { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth-helpers";
import { confirmEmailChange } from "@/lib/auth/email-change";
import { emailChangeConfirmBodySchema } from "@/lib/auth/email-change-contract";
import {
  badRequest,
  emailChangeAnswer,
  emailChangeFailed,
} from "@/lib/auth/email-change-response";
import { requireFreshSession } from "@/lib/auth/step-up";

/** POST /api/user/email-change/confirm — the code proves the address; the account moves and every session ends. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireApiAuth({ expectUser: true });
    if (auth.error) return auth.error;
    const stale = requireFreshSession(auth.session);
    if (stale) return stale;

    const parsed = emailChangeConfirmBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) return badRequest("Enter the 6-digit code.");

    return emailChangeAnswer(
      await confirmEmailChange(auth.session.user.id, parsed.data.code),
    );
  } catch (error) {
    return emailChangeFailed(error, "email-change-confirm");
  }
}
