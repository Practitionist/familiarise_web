import type { Prisma } from "@prisma/client";
import { startDeadline, type RunDeadline } from "@/lib/cron/run-deadline";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import prisma from "@/lib/prisma";
import { afterCollaborationEnded, endCollaboration, refOf } from "./ending";
import { lockPlanRow } from "./team";

/** The rows one call reads; a larger organisation's rest is left to the next call. */
const MAX_ROWS = 200;
const OP = "collaborator.organisationClosed";

/** Rows on a webinar or class plan of a deactivated organisation, or of this one once it is deactivated. */
export function onClosedPlanWhere(
  organizationId?: string,
): Prisma.CollaboratorWhereInput {
  const plan = {
    organization: {
      status: "DEACTIVATED" as const,
      ...(organizationId ? { id: organizationId } : {}),
    },
  };
  return { OR: [{ webinarPlan: plan }, { classPlan: plan }] };
}

export type ClosedTeamsResult = {
  ended: number;
  failed: number;
  /** Rows were left at the time or row limit. */
  hasMore: boolean;
  /** The last row tried when rows were left, for the next run's `after`; null once the end is reached. */
  checkpoint: string | null;
};

/**
 * Ends every invitation and team place on a deactivated organisation's plans, as removed by the
 * platform. Runs after the deactivation commits, one transaction per row, so the deactivation's own
 * transaction stays short; the organisation's status is the record of what is owed, and the daily
 * collaborator sweep, which names no organisation, ends whatever a door left. A row whose ending
 * fails is passed over, and the sweep comes back to it when it starts over.
 */
export async function endClosedOrganisationTeams(
  args: {
    organizationId?: string;
    outOfTime?: RunDeadline;
    /** Rows with a later id only. */
    after?: string | null;
  } = {},
): Promise<ClosedTeamsResult> {
  const { organizationId, outOfTime = startDeadline(), after = null } = args;
  const failures = createRunFailureReporter("collaborators");
  const result = { ended: 0, failed: 0, hasMore: false };
  let lastTried = after;
  try {
    const rows = await prisma.collaborator.findMany({
      where: {
        ...onClosedPlanWhere(organizationId),
        status: { in: ["PENDING", "ACCEPTED"] },
        ...(after ? { id: { gt: after } } : {}),
      },
      select: { id: true, webinarPlanId: true, classPlanId: true },
      orderBy: { id: "asc" },
      take: MAX_ROWS + 1,
    });
    result.hasMore = rows.length > MAX_ROWS;
    for (const row of rows.slice(0, MAX_ROWS)) {
      if (outOfTime()) {
        result.hasMore = true;
        break;
      }
      lastTried = row.id;
      const ref = refOf(row);
      if (!ref) continue;
      try {
        const ended = await prisma.$transaction(async (tx) => {
          await lockPlanRow(tx, ref);
          return endCollaboration(tx, {
            collaboratorId: row.id,
            to: "REMOVED",
            endedByUserId: null,
          });
        });
        if (!ended) continue;
        result.ended += 1;
        // Per row: a run that is cut short owes at most one row's follow-up.
        await afterCollaborationEnded(ended, OP);
      } catch (error) {
        result.failed += 1;
        failures.add(OP, error, { collaboratorId: row.id });
      }
    }
    return { ...result, checkpoint: result.hasMore ? lastTried : null };
  } finally {
    failures.flush();
  }
}
