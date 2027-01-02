/**
 * GET    /api/organizations/[orgId]/programs/[programId]/assignments/[assignmentId]
 * PATCH  /api/organizations/[orgId]/programs/[programId]/assignments/[assignmentId]
 * DELETE /api/organizations/[orgId]/programs/[programId]/assignments/[assignmentId]
 *
 * DELETE is narrow: a place with recorded BookingUtilizations keeps the usage
 * ledger's anchor, and one that has started on a per-person licence keeps the
 * days it is billed for. Both are cancelled with PATCH instead.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma, { type Tx } from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { ProgramAssignmentOverlapError } from "@/lib/api/organizations/program-helpers";
import {
  adjustActiveSeatCount,
  billsPerPerson,
} from "@/lib/api/organizations/seat-count";
import { istDayStart } from "@/lib/compliance/ist-period";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { StagedRecipientEmail as StagedEmail } from "@/lib/email/send-to-recipients";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgContractAndSeatEmail,
} from "@/lib/email/senders/onboarding";
import type { StagedTrigger } from "@/lib/novu";
import { notifyOrgSeatRevoked } from "@/lib/novu/org-workflows";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { orgFundedLegsWhere } from "@/lib/payments/org-funded";
import { getAppUrl } from "@/lib/url";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const PatchBodySchema = z
  .object({
    periodStart: z.coerce.date().optional(),
    periodEnd: z.coerce.date().optional(),
    // #779 §B — end the allocation early WITHOUT removing the member (the
    // member-removal cascade is the only other path). Sets status=CANCELLED,
    // ends the period now, frees the seat. History (utilizations) stays.
    cancel: z.literal(true).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "PATCH body must contain at least one field",
  })
  .refine((v) => !(v.cancel && (v.periodStart || v.periodEnd)), {
    message: "cancel cannot be combined with period edits",
  });

export async function GET(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; programId: string; assignmentId: string }>;
  },
) {
  const { orgId, programId, assignmentId } = await params;
  // Any ACTIVE member may read their OWN assignment (usage counts, limits);
  // anyone else's needs `programs.read`. Spend stays with `programs.read`
  // (#1527 P0-2).
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) return access.error;
  if (!access.org.canSponsor) {
    return NextResponse.json(
      { error: "Organization does not sponsor programs" },
      { status: 404 },
    );
  }

  const canReadAll = hasOrgPermission(access.member, "programs.read");
  const assignment = await prisma.programAssignment.findFirst({
    relationLoadStrategy: "join",
    where: {
      id: assignmentId,
      programId,
      program: { contract: { organizationId: orgId } },
      ...(!canReadAll && { orgMembershipId: access.member.id }),
    },
    include: {
      orgMembership: {
        include: { user: { select: { id: true, name: true, email: true } } },
      },
      // The bookings counted against the place; one the member paid for is not.
      utilizations: {
        where: { payment: orgFundedLegsWhere() },
        orderBy: { createdAt: "desc" },
        take: 50,
      },
    },
  });
  if (!assignment) {
    return NextResponse.json(
      { error: "Assignment not found" },
      { status: 404 },
    );
  }
  if (canReadAll) return NextResponse.json(withAmountCurrency({ assignment }));
  const { consumedPaise: _spend, utilizations, ...own } = assignment;
  return NextResponse.json({
    assignment: {
      ...own,
      utilizations: utilizations.map((u) => ({
        id: u.id,
        engagementsConsumed: u.engagementsConsumed,
        wasOverage: u.wasOverage,
        reversedAt: u.reversedAt,
        appointmentIds: u.appointmentIds,
        createdAt: u.createdAt,
      })),
    },
  });
}

const placeRefusal = (code: string, message: string) =>
  Object.assign(new Error(message), { httpStatus: 409, code });
const placeStarted = (message: string) =>
  placeRefusal("PLACE_STARTED", message);

/** The refusal for a place that no longer is as it was read: moved by another change, or over. */
async function placeMoved(tx: Tx, assignmentId: string, over: Error) {
  const live = await tx.programAssignment.count({
    where: { id: assignmentId, status: { in: ["ACTIVE", "PAUSED"] } },
  });
  return live > 0
    ? Object.assign(
        new Error(
          "Someone just changed this place. Reload the page, check it, then try again.",
        ),
        { httpStatus: 409, code: "ASSIGNMENT_CHANGED" },
      )
    : over;
}

