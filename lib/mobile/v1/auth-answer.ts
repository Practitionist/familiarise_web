import { isAPIError } from "better-auth/api";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { SESSION_TOKEN_COOKIES } from "@/lib/auth/session-cookie-names";
import { throughSignInGate } from "@/lib/auth/sign-in-gate";
import { mobileJson } from "@/lib/mobile/v1/door";
import {
  MobileRefusal,
  accountSuspended,
  fieldRefusal,
  operatorWebOnly,
  sessionLookupFailed,
  unauthenticated,
} from "@/lib/mobile/v1/refusal";
import { tooMany } from "@/lib/mobile/v1/limits";
import { SignedInResponse, type MobileUser } from "@/schemas/mobile/v1/auth";

const RefusalBody = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
});

/** What Better Auth refused with, read once for every door. */
class AuthCallRefused {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly message: string | undefined,
    readonly retryAfter: string | null,
  ) {}
}

/**
 * Runs one `auth.api` call that was asked for a Response, and throws the v1
 * refusal when it was refused. A hook may throw or answer with a Response of its
 * own, so both are read here. Such a call skips the per-IP limiter, the captcha
 * and the origin check of `/api/auth`: the door has its own limits.
 */
export async function callAuth(
  run: () => Promise<Response>,
  refusalOf: (refused: AuthCallRefused) => MobileRefusal | null = () => null,
): Promise<Response> {
  let refused: AuthCallRefused;
  try {
    const response = await throughSignInGate(run);
    if (response.ok) return response;
    const body = RefusalBody.safeParse(await response.json().catch(() => null));
    refused = new AuthCallRefused(
      response.status,
      body.data?.code,
      body.data?.message,
      response.headers.get("X-Retry-After"),
    );
  } catch (error) {
    if (!isAPIError(error)) throw error;
    const body = RefusalBody.safeParse(error.body);
    refused = new AuthCallRefused(
      error.statusCode,
      body.data?.code,
      body.data?.message,
      null,
    );
  }
  throw refusalOf(refused) ?? refusalFor(refused);
}

const wrongCredentials = () =>
  new MobileRefusal({
    code: "INVALID_CREDENTIALS",
    httpStatus: 401,
    userMessage: "The email or the password is wrong.",
  });

function refusalFor(refused: AuthCallRefused): Error {
  const { status, code, message } = refused;
  if (status === 429) return tooMany("RATE_LIMITED", refused.retryAfter);
  switch (code) {
    // USER_NOT_FOUND: the account was erased while the sign-in ran.
    // PASSWORD_TOO_LONG: a new password is checked by the door, so this one was given as proof.
    case "INVALID_EMAIL_OR_PASSWORD":
    case "PASSWORD_TOO_LONG":
    case "USER_NOT_FOUND":
      return wrongCredentials();
    case "VERIFICATION_PASSWORD_MISMATCH":
      return new MobileRefusal({
        code: "INVALID_CREDENTIALS",
        httpStatus: 403,
        userMessage: "That is not the password this account signed up with.",
      });
    case "EMAIL_NOT_VERIFIED":
      return new MobileRefusal({
        code: "EMAIL_NOT_VERIFIED",
        httpStatus: 403,
        userMessage: "Confirm your email first. We sent you a new code.",
      });
    case "SIGN_IN_ENDED":
      return unauthenticated();
    case "BANNED_USER":
      return accountSuspended();
    case "OPERATOR_ACCOUNT_WEB_ONLY":
    case "STAFF_PASSWORD_SIGN_IN_ONLY":
      return operatorWebOnly();
    case "SSO_REQUIRED":
      return new MobileRefusal({
        code: "SSO_REQUIRED",
        httpStatus: 403,
        userMessage: message ?? "Your organisation has its own sign-in.",
      });
    case "INVALID_OTP":
      return new MobileRefusal({
        code: "INVALID_CODE",
        httpStatus: 422,
        userMessage: "That code is not right. Check it and try again.",
      });
    case "OTP_EXPIRED":
    case "TOO_MANY_ATTEMPTS":
      return new MobileRefusal({
        code: "CODE_EXPIRED",
        httpStatus: 422,
        userMessage: "That code no longer works. Ask for a new one.",
      });
    case "PASSWORD_COMPROMISED":
      return new MobileRefusal({
        code: "PASSWORD_COMPROMISED",
        httpStatus: 422,
        userMessage:
          "This password has appeared in a data breach. Choose a different password.",
      });
    case "NAME_INVALID":
      return fieldRefusal("name", message ?? "Check your name.");
    case "EMAIL_SENDING_STOPPED":
      return emailUnavailable();
    default:
      return new Error(
        `Better Auth refused a mobile door with ${status} ${code ?? "no code"}`,
      );
  }
}

export const emailUnavailable = () =>
  new MobileRefusal({
    code: "EMAIL_UNAVAILABLE",
    httpStatus: 503,
    userMessage: "We can't send email right now. Try again later.",
  });

/**
 * The signed session value exactly as Better Auth put it in Set-Cookie, which is
 * what middleware turns back into the cookie. The bodies never hold it.
 */
export function sessionTokenFrom(response: Response): string | null {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";", 1)[0];
    for (const name of SESSION_TOKEN_COOKIES) {
      if (pair.startsWith(`${name}=`) && pair.length > name.length + 1) {
        return pair.slice(name.length + 1);
      }
    }
  }
  return null;
}

type SessionUser = {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  onboardingCompleted: boolean;
  learnerProfileId?: string;
  expertProfileId?: string;
};

export function mobileUser(user: SessionUser): MobileUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    onboardingCompleted: user.onboardingCompleted,
    learnerProfileId: user.learnerProfileId ?? null,
    expertProfileId: user.expertProfileId ?? null,
  };
}

/** The answer of every door that opens a session, read back through the token it hands over. */
export async function signedInAnswer(response: Response) {
  const token = sessionTokenFrom(response);
  // No session although the password matched: a second factor is pending, which only staff have.
  if (!token) throw operatorWebOnly();
  const current = await auth.api
    .getSession({
      headers: new Headers({ cookie: `${SESSION_TOKEN_COOKIES[0]}=${token}` }),
    })
    .catch(() => null);
  if (!current) throw sessionLookupFailed();
  return mobileJson(SignedInResponse, {
    session: { token, expiresAt: current.session.expiresAt.toISOString() },
    user: mobileUser(current.user),
  });
}
