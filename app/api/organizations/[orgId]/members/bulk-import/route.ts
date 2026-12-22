/**
 * POST /api/organizations/[orgId]/members/bulk-import
 *
 * Sends each entry a MEMBER invitation with the LEARNER persona through
 * `issueInvitation`, the helper "Add people" uses; joining is invite and
 * accept only. Each entry runs in its own Serializable transaction, then its
 * email is sent, for at most the send window of the request. The answer lists
 * the entries it did not reach and one whose result is not known yet; the
 * dialog posts both again under the same `importId`, which issues each once.
 */

import { NextResponse, type NextRequest } from "next/server";
import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  INVITE_TTL_MS,
  type IssueInvitationInput,
} from "@/lib/enterprise/invitations";
import {
  issueAndSendWithinWindow,
  issueOne,
} from "@/lib/enterprise/invitation-sends";
import {
  BulkImportRequestSchema,
  type BulkImportResponse,
} from "@/schemas/organizations";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const startedAt = Date.now();
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "invitations.manage",
  });
  if (access.error) return access.error;

  if (
    access.org.status === "SUSPENDED" ||
    access.org.status === "DEACTIVATED"
  ) {
    return NextResponse.json({ error: "ORG_NOT_ACTIVE" }, { status: 409 });
  }
  // Everyone imported joins with the LEARNER persona, which only a sponsoring org funds
  // (the same gate the single invite applies).
  if (!access.org.canSponsor) {
    return NextResponse.json(
      {
        error: "LEARNER can only be assigned on sponsor-capable organizations",
        code: "LEARNER_REQUIRES_CANSPONSOR",
      },
      { status: 400 },
    );
  }

  const parsed = BulkImportRequestSchema.safeParse(
    await req.json().catch(() => null),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const emails = [...new Set(parsed.data.entries.map((e) => e.email))];
  const base: Omit<IssueInvitationInput, "email"> = {
    orgId,
    orgName: access.org.name,
    role: "MEMBER",
    persona: "LEARNER",
    expiresAt: new Date(startedAt + INVITE_TTL_MS),
    inviter: {
      userId: access.session.user.id,
      name:
        access.session.user.name ?? access.session.user.email ?? "An operator",
      orgMembershipId: access.member.id,
      role: access.member.role,
    },
    origin: new URL(req.url).origin,
    emailLimit: "record",
    importId: parsed.data.importId,
  };

  const answer = await issueAndSendWithinWindow({
    items: emails,
    keyOf: (email) => email,
    issue: (email) => issueOne({ ...base, email }),
    startedAt,
    op: "org.bulk-import.post-commit",
  });

  const results = answer.entries.map(
    ({ key, ok, invitationId, delivery, error }) => ({
      email: key,
      ok,
      ...(invitationId ? { invitationId } : {}),
      ...(delivery ? { delivery } : {}),
      ...(error ? { error } : {}),
    }),
  );
  const invited = results.filter((r) => r.ok).length;
  const body: BulkImportResponse = {
    invited,
    failed: results.length - invited,
    results,
    notReached: answer.notReached,
    inFlight: answer.inFlight,
    sendingStop: answer.sendingStop,
    dailyLimit: answer.dailyLimit,
  };
  return NextResponse.json(body, { status: 200 });
}
