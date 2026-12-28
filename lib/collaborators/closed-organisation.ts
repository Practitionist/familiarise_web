import type { Prisma } from "@prisma/client";
import { startDeadline, type RunDeadline } from "@/lib/cron/run-deadline";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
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
 * platform. Runs after the deactivation commits, one transaction per row, so its own transaction stays
 * short; the organisation's status is the record of what is owed, and the wind-down job ends the rest.
 */
export async function endClosedOrganisationTeams(args: {
  /** One organisation; without it, every deactivated one. */
  organizationId?: string;
  outOfTime: RunDeadline;
  failures: Pick<RunFailureReporter, "add">;
}): Promise<ClosedTeamsResult> {
  const rows = await prisma.collaborator.findMany({
    where: closedTeamsWhere(args.organizationId),
    select: { id: true },
    orderBy: { id: "asc" },
    take: MAX_ROWS + 1,
  });
  const result = { ended: 0, failed: 0, hasMore: rows.length > MAX_ROWS };
  for (const { id } of rows.slice(0, MAX_ROWS)) {
    if (args.outOfTime()) return { ...result, hasMore: true };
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
      args.failures.add(OP, error, { collaboratorId: id });
    }
  }
  return result;
}

/** What each deactivation door calls once its transaction has committed. Never throws. */
export async function endTeamsAfterDeactivation(
  organizationId: string,
): Promise<void> {
  const failures = createRunFailureReporter("collaborators");
  try {
    await endClosedOrganisationTeams({
      organizationId,
      outOfTime: startDeadline(),
      failures,
    });
  } catch (error) {
    failures.add(OP, error, { organizationId });
  } finally {
    failures.flush();
  }
}