async function stageSeatRevokedNotices(
  tx: Tx,
  args: {
    orgId: string;
    orgName: string;
    programId: string;
    assignmentId: string;
    orgMembershipId: string;
  },
): Promise<{ bells: StagedTrigger[]; emails: StagedEmail[] }> {
  const targetMembership = tx.orgMembership?.findUnique
    ? await tx.orgMembership.findUnique({
        where: { id: args.orgMembershipId },
        select: { userId: true },
      })
    : null;
  if (!targetMembership?.userId) return { bells: [], emails: [] };
  const prog = tx.program?.findUnique
    ? await tx.program.findUnique({
        where: { id: args.programId },
        select: { name: true },
      })
    : null;
  const programName = prog?.name ?? "Program";
  const dashboardUrl = `${getAppUrl()}/dashboard/organization/${args.orgId}`;
  const bells =
    (await notifyOrgSeatRevoked(
      targetMembership.userId,
      {
        organizationId: args.orgId,
        orgName: args.orgName,
        programName,
        dashboardUrl,
      },
      { tx },
    )) ?? [];
  const emails = await stageOrgContractAndSeatEmail(tx, {
    recipientUserIds: [targetMembership.userId],
    entityId: args.assignmentId,
    kind: "SEAT_REVOKED",
    orgName: args.orgName,
    programName,
    dashboardUrl,
  });
  return { bells, emails };
}

/**
 * S3776 — the PATCH transaction body extracted so the route handler stays
 * under the complexity budget. Behavior identical to the previous inline
 * version (cancel cascade vs guarded period edit).
 */
/**
 * S3776 — early-cancel branch of the patch, extracted.
 */
async function cancelAssignment(
  tx: Tx,
  ctx: {
    orgId: string;
    orgName: string;
    programId: string;
    assignmentId: string;
    actorOrgMembershipId: string;
  },
  current: { orgMembershipId: string; periodStart: Date; periodEnd: Date },
) {
  const { orgId, orgName, programId, assignmentId, actorOrgMembershipId } = ctx;
  // Never later than its own end, which would add days it was not held.
  const cancelEnd = new Date(
    Math.max(
      Math.min(Date.now(), current.periodEnd.getTime()),
      current.periodStart.getTime(),
    ),
  );
  const claimed = await tx.programAssignment.updateMany({
    where: {
      id: assignmentId,
      status: "ACTIVE",
      periodStart: current.periodStart,
      periodEnd: current.periodEnd,
    },
    data: { status: "CANCELLED", periodEnd: cancelEnd },
  });
  if (claimed.count === 0) {
    throw await placeMoved(
      tx,
      assignmentId,
      Object.assign(
        new Error(
          "Assignment is not active (already rolled, closed, or cancelled)",
        ),
        { httpStatus: 409, code: "ASSIGNMENT_NOT_ACTIVE" },
      ),
    );
  }
  await adjustActiveSeatCount(tx, { programId, delta: -1 });
  await tx.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorOrgMembershipId,
      targetOrgMembershipId: current.orgMembershipId,
      category: "PROGRAM",
      action: AUDIT_ACTIONS.PROGRAM.PROGRAM_UNASSIGNED,
      description: "Program assignment cancelled early",
      details: { programId, assignmentId, cancelledEarly: true },
    },
  });
  const notices = await stageSeatRevokedNotices(tx, {
    orgId,
    orgName,
    programId,
    assignmentId,
    orgMembershipId: current.orgMembershipId,
  });
  const assignment = await tx.programAssignment.findUniqueOrThrow({
    where: { id: assignmentId },
  });
  return { assignment, ...notices };
}

