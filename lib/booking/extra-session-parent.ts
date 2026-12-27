/** The sold class or mentorship an extra session belongs to, and what it was sold with. */
import type { Prisma } from "@prisma/client";

import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import {
  bookingIsFrozen,
  DISPUTE_FREEZE_REFUSAL,
} from "@/lib/payments/dispute-guard";
import { isFullyRefundedPurchase } from "@/lib/payments/utils/refund-balance";
import { BookingRuleError } from "./booking-rule-error";
import { mentorshipPlanEnd, schedulableSessionsOf } from "./entitlement";
import { usualSessionMinutes } from "./extra-session-rules";
import { isLiveSession, MISS_WHERE } from "./misses";

const HOST_PLAN = {
  id: true,
  title: true,
  expertProfileId: true,
  expertProfile: { select: { user: { select: { id: true, name: true } } } },
} as const;

const PARENT_SELECT = {
  id: true,
  organizationId: true,
  class: { select: { id: true, classPlan: { select: HOST_PLAN } } },
  mentorship: { select: { id: true, mentorshipPlan: { select: HOST_PLAN } } },
} satisfies Prisma.AppointmentSelect;

type HostPlan = Prisma.ClassPlanGetPayload<{ select: typeof HOST_PLAN }>;

export interface ExtraParent {
  kind: "class" | "mentorship";
  /** The booking's own appointment, which carries its seats. */
  appointmentId: string;
  organizationId: string | null;
  /** The Class or Mentorship row. */
  eventId: string;
  plan: HostPlan;
}

/** The class or mentorship behind an appointment, or null when it is neither; who may act on it is the caller's door. */
export async function readExtraParent(
  appointmentId: string,
  db: Pick<Tx, "appointment"> = prisma,
): Promise<ExtraParent | null> {
  const booking = await db.appointment.findUnique({
    where: { id: appointmentId },
    relationLoadStrategy: "join",
    select: PARENT_SELECT,
  });
  if (!booking) return null;
  const common = {
    appointmentId: booking.id,
    organizationId: booking.organizationId,
  };
  if (booking.class) {
    const { id, classPlan } = booking.class;
    return { ...common, kind: "class", eventId: id, plan: classPlan };
  }
  if (booking.mentorship) {
    const { id, mentorshipPlan } = booking.mentorship;
    return { ...common, kind: "mentorship", eventId: id, plan: mentorshipPlan };
  }
  return null;
}

/** What the host's and the learner's words call it. */
export const parentWord = (kind: ExtraParent["kind"]): "class" | "plan" =>
  kind === "class" ? "class" : "plan";

/** A session number placed on the booking: a live row, or one that was missed. */
const PLACED_SESSION_WHERE = {
  isTentative: false,
  OR: [{ deletedAt: null }, ...MISS_WHERE.OR],
} satisfies Prisma.AppointmentOccurrenceWhereInput;

export type SoldReads = Pick<
  PrismaLike,
  "appointment" | "appointmentOccurrence" | "mentorship"
>;

/** How many sessions were sold, when the last one or the plan ends, and how long they usually last. */
export async function readSoldSessions(
  db: SoldReads,
  parent: Pick<ExtraParent, "kind" | "appointmentId" | "eventId">,
): Promise<{ sold: number; endsAt: Date; longestMinutes: number }> {
  const placed = await db.appointmentOccurrence.findMany({
    where: { appointmentId: parent.appointmentId, ...PLACED_SESSION_WHERE },
    select: {
      ordinal: true,
      startsAt: true,
      endsAt: true,
      completionStatus: true,
    },
  });
  if (parent.kind === "class") {
    const running = placed.filter(isLiveSession);
    const last = running.length > 0 ? running : placed;
    return {
      // Missed sessions and their make-ups share a number, so each is counted once.
      sold: new Set(placed.map((session) => session.ordinal)).size,
      endsAt: new Date(Math.max(0, ...last.map((s) => s.endsAt.getTime()))),
      longestMinutes: usualSessionMinutes(placed),
    };
  }
  const plan = await db.mentorship.findUniqueOrThrow({
    where: { id: parent.eventId },
    select: {
      sessionsTotal: true,
      sessionsRefunded: true,
      planEndsAt: true,
      schedulingPeriodStartsAt: true,
      schedulingTimezone: true,
      mentorshipPlan: {
        select: {
          totalSessions: true,
          durationInMonths: true,
          sessionDurationInHours: true,
        },
      },
    },
  });
  return {
    sold: schedulableSessionsOf(plan) ?? 0,
    endsAt: mentorshipPlanEnd(plan),
    longestMinutes:
      usualSessionMinutes(placed) ||
      plan.mentorshipPlan.sessionDurationInHours * 60,
  };
}

const notAllowed = (message: string) =>
  new BookingRuleError("EXTRA_SESSION_NOT_ALLOWED", message);

/** Sold and still standing; one that has finished is too, and the 14 days bound it. */
export async function assertStillSold(
  tx: Tx,
  parent: ExtraParent,
  learners: number,
): Promise<void> {
  if (parent.kind === "class") {
    const cls = await tx.class.findUnique({
      where: { id: parent.eventId },
      select: { status: true },
    });
    if (cls?.status !== "SCHEDULED" && cls?.status !== "COMPLETED") {
      throw notAllowed("Only a published class can have extra sessions.");
    }
  } else {
    await assertPlanStands(tx, parent);
  }
  if (learners === 0) {
    throw notAllowed(
      `Extra sessions are for a ${parentWord(parent.kind)} that has at least one learner.`,
    );
  }
}

async function assertPlanStands(tx: Tx, parent: ExtraParent): Promise<void> {
  const { appointmentId } = parent;
  const plan = await tx.mentorship.findUnique({
    where: { id: parent.eventId },
    select: { status: true },
  });
  if (plan?.status !== "APPROVED" && plan?.status !== "COMPLETED") {
    throw notAllowed("Only a plan that is under way can have extra sessions.");
  }
  if (await bookingIsFrozen(tx, { appointmentId })) {
    throw notAllowed(DISPUTE_FREEZE_REFUSAL);
  }
  const payments = await tx.payment.findMany({
    where: { appointmentId, paymentStatus: "SUCCEEDED", deletedAt: null },
    select: {
      amountPaise: true,
      paymentIntent: true,
      refunds: { select: { amountPaise: true, status: true, metadata: true } },
      disputes: { where: { status: "LOST" }, select: { id: true } },
    },
  });
  if (
    isFullyRefundedPurchase(payments) ||
    payments.some((payment) => payment.disputes.length > 0)
  ) {
    throw notAllowed(
      "This plan's payment went back to the learner, so it can't have extra sessions.",
    );
  }
}
