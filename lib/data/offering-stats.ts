import "server-only";

import type { AppointmentStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { liveParticipant } from "@/lib/booking/participants";
import { sumPaise } from "@/lib/payments/utils/money";
import { UNTOUCHED_PLAN } from "@/lib/offerings/delete-guard";
import { OPEN_INTEREST } from "@/lib/booking/interest/lifecycle";
import {
  offeringStatKey,
  type OfferingPlanType,
  type OfferingStat,
  type OfferingStats,
} from "@/lib/offerings/stats";

/**
 * #1527 §7.2 / #1827 — per-offering Bookings and Earnings for the owner's
 * Offerings cards and the Earnings "By offering" table, and the one answer to
 * "may this plan be deleted". Reads run in sequence: PG_POOL_MAX=1 serialises
 * them anyway, and each is a lean grouped or id-keyed read.
 */

/** A request that became a booking; PENDING/REJECTED/EXPIRED never did. */
const BOOKED: ReadonlySet<AppointmentStatus> = new Set([
  "APPROVED",
  "COMPLETED",
]);

interface PlanHead {
  id: string;
  title: string;
  expertProfileId: string | null;
  organizationId: string | null;
  archivedAt: Date | null;
}

const PLAN_HEAD = {
  id: true,
  title: true,
  expertProfileId: true,
  organizationId: true,
  archivedAt: true,
} as const;

/** Group-event plan head plus whether the viewer is one of its ACCEPTED co-hosts. */
const eventPlanHead = (consultantProfileId: string) =>
  ({
    ...PLAN_HEAD,
    collaborators: {
      where: { expertProfileId: consultantProfileId, status: "ACCEPTED" },
      select: { id: true },
    },
  }) as const;

type Tally = { bookings: number };
const emptyTally = (): Tally => ({ bookings: 0 });

async function readRequestTallies(
  consultationPlanIds: string[],
  subscriptionPlanIds: string[],
  tallies: Map<string, Tally>,
) {
  const add = (key: string, status: AppointmentStatus, count: number) => {
    const t = tallies.get(key) ?? emptyTally();
    if (BOOKED.has(status)) t.bookings += count;
    tallies.set(key, t);
  };
  if (consultationPlanIds.length > 0) {
    const rows = await prisma.consultation.groupBy({
      by: ["consultationPlanId", "status"],
      where: { consultationPlanId: { in: consultationPlanIds } },
      _count: { _all: true },
    });
    for (const r of rows) {
      add(
        offeringStatKey("consultation", r.consultationPlanId),
        r.status,
        r._count._all,
      );
    }
  }
  if (subscriptionPlanIds.length > 0) {
    const rows = await prisma.mentorship.groupBy({
      by: ["mentorshipPlanId", "status"],
      where: { mentorshipPlanId: { in: subscriptionPlanIds } },
      _count: { _all: true },
    });
    for (const r of rows) {
      add(
        offeringStatKey("subscription", r.mentorshipPlanId),
        r.status,
        r._count._all,
      );
    }
  }
}

const SEAT_COUNTS = {
  select: {
    _count: {
      select: {
        participants: { where: { ...liveParticipant(), role: "LEARNER" } },
      },
    },
  },
} as const;

/** Group events: live seats per instance, rolled up to the plan. */
async function readEventTallies(
  webinarPlanIds: string[],
  classPlanIds: string[],
  tallies: Map<string, Tally>,
) {
  const add = (key: string, counts: { participants: number } | undefined) => {
    const t = tallies.get(key) ?? emptyTally();
    t.bookings += counts?.participants ?? 0;
    tallies.set(key, t);
  };
  if (webinarPlanIds.length > 0) {
    const webinars = await prisma.webinar.findMany({
      where: { webinarPlanId: { in: webinarPlanIds } },
      select: { id: true, webinarPlanId: true, appointment: SEAT_COUNTS },
    });
    for (const w of webinars) {
      const key = offeringStatKey("webinar", w.webinarPlanId);
      add(key, w.appointment?._count);
    }
  }
  if (classPlanIds.length > 0) {
    const classes = await prisma.class.findMany({
      where: { classPlanId: { in: classPlanIds } },
      select: { id: true, classPlanId: true, appointment: SEAT_COUNTS },
    });
    for (const c of classes) {
      const key = offeringStatKey("class", c.classPlanId);
      add(key, c.appointment?._count);
    }
  }
}

interface WaitingCounts {
  /** Per plan, keyed like the stats rows. */
  byPlan: Map<string, number>;
  /** Per Webinar/Class instance id. */
  byEvent: Map<string, number>;
}

/** Open appointment-waitlist rows per group-event plan and per instance. */
async function readWaiting(
  webinarPlanIds: string[],
  classPlanIds: string[],
): Promise<WaitingCounts> {
  const waiting: WaitingCounts = { byPlan: new Map(), byEvent: new Map() };
  if (webinarPlanIds.length === 0 && classPlanIds.length === 0) return waiting;
  const rows = await prisma.appointmentWaitlist.groupBy({
    by: ["planKind", "planId", "appointmentId"],
    where: {
      status: { in: OPEN_INTEREST },
      OR: [
        { planKind: "WEBINAR", planId: { in: webinarPlanIds } },
        { planKind: "CLASS", planId: { in: classPlanIds } },
      ],
    },
    _count: { _all: true },
  });
  const appointments = await prisma.appointment.findMany({
    where: { id: { in: rows.map((r) => r.appointmentId) } },
    select: { id: true, webinarId: true, classId: true },
  });
  const eventOf = new Map(
    appointments.map((a) => [a.id, a.webinarId ?? a.classId]),
  );
  for (const r of rows) {
    const type = r.planKind === "CLASS" ? "class" : "webinar";
    const key = offeringStatKey(type, r.planId);
    waiting.byPlan.set(key, (waiting.byPlan.get(key) ?? 0) + r._count._all);
    const eventId = eventOf.get(r.appointmentId);
    if (eventId) {
      waiting.byEvent.set(
        eventId,
        (waiting.byEvent.get(eventId) ?? 0) + r._count._all,
      );
    }
  }
  return waiting;
}

/**
 * Which owned plans the DELETE routes would accept right now. The same
 * `UNTOUCHED_PLAN` guard they carry in their WHERE runs here as a query, so
 * the card offers Delete only when the server would not refuse it.
 */
async function readDeletablePlanIds(ids: {
  consultation: string[];
  subscription: string[];
  webinar: string[];
  class: string[];
}): Promise<Set<string>> {
  const pick = { select: { id: true } } as const;
  const rows = [
    ...(await prisma.consultationPlan.findMany({
      where: { id: { in: ids.consultation }, ...UNTOUCHED_PLAN.consultation },
      ...pick,
    })),
    ...(await prisma.mentorshipPlan.findMany({
      where: { id: { in: ids.subscription }, ...UNTOUCHED_PLAN.subscription },
      ...pick,
    })),
    ...(await prisma.webinarPlan.findMany({
      where: { id: { in: ids.webinar }, ...UNTOUCHED_PLAN.webinar },
      ...pick,
    })),
    ...(await prisma.classPlan.findMany({
      where: { id: { in: ids.class }, ...UNTOUCHED_PLAN.class },
      ...pick,
    })),
  ];
  return new Set(rows.map((row) => row.id));
}

/** Consultant net share per plan key (owned + co-hosted), plus lifetime total. */
async function readEarningsByPlan(consultantProfileId: string): Promise<{
  byPlan: Map<string, number>;
  lifetime: number;
  paidWebinarPlanIds: string[];
  paidClassPlanIds: string[];
}> {
  const byPlan = new Map<string, number>();
  const paidWebinarPlanIds = new Set<string>();
  const paidClassPlanIds = new Set<string>();

  const grouped = await prisma.expertEarnings.groupBy({
    by: ["paymentId"],
    where: { expertProfileId: consultantProfileId },
    _sum: { expertSharePaise: true, refundedSharePaise: true },
  });
  if (grouped.length === 0) {
    return {
      byPlan,
      lifetime: 0,
      paidWebinarPlanIds: [],
      paidClassPlanIds: [],
    };
  }

  const netByPayment = new Map<string, number>();
  let lifetime = 0;
  for (const g of grouped) {
    const net =
      sumPaise(g._sum.expertSharePaise) - sumPaise(g._sum.refundedSharePaise);
    netByPayment.set(g.paymentId, net);
    lifetime += net;
  }

  const payments = await prisma.payment.findMany({
    where: { id: { in: [...netByPayment.keys()] } },
    relationLoadStrategy: "join",
    select: {
      id: true,
      appointment: {
        select: {
          consultation: { select: { consultationPlanId: true } },
          mentorship: { select: { mentorshipPlanId: true } },
          webinar: { select: { webinarPlanId: true } },
          class: { select: { classPlanId: true } },
          trial: { select: { mentorshipPlanId: true } },
        },
      },
    },
  });
  for (const p of payments) {
    const a = p.appointment;
    let key: string | undefined;
    if (a?.consultation) {
      key = offeringStatKey("consultation", a.consultation.consultationPlanId);
    } else if (a?.mentorship) {
      key = offeringStatKey("subscription", a.mentorship.mentorshipPlanId);
    } else if (a?.webinar?.webinarPlanId) {
      paidWebinarPlanIds.add(a.webinar.webinarPlanId);
      key = offeringStatKey("webinar", a.webinar.webinarPlanId);
    } else if (a?.class?.classPlanId) {
      paidClassPlanIds.add(a.class.classPlanId);
      key = offeringStatKey("class", a.class.classPlanId);
    } else if (a?.trial) {
      // A paid trial earns for the plan it trials.
      key = offeringStatKey("subscription", a.trial.mentorshipPlanId);
    }
    if (!key) continue;
    byPlan.set(key, (byPlan.get(key) ?? 0) + (netByPayment.get(p.id) ?? 0));
  }
  return {
    byPlan,
    lifetime,
    paidWebinarPlanIds: [...paidWebinarPlanIds],
    paidClassPlanIds: [...paidClassPlanIds],
  };
}

export async function readOfferingStats(
  consultantProfileId: string,
): Promise<OfferingStats> {
  const { byPlan, lifetime, paidWebinarPlanIds, paidClassPlanIds } =
    await readEarningsByPlan(consultantProfileId);

  const ownedWhere = { expertProfileId: consultantProfileId };
  const consultationPlans = await prisma.consultationPlan.findMany({
    where: ownedWhere,
    select: PLAN_HEAD,
  });
  const subscriptionPlans = await prisma.mentorshipPlan.findMany({
    where: ownedWhere,
    select: PLAN_HEAD,
  });
  const webinarPlans = await prisma.webinarPlan.findMany({
    where: {
      OR: [
        { expertProfileId: consultantProfileId },
        {
          collaborators: {
            some: { expertProfileId: consultantProfileId, status: "ACCEPTED" },
          },
        },
        ...(paidWebinarPlanIds.length > 0
          ? [
              {
                id: { in: paidWebinarPlanIds },
                collaborators: {
                  some: { expertProfileId: consultantProfileId },
                },
              },
            ]
          : []),
      ],
    },
    select: eventPlanHead(consultantProfileId),
  });
  const classPlans = await prisma.classPlan.findMany({
    where: {
      OR: [
        { expertProfileId: consultantProfileId },
        {
          collaborators: {
            some: { expertProfileId: consultantProfileId, status: "ACCEPTED" },
          },
        },
        ...(paidClassPlanIds.length > 0
          ? [
              {
                id: { in: paidClassPlanIds },
                collaborators: {
                  some: { expertProfileId: consultantProfileId },
                },
              },
            ]
          : []),
      ],
    },
    select: eventPlanHead(consultantProfileId),
  });

  const ids = (plans: PlanHead[]) => plans.map((p) => p.id);
  // The waiting count is the host's and the ACCEPTED co-hosts' only.
  const hostedIds = (
    plans: (PlanHead & { collaborators: { id: string }[] })[],
  ) =>
    plans
      .filter(
        (p) =>
          p.expertProfileId === consultantProfileId ||
          p.collaborators.length > 0,
      )
      .map((p) => p.id);
  const ownedIds = (plans: PlanHead[]) =>
    plans
      .filter((p) => p.expertProfileId === consultantProfileId)
      .map((p) => p.id);

  const tallies = new Map<string, Tally>();
  await readRequestTallies(
    ids(consultationPlans),
    ids(subscriptionPlans),
    tallies,
  );
  await readEventTallies(ids(webinarPlans), ids(classPlans), tallies);

  const waiting = await readWaiting(
    hostedIds(webinarPlans),
    hostedIds(classPlans),
  );

  const deletable = await readDeletablePlanIds({
    consultation: ownedIds(consultationPlans),
    subscription: ownedIds(subscriptionPlans),
    webinar: ownedIds(webinarPlans),
    class: ownedIds(classPlans),
  });

  const toRows = (planType: OfferingPlanType, plans: PlanHead[]) =>
    plans.map((plan): OfferingStat => {
      const key = offeringStatKey(planType, plan.id);
      const tally = tallies.get(key) ?? emptyTally();
      const earningsPaise = byPlan.get(key) ?? 0;
      return {
        planType,
        planId: plan.id,
        title: plan.title,
        bookings: tally.bookings,
        earningsPaise,
        canDelete:
          plan.expertProfileId === consultantProfileId &&
          deletable.has(plan.id),
        orgGoverned: plan.organizationId !== null,
        archived: plan.archivedAt !== null,
        waitingCount: waiting.byPlan.get(key) ?? 0,
      };
    });

  return {
    rows: [
      ...toRows("consultation", consultationPlans),
      ...toRows("subscription", subscriptionPlans),
      ...toRows("webinar", webinarPlans),
      ...toRows("class", classPlans),
    ],
    lifetimePaise: lifetime,
    waitingByEvent: Object.fromEntries(waiting.byEvent),
  };
}
