import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { scheduleAfter } from "@/lib/api/after-safe";
import prisma from "@/lib/prisma";
import { newId } from "@/lib/ids/new-id";
import {
  EMAIL_SENDING_STOPPED,
  sendingStoppedMessage,
  type SendingStopNotice,
} from "@/lib/email/sending-stop-copy";
import {
  admitSignInMail,
  releaseSignInSlot,
  type SignInSlot,
} from "@/lib/email/sign-in-slot";

/** Requests whose answer promises a sign-up code or a reset link. */
const CREDENTIAL_MAIL_PATHS = new Set([
  "/sign-up/email",
  "/request-password-reset",
  "/email-otp/send-verification-otp",
]);

/** The slot one request was admitted with, and whether a credential send took it. */
interface Handoff {
  slot: SignInSlot | null;
  claimed: boolean;
}

/** Per request, so the send a request starts finds the slot its admission took. */
const handoffs = new WeakMap<Request, Handoff>();

function handoffFor(request: Request): Handoff {
  const known = handoffs.get(request);
  if (known) return known;
  const fresh: Handoff = { slot: null, claimed: false };
  handoffs.set(request, fresh);
  return fresh;
}

/**
 * Called by a credential callback while its request runs: the send it
 * schedules takes the request's slot (read when it runs, since an unverified
 * sign-in is admitted after its callback) and gives it back when done.
 */
export function claimSignInSlot(request?: Request): () => SignInSlot | null {
  if (!request) return () => null;
  const handoff = handoffFor(request);
  handoff.claimed = true;
  return () => handoff.slot;
}

function refusal(notice: SendingStopNotice): APIError {
  return new APIError("SERVICE_UNAVAILABLE", {
    code: EMAIL_SENDING_STOPPED,
    message: sendingStoppedMessage(notice, (at) => `${at.toISOString()} UTC`),
    sendingStop: notice,
  });
}

/**
 * Admission for credential mail, the same one statement for every address so
 * it reveals no account: refused honestly while sending is stopped or no
 * sign-in slot is left; otherwise a slot is taken for the request. A slot no
 * credential send took is given back after the response (`releaseUnclaimed`).
 */
async function admit(request?: Request): Promise<APIError | null> {
  const admission = await admitSignInMail(prisma, request ? newId() : null);
  if (!admission.admitted) return refusal(admission.notice);
  if (admission.slot && request) handoffFor(request).slot = admission.slot;
  return null;
}

/** After the endpoint ran: a slot no credential callback claimed is given back once the response is sent. */
function releaseUnclaimed(request?: Request): void {
  const handoff = request ? handoffs.get(request) : undefined;
  const slot = handoff?.slot;
  if (!handoff || !slot || handoff.claimed) return;
  void scheduleAfter(
    () => releaseSignInSlot(prisma, slot),
    "auth:sign-in-slot",
  );
}

/**
 * Sign-up, a new verification code and a reset link are admitted before
 * anything is created or sent. An unverified sign-in, whose answer says a code
 * was sent, is admitted the same way or turned into the same refusal.
 */
export const sendingStopPolicy = {
  id: "sending-stop-policy",
  hooks: {
    before: [
      {
        matcher: (ctx) => CREDENTIAL_MAIL_PATHS.has(ctx.path ?? ""),
        handler: createAuthMiddleware(async (ctx) => {
          const error = await admit(ctx.request);
          if (error) throw error;
        }),
      },
    ],
    after: [
      {
        matcher: (ctx) => CREDENTIAL_MAIL_PATHS.has(ctx.path ?? ""),
        handler: createAuthMiddleware(async (ctx) => {
          releaseUnclaimed(ctx.request);
        }),
      },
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
          const error = await admit(ctx.request);
          // A Response, because a thrown error here keeps the endpoint's 403 status.
          if (error)
            return Response.json(error.body, { status: error.statusCode });
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
