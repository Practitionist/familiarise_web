/**
 * POST /api/organizations/[orgId]/invitations/send-unsent
 *
 * "Send all unsent": sends again every pending invitation of this organisation
 * whose newest email did not go out, by the rule of "Send again" (an expired
 * one gets a new link, `newLinks`), for at most the send window of the
 * request. One that another request has sent meanwhile is left alone; `remaining` counts the unsent ones it
 * did not reach. The one tried longest ago goes first (never tried, then the
 * oldest), so emails that keep failing hold no other back. A MAINTAINER's request leaves the roles
 * only an OWNER may grant to an OWNER (`ownerOnly`).
 */

import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { canCallerAssignRole } from "@/lib/enterprise/invitations";
import { readInvitationEmailStates } from "@/lib/enterprise/invitation-email";
import {
  issueAndSendWithinWindow,
  issueOne,
  reissueInput,
  sendingStoppedAnswer,
} from "@/lib/enterprise/invitation-sends";
import type { SendUnsentInvitationsResponse } from "@/schemas/organizations";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const startedAt = Date.now();
  const { orgId } = await params;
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

  const pending = await prisma.invitation.findMany({
    where: { organizationId: orgId, status: "PENDING" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, email: true, role: true, persona: true },
  });
  const states = await readInvitationEmailStates(
    prisma,
    pending.map((i) => i.id),
  );
  const triedAt = (id: string) => states.get(id)?.triedAt?.getTime() ?? 0;
  const unsent = pending
    .filter((i) => {
      const state = states.get(i.id)?.delivery;
      return state === "not_sent" || state === "daily_limit";
    })
    .sort((a, b) => triedAt(a.id) - triedAt(b.id));
  const mine = unsent.filter((i) =>
    canCallerAssignRole(access.member.role, i.role),
  );
  const done: SendUnsentInvitationsResponse = {
    reissued: 0,
    newLinks: 0,
    sent: 0,
    notSent: 0,
    ownerOnly: unsent.length - mine.length,
    remaining: 0,
    sendingStop: null,
    dailyLimit: null,
  };
  if (mine.length === 0) return NextResponse.json(done);
  const stopped = await sendingStoppedAnswer();
  if (stopped) return stopped;

  const origin = new URL(req.url).origin;
  const answer = await issueAndSendWithinWindow({
    items: mine,
    keyOf: (i) => i.id,
    issue: (i) =>
      issueOne({
        ...reissueInput(access, i, origin, startedAt),
        onlyIfUnsent: true,
      }),
    startedAt,
    op: "org.invitation.send-unsent",
  });
  const reissued = answer.entries.filter((e) => e.ok).length;
  const sent = answer.entries.filter((e) => e.delivery === "sent").length;
  const onTheirWay = answer.entries.filter(
    (e) => e.delivery === "sending",
  ).length;
  return NextResponse.json({
    ...done,
    reissued,
    newLinks: answer.entries.filter((e) => e.newLink).length,
    sent,
    // One still on its way is neither; the list shows its outcome.
    notSent: reissued - sent - onTheirWay,
    remaining: answer.notReached.length,
    sendingStop: answer.sendingStop,
    dailyLimit: answer.dailyLimit,
  } satisfies SendUnsentInvitationsResponse);
}
