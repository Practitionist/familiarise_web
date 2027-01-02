import type {
  AppointmentStatus,
  AppointmentsType,
  BookingSource,
  MeetingEndReason,
  OccurrenceCompletionStatus,
  PaymentStatus,
  Prisma,
  ScheduledEventStatus,
} from "@prisma/client";

// Custom type for Consultation with specific nesting depth
export type TConsultation = Prisma.ConsultationGetPayload<{
  include: {
    consultationPlan: {
      include: {
        expertProfile: {
          include: {
            user: true;
          };
        };
      };
    };
    requestedBy: {
      include: {
        user: true;
      };
    };
    appointment: {
      include: {
        occurrences: {
          include: {
            meeting: {
              select: { id: true; endedAt: true; endedReason: true };
            };
          };
        };
        payments: true;
      };
    };
  };
}>;

// Custom type for Mentorship with specific nesting depth
export type TMentorship = Prisma.MentorshipGetPayload<{
  include: {
    mentorshipPlan: {
      include: {
        expertProfile: {
          include: {
            user: true;
          };
        };
      };
    };
    requestedBy: {
      include: {
        user: true;
      };
    };
    appointment: {
      include: {
        occurrences: {
          include: {
            meeting: {
              select: { id: true; endedAt: true; endedReason: true };
            };
          };
        };
        payments: true;
      };
    };
  };
}>;

// Custom type for Webinar with specific nesting depth
export type TWebinar = Prisma.WebinarGetPayload<{
  include: {
    webinarPlan: {
      include: {
        expertProfile: {
          include: {
            user: true;
          };
        };
        topics: true;
      };
    };
    appointment: {
      include: {
        occurrences: {
          include: {
            meeting: {
              select: { id: true; endedAt: true; endedReason: true };
            };
          };
        };
        payments: true;
      };
    };
  };
}>;

// Custom type for Class with specific nesting depth
export type TClass = Prisma.ClassGetPayload<{
  include: {
    classPlan: {
      include: {
        expertProfile: {
          include: {
            user: true;
          };
        };
        topics: true;

        classContents: {
          orderBy: {
            order: "asc";
          };
        };
      };
    };
    appointment: {
      include: {
        occurrences: {
          include: {
            meeting: {
              select: { id: true; endedAt: true; endedReason: true };
            };
          };
        };
        payments: true;
      };
    };
  };
}>;

type PersonRow = { id: string; name: string; image: string | null };

/** The plan columns and the host's public name a booking row carries. */
type PlanRow = {
  id: string;
  title: string;
  expertProfileId: string;
  expertProfile: { id: string; user: PersonRow };
};

/** An organisation's webinar or class plan may name no expert. */
type EventPlanRow = {
  id: string;
  title: string;
  expertProfileId: string | null;
  expertProfile: PlanRow["expertProfile"] | null;
  collaborators?: { expertProfileId: string; role: string }[];
};

type RequestRow = {
  id: string;
  status: AppointmentStatus;
  bookingSource: BookingSource;
  requestNotes?: string | null;
  requestedBy: { id: string; user: Omit<PersonRow, "id"> };
};

/**
 * A booking as the expert Home, the appointments lists and the booking detail
 * all return it. Each reader's own row must fit: a required field is one all of
 * them select, and an optional one is missing from at least one.
 */
export interface TAppointment {
  id: string;
  appointmentType: AppointmentsType;
  organizationId: string | null;
  consultationId: string | null;
  mentorshipId: string | null;
  webinarId: string | null;
  classId: string | null;
  occurrences: {
    id: string;
    ordinal: number;
    startsAt: Date;
    endsAt: Date;
    isTentative: boolean;
    completionStatus: OccurrenceCompletionStatus;
    meeting: {
      id: string;
      endedAt: Date | null;
      endedReason: MeetingEndReason | null;
    } | null;
  }[];
  consultation?: (RequestRow & { consultationPlan: PlanRow }) | null;
  mentorship?:
    | (RequestRow & {
        sessionsTotal: number | null;
        sessionsPerWeek: number | null;
        sessionsRefunded: number;
        planEndsAt: Date | null;
        schedulingPeriodStartsAt: Date;
        schedulingTimezone: string;
        mentorshipPlan: PlanRow & {
          totalSessions: number;
          sessionsPerWeek: number;
          durationInMonths: number;
        };
      })
    | null;
  webinar?: {
    id: string;
    status: ScheduledEventStatus;
    webinarPlan: EventPlanRow;
  } | null;
  class?: {
    id: string;
    status: ScheduledEventStatus;
    classPlan: EventPlanRow & { totalSessions?: number };
  } | null;
  payments?: {
    id: string;
    paymentStatus: PaymentStatus;
    expiresAt: Date | null;
  }[];
}

/** A list row that also counted its live seats (`_count.participants` filtered to live statuses). */
export type TAppointmentWithSeats = TAppointment & {
  _count?: { participants?: number };
  /** Stamped by the reader: sessions parked for ops. */
  parkedSessions?: number;
};

// Extract slot type from TAppointment for reuse
export type TAppointmentOccurrence = TAppointment["occurrences"][number];
