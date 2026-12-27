/**
 * Public invitation preview — no authentication required.
 *
 * GET ?token=<invitation token>
 *
 * Returns enough context for the invite landing page to show a meaningful
 * "You've been invited to join Acme Corp as a Learner" message before the
 * visitor signs in. The token is the invitation's own random v4 column, never its id,
 * and the route is rate limited per IP.
 *
 * Deliberately returns the minimum: orgName, orgLogo, invitedAs, expiresAt.
 * Does NOT expose inviter identity, member counts, or billing info.
 *
 * Security — uniform error response for all invalid states:
 * Whether the token never existed, has expired, or was already accepted,
 * the response is identical (same HTTP status, same message). This prevents
 * state enumeration: a caller cannot distinguish "never issued" from "already
 * used" from "expired", limiting information leakage to the happy path only.
 * A token that is not a uuid answers 400 with the same message, before any read.
 */

import { NextRequest, NextResponse } from "next/server";
import { memberRoleLabel } from "@/lib/labels/org-labels";
import prisma from "@/lib/prisma";
import { isId } from "@/schemas/common/id";
import {
  applyRateLimit,
  getClientIp,
  invitePreviewLimiter,
} from "@/lib/rate-limit";

// Factory — a Response body is a one-shot stream; never reuse a Response instance
// across multiple requests. Also sets Cache-Control: no-store so browsers and
// CDNs don't cache the 410 and serve stale error messages on subsequent navigations.
function invalidResponse(status = 410) {
  return NextResponse.json(
    {
      error:
        "This invitation link is no longer valid. Please ask your organization admin for a new invite.",
    },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET(req: NextRequest) {
  const limited = await applyRateLimit(
    invitePreviewLimiter,
    getClientIp(req),
    "invite-preview",
  );
  if (limited) return limited;

  const token = req.nextUrl.searchParams.get("token");
  if (!token || !isId(token)) {
    return invalidResponse(400);
  }

  const invitation = await prisma.invitation.findUnique({
    where: { token },
    select: {
      status: true,
      expiresAt: true,
      role: true,
      persona: true,
      organization: {
        select: {
          name: true,
          brandingProfile: { select: { logo: true } },
        },
      },
    },
  });

  // Uniform 410 for all invalid states — do not distinguish between
  // not-found, expired, accepted, or cancelled to prevent state enumeration.
  if (
    !invitation ||
    invitation.status !== "PENDING" ||
    invitation.expiresAt < new Date()
  ) {
    return invalidResponse();
  }

  return NextResponse.json(
    {
      orgName: invitation.organization.name,
      orgLogo: invitation.organization.brandingProfile?.logo ?? null,
      invitedAs: memberRoleLabel(invitation.role, invitation.persona),
      expiresAt: invitation.expiresAt.toISOString(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
