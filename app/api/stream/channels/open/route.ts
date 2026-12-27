/**
 * Opens the channel behind a search result, server-side.
 *
 * The client sends WHO or WHAT it wants to talk to, never a channel id: the id is
 * re-derived here from the caller's session and the target, so naming a pair never
 * names its channel. `openChatChannel` refuses anyone the channel neither requires
 * nor permits, records the channel and reconciles it inline, so opening also repairs
 * a channel missing a member. `watch()` on an id that does not exist would create it
 * with the caller as a non-member, which is why the browser never creates one.
 */
import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";

import { requireApiAuth } from "@/lib/auth-helpers";
import { recordVendorChange } from "@/lib/backoffice/shared-route-log";
import { pairBookingContexts } from "@/lib/stream/dm-eligibility";
import { DM_ELIGIBLE_STATUSES } from "@/lib/stream/dm-eligibility-statuses";
import { applyRateLimit, streamApiLimiter } from "@/lib/rate-limit";
import {
  getStreamChatClient,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import {
  openChatChannel,
  type ChatOpenResult,
  type ChatOpenTarget,
} from "@/lib/stream/chat-channel/reconcile";
import {
  openChannelBodySchema,
  type OpenChannelBody,
} from "@/schemas/stream-channels";

const FORBIDDEN_MESSAGES: Record<OpenChannelBody["kind"], string> = {
  dm: "Direct messages are only available between people who share a booking.",
  event: "You are not a participant in this event.",
  collab: "You do not have access to this collaborator channel.",
};

const NOT_FOUND_MESSAGES: Record<OpenChannelBody["kind"], string> = {
  dm: "Conversation not found.",
  event: "Event not found.",
  collab: "Plan not found.",
};

function refusal(
  kind: OpenChannelBody["kind"],
  result: Exclude<ChatOpenResult, { ok: true }>,
) {
  const messages: Record<typeof result.code, string> = {
    NOT_FOUND: NOT_FOUND_MESSAGES[kind],
    FORBIDDEN: FORBIDDEN_MESSAGES[kind],
    ORG_DEACTIVATED:
      "This organization has been deactivated, so its collaborator chat is closed.",
    CHANNEL_FROZEN: "This collaborator chat is read-only.",
    CHAT_UNAVAILABLE: "Chat could not be opened right now. Please try again.",
  };
  return NextResponse.json(
    { error: messages[result.code], code: result.code },
    { status: result.status },
  );
}

/** A conversation the caller removed from their list comes back when they open it. */
async function showForCaller(
  channelType: "messaging" | "team",
  channelId: string,
  userId: string,
) {
  try {
    await withStreamCircuitBreaker(() =>
      getStreamChatClient().channel(channelType, channelId).show(userId),
    );
  } catch (error) {
    streamLogger.warn("Could not show a reopened conversation", {
      userId,
      channelId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The scope a DM opens in: the one asked for, else personal, else the only organisation the pair shares. */
async function dmTarget(
  userId: string,
  body: Extract<OpenChannelBody, { kind: "dm" }>,
): Promise<ChatOpenTarget | NextResponse> {
  const contexts = await pairBookingContexts(userId, body.counterpartyUserId);
  if (!contexts.personalAllowed && contexts.organizations.length === 0) {
    return NextResponse.json(
      { error: FORBIDDEN_MESSAGES.dm, eligibleStatuses: DM_ELIGIBLE_STATUSES },
      { status: 403 },
    );
  }
  const requested = body.organizationId ?? null;
  const target = (organizationId: string | null): ChatOpenTarget => ({
    kind: "dm",
    counterpartyUserId: body.counterpartyUserId,
    organizationId,
  });
  if (requested !== null) {
    if (contexts.organizations.includes(requested)) return target(requested);
    return NextResponse.json(
      { error: "No booking ties this conversation to that organization." },
      { status: 403 },
    );
  }
  if (contexts.personalAllowed) return target(null);
  if (contexts.organizations.length === 1) {
    return target(contexts.organizations[0]);
  }
  return NextResponse.json(
    {
      error:
        "This conversation exists in multiple organizations — specify which one.",
    },
    { status: 400 },
  );
}

async function targetOf(
  userId: string,
  body: OpenChannelBody,
): Promise<ChatOpenTarget | NextResponse> {
  if (body.kind === "dm") return dmTarget(userId, body);
  if (body.kind === "event") {
    return { kind: "event", eventType: body.eventType, eventId: body.eventId };
  }
  if (body.webinarPlanId && !body.classPlanId) {
    return { kind: "collab", planType: "webinar", planId: body.webinarPlanId };
  }
  if (body.classPlanId && !body.webinarPlanId) {
    return { kind: "collab", planType: "class", planId: body.classPlanId };
  }
  return NextResponse.json(
    { error: "Specify either webinarPlanId or classPlanId" },
    { status: 400 },
  );
}

export async function POST(request: NextRequest) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;

  const limited = await applyRateLimit(streamApiLimiter, `open:${userId}`);
  if (limited) return limited;

  const parsed = openChannelBodySchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 },
    );
  }

  try {
    const target = await targetOf(userId, parsed.data);
    if (target instanceof NextResponse) return target;
    const opened = await openChatChannel(
      userId,
      auth.session.user.role,
      target,
    );
    if (!opened.ok) return refusal(parsed.data.kind, opened);
    // Staff may enter any team chat: joining one they were not in leaves a row.
    if (opened.joined) {
      await recordVendorChange(
        auth.session.user,
        {
          surface: "threads.manage",
          action: "chat.team.join",
          targetKind: "StreamChannel",
          targetId: opened.channelId,
        },
        { status: "SUCCEEDED" },
      );
    }
    await showForCaller(opened.channelType, opened.channelId, userId);
    return NextResponse.json({
      channelType: opened.channelType,
      channelId: opened.channelId,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "stream" } },
    );
    streamLogger.error("Failed to open channel", error, { userId });
    return NextResponse.json(
      { error: "Failed to open conversation" },
      { status: 500 },
    );
  }
}
