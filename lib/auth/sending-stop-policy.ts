import type { BetterAuthPlugin } from "better-auth";
import {
  getCurrentRequestState,
  hasRequestState,
} from "@better-auth/core/context";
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

/** One auth request's admission, shared by its hooks and its credential callback. */
interface Handoff {
  slot: SignInSlot | null;
  /** A credential callback took over the slot: its send gives it back. */
  claimed: boolean;
  /** The person was told to wait, so the send this request scheduled makes none. */
  refused: boolean;
}

const HANDOFF = {};

/**
 * Kept in Better Auth's per-request state, not by the `Request`: sign-up and
 * sign-in hand their callbacks a clone. Read and created in one step, so two
 * readers of one request share it. Null outside an auth request.
 */
async function currentHandoff(): Promise<Handoff | null> {
  if (!(await hasRequestState())) return null;
  const store: WeakMap<object, Handoff> = await getCurrentRequestState();
  const known = store.get(HANDOFF);
  if (known) return known;
  const fresh: Handoff = { slot: null, claimed: false, refused: false };
  store.set(HANDOFF, fresh);
  return fresh;
}

/**
 * How a credential callback sends: after the response, on the slot its request
 * was admitted with, which it gives back; not at all when the request was
 * refused. An unverified sign-in is decided after this is scheduled, so both
 * are read when the send starts.
 */
export async function scheduleCredentialMail(
  send: (slot: SignInSlot | null) => Promise<unknown>,
  op: string,
): Promise<void> {
  const handoff = await currentHandoff();
  if (handoff) handoff.claimed = true;
  void scheduleAfter(async () => {
    if (handoff?.refused) return;
    const slot = handoff?.slot ?? null;
    try {
      await send(slot);
    } finally {
      if (slot) await releaseSignInSlot(prisma, slot);
    }
  }, op);
}

/** Gives back, after the response, the slot of a request that has no credential mail to send. */
export async function returnSignInSlot(): Promise<void> {
  const handoff = await currentHandoff();
  if (!handoff?.slot) return;
  void scheduleAfter(async () => {
    if (handoff.slot && !handoff.claimed) {
      await releaseSignInSlot(prisma, handoff.slot);
    }
  }, "auth:sign-in-slot");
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
 * sign-in slot is left; otherwise a slot is taken for the request. The request
 * counts as refused until it is admitted, so a failed admission sends nothing.
 */
async function admit(): Promise<APIError | null> {
  const handoff = await currentHandoff();
  if (handoff) handoff.refused = true;
  const admission = await admitSignInMail(prisma, handoff ? newId() : null);
  if (!admission.admitted) return refusal(admission.notice);
  if (handoff) {
    handoff.refused = false;
    handoff.slot = admission.slot;
  }
  return null;
}

/**
 * Whether the request may still claim its slot once its endpoint has answered:
 * an accepted sign-up issues its code in the background. Its code or
 * existing-account callback settles the slot; every other request's callback
 * has run by then.
 */
function mayStillClaim(path: string | undefined, returned: unknown): boolean {
  return (
    path === "/sign-up/email" &&
    !isAPIError(returned) &&
    !(returned instanceof Response)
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
          const error = await admit();
          if (error) throw error;
        }),
      },
    ],
    after: [
      {
        matcher: (ctx) => CREDENTIAL_MAIL_PATHS.has(ctx.path ?? ""),
        handler: createAuthMiddleware(async (ctx) => {
          if (mayStillClaim(ctx.path, ctx.context.returned)) return;
          await returnSignInSlot();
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
          const error = await admit();
          // A Response, because a thrown error here keeps the endpoint's 403 status.
          if (error)
            return Response.json(error.body, { status: error.statusCode });
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
