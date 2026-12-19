/**
 * POST /api/organizations/[orgId]/invitations/[invitationId]/resend
 *
 * "Send again": re-issues a pending invitation of this organisation with its
 * stored email, role and persona, the same link and a new expiry, and sends
 * its email before answering. Refused while sending is stopped and at the
 * organisation's daily invitation email limit, with nothing written.
 */

import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { INVITE_TTL_MS } from "@/lib/enterprise/invitations";
import {
  issueAndSendWithinWindow,
  issueOne,
  reissueInput,
  sendingStoppedAnswer,
} from "@/lib/enterprise/invitation-sends";
import { applyRateLimit, orgInviteLimiter } from "@/lib/rate-limit";
import type { ResendInvitationResponseSchema } from "@/schemas/organizations";
import type { z } from "zod";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string; invitationId: string }> },
) {
  const startedAt = Date.now();
  const { orgId, invitationId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "invitations.manage",
    expectUser: true,
  });
  if (access.error) return access.error;
  if (access.org.status === "SUSPENDED") {
    return NextResponse.json(
      {
        error: "ORG_NOT_ACTIVE",
        message: "Invitations are paused while the organization is suspended.",
        status: access.org.status,
      },
      { status: 409 },
    );
  }

  const invitation = await prisma.invitation.findFirst({
    where: { id: invitationId, organizationId: orgId },
    select: { id: true, email: true, role: true, persona: true, status: true },
  });
  if (!invitation) {
    return NextResponse.json(
      { error: "Invitation not found" },
      { status: 404 },
    );
  }
  if (invitation.status !== "PENDING") {
    return NextResponse.json(
      {
        error: "Invitation not pending (may already be accepted or canceled)",
        code: "INVITATION_NOT_PENDING",
      },
      { status: 409 },
    );
  }

  const rateLimited = await applyRateLimit(orgInviteLimiter, orgId);
  if (rateLimited) return rateLimited;
  const stopped = await sendingStoppedAnswer();
  if (stopped) return stopped;

  const origin = new URL(req.url).origin;
  const answer = await issueAndSendWithinWindow({
    items: [invitation],
    keyOf: (i) => i.id,
    issue: (i) => issueOne(reissueInput(access, i, origin, startedAt)),
    startedAt,
    op: "org.invitation.resend",
  });

  const [entry] = answer.entries;
  if (!entry && answer.dailyLimit) {
    return NextResponse.json(
      {
        error:
          "This organization has sent its invitation emails for today. Copy the invite link, or send again later.",
        code: "INVITE_EMAIL_DAILY_LIMIT",
        freesAt: answer.dailyLimit.freesAt,
      },
      { status: 429 },
    );
  }
  if (entry && !entry.ok) {
    return NextResponse.json(
      { error: entry.error, code: entry.code },
      { status: entry.status ?? 500 },
    );
  }
  const body: z.infer<typeof ResendInvitationResponseSchema> = {
    invitation: {
      id: invitation.id,
      status: "PENDING",
      expiresAt: new Date(startedAt + INVITE_TTL_MS).toISOString(),
    },
    // Answered before the send finished: the list shows the outcome.
    delivery: entry?.delivery ?? "sending",
    sendingStop: answer.sendingStop,
  };
  return NextResponse.json(body);
}
