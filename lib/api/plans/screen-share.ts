/** What a host may change about screen sharing once somebody has paid for the plan. */
import type { PlanScreenShare, Prisma } from "@prisma/client";

import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import { paidParticipant } from "@/lib/booking/participants";
import type { PrismaLike } from "@/lib/prisma";

const RANK: Record<PlanScreenShare, number> = {
  NONE: 0,
  P720: 1,
  P1080: 2,
  P1440: 3,
};

type PlanKind = "consultation" | "mentorship" | "webinar" | "class";

/** The host lowered what buyers of this plan already paid for. */
export class ScreenShareLoweredError extends Error {
  readonly code = "SCREEN_SHARE_LOWERED" as const;
  readonly httpStatus = 409;

  constructor() {
    super(
      "People have already paid for this plan, so you can make the shared screen sharper but not lower.",
    );
    this.name = "ScreenShareLoweredError";
  }
}

function buyersAhead(
  kind: PlanKind,
  planId: string,
  now: Date,
): Prisma.AppointmentWhereInput {
  const paid: Prisma.AppointmentWhereInput = {
    deletedAt: null,
    participants: { some: { role: "LEARNER", ...paidParticipant() } },
  };
  // A mentorship may still owe sessions that have no date yet.
  if (kind === "mentorship") {
    return {
      ...paid,
      mentorship: {
        mentorshipPlanId: planId,
        status: { in: [...LIVE_MENTORSHIP_STATUSES] },
      },
    };
  }
  const ahead: Prisma.AppointmentWhereInput = {
    ...paid,
    occurrences: {
      some: {
        deletedAt: null,
        completionStatus: "SCHEDULED",
        endsAt: { gt: now },
      },
    },
  };
  switch (kind) {
    case "consultation":
      return { ...ahead, consultation: { consultationPlanId: planId } };
    case "webinar":
      return { ...ahead, webinar: { webinarPlanId: planId } };
    case "class":
      return { ...ahead, class: { classPlanId: planId } };
  }
}

/** Throws `ScreenShareLoweredError` when an edit lowers the choice while a buyer still has sessions ahead. */
export async function assertScreenShareNotLowered(
  db: Pick<PrismaLike, "appointment">,
  plan: { kind: PlanKind; id: string },
  change: { stored: PlanScreenShare; edited: PlanScreenShare },
  now = new Date(),
): Promise<void> {
  const { stored, edited } = change;
  if (edited === stored || RANK[edited] > RANK[stored]) return;
  const buyer = await db.appointment.findFirst({
    where: buyersAhead(plan.kind, plan.id, now),
    select: { id: true },
  });
  if (buyer) throw new ScreenShareLoweredError();
}
