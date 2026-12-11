/**
 * POST /api/admin/newsletter/broadcast
 *
 * Sends one newsletter through Resend's batch API (100 per call) to a filtered
 * audience of SUBSCRIBED addresses with a live MARKETING_COMMS consent, to the
 * calling admin only (`test`), or to the most recently confirmed N (`warmup`);
 * `preview` only counts and `render` only returns the message as a recipient
 * would get it. A send is an audited gateway door with a reason, which a test
 * to the caller's own address may leave out; every message carries an
 * unsubscribe footer and RFC 8058 one-click headers.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { getResendClient, SENDERS } from "@/lib/email";
import { createHash, randomUUID } from "node:crypto";
import { resendErrorText } from "@/lib/email/classify";
import { companyPostalAddress } from "@/lib/email/config";
import { heldRecipientDomain } from "@/lib/email/delivery-guard";
import { findSuppressed, normaliseEmail } from "@/lib/email/suppression";
import prisma from "@/lib/prisma";
import { stampFirstAttempt, UNSETTLED } from "@/lib/retry/provider-window";
import {
  AUDIENCE_TOO_LARGE_MESSAGE,
  BROADCAST_AUDIENCE_LIMIT,
  broadcastAudienceSchema,
} from "@/lib/newsletter/broadcast-audience";
import {
  listSendableMailingListMembers,
  withLiveMarketingConsent,
} from "@/lib/newsletter/service";
import { buildUnsubscribeUrl } from "@/lib/newsletter/tokens";

const message = {
  subject: z.string().trim().min(1, "Subject is required").max(200),
  htmlBody: z.string().min(1, "Email body is required"),
  textBody: z.string().optional(),
};
const audience = broadcastAudienceSchema.default({});

const previewSchema = z.object({ mode: z.literal("preview"), audience });

const renderSchema = z.object({
  mode: z.literal("render"),
  htmlBody: message.htmlBody,
});

/** The rendered message may load images and nothing else, and run no script. */
const RENDER_POLICY = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'">`;

/** A send, flat so the audited door can extend it with `reason`. */
const sendShape = {
  mode: z.enum(["test", "warmup", "all"]),
  limit: z.number().int().min(1).max(BROADCAST_AUDIENCE_LIMIT).optional(),
  audience,
  ...message,
};
const sendSchema = z
  .object(sendShape)
  .refine((b) => b.mode !== "warmup" || b.limit !== undefined, {
    message: "A warm-up send needs a limit",
    path: ["limit"],
  });

type BroadcastRequest =
  z.infer<typeof previewSchema> | z.infer<typeof sendSchema>;

const BATCH_SIZE = 100;

/** The addresses a request would send to after the consent ledger, suppression and the pre-launch hold. */
async function resolveRecipients(
  input: BroadcastRequest,
  adminEmail: string,
): Promise<{
  recipients: string[];
  matching: number;
  skippedNoConsent: number;
  skippedSuppressed: number;
  skippedHeld: number;
}> {
  const order = input.mode === "warmup" ? "recentFirst" : "stable";
  const subscribed =
    input.mode === "test"
      ? null
      : await listSendableMailingListMembers(input.audience, order);
  // A SUBSCRIBED row is mailable only while its MARKETING_COMMS artifact is live.
  const candidates = subscribed
    ? (await withLiveMarketingConsent(subscribed, new Date())).map(
        (s) => s.email,
      )
    : [normaliseEmail(adminEmail)];
  const matching = subscribed?.length ?? candidates.length;
  // A bounced or complaining address stays SUBSCRIBED only until the webhook settles it.
  const suppressed = await findSuppressed(candidates);
  const unsuppressed = candidates.filter((email) => !suppressed.has(email));
  const sendable = unsuppressed.filter(
    (email) => heldRecipientDomain(email) === null,
  );
  const skippedHeld = unsuppressed.length - sendable.length;
  if (skippedHeld > 0) {
    console.info("[email] held pre-launch", {
      event: "email.held_pre_launch",
      emailType: "NEWSLETTER_BROADCAST",
      held: skippedHeld,
    });
  }
  return {
    recipients:
      input.mode === "warmup" ? sendable.slice(0, input.limit) : sendable,
    matching,
    skippedNoConsent: matching - candidates.length,
    skippedSuppressed: candidates.length - unsuppressed.length,
    skippedHeld,
  };
}

/** `preview` only counts the audience: a read on the same key, with no audit row. */
async function preview(body: unknown): Promise<NextResponse> {
  const auth = await requireBackofficeSurface("newsletter.send");
  if (auth.error) return auth.error;
  const parsed = previewSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    const { recipients, ...counts } = await resolveRecipients(
      parsed.data,
      auth.session.user.email,
    );
    return NextResponse.json({
      ...counts,
      sendable: recipients.length,
      limit: BROADCAST_AUDIENCE_LIMIT,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "newsletter" } },
    );
    return NextResponse.json(
      { error: "Failed to count the audience" },
      { status: 500 },
    );
  }
}

