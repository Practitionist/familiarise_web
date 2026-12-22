/**
 * POST /api/admin/newsletter/broadcast
 *
 * `preview` counts a filtered audience of SUBSCRIBED addresses with a live
 * MARKETING_COMMS consent, `render` returns the message as a recipient would
 * get it, and `test` mails it to the calling admin alone. `warmup` (the most
 * recently confirmed N) and `all` record one campaign with a row per
 * recipient and return: the email job sends it, so the request mails no
 * subscriber. A send is an audited door with a reason, which a test to the
 * caller's own address may leave out.
 *
 * GET returns the latest campaigns with their recipients counted by status.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import { deliver } from "@/lib/email/deliver";
import { normaliseEmail } from "@/lib/email/suppression";
import prisma from "@/lib/prisma";
import { broadcastAudienceSchema } from "@/lib/newsletter/broadcast-audience";
import {
  appendUnsubscribeFooter,
  campaignMessage,
} from "@/lib/newsletter/campaign-message";
import { CAMPAIGN_EMAIL_TYPE } from "@/lib/newsletter/campaign-ref";
import {
  campaignContentKey,
  listRecentCampaigns,
  recordCampaign,
  screenAudience,
} from "@/lib/newsletter/campaigns";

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

/** The door bodies, flat so the audited door can extend them with `reason`. */
const testShape = { mode: z.literal("test"), ...message };
const campaignShape = {
  mode: z.enum(["warmup", "all"]),
  limit: z.number().int().min(1).optional(),
  audience,
  ...message,
};
const campaignSchema = z
  .object(campaignShape)
  .refine((b) => b.mode !== "warmup" || b.limit !== undefined, {
    message: "A warm-up send needs a limit",
    path: ["limit"],
  });

const failure = (error: unknown, what: string) => {
  Sentry.captureException(
    error instanceof Error ? error : new Error(String(error)),
    { tags: { subsystem: "newsletter" } },
  );
  return NextResponse.json({ error: what }, { status: 500 });
};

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
    const { members, ...counts } = await screenAudience(
      prisma,
      parsed.data.audience,
      "stable",
    );
    return NextResponse.json({ ...counts, sendable: members.length });
  } catch (error) {
    return failure(error, "Failed to count the audience");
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

const messageTarget = (body: z.infer<z.ZodObject<typeof message>>) => ({
  kind: "NewsletterMessage",
  id: campaignContentKey(body.subject, body.htmlBody, body.textBody),
});

const testDoor = withOpsAction(
  "newsletter.send",
  "newsletter.broadcast",
  testShape,
  {
    mode: "gateway",
    target: ({ body }) => messageTarget(body),
    run: async ({ body, actor }) => {
      // A test goes to the sending admin alone, through the delivery guard.
      const user = await prisma.user.findUnique({
        where: { id: actor.userId },
        select: { email: true },
      });
      if (!user) {
        throw new OpsRefusal(
          "NO_RECIPIENTS",
          "Your account has no address",
          404,
        );
      }
      const outcome = await deliver(
        campaignMessage(normaliseEmail(user.email), {
          subject: body.subject,
          htmlBody: body.htmlBody,
          textBody: body.textBody ?? null,
        }),
        CAMPAIGN_EMAIL_TYPE,
        { budgetMs: EMAIL_BUDGET_MS.CONTACT_AND_NEWSLETTER },
      );
      const result = {
        mode: "test" as const,
        sent: outcome.success ? 1 : 0,
        failed: outcome.success ? 0 : 1,
        total: 1,
      };
      return {
        target: messageTarget(body),
        before: {},
        after: { ...result, subject: body.subject },
        response: { success: true, ...result },
      };
    },
  },
  // A test goes only to the caller's own address, which the door reads from the session.
  { reasonRequired: () => false },
);

const campaignDoor = withOpsAction(
  "newsletter.send",
  "newsletter.broadcast",
  campaignShape,
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const input = campaignSchema.parse(body);
      const recorded = await recordCampaign(tx, {
        mode: input.mode,
        limit: input.limit,
        audience: input.audience,
        subject: input.subject,
        htmlBody: input.htmlBody,
        textBody: input.textBody,
        actorUserId: actor.userId,
        now: new Date(),
      });
      if (recorded.outcome === "AUDIENCE_CHANGED") {
        throw new OpsRefusal(
          "CAMPAIGN_AUDIENCE_CHANGED",
          "This message already went to a different audience. Send it to the same audience, or change the subject or body to start a new campaign.",
          409,
        );
      }
      if (recorded.outcome === "ALREADY_WARMED_UP") {
        const { campaignId, alreadyQueued } = recorded;
        return {
          target: { kind: "Campaign", id: campaignId },
          before: { alreadyQueued },
          after: { mode: input.mode, queued: 0, subject: input.subject },
          response: {
            success: true,
            mode: input.mode,
            campaignId,
            queued: 0,
            alreadyQueued,
          },
        };
      }
      if (recorded.outcome === "NO_RECIPIENTS") {
        throw new OpsRefusal(
          "NO_RECIPIENTS",
          "No one sendable in this audience is still without this message",
          404,
          recorded.counts,
        );
      }
      const { campaignId, queued, counts } = recorded;
      console.log(
        `[admin/newsletter/broadcast] mode=${input.mode} campaign=${campaignId} queued=${queued} skippedSuppressed=${counts.skippedSuppressed} skippedHeld=${counts.skippedHeld}`,
      );
      return {
        target: { kind: "Campaign", id: campaignId },
        before: { matching: counts.matching, sendable: counts.sendable },
        after: { mode: input.mode, queued, subject: input.subject },
        response: {
          success: true,
          mode: input.mode,
          campaignId,
          queued,
          ...counts,
        },
      };
    },
  },
);

const modeOf = (body: unknown): string | null => {
  const parsed = z.object({ mode: z.string() }).safeParse(body);
  return parsed.success ? parsed.data.mode : null;
};

/** Dispatches on `mode`: a preview counts, a render returns the message, a send goes through its audited door. */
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
  if (mode === "test") return testDoor(request, route);
  return campaignDoor(request, route);
}

/** The latest campaigns and their counts, for the compose screen. */
export async function GET(): Promise<NextResponse> {
  const auth = await requireBackofficeSurface("newsletter.send");
  if (auth.error) return auth.error;
  try {
    return NextResponse.json(
      { campaigns: await listRecentCampaigns() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return failure(error, "Failed to load the campaigns");
  }
}