async function applyAssignmentPatch(
  tx: Tx,
  ctx: {
    orgId: string;
    orgName: string;
    programId: string;
    assignmentId: string;
    actorOrgMembershipId: string;
    body: z.infer<typeof PatchBodySchema>;
  },
) {
  // actorOrgMembershipId rides ctx for the extracted branches; this scope no
  // longer consumes it directly (S1854).
  const { orgId, programId, assignmentId, body } = ctx;
  const current = await tx.programAssignment.findFirst({
    where: {
      id: assignmentId,
      programId,
      program: { contract: { organizationId: orgId } },
    },
  });
  if (!current) {
    throw Object.assign(new Error("Assignment not found"), {
      httpStatus: 404,
    });
  }

  // #779 §B — early cancellation. Claim only an ACTIVE row so a concurrent
  // cancel / cycle-rollover can't double-free the seat. periodEnd clamps to
  // periodStart for a not-yet-started allocation (no negative period).
  if (body.cancel) {
    return cancelAssignment(tx, ctx, current);
  }

  // S3776 — period-edit branch extracted (see editAssignmentPeriod).
  const assignment = await editAssignmentPeriod(tx, ctx, current);
  return {
    assignment,
    bells: [] as StagedTrigger[],
    emails: [] as StagedEmail[],
  };
}

/** Why these dates can't stand on a per-person licence; null when they can. */
function heldDaysRefusal(
  current: { periodStart: Date; periodEnd: Date },
  nextStart: Date,
  nextEnd: Date,
) {
  const now = new Date();
  const today = istDayStart(now);
  const movesStart = nextStart.getTime() !== current.periodStart.getTime();
  if (current.periodStart > now) {
    return movesStart && nextStart < today
      ? placeRefusal(
          "PLACE_START_PAST",
          "This place can’t start before today. Choose today or later.",
        )
      : null;
  }
  if (movesStart) {
    return placeStarted(
      "This place has already started, so its first day can’t change.",
    );
  }
  if (nextEnd < current.periodEnd && nextEnd < today) {
    return placeStarted(
      "This place has already started, so it can’t end before today. Choose today or later, or cancel it.",
    );
  }
  return nextEnd > current.periodEnd && current.periodEnd < today
    ? placeRefusal(
        "PLACE_OVER",
        "This place has already ended, so it can’t be made longer. Add the person again instead.",
      )
    : null;
}

/** Refuses dates that would drop days a person held on a per-person licence, or add days nobody did. */
async function assertKeepsHeldDays(
  tx: Tx,
  programId: string,
  current: { periodStart: Date; periodEnd: Date },
  nextStart: Date,
  nextEnd: Date,
): Promise<void> {
  const refusal = heldDaysRefusal(current, nextStart, nextEnd);
  if (refusal && (await billsPerPerson(tx, programId))) throw refusal;
}

/**
 * S3776 — guarded period-edit branch of the patch, extracted. Claims only
 * live rows (see the resurrection note inside) and writes the update audit.
 */
