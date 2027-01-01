/**
 * GET  /api/organizations/[orgId]/programs/[programId]/assignments
 * POST /api/organizations/[orgId]/programs/[programId]/assignments
 *
 * Per-member program entitlements. GET lists assignments for the
 * program; POST creates one via `claimProgramAssignment`, which handles
 * the upsert + period uniqueness invariant.
 *
 * Activating a LICENSED_SEAT assignment bumps `activeSeatCount` on the
 * config — the enforcement happens on the next billing cycle when
 * generate-subscription-invoices reads this value.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import {
  assertSeatsActive,
  claimProgramAssignment,
  ProgramAssignmentOverlapError,
  ProgramSeatEndedError,
  reviveCancelledSeats,
} from "@/lib/api/organizations/program-helpers";
import {
  ASSIGNEE_SELECT,
  checkAssignee,
  SPONSOR_SEAT_MESSAGES,
  type AssigneeRefusal,
} from "@/lib/api/organizations/sponsor-seat";
import { adjustActiveSeatCount } from "@/lib/api/organizations/seat-count";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { StagedRecipientEmail as StagedEmail } from "@/lib/email/send-to-recipients";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgContractAndSeatEmail,
} from "@/lib/email/senders/onboarding";
import type { StagedTrigger } from "@/lib/novu";
import { notifyOrgSeatAssigned } from "@/lib/novu/org-workflows";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { getAppUrl } from "@/lib/url";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const CreateBodySchema = z
  .object({
    orgMembershipId: z.string().min(1).optional(),
    orgMembershipIds: z.array(z.string().min(1)).min(1).max(100).optional(),
    periodStart: z.coerce.date(),
    periodEnd: z.coerce.date(),
  })
  .refine(
    (data) =>
      Boolean(data.orgMembershipId) ||
      Boolean(data.orgMembershipIds && data.orgMembershipIds.length > 0),
    {
      message: "orgMembershipId or orgMembershipIds is required",
      path: ["orgMembershipId"],
    },
  );

export async function GET(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; programId: string }>;
  },
) {
  const { orgId, programId } = await params;
  // Any ACTIVE member may call this, but the roster (every assignee's name,
  // email and spend) is `programs.read`; everyone else gets only their own
  // rows, without consumedPaise (#1527 P0-2).
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) return access.error;
  if (!access.org.canSponsor) {
    return NextResponse.json(
      { error: "Organization does not sponsor programs" },
      { status: 404 },
    );
  }

  // Belt-and-braces: don't leak assignments from a program in a
  // sibling org even if the caller knows the programId.
  const program = await prisma.program.findFirst({
    where: { id: programId, contract: { organizationId: orgId } },
    select: { id: true },
  });
  if (!program) {
    return NextResponse.json({ error: "Program not found" }, { status: 404 });
  }

  const canReadAll = hasOrgPermission(access.member, "programs.read");
  const url = new URL(req.url);
  const orgMembershipId = canReadAll
    ? (url.searchParams.get("orgMembershipId") ?? undefined)
    : access.member.id;

  const assignments = await prisma.programAssignment.findMany({
    where: {
      programId,
      ...(orgMembershipId && { orgMembershipId }),
    },
    include: {
      orgMembership: {
        select: {
          id: true,
          role: true,
          user: { select: { id: true, name: true, email: true } },
        },
      },
    },
    orderBy: { periodStart: "desc" },
  });

  return NextResponse.json({
    data: canReadAll
      ? assignments
      : assignments.map(({ consumedPaise: _spend, ...own }) => own),
  });
}

type CreateAssignmentBody = z.infer<typeof CreateBodySchema>;
type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function assignSingleMembershipInTx(
  tx: TxClient,
  args: {
    orgId: string;
    orgName: string;
    programId: string;
    programName: string;
    actorOrgMembershipId: string;
    singleMembershipId: string;
    body: CreateAssignmentBody;
  },
) {
  const { orgId, orgName, programId, programName, singleMembershipId, body } =
    args;
  const checked = checkAssignee(
    await tx.orgMembership.findFirst({
      where: { id: singleMembershipId, organizationId: orgId },
      select: ASSIGNEE_SELECT,
    }),
    singleMembershipId,
    args.actorOrgMembershipId,
  );
  if (!checked.ok) return checked;
  const { membership } = checked;

  const { assignment, created } = await claimProgramAssignment(tx, {
    programId,
    orgMembershipId: singleMembershipId,
    periodStart: body.periodStart,
    periodEnd: body.periodEnd,
  });
  let stagedBells: StagedTrigger[] = [];
  let stagedEmails: StagedEmail[] = [];
  if (created) {
    const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}`;
    await adjustActiveSeatCount(tx, { programId, delta: 1 });
    await tx.program.updateMany({
      where: { id: programId, configLockedAt: null },
      data: { configLockedAt: new Date() },
    });
    await dispatchWebhookEvent({
      prisma: tx,
      organizationId: orgId,
      eventType: "program.assigned",
      payload: {
        assignmentId: assignment.id,
        programId,
        orgMembershipId: singleMembershipId,
        userId: membership.userId,
        periodStart: body.periodStart.toISOString(),
        periodEnd: body.periodEnd.toISOString(),
      },
    });
    stagedBells =
      (await notifyOrgSeatAssigned(
        membership.userId,
        {
          organizationId: orgId,
          orgName,
          programName,
          dashboardUrl,
        },
        { tx },
      )) ?? [];
    stagedEmails = await stageOrgContractAndSeatEmail(tx, {
      recipientUserIds: [membership.userId],
      entityId: assignment.id,
      kind: "SEAT_ASSIGNED",
      orgName,
      programName,
      dashboardUrl,
    });
  }
  await tx.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorOrgMembershipId: args.actorOrgMembershipId,
      targetOrgMembershipId: singleMembershipId,
      category: "PROGRAM",
      action: AUDIT_ACTIONS.PROGRAM.PROGRAM_ASSIGNED,
      description: `Assigned a member to program "${programName}"`,
      details: {
        programId,
        orgMembershipId: singleMembershipId,
        periodStart: body.periodStart.toISOString(),
        periodEnd: body.periodEnd.toISOString(),
      },
    },
  });
  return {
    ok: true as const,
    assignment,
    assignments: [assignment],
    stagedBells,
    stagedEmails,
    newlyAssignedTargets: [] as Array<{ assignmentId: string; userId: string }>,
  };
}

async function assignBulkMembershipsInTx(
  tx: TxClient,
  args: {
    orgId: string;
    programId: string;
    actorOrgMembershipId: string;
    targetMembershipIds: string[];
    body: CreateAssignmentBody;
  },
) {
  const { orgId, programId, targetMembershipIds, body } = args;
  const foundMemberships = await tx.orgMembership.findMany({
    where: { id: { in: targetMembershipIds }, organizationId: orgId },
    select: ASSIGNEE_SELECT,
  });
  const membershipById = new Map(foundMemberships.map((m) => [m.id, m]));
  for (const targetOrgMembershipId of targetMembershipIds) {
    const checked = checkAssignee(
      membershipById.get(targetOrgMembershipId) ?? null,
      targetOrgMembershipId,
      args.actorOrgMembershipId,
    );
    if (!checked.ok) return checked;
  }

  const overlapping = await tx.programAssignment.findFirst({
    where: {
      programId,
      orgMembershipId: { in: targetMembershipIds },
      status: "ACTIVE",
      periodStart: { lt: body.periodEnd, not: body.periodStart },
      periodEnd: { gt: body.periodStart },
    },
    select: { orgMembershipId: true },
  });
  if (overlapping) {
    throw new ProgramAssignmentOverlapError(
      programId,
      overlapping.orgMembershipId,
    );
  }

  const existingExact = await tx.programAssignment.findMany({
    where: {
      programId,
      orgMembershipId: { in: targetMembershipIds },
      periodStart: body.periodStart,
    },
    select: { orgMembershipId: true },
  });
  const existingExactSet = new Set(existingExact.map((e) => e.orgMembershipId));

  const ins = await tx.programAssignment.createMany({
    data: targetMembershipIds.map((orgMembershipId) => ({
      programId,
      orgMembershipId,
      periodStart: body.periodStart,
      periodEnd: body.periodEnd,
    })),
    skipDuplicates: true,
  });
  const revived =
    ins.count < targetMembershipIds.length
      ? await reviveCancelledSeats(tx, {
          programId,
          orgMembershipIds: targetMembershipIds,
          periodStart: body.periodStart,
          periodEnd: body.periodEnd,
        })
      : new Set<string>();
  const createdCount = ins.count + revived.size;

  const rows = await tx.programAssignment.findMany({
    where: {
      programId,
      orgMembershipId: { in: targetMembershipIds },
      periodStart: body.periodStart,
    },
  });
  assertSeatsActive(rows);
  const rowByMembershipId = new Map(rows.map((r) => [r.orgMembershipId, r]));
  const createdAssignments = targetMembershipIds
    .map((id) => rowByMembershipId.get(id))
    .filter((r): r is NonNullable<typeof r> => Boolean(r));

  await tx.orgAuditLog.createMany({
    data: targetMembershipIds.map((targetOrgMembershipId) => ({
      organizationId: orgId,
      actorOrgMembershipId: args.actorOrgMembershipId,
      targetOrgMembershipId,
      category: "PROGRAM" as const,
      action: AUDIT_ACTIONS.PROGRAM.PROGRAM_ASSIGNED,
      description: "Assigned a member to a program",
      details: {
        programId,
        orgMembershipId: targetOrgMembershipId,
        periodStart: body.periodStart.toISOString(),
        periodEnd: body.periodEnd.toISOString(),
      },
    })),
  });

  const newlyCreatedAssignments = createdAssignments.filter(
    (a) =>
      !existingExactSet.has(a.orgMembershipId) ||
      revived.has(a.orgMembershipId),
  );
  const newlyAssignedTargets: Array<{ assignmentId: string; userId: string }> =
    [];
  for (const created of newlyCreatedAssignments) {
    const targetUserId = membershipById.get(created.orgMembershipId)?.userId;
    await dispatchWebhookEvent({
      prisma: tx,
      organizationId: orgId,
      eventType: "program.assigned",
      payload: {
        assignmentId: created.id,
        programId,
        orgMembershipId: created.orgMembershipId,
        userId: targetUserId,
        periodStart: body.periodStart.toISOString(),
        periodEnd: body.periodEnd.toISOString(),
      },
    });
    if (targetUserId) {
      newlyAssignedTargets.push({
        assignmentId: created.id,
        userId: targetUserId,
      });
    }
  }

  if (createdCount > 0) {
    await adjustActiveSeatCount(tx, {
      programId,
      delta: createdCount,
    });
    await tx.program.updateMany({
      where: { id: programId, configLockedAt: null },
      data: { configLockedAt: new Date() },
    });
  }

  return {
    ok: true as const,
    assignment: createdAssignments[0],
    assignments: createdAssignments,
    stagedBells: [] as StagedTrigger[],
    stagedEmails: [] as StagedEmail[],
    newlyAssignedTargets,
  };
}

function buildAssignmentErrorResponse(
  outcome: AssigneeRefusal,
  includeMembershipId: boolean,
): NextResponse {
  const extraMember = includeMembershipId
    ? { orgMembershipId: outcome.orgMembershipId }
    : {};
  if (outcome.code === "SELF") {
    return NextResponse.json(
      {
        error: SPONSOR_SEAT_MESSAGES.SELF,
        code: "SPONSOR_SELF",
        ...extraMember,
      },
      { status: 409 },
    );
  }
  if (outcome.code === "ROLE") {
    return NextResponse.json(
      {
        error: SPONSOR_SEAT_MESSAGES.ROLE,
        code: "SPONSOR_SEAT_ROLE",
        ...extraMember,
      },
      { status: 409 },
    );
  }
  if (outcome.code === "FOREIGN") {
    return NextResponse.json(
      {
        error: "Membership does not belong to this organization",
        code: "MEMBERSHIP_FOREIGN",
        ...extraMember,
      },
      { status: 400 },
    );
  }
  return NextResponse.json(
    {
      error: `Cannot assign a ${outcome.status} membership to a program`,
      code: "MEMBERSHIP_NOT_ACTIVE",
      ...extraMember,
    },
    { status: 409 },
  );
}

async function flushSeatAssignedNotifications(
  stagedBells: StagedTrigger[],
  stagedEmails: StagedEmail[],
): Promise<void> {
  await flushNotificationsAfter(
    {
      bells: stagedBells,
      emails:
        stagedEmails.length > 0
          ? [
              {
                rows: stagedEmails,
                emailType: ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
                budgetMs: EMAIL_BUDGET_MS.REQUEST,
              },
            ]
          : [],
    },
    "org.program.seat-assigned",
  );
}

export async function POST(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; programId: string }>;
  },
) {
  const { orgId, programId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "programs.assign",
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);
  const parsed = CreateBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;
  if (body.periodEnd.getTime() <= body.periodStart.getTime()) {
    return NextResponse.json(
      { error: "periodEnd must be after periodStart" },
      { status: 400 },
    );
  }

  const targetMembershipIds = Array.from(
    new Set(
      body.orgMembershipIds ??
        (body.orgMembershipId ? [body.orgMembershipId] : []),
    ),
  );

  const program = await prisma.program.findFirst({
    where: { id: programId, contract: { organizationId: orgId } },
    select: { id: true, name: true, status: true },
  });
  if (!program) {
    return NextResponse.json({ error: "Program not found" }, { status: 404 });
  }
  if (program.status !== "ACTIVE") {
    return NextResponse.json(
      { error: `Cannot assign to a ${program.status} program` },
      { status: 409 },
    );
  }
  const programName = program.name ?? "Program";

  try {
    const outcome = await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) =>
          targetMembershipIds.length === 1
            ? assignSingleMembershipInTx(tx, {
                orgId,
                orgName: access.org.name,
                programId,
                programName,
                actorOrgMembershipId: access.member.id,
                singleMembershipId: targetMembershipIds[0],
                body,
              })
            : assignBulkMembershipsInTx(tx, {
                orgId,
                programId,
                actorOrgMembershipId: access.member.id,
                targetMembershipIds,
                body,
              }),
        { isolationLevel: "Serializable", timeout: 15_000 },
      ),
    );

    if (!outcome.ok) {
      return buildAssignmentErrorResponse(
        outcome,
        Boolean(body.orgMembershipIds),
      );
    }

    const stagedBells = [...outcome.stagedBells];
    const stagedEmails = [...outcome.stagedEmails];
    if (outcome.newlyAssignedTargets.length > 0) {
      const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}`;
      for (const target of outcome.newlyAssignedTargets) {
        try {
          const bells =
            (await notifyOrgSeatAssigned(
              target.userId,
              {
                organizationId: orgId,
                orgName: access.org.name,
                programName,
                dashboardUrl,
              },
              { deferAttempt: true },
            )) ?? [];
          const emails = await stageOrgContractAndSeatEmail(prisma, {
            recipientUserIds: [target.userId],
            entityId: target.assignmentId,
            kind: "SEAT_ASSIGNED",
            orgName: access.org.name,
            programName,
            dashboardUrl,
          });
          stagedBells.push(...bells);
          stagedEmails.push(...emails);
        } catch (err) {
          console.error(
            "[assignments] seat-assigned staging failed",
            target.assignmentId,
            err,
          );
        }
      }
    }

    await flushSeatAssignedNotifications(stagedBells, stagedEmails);

    return NextResponse.json(
      withAmountCurrency({
        assignment: outcome.assignment,
        assignments: outcome.assignments,
      }),
      { status: 201 },
    );
  } catch (err) {
    if (
      err instanceof Error &&
      err.name === "ProgramAssignmentOverlapError" &&
      "orgMembershipId" in err
    ) {
      return NextResponse.json(
        {
          error: err.message,
          code: "ASSIGNMENT_OVERLAP",
          orgMembershipId: err.orgMembershipId,
        },
        { status: 409 },
      );
    }
    // Two overlapping assignments at once: the constraint refuses the second.
    if (isExclusionViolation(err)) {
      return NextResponse.json(
        {
          error: "This member already has a seat in that period.",
          code: "ASSIGNMENT_OVERLAP",
        },
        { status: 409 },
      );
    }
    if (err instanceof ProgramSeatEndedError) {
      return NextResponse.json(
        {
          error: err.message,
          code: "ASSIGNMENT_NOT_ACTIVE",
          orgMembershipId: err.orgMembershipId,
        },
        { status: 409 },
      );
    }
    throw err;
  }
}