/**
 * `render` returns the body with the footer every send appends, as JSON for a
 * sandboxed frame: nothing is mailed and no row is written. The unsubscribe
 * link is inert, so the copy on screen cannot unsubscribe anyone.
 */
async function render(body: unknown): Promise<NextResponse> {
  const auth = await requireBackofficeSurface("newsletter.send");
  if (auth.error) return auth.error;
  const parsed = renderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  return NextResponse.json(
    {
      html: RENDER_POLICY + appendUnsubscribeFooter(parsed.data.htmlBody, "#"),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** One send's content, for the audit row's target: the same message keeps one id. */
function messageDigest(subject: string, htmlBody: string, textBody = "") {
  return createHash("sha256")
    .update(JSON.stringify([subject, htmlBody, textBody]))
    .digest("hex")
    .slice(0, 32);
}

const sendDoor = withOpsAction(
  "newsletter.send",
  "newsletter.broadcast",
  sendShape,
  {
    mode: "gateway",
    target: ({ body }) => ({
      kind: "NewsletterMessage",
      id: messageDigest(body.subject, body.htmlBody, body.textBody),
    }),
    run: async ({ body, actor }) => {
      const input = sendSchema.parse(body);
      // A test goes to the sending admin alone.
      const actorEmail =
        input.mode === "test"
          ? await prisma.user.findUnique({
              where: { id: actor.userId },
              select: { email: true },
            })
          : null;
      const {
        recipients,
        matching,
        skippedNoConsent,
        skippedSuppressed,
        skippedHeld,
      } = await resolveRecipients(input, actorEmail?.email ?? "");
      const counts = {
        matching,
        sendable: recipients.length,
        skippedNoConsent,
        skippedSuppressed,
        skippedHeld,
        limit: BROADCAST_AUDIENCE_LIMIT,
      };
      if (recipients.length > BROADCAST_AUDIENCE_LIMIT) {
        throw new OpsRefusal(
          "AUDIENCE_TOO_LARGE",
          AUDIENCE_TOO_LARGE_MESSAGE,
          422,
          counts,
        );
      }
      if (recipients.length === 0) {
        throw new OpsRefusal(
          "NO_RECIPIENTS",
          "No sendable recipients in this audience",
          404,
          counts,
        );
      }
      const resend = getResendClient();
      if (!resend) {
        throw new OpsRefusal(
          "EMAIL_NOT_CONFIGURED",
          "Email service not configured (RESEND_API_KEY missing)",
          503,
        );
      }

      let sent = 0;
      let failed = 0;
      const errors: string[] = [];
      for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
        const batch = recipients.slice(i, i + BATCH_SIZE);
        const emails = batch.map((email) =>
          buildMessage(email, input.subject, input.htmlBody, input.textBody),
        );
        const outcome = await sendBatch(
          resend,
          emails,
          // Random v4, not newId(): a nonce that gives each test send its own idempotency key.
          input.mode === "test" ? randomUUID() : "",
        );
        if (outcome.ok) {
          sent += outcome.sent;
        } else {
          failed += batch.length;
          errors.push(
            `Batch ${Math.floor(i / BATCH_SIZE) + 1}: ${outcome.error}`,
          );
        }
      }

      console.log(
        `[admin/newsletter/broadcast] mode=${input.mode} sent=${sent} failed=${failed} total=${recipients.length} skippedSuppressed=${skippedSuppressed} skippedHeld=${skippedHeld}`,
      );
      const result = {
        mode: input.mode,
        sent,
        failed,
        total: recipients.length,
        skippedSuppressed,
        skippedHeld,
      };
      return {
        target: {
          kind: "NewsletterMessage",
          id: messageDigest(input.subject, input.htmlBody, input.textBody),
        },
        before: { matching, sendable: recipients.length },
        after: { ...result, subject: input.subject },
        response: {
          success: true,
          ...result,
          ...(errors.length > 0 && { errors }),
        },
      };
    },
  },
  // A test goes only to the caller's own address, which the door reads from the session.
  { reasonRequired: (body) => body.mode !== "test" },
);

const modeOf = (body: unknown): string | null => {
  const parsed = z.object({ mode: z.string() }).safeParse(body);
  return parsed.success ? parsed.data.mode : null;
};

/** Dispatches on `mode`: a preview counts, a render returns the message, a send goes through the audited door. */
export async function POST(
  request: NextRequest,
  route: { params: Promise<unknown> },
): Promise<NextResponse> {
  const body: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  const mode = modeOf(body);
  if (mode === "preview") return preview(body);
  if (mode === "render") return render(body);
  return sendDoor(request, route);
}

type BroadcastMessage = ReturnType<typeof buildMessage>;

function buildMessage(
  email: string,
  subject: string,
  htmlBody: string,
  textBody: string | undefined,
) {
  const unsubscribeUrl = buildUnsubscribeUrl(email);
  return {
    from: SENDERS.newsletter,
    to: email,
    subject,
    html: appendUnsubscribeFooter(htmlBody, unsubscribeUrl),
    text: textBody,
    headers: {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

/**
 * Sends one batch. The batch is a `EmailBatchOutbox` row before the request
 * goes out, so a lost response or a failed send is replayed by the relay under
 * the same idempotency key. No per-message rows: a batch replay plus
 * per-message replays would send twice, since the two keys differ.
 */
async function sendBatch(
  resend: NonNullable<ReturnType<typeof getResendClient>>,
  emails: BroadcastMessage[],
  nonce: string,
): Promise<{ ok: true; sent: number } | { ok: false; error: string }> {
  // One key per batch request, derived from its content like the
  // single-send path, so an admin re-submit inside 24 h cannot double-send.
  const idempotencyKey = batchIdempotencyKey(emails, nonce);
  const row = await prisma.emailBatchOutbox.upsert({
    where: { idempotencyKey },
    create: {
      idempotencyKey,
      emailType: "NEWSLETTER_BROADCAST",
      payload: emails as Prisma.InputJsonValue,
      nextRetryAt: new Date(Date.now() + 60_000),
    },
    update: {},
    select: { id: true },
  });
  try {
    // Anchors the replay window on this request, not on the relay's first try.
    await stampFirstAttempt(prisma.emailBatchOutbox, row.id, new Date());
    const result = await resend.batch.send(emails, {
      idempotencyKey,
    });
    if (result.error) {
      throw new Error(resendErrorText(result.error));
    }
    await settleBatch(row.id, {
      status: "SENT",
      sentAt: new Date(),
      lastError: null,
    });
    return { ok: true, sent: result.data?.data?.length ?? emails.length };
  } catch (batchError) {
    const error =
      batchError instanceof Error ? batchError.message : "Unknown error";
    // Left PENDING with the cause: the relay replays it on its next tick.
    await settleBatch(row.id, { lastError: error });
    return { ok: false, error };
  }
}

// Best-effort and conditional like deliver.ts's settleRow: a row the relay
// already settled is left alone, and a row left PENDING only costs a replay.
async function settleBatch(
  id: string,
  data: Prisma.EmailBatchOutboxUpdateManyMutationInput,
): Promise<void> {
  try {
    await prisma.emailBatchOutbox.updateMany({
      where: { id, status: UNSETTLED },
      data,
    });
  } catch (updateError) {
    console.error(
      "[admin/newsletter/broadcast] batch row update failed:",
      updateError,
    );
  }
}

function appendUnsubscribeFooter(html: string, unsubscribeUrl: string): string {
  const line = `style="font-size:12px;color:#666;margin:10px 0;line-height:1.5"`;
  // Same postal line EmailFooter renders, so marketing mail carries it.
  const postalLine = `\n  <p ${line}>${escapeHtml(companyPostalAddress())}</p>`;
  const footer = `
<div style="text-align:center;margin:30px 0 0;padding:20px 0;border-top:1px solid #eee">
  <p ${line}>
    &copy; ${new Date().getFullYear()} Familiarise. All rights reserved.
  </p>${postalLine}
  <p ${line}>
    You received this because you subscribed to the Familiarise newsletter.
    <br/>
    <a href="${unsubscribeUrl}" style="color:#666;text-decoration:underline">Unsubscribe</a>
  </p>
</div>`;

  if (html.includes("</body>"))
    return html.replace("</body>", `${footer}</body>`);
  if (html.includes("</html>"))
    return html.replace("</html>", `${footer}</html>`);
  return html + footer;
}

// A test send carries a per-request nonce so a repeat test really sends.
function batchIdempotencyKey(
  emails: BroadcastMessage[],
  nonce: string,
): string {
  // Every field Resend compares (to, subject, html, text) per recipient, in
  // code-point order — a text-only correction must not collide for 24 h (409).
  const payloads = emails
    .map((e) => JSON.stringify([e.to, e.subject, e.html, e.text ?? ""]))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = createHash("sha256")
    .update(nonce + payloads.join("\n"))
    .digest("hex");
  return `NEWSLETTER_BROADCAST/${digest.slice(0, 48)}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