async function editAssignmentPeriod(
  tx: Tx,
  ctx: {
    orgId: string;
    programId: string;
    assignmentId: string;
    actorOrgMembershipId: string;
    body: z.infer<typeof PatchBodySchema>;
  },
  current: { orgMembershipId: string; periodStart: Date; periodEnd: Date },
) {
  const { orgId, programId, assignmentId, actorOrgMembershipId, body } = ctx;
  const nextStart = body.periodStart ?? current.periodStart;
  const nextEnd = body.periodEnd ?? current.periodEnd;
  if (nextEnd.getTime() <= nextStart.getTime()) {
    throw Object.assign(new Error("periodEnd must be after periodStart"), {
      httpStatus: 400,
    });
  }
  await assertKeepsHeldDays(tx, programId, current, nextStart, nextEnd);
  // #1132 follow-up — period edits must not resurrect terminal rows. A
  // plain update() here let a MAINTAINER extend the period of a
  // ROLLED / CLOSED / CANCELLED assignment, silently re-arming the
  // sponsored-spend entitlement that checkout resolves by window alone.
  // Claim only live rows via CAS, mirroring the cancel path above.
  const claimedPeriod = await tx.programAssignment
    .updateMany({
      where: {
        id: assignmentId,
        status: { in: ["ACTIVE", "PAUSED"] },
        // The dates checked above; the untouched one is written back.
        periodStart: current.periodStart,
        periodEnd: current.periodEnd,
      },
      data: {
        periodStart: nextStart,
        periodEnd: nextEnd,
      },
    })
    .catch((error: unknown) => {
      if (!isExclusionViolation(error)) throw error;
      throw Object.assign(
        new ProgramAssignmentOverlapError(programId, current.orgMembershipId),
        { code: "ASSIGNMENT_OVERLAP" },
      );
    });
  if (claimedPeriod.count === 0) {
    throw await placeMoved(
      tx,
      assignmentId,
      Object.assign(
        new Error(
          "Assignment is no longer live (rolled, closed, or cancelled); its period can no longer change",
        ),
        { httpStatus: 409, code: "ASSIGNMENT_NOT_LIVE" },
      ),
    );
  }
  const next = await tx.programAssignment.findUniqueOrThrow({
    where: { id: assignmentId },
  });
  await tx.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorOrgMembershipId,
      targetOrgMembershipId: current.orgMembershipId,
      category: "PROGRAM",
      action: AUDIT_ACTIONS.PROGRAM.PROGRAM_ASSIGNMENT_UPDATED,
      description: "Program assignment period updated",
      details: {
        programId,
        assignmentId,
        from: {
          periodStart: current.periodStart.toISOString(),
          periodEnd: current.periodEnd.toISOString(),
        },
        to: {
          periodStart: nextStart.toISOString(),
          periodEnd: nextEnd.toISOString(),
        },
      },
    },
  });
  return next;
}

async function authorizeAssignmentMutation(
  params: Promise<{ orgId: string; programId: string; assignmentId: string }>,
  options: { permission: "programs.assign" },
) {
  const { orgId, programId, assignmentId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: options.permission,
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return { error: access.error };
  return {
    error: null,
    orgId,
    orgName: access.org.name,
    programId,
    assignmentId,
    member: access.member,
  };
}

function handleAssignmentError(assignmentError: unknown): NextResponse {
  if (assignmentError instanceof Error && "httpStatus" in assignmentError) {
    const { message, httpStatus, code } = assignmentError as Error & {
      httpStatus?: unknown;
      code?: unknown;
    };
    return NextResponse.json(
      code ? { error: message, code } : { error: message },
      { status: typeof httpStatus === "number" ? httpStatus : 500 },
    );
  }
  Sentry.captureException(
    assignmentError instanceof Error
      ? assignmentError
      : new Error(String(assignmentError)),
    { tags: { subsystem: "enterprise" } },
  );
  throw assignmentError;
}

export async function PATCH(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; programId: string; assignmentId: string }>;
  },
) {
  const auth = await authorizeAssignmentMutation(params, {
    permission: "programs.assign",
  });
  if (auth.error) return auth.error;
  const { orgId, orgName, programId, assignmentId, member } = auth;

  const raw = await req.json().catch(() => null);
  const parsed = PatchBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  // #1851 decision 3 — changing a seat's period needs OWNER or MAINTAINER:
  // extending one re-arms sponsored spend. MANAGER keeps assign and unassign
  // (programs.assign), which includes ending a seat early with `cancel`.
  if (
    (body.periodStart !== undefined || body.periodEnd !== undefined) &&
    !hasOrgPermission(member, "programs.seat.period")
  ) {
    return NextResponse.json(
      {
        error: "Only an Owner or Maintainer can change a seat's period.",
        code: "SEAT_PERIOD_REQUIRES_MAINTAINER",
      },
      { status: 403 },
    );
  }

  try {
    const outcome = await prisma.$transaction(async (tx) =>
      applyAssignmentPatch(tx, {
        orgId,
        orgName,
        programId,
        assignmentId,
        actorOrgMembershipId: member.id,
        body,
      }),
    );

    await flushNotificationsAfter(
      {
        bells: outcome.bells,
        emails:
          outcome.emails.length > 0
            ? [
                {
                  rows: outcome.emails,
                  emailType: ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
                  budgetMs: EMAIL_BUDGET_MS.REQUEST,
                },
              ]
            : [],
      },
      "org.program.seat-revoked",
    );

    return NextResponse.json(
      withAmountCurrency({ assignment: outcome.assignment }),
    );
  } catch (err) {
    return handleAssignmentError(err);
  }
}

