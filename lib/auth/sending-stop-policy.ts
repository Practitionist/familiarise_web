import type { BetterAuthPlugin } from "better-auth";
import {
  getCurrentRequestState,
  hasRequestState,
} from "@better-auth/core/context";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import prisma from "@/lib/prisma";
import { TWO_FACTOR_RECOVERY_REQUEST_PATH } from "@/lib/auth/two-factor-recovery-contract";
import {
  credentialMailBlocked,
  readSendingStop,
} from "@/lib/email/sending-stop";
import {
  EMAIL_SENDING_STOPPED,
  sendingStoppedMessage,
} from "@/lib/email/sending-stop-copy";

/** Requests whose answer promises a sign-up code, a reset link or a second-factor recovery link. */
const CREDENTIAL_MAIL_PATHS = new Set([
  "/sign-up/email",
  "/request-password-reset",
  "/email-otp/send-verification-otp",
  TWO_FACTOR_RECOVERY_REQUEST_PATH,
]);

/**
 * Sign-ins whose person was told to wait, by Better Auth's per-request state:
 * the hooks and the callbacks share it, while sign-in hands its callback a
 * clone of the `Request`.
 */
const refusedSignIns = new WeakSet<object>();

/**
 * Called while a request runs; answers, once its response is sent, whether it
 * refused the code its callback was asked to mail. An unverified sign-in is
 * decided after that callback starts.
 */
export async function codeRefusedLater(): Promise<() => boolean> {
  if (!(await hasRequestState())) return () => false;
  const request: object = await getCurrentRequestState();
  return () => refusedSignIns.has(request);
}

/**
 * The refusal while the account's sending is stopped, the same for every
 * address so it reveals no account; null when the mail can go.
 */
async function sendingStoppedError(): Promise<APIError | null> {
  const stop = await readSendingStop(prisma);
  const now = new Date();
  if (!stop || !credentialMailBlocked(stop, now)) return null;
  const notice = { reason: stop.reason, until: stop.until.toISOString() };
  return new APIError("SERVICE_UNAVAILABLE", {
    code: EMAIL_SENDING_STOPPED,
    message: sendingStoppedMessage(notice, (at) => `${at.toISOString()} UTC`),
    sendingStop: notice,
  });
}

/**
 * Sign-up, a new verification code, a reset link and a second-factor recovery
 * link are refused honestly while sending is stopped, before anything is
 * created or sent. An unverified sign-in, whose answer says a code was sent,
 * is turned into the same refusal and its code is not mailed.
 */
export const sendingStopPolicy = {
  id: "sending-stop-policy",
  hooks: {
    before: [
      {
        matcher: (ctx) => CREDENTIAL_MAIL_PATHS.has(ctx.path ?? ""),
        handler: createAuthMiddleware(async () => {
          const error = await sendingStoppedError();
          if (error) throw error;
        }),
      },
    ],
    after: [
      {
        matcher: (ctx) => ctx.path === "/sign-in/email",
        handler: createAuthMiddleware(async (ctx) => {
          const returned = ctx.context.returned;
          if (
            !isAPIError(returned) ||
            returned.body?.code !== "EMAIL_NOT_VERIFIED"
          ) {
            return;
          }
          const error = await sendingStoppedError();
          if (!error) return;
          refusedSignIns.add(await getCurrentRequestState());
          // A Response, because a thrown error here keeps the endpoint's 403 status.
          return Response.json(error.body, { status: error.statusCode });
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
