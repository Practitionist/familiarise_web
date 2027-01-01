import { APIError } from "better-auth/api";
import { headers } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { requireApiAuth } from "@/lib/auth-helpers";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { applyRateLimit, reauthLimiter } from "@/lib/rate-limit";
import { AUTH_ERROR_COPY } from "@/lib/labels/auth-errors";
import { recordReauthentication } from "@/lib/auth/record-reauthentication";
import { stageSecurityEvent } from "@/lib/auth/stage-security-event";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  isTwoFactorLocked,
  recordTwoFactorFailure,
  resetTwoFactorFailures,
} from "@/lib/auth/two-factor-lockout";
import { TWO_FACTOR_SECRET_UNREADABLE } from "@/lib/auth/two-factor-policy";

const CODE_NEEDED = "Enter the 6-digit code from your authenticator app.";

const bodySchema = z.object({
  password: z.string().min(1).max(128),
  totpCode: z
    .string()
    .trim()
    .regex(/^\d{6}$/)
    .optional(),
});

function refuse(status: number, code: string, error: string) {
  return NextResponse.json({ error, code }, { status });
}

/**
 * Counts a wrong step-up code. The one that locks the account stages its notice with the lock;
 * an outbox fault never costs the count, which is then written alone.
 */
async function countWrongCode(userId: string): Promise<void> {
  try {
    const notice = await prisma.$transaction(async (tx) => {
      const lockedUntil = await recordTwoFactorFailure(tx, userId);
      return lockedUntil
        ? stageSecurityEvent(tx, userId, {
            kind: "two-factor-locked",
            lockedUntil,
          })
        : null;
    });
    if (notice) await flushNotificationsAfter(notice, "two-factor-locked");
  } catch (error) {
    reportSentryError(error, {
      subsystem: "auth",
      op: "step-up-lockout-notice",
      level: "warning",
    });
    await recordTwoFactorFailure(prisma, userId);
  }
}

/**
 * POST /api/user/reauthenticate — re-proves the signed-in user and stamps
 * `reauthenticatedAt` on the current session (lib/auth/step-up.ts). Operators
 * give the password and an authenticator code; a passkey step-up is a fresh
 * passkey sign-in instead, which mints a session that is fresh by creation.
 */
export async function POST(req: NextRequest) {
  const authResult = await requireApiAuth({ expectUser: true });
  if (authResult.error) return authResult.error;
  const { session, user } = authResult.session;

  const limited = await applyRateLimit(reauthLimiter, user.id);
  if (limited) return limited;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const onlyTheCode = parsed.error.issues.every(
      (issue) => issue.path[0] === "totpCode",
    );
    return onlyTheCode
      ? refuse(400, "TOTP_REQUIRED", CODE_NEEDED)
      : refuse(400, "INVALID_BODY", "Enter your password.");
  }
  const { password, totpCode } = parsed.data;

  const credential = await prisma.account.findFirst({
    where: { userId: user.id, providerId: "credential" },
    select: { id: true },
  });
  if (!credential) {
    return refuse(409, "NO_PASSWORD", "Sign in again to continue.");
  }

  const operator = isBackofficeRole(user.role);
  if (operator && !totpCode) {
    return refuse(400, "TOTP_REQUIRED", CODE_NEEDED);
  }

  const requestHeaders = await headers();
  try {
    await auth.api.verifyPassword({
      body: { password },
      headers: requestHeaders,
    });
  } catch (err) {
    if (err instanceof APIError) {
      return refuse(400, "INVALID_PASSWORD", "That password is not correct.");
    }
    throw err;
  }

  if (operator && totpCode) {
    // The plugin does not count codes checked with a live session; this does.
    if (await isTwoFactorLocked(prisma, user.id)) {
      return refuse(
        429,
        "ACCOUNT_TEMPORARILY_LOCKED",
        "Too many incorrect codes. Try again in 15 minutes.",
      );
    }
    try {
      await auth.api.verifyTOTP({
        body: { code: totpCode },
        headers: requestHeaders,
      });
    } catch (err) {
      if (err instanceof APIError) {
        // No code can be right here, so it must not count toward the lockout.
        if (err.body?.code === TWO_FACTOR_SECRET_UNREADABLE) {
          const { title, description } =
            AUTH_ERROR_COPY.TWO_FACTOR_SECRET_UNREADABLE;
          return refuse(
            422,
            TWO_FACTOR_SECRET_UNREADABLE,
            `${title}. ${description}`,
          );
        }
        // Nothing to check the code against, so nothing to count either.
        if (err.body?.code === "TOTP_NOT_ENABLED") {
          const { title, description } = AUTH_ERROR_COPY.TOTP_NOT_ENABLED;
          return refuse(409, "TOTP_NOT_ENABLED", `${title}. ${description}`);
        }
        await countWrongCode(user.id);
        return refuse(400, "INVALID_CODE", "That code is not correct.");
      }
      throw err;
    }
    await resetTwoFactorFailures(prisma, user.id);
  }

  if (!(await recordReauthentication(session.id, user.id))) {
    return refuse(401, "SESSION_EXPIRED", "Your session ended. Sign in again.");
  }
  return NextResponse.json({ ok: true });
}
