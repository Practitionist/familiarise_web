import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";

/**
 * Which bookings count. `scheduleSwitch`: only those that still need the
 * expert's hours (a session ahead, or nothing placed yet on a paid or approved
 * booking or a class). `removal`: every open booking; `hostedBookingsForUser` adds the
 * sessions that have started, so a deletion asks it, not this.
 */
export type ActiveAppointmentsRule = "scheduleSwitch" | "removal";

export interface ActiveAppointmentsResult {
  hasActive: boolean;
  total: number;
  breakdown: {
    consultations: number;
    mentorships: number;
    webinars: number;
    classes: number;
    trials: number;
    openReschedules: number;
    collaborations: number;
  };
  /** The counts in words, comma-joined ("2 upcoming webinars, 1 active trial"). */
  details?: string;
}

type ActiveAppointmentsDb = Pick<
  Tx,
  | "consultation"
  | "mentorship"
  | "webinar"
  | "class"
  | "trial"
  | "rescheduleRequest"
  | "collaborator"
>;

const LIVE_OCCURRENCE = {
  deletedAt: null,
  completionStatus: {
    notIn: ["CANCELLED" as const, "RESCHEDULED" as const, "VOIDED" as const],
  },
};

/** A booking wrapper with a live session starting after `now`. */
const sessionAhead = (now: Date) => ({
  appointment: {
    deletedAt: null,
    occurrences: { some: { ...LIVE_OCCURRENCE, startsAt: { gt: now } } },
  },
});

/** No live session placed: no booking wrapper yet, or none of its sessions is live. */
const NOTHING_PLACED = {
  OR: [
    { appointment: { is: null } },
    { appointment: { occurrences: { none: LIVE_OCCURRENCE } } },
  ],
};

/** A request still waiting to be placed blocks only once it is approved or paid. */
const AWAITING_PLACEMENT = {
  OR: [
    {
      status: {
        in: ["APPROVED" as const, "APPROVED_PENDING_PAYMENT" as const],
      },
    },
    {
      appointment: {
        payments: { some: { paymentStatus: "SUCCEEDED" as const } },
      },
    },
  ],
};

/**
 * Count an expert's bookings and co-hosted sessions under `rule`. The
 * switch pre-flight and the settings save's in-transaction re-check both call
 * it with `scheduleSwitch`, so they agree. A caller that adds its own
 * time-bounded count passes its `now`, so both read one clock.
 */
export async function checkActiveAppointments(
  expertId: string,
  db: ActiveAppointmentsDb,
  rule: ActiveAppointmentsRule,
  now: Date = new Date(),
): Promise<ActiveAppointmentsResult> {
  const activeStatuses = [
    "PENDING",
    "APPROVED",
    "APPROVED_PENDING_PAYMENT",
  ] as const;
  const needsHours = rule === "scheduleSwitch";

  const futureLiveOccurrence = { ...LIVE_OCCURRENCE, startsAt: { gt: now } };
  const oneToOneNeedsHours = {
    OR: [sessionAhead(now), { AND: [NOTHING_PLACED, AWAITING_PLACEMENT] }],
  };
  const classNeedsHours = { OR: [sessionAhead(now), NOTHING_PLACED] };

  const [
    consultations,
    mentorships,
    webinars,
    classes,
    trials,
    openReschedules,
    collaborations,
  ] = await Promise.all([
    db.consultation.count({
      where: {
        consultationPlan: { expertProfileId: expertId },
        status: { in: [...activeStatuses] },
        ...(needsHours ? oneToOneNeedsHours : {}),
      } satisfies Prisma.ConsultationWhereInput,
    }),
    db.mentorship.count({
      where: {
        mentorshipPlan: { expertProfileId: expertId },
        status: { in: [...activeStatuses] },
        ...(needsHours ? oneToOneNeedsHours : {}),
      } satisfies Prisma.MentorshipWhereInput,
    }),
    db.webinar.count({
      where: {
        webinarPlan: { expertProfileId: expertId },
        status: "SCHEDULED",
        appointment: {
          occurrences: {
            some: { startsAt: { gte: now } },
          },
        },
      },
    }),
    db.class.count({
      where: {
        classPlan: { expertProfileId: expertId },
        status: "SCHEDULED",
        ...(needsHours ? classNeedsHours : {}),
      } satisfies Prisma.ClassWhereInput,
    }),
    db.trial.count({
      where: {
        expertProfileId: expertId,
        status: { in: ["SCHEDULED", "AWAITING_PAYMENT"] },
      },
    }),
    db.rescheduleRequest.count({
      where: {
        status: { in: RESCHEDULE_OPEN_STATUSES },
        appointment: {
          deletedAt: null,
          occurrences: { some: { expertProfileId: expertId } },
        },
      },
    }),
    db.collaborator?.count
      ? db.collaborator.count({
          where: {
            expertProfileId: expertId,
            status: "ACCEPTED",
            OR: [
              {
                webinarPlan: {
                  webinars: {
                    some: {
                      deletedAt: null,
                      status: "SCHEDULED",
                      appointment: {
                        deletedAt: null,
                        occurrences: { some: futureLiveOccurrence },
                      },
                    },
                  },
                },
              },
              {
                classPlan: {
                  classes: {
                    some: {
                      deletedAt: null,
                      status: "SCHEDULED",
                      appointment: {
                        deletedAt: null,
                        occurrences: { some: futureLiveOccurrence },
                      },
                    },
                  },
                },
              },
            ],
          },
        })
      : Promise.resolve(0),
  ]);

  const total =
    consultations +
    mentorships +
    webinars +
    classes +
    trials +
    openReschedules +
    collaborations;

  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  type Words = readonly [one: string, many: string];
  const words: Record<"consultations" | "mentorships" | "classes", Words> =
    needsHours
      ? {
          consultations: [
            "consultation with a session ahead or still to be placed",
            "consultations with a session ahead or still to be placed",
          ],
          mentorships: [
            "mentorship with a session ahead or still to be placed",
            "mentorships with a session ahead or still to be placed",
          ],
          classes: [
            "class with a session ahead or still to be scheduled",
            "classes with a session ahead or still to be scheduled",
          ],
        }
      : {
          consultations: ["pending consultation", "pending consultations"],
          mentorships: ["active mentorship", "active mentorships"],
          classes: ["upcoming class", "upcoming classes"],
        };
  const counted: [number, Words][] = [
    [consultations, words.consultations],
    [mentorships, words.mentorships],
    [webinars, ["upcoming webinar", "upcoming webinars"]],
    [classes, words.classes],
    [trials, ["active trial", "active trials"]],
    [openReschedules, ["open reschedule request", "open reschedule requests"]],
    [collaborations, ["upcoming collaboration", "upcoming collaborations"]],
  ];
  const detailParts = counted
    .filter(([n]) => n > 0)
    .map(([n, [one, many]]) => plural(n, one, many));

  return {
    hasActive: total > 0,
    total,
    breakdown: {
      consultations,
      mentorships,
      webinars,
      classes,
      trials,
      openReschedules,
      collaborations,
    },
    details: detailParts.length > 0 ? detailParts.join(", ") : undefined,
  };
}
