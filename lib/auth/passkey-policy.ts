import type { GenericEndpointContext } from "better-auth";
import { APIError, getSessionFromCtx, isAPIError } from "better-auth/api";
import type { PasskeyOptions } from "@better-auth/passkey";
import { z } from "zod";
import prisma from "@/lib/prisma";
import type { AuthHookContext } from "@/lib/auth/security-event-hook";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { authUserFields } from "@/lib/auth/step-up";

const PASSKEY_OPERATORS_ONLY = {
  message:
    "Passkeys are available to staff who have set up an authenticator app.",
  code: "PASSKEY_OPERATORS_ONLY",
};

const USER_VERIFICATION_REQUIRED = {
  message: "Unlock your passkey with your device PIN or biometrics.",
  code: "PASSKEY_USER_VERIFICATION_REQUIRED",
};

const SESSION_ENDED = {
  message: "Your session ended before the passkey was saved. Sign in again.",
  code: "SESSION_EXPIRED",
};

const registeredPasskey = z.object({ id: z.string(), userId: z.string() });

function isEnrolledOperator(user: unknown): boolean {
  const parsed = authUserFields.safeParse(user);
  return (
    parsed.success &&
    isBackofficeRole(parsed.data.role) &&
    parsed.data.twoFactorEnabled === true
  );
}

/**
 * `hooks.before` on passkey registration. TOTP stays the recovery factor, so
 * only an operator who has enrolled it may add a passkey, and registration
 * never mints a session.
 */
export async function assertOperatorMayRegisterPasskey(
  ctx: GenericEndpointContext,
): Promise<void> {
  if (
    ctx.path !== "/passkey/generate-register-options" &&
    ctx.path !== "/passkey/verify-registration"
  ) {
    return;
  }
  if (ctx.path === "/passkey/verify-registration" && ctx.body?.createSession) {
    throw new APIError("BAD_REQUEST", PASSKEY_OPERATORS_ONLY);
  }
  const current = await getSessionFromCtx(ctx);
  if (!isEnrolledOperator(current?.user)) {
    throw new APIError("FORBIDDEN", PASSKEY_OPERATORS_ONLY);
  }
}

/**
 * `hooks.after` on passkey registration: a passkey whose session ended while it was being saved is removed again.
 * A two-factor reset locks the User row first, so this waits for one under way; a later one removes it itself.
 */
export async function refusePasskeyOfEndedSession(
  ctx: AuthHookContext,
): Promise<void> {
  const { returned, session } = ctx.context;
  if (
    ctx.path !== "/passkey/verify-registration" ||
    isAPIError(returned) ||
    returned instanceof Error
  ) {
    return;
  }
  const { id, userId } = registeredPasskey.parse(returned);
  let live = false;
  try {
    await prisma.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR SHARE`;
    live =
      session !== null &&
      (await prisma.session.count({
        where: { id: session.session.id, userId },
      })) === 1;
  } finally {
    if (!live) await prisma.passkey.deleteMany({ where: { id, userId } });
  }
  if (!live) throw new APIError("UNAUTHORIZED", SESSION_ENDED);
}

/**
 * Plugin options for operator passkeys: the relying party is BETTER_AUTH_URL,
 * every ceremony must verify the user, and a passkey sign-in is refused once
 * its owner is no longer an enrolled operator.
 */
export function operatorPasskeyOptions(
  baseURL: string | undefined,
): PasskeyOptions {
  const origin = baseURL ? new URL(baseURL).origin : null;
  return {
    rpName: "Familiarise",
    rpID: origin ? new URL(origin).hostname : undefined,
    origin,
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
    registration: {
      afterVerification: ({ verification }) => {
        if (!verification.registrationInfo?.userVerified) {
          throw new APIError("BAD_REQUEST", USER_VERIFICATION_REQUIRED);
        }
      },
    },
    authentication: {
      afterVerification: async ({ ctx, verification }) => {
        if (!verification.authenticationInfo.userVerified) {
          throw new APIError("UNAUTHORIZED", USER_VERIFICATION_REQUIRED);
        }
        const passkey = await ctx.context.adapter.findOne<{ userId: string }>({
          model: "passkey",
          where: [
            {
              field: "credentialID",
              value: verification.authenticationInfo.credentialID,
            },
          ],
        });
        const owner = passkey
          ? await ctx.context.internalAdapter.findUserById(passkey.userId)
          : null;
        if (!isEnrolledOperator(owner)) {
          throw new APIError("FORBIDDEN", PASSKEY_OPERATORS_ONLY);
        }
      },
    },
  };
}
