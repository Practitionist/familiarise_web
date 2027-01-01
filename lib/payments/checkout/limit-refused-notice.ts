/**
 * The first booking, or mentorship session its expert sets, that the sponsor's used-up limit refuses in a programme's
 * period is told to its owners and managers, by one bell and one email; the later ones are not. The refusal rolled its own transaction back, so this
 * is written after it, and nothing here reaches the member's answer.
 */
import type { OrgRole } from "@prisma/client";

import { scheduleAfter } from "@/lib/api/after-safe";
import { longDay } from "@/lib/dashboard/org-commerce/days";
import { stageOrgOperationalEmail } from "@/lib/email/senders/money";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import type { OverageContext } from "@/lib/payments/billing/overage";
import { cycleOverageSoFarPaise } from "@/lib/payments/billing/overage-cycle";
import {
  overageContextOf,
  programmeUseSelect,
} from "@/lib/payments/billing/overage-preview";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import prisma from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { formatCurrencyAmount } from "@/utils/formatting";

const TOLD: OrgRole[] = ["OWNER", "MAINTAINER", "MANAGER"];
const CLAIM_SCOPE = "program.limit-refused";

/** The member's own booking, or a session their expert set for a mentorship they already have. */
type Refused = "BOOKING" | "MENTORSHIP_SESSION";

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

/** What the member has used of what refused them, after "have used". */
function usedOf(limit: OverageContext): string {
  if (limit.overageBehavior !== "BLOCK") {
    return `${inr(limit.cycleOverageSoFarPaise ?? 0)} of the ${inr(limit.maxOveragePerCyclePaise ?? 0)} allowed past their limit`;
  }
  return limit.programType === "CREDIT_POOL"
    ? `${inr(limit.consumedPaise ?? 0)} of their ${inr(limit.creditBudgetPaise ?? 0)} budget`
    : `${limit.engagementsUsed ?? 0} of ${limit.coveredEngagementsPerCycle ?? 0} sessions`;
}

/** Tells the sponsor that this seat's limit refused its member, unless it was told in this period. Never throws. */
export function tellSponsorLimitRefused(
  programAssignmentId: string,
  refused: Refused = "BOOKING",
): Promise<void> {
  return scheduleAfter(
    () => stageOnce(programAssignmentId, refused),
    "checkout.limit-refused",
  );
}

async function stageOnce(
  programAssignmentId: string,
  refused: Refused,
): Promise<void> {
  const seat = await prisma.programAssignment.findUnique({
    relationLoadStrategy: "join",
    where: { id: programAssignmentId },
    select: {
      ...programmeUseSelect,
      periodStart: true,
      periodEnd: true,
      orgMembership: {
        select: { user: { select: { name: true, email: true } } },
      },
      program: {
        select: {
          ...programmeUseSelect.program.select,
          id: true,
          contract: {
            select: { organization: { select: { id: true, name: true } } },
          },
        },
      },
    },
  });
  if (!seat) return;
  const { program, orgMembership, periodStart, periodEnd } = seat;
  const { id: organizationId, name: orgName } = program.contract.organization;
  const claimKey = `${program.id}:${periodStart.toISOString()}`;
  const told = await prisma.idempotencyRecord.count({
    where: { scope: CLAIM_SCOPE, key: claimKey },
  });
  if (told > 0) return;
  const roster = await prisma.orgMembership.findMany({
    where: { organizationId, status: "ACTIVE", role: { in: TOLD } },
    orderBy: { userId: "asc" },
    select: { userId: true },
  });
  if (roster.length === 0) return;
  const soFarPaise = await cycleOverageSoFarPaise(prisma, programAssignmentId);
  const notice = {
    orgName,
    programName: program.name,
    assigneeName:
      orgMembership.user.name ?? orgMembership.user.email ?? "A member",
    used: usedOf(overageContextOf(seat, soFarPaise)),
    periodEnd: longDay(periodEnd.toISOString()),
    ...(refused === "MENTORSHIP_SESSION" && { mentorship: true }),
  };
  const page = `${getAppUrl()}/dashboard/organization/${organizationId}/programs/${program.id}`;

  const staged = await prisma.$transaction(async (tx) => {
    // The claim commits with the notice: of two refusals at once, the second waits here and claims nobody.
    const claimed = await tx.idempotencyRecord.createManyAndReturn({
      data: roster.map(({ userId }) => ({
        scope: CLAIM_SCOPE,
        key: claimKey,
        userId,
        requestHash: claimKey,
        completedAt: new Date(),
        expiresAt: periodEnd,
      })),
      skipDuplicates: true,
      select: { userId: true },
    });
    const recipients = claimed.map(({ userId }) => userId);
    if (recipients.length === 0) return null;
    const bell = await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.ORG_PROGRAM_EXHAUSTED,
      recipients,
      payload: {
        ...notificationScope(organizationId, orgName),
        ...notice,
        dashboardUrl: page,
      },
      dedupeKey: `${CLAIM_SCOPE}:${claimKey}`,
      entityRef: `program:${program.id}`,
    });
    const rows = await stageOrgOperationalEmail(tx, {
      ...notice,
      kind: "PROGRAM_EXHAUSTED",
      recipientUserIds: recipients,
      organizationId,
      actionUrl: page,
      entityRef: `program:${program.id}`,
    });
    return { bell, rows };
  });
  if (!staged) return;
  await flushNotificationsAfter(
    {
      bells: [staged.bell],
      emails: [{ rows: staged.rows, emailType: "ORG_PROGRAM_EXHAUSTED" }],
    },
    "checkout.limit-refused",
  );
}

/** Runs a step of checkout, and tells the sponsor when its used-up limit is what refused it. */
export async function tellingSponsorOfLimit<T>(
  programAssignmentId: string | null | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      programAssignmentId &&
      error instanceof Error &&
      "limitUsedUp" in error &&
      error.limitUsedUp === true
    ) {
      await tellSponsorLimitRefused(programAssignmentId);
    }
    throw error;
  }
}