export async function DELETE(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; programId: string; assignmentId: string }>;
  },
) {
  const auth = await authorizeAssignmentMutation(params, {
    permission: "programs.assign",
  });
  if (auth.error) return auth.error;
  const { orgId, orgName, programId, assignmentId, member } = auth;

  try {
    const notices = await prisma.$transaction(async (tx) => {
      const current = await tx.programAssignment.findFirst({
        where: {
          id: assignmentId,
          programId,
          program: { contract: { organizationId: orgId } },
        },
        include: { _count: { select: { utilizations: true } } },
      });
      if (!current) {
        throw Object.assign(new Error("Assignment not found"), {
          httpStatus: 404,
        });
      }
      if (current._count.utilizations > 0) {
        throw Object.assign(
          new Error(
            "Sessions are booked on this place, so it can’t be deleted. Cancel it instead.",
          ),
          { httpStatus: 409, code: "PLACE_USED" },
        );
      }
      const now = new Date();
      if (current.periodStart <= now && (await billsPerPerson(tx, programId))) {
        throw placeStarted(
          "This place has already started, so it can’t be deleted. Cancel it instead, and only the days used are billed.",
        );
      }
      // The status read above decides whether a billed seat is freed, so it must still hold.
      const deleted = await tx.programAssignment.deleteMany({
        where: {
          id: assignmentId,
          status: current.status,
          periodStart: current.periodStart,
        },
      });
      if (deleted.count === 0) {
        throw Object.assign(
          new Error("This assignment was just changed or removed"),
          { httpStatus: 404 },
        );
      }
      // For ACTIVE LICENSED_SEAT assignments the seat is freed; PAUSED or
      // already-terminated rows do not hold an active seat.
      let staged: { bells: StagedTrigger[]; emails: StagedEmail[] } = {
        bells: [],
        emails: [],
      };
      if (current.status === "ACTIVE") {
        await adjustActiveSeatCount(tx, { programId, delta: -1 });
        staged = await stageSeatRevokedNotices(tx, {
          orgId,
          orgName,
          programId,
          assignmentId,
          orgMembershipId: current.orgMembershipId,
        });
      }
      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          actorOrgMembershipId: member.id,
          targetOrgMembershipId: current.orgMembershipId,
          category: "PROGRAM",
          action: AUDIT_ACTIONS.PROGRAM.PROGRAM_UNASSIGNED,
          description: "Member unassigned from a program",
          details: { programId, assignmentId },
        },
      });
      return staged;
    });

    await flushNotificationsAfter(
      {
        bells: notices.bells,
        emails:
          notices.emails.length > 0
            ? [
                {
                  rows: notices.emails,
                  emailType: ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
                  budgetMs: EMAIL_BUDGET_MS.REQUEST,
                },
              ]
            : [],
      },
      "org.program.seat-deleted",
    );

    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return handleAssignmentError(err);
  }
}
