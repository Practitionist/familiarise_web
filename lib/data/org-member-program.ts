/**
 * Data layer for /dashboard/organization/[orgId]/my-program (LEARNER per-org
 * view). Server-only reads, extracted out of the RSC page so the page stays a
 * thin renderer and the queries are reusable + unit-testable (repo convention:
 * lib/data/* for RSC read-fetchers). #777 §C.
 *
 * Money state here (overage owed) is read fresh on every request — never cache
 * it (see the v2 money-safety rule); staleness would mislead a learner about
 * what they owe.
 */
import prisma from "@/lib/prisma";
import { toPlain } from "@/lib/data/serialize";
import { orgFundedLegsWhere } from "@/lib/payments/org-funded";
export async function getMyProgramData(params: {
  orgId: string;
  orgMembershipId: string;
  userId: string;
}) {
  const { orgId, orgMembershipId, userId } = params;
  const now = new Date();

  // Active assignments for this membership in the current cycle. Latest first.
  const assignments = await prisma.programAssignment.findMany({
    relationLoadStrategy: "join",
    where: {
      orgMembershipId,
      status: "ACTIVE",
      periodStart: { lte: now },
      periodEnd: { gte: now },
    },
    orderBy: { periodStart: "desc" },
    include: {
      program: {
        include: {
          licensedSeatConfig: true,
          creditPoolConfig: true,
          contract: {
            select: {
              id: true,
              status: true,
              billingAccount: { select: { fundingSource: true } },
            },
          },
        },
      },
    },
  });

  // Latest 20 bookings counted against this membership's assignments, so none
  // the member paid for. Pull the
  // assignmentId set first so the WHERE stays index-friendly.
  const allAssignmentIds = await prisma.programAssignment.findMany({
    where: { orgMembershipId },
    select: { id: true },
  });
  const rawUtilizations = allAssignmentIds.length
    ? await prisma.bookingUtilization.findMany({
        relationLoadStrategy: "join",
        where: {
          programAssignmentId: { in: allAssignmentIds.map((a) => a.id) },
          payment: orgFundedLegsWhere(),
        },
        orderBy: { createdAt: "desc" },
        take: 20,
        include: {
          programAssignment: {
            select: {
              program: {
                select: { type: true },
              },
            },
          },
          payment: {
            select: {
              id: true,
              appointment: {
                select: {
                  id: true,
                  appointmentType: true,
                  consultation: {
                    select: { consultationPlan: { select: { title: true } } },
                  },
                  mentorship: {
                    select: { mentorshipPlan: { select: { title: true } } },
                  },
                  webinar: {
                    select: { webinarPlan: { select: { title: true } } },
                  },
                  class: { select: { classPlan: { select: { title: true } } } },
                },
              },
            },
          },
        },
      })
    : [];
  const utilizations = rawUtilizations.map((u) => ({
    ...u,
    programSubType: u.programAssignment?.program?.type ?? null,
  }));

  // #777 §C.5/§F — outstanding member-owed overage for this learner (paise).
  // Mirrors the /dashboard/overage filter so the deep-link is consistent.
  const memberOverages = await prisma.overageEvent.findMany({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: ["PENDING", "FAILED"] },
      payment: { is: { userId } },
    },
    select: { marginalPaise: true, programAssignmentId: true },
  });
  const outstandingOveragePaise = memberOverages.reduce(
    (sum, o) => sum + o.marginalPaise,
    0,
  );
  const overagePaiseByAssignment = memberOverages.reduce<
    Record<string, number>
  >((acc, o) => {
    acc[o.programAssignmentId] =
      (acc[o.programAssignmentId] ?? 0) + o.marginalPaise;
    return acc;
  }, {});

  // #777 §C.2 (SCHEMA-FREE) — active programs under the org's active contracts
  // this learner is NOT yet assigned to. Read-only discovery; assignment stays
  // a MAINTAINER action, with no self-service enrollment-request model.
  const assignedProgramIds = new Set(assignments.map((a) => a.program.id));
  const eligiblePrograms = (
    await prisma.program.findMany({
      where: {
        status: "ACTIVE",
        contract: { organizationId: orgId, status: "ACTIVE" },
      },
      select: { id: true, name: true, type: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    })
  ).filter((p) => !assignedProgramIds.has(p.id));

  // toPlain — assignment/utilization rows carry an inspect symbol (see serialize.ts)
  return toPlain({
    assignments,
    utilizations,
    outstandingOveragePaise,
    overagePaiseByAssignment,
    eligiblePrograms,
  });
}
