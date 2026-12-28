import type { Prisma } from "@prisma/client";
import { startDeadline, type RunDeadline } from "@/lib/cron/run-deadline";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import prisma from "@/lib/prisma";
import { afterCollaborationEnded, endCollaboration } from "./ending";

/** The rows one call reads; a larger organisation's rest is left to the next call. */
const MAX_ROWS = 200;
const OP = "collaborator.organisationClosed";

/** Invitations and team places on the webinar and class plans of a deactivated organisation. */
function closedTeamsWhere(
  organizationId?: string,
): Prisma.CollaboratorWhereInput {
  const plan = {
    organization: {
      status: "DEACTIVATED" as const,
      ...(organizationId ? { id: organizationId } : {}),
    },
  };
  return {
    status: { in: ["PENDING", "ACCEPTED"] },
    OR: [{ webinarPlan: plan }, { classPlan: plan }],
  };
}

export type ClosedTeamsResult = {
  ended: number;
  failed: number;
  /** Rows were left at the time or row limit. */
  hasMore: boolean;
};

/**
 * Ends every invitation and team place on a deactivated organisation's plans, as removed by the
 * platform. Runs after the deactivation commits, one transaction per row, so the deactivation's own
 * transaction stays short; the organisation's status is the record of what is owed, and the daily
 * collaborator sweep, which names no organisation, ends whatever a door left.
 */
export async function endClosedOrganisationTeams(
  args: { organizationId?: string; outOfTime?: RunDeadline } = {},
): Promise<ClosedTeamsResult> {
  const { organizationId, outOfTime = startDeadline() } = args;
  const failures = createRunFailureReporter("collaborators");
  const result: ClosedTeamsResult = { ended: 0, failed: 0, hasMore: false };
  try {
    const rows = await prisma.collaborator.findMany({
      where: closedTeamsWhere(organizationId),
      select: { id: true },
      orderBy: { id: "asc" },
      take: MAX_ROWS + 1,
    });
    result.hasMore = rows.length > MAX_ROWS;
    for (const { id } of rows.slice(0, MAX_ROWS)) {
      if (outOfTime()) {
        result.hasMore = true;
        break;
      }
      try {
        const ended = await prisma.$transaction((tx) =>
          endCollaboration(tx, {
            collaboratorId: id,
            to: "REMOVED",
            endedByUserId: null,
          }),
        );
        if (!ended) continue;
        result.ended += 1;
        // Per row: a run that is cut short owes at most one row's follow-up.
        await afterCollaborationEnded(ended, OP);
      } catch (error) {
        result.failed += 1;
        failures.add(OP, error, { collaboratorId: id });
      }
    }
    return result;
  } finally {
    failures.flush();
  }
}
