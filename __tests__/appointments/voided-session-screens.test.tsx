/**
 * A voided session is named for what voided it, holds no place in the plan's
 * count, and a part refund reads as one, on each screen that shows the booking.
 */
import { expect, it } from "vitest";

import { slotStatus } from "@/components/appointments/SessionTimeline";
import { mapConsultantAppointments } from "@/lib/appointments/map-consultant";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import { mapConsulteeEvents } from "@/lib/appointments/map-consultee";
import {
  appointmentStatusChip,
  appointmentStatusLine,
} from "@/lib/appointments/occurrences";
import {
  orgActorStatus,
  orgActorStatusFacts,
} from "@/lib/appointments/org-actor-status";
import { toPresentationInput } from "@/lib/appointments/presentation-input";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import { deriveBookingPresentation } from "@/lib/dashboard/money-state";
import type { TAppointmentWithSeats } from "@/types/appointment";
import type { TConsulteeEventsResponse } from "@/types/consultee-events";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

/** An occurrence row as the readers include it. */
function row(
  id: string,
  ordinal: number,
  hoursFromNow: number,
  completionStatus = "SCHEDULED",
  outcome: string | null = null,
) {
  const startsAt = new Date(NOW.getTime() + hoursFromNow * HOUR);
  return {
    id,
    appointmentId: "appt",
    ordinal,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative: false,
    completionStatus,
    outcome,
    deletedAt: null,
    meeting: null,
  };
}

const expert = { id: "cp-1", user: { name: "Hannah", image: null } };

const webinarEvents = (outcome: string) =>
  ({
    consultations: [],
    subscriptions: [],
    classes: [],
    trials: [],
    webinars: [
      {
        id: "w-1",
        status: "SCHEDULED",
        webinarPlan: { title: "Talk", expertProfile: expert },
        appointment: {
          id: "appt",
          occurrences: [row("o1", 1, -48, "VOIDED", outcome)],
          payments: [],
          participants: [{ status: "CONFIRMED" }],
          statusHistory: [],
        },
      },
    ],
  }) as unknown as TConsulteeEventsResponse;

it.each([
  ["PLATFORM_OUTAGE", "outage", "lost to a platform problem"],
  ["HOST_ABSENT", "hostAbsent", "The expert did not join"],
])(
  "a webinar voided as %s reads Missed to the learner and the host",
  (outcome, rowStatus, line) => {
    const [learner] = mapConsulteeEvents(webinarEvents(outcome), NOW);
    expect(slotStatus(learner.occurrences[0], undefined, NOW)).toBe(rowStatus);
    expect(appointmentStatusChip(learner, "consultee").label).toBe("Missed");
    expect(appointmentStatusLine(learner, "consultee")).toContain(line);

    const host = {
      id: "appt",
      appointmentType: "WEBINAR",
      webinarId: "w-1",
      organizationId: null,
      _count: { participants: 1, occurrences: 0 },
      occurrences: [row("o1", 1, -48, "VOIDED", outcome)],
      statusHistory: [],
      rescheduleRequests: [],
      payments: [],
      consultation: null,
      mentorship: null,
      class: null,
      webinar: {
        id: "w-1",
        status: "SCHEDULED",
        webinarPlan: { title: "Talk", expertProfile: expert },
      },
    } as unknown as TAppointmentWithSeats;
    const [vm] = mapConsultantAppointments(
      { appointments: [host], consultantId: "cp-1" },
      NOW,
    );
    expect(appointmentStatusChip(vm, "consultant").label).toBe("Missed");
  },
);

const sold = {
  id: "m-1",
  status: "APPROVED",
  sessionsTotal: 4,
  sessionsPerWeek: 2,
  sessionsRefunded: 0,
  schedulingPeriodStartsAt: new Date(NOW.getTime() - 14 * 24 * HOUR),
  schedulingTimezone: "UTC",
  planEndsAt: new Date(NOW.getTime() + 30 * 24 * HOUR),
  mentorshipPlan: {
    title: "Coaching",
    pricePaise: 400_000,
    sessionsPerWeek: 2,
    durationInMonths: 1,
    totalSessions: 4,
    expertProfile: expert,
  },
};

function detailOf(appointment: Record<string, unknown>): TAppointmentDetail {
  return {
    appointment: {
      id: "appt",
      organizationId: null,
      consultation: null,
      mentorship: null,
      webinar: null,
      class: null,
      trial: null,
      payments: [],
      participants: [],
      rescheduleRequests: [],
      statusHistory: [],
      ...appointment,
    },
  } as unknown as TAppointmentDetail;
}

const header = (detail: TAppointmentDetail) =>
  deriveBookingPresentation(
    toPresentationInput(detail, {
      viewerId: "me",
      names: { payer: "Me", consultant: "Hannah" },
      sponsorOrgName: null,
    }),
    "LEARNER",
    { now: NOW, viewerZone: "UTC" },
  ).sessionProgress;

it("the plan header counts a voided session's replacement, not both", () => {
  const occurrences = [
    row("a", 1, -96, "COMPLETED", "HELD"),
    row("b", 2, -72, "VOIDED", "PLATFORM_OUTAGE"),
    row("c", 3, 24),
    row("d", 4, 48),
    row("e", 5, 72),
  ];
  expect(
    header(
      detailOf({
        appointmentType: "MENTORSHIP",
        mentorship: sold,
        occurrences,
      }),
    ),
  ).toBe("4 of 4 sessions scheduled · 1 completed");
});

it("an unapproved request names no plan total in its header", () => {
  const occurrences = [1, 2].map((n) => ({
    ...row(`t${n}`, n, 24 * n),
    isTentative: true,
  }));
  expect(
    header(
      detailOf({
        appointmentType: "MENTORSHIP",
        mentorship: { ...sold, status: "PENDING" },
        occurrences,
      }),
    ),
  ).toBe("2 sessions");
});

it("a class counts a voided session and its make-up once, and only the make-up as done", () => {
  const occurrences = [
    row("s1", 1, -96, "COMPLETED", "HELD"),
    row("s2", 2, -72, "VOIDED", "HOST_ABSENT"),
    row("s2m", 2, -24, "COMPLETED", "HELD"),
    row("s3", 3, 24),
  ];
  const { vm } = mapAppointmentDetail(
    detailOf({
      appointmentType: "CLASS",
      class: {
        status: "SCHEDULED",
        classPlan: {
          title: "Physics",
          totalSessions: 3,
          expertProfile: expert,
        },
      },
      occurrences,
    }),
    "consultee",
    NOW,
  );
  expect(vm.group).toEqual({ total: 3, completed: 2 });
});

it("the organisation's page reads a voided session as its list does", () => {
  const appointment = detailOf({
    appointmentType: "CONSULTATION",
    consultation: { status: "APPROVED", bookingSource: "DIRECT_CHECKOUT" },
    occurrences: [row("o1", 1, -48, "VOIDED", "PLATFORM_OUTAGE")],
  }).appointment;
  expect(
    orgActorStatus({
      kind: "CONSULTATION",
      status: "APPROVED",
      ...orgActorStatusFacts(appointment, NOW),
    })?.label,
  ).toBe("Missed");
});

it.each([
  [200_000, "Partly refunded"],
  [800_000, "Refunded"],
])("a cancelled booking with %i paise back reads %s", (back, label) => {
  const events = {
    consultations: [
      {
        id: "c-1",
        status: "CANCELLED",
        bookingSource: "DIRECT_CHECKOUT",
        consultationPlan: { title: "Chat", expertProfile: expert },
        appointment: {
          id: "appt",
          occurrences: [],
          rescheduleRequests: [],
          statusHistory: [],
          payments: [
            {
              id: "pay-1",
              paymentStatus: "SUCCEEDED",
              paymentMethod: "CARD",
              legs: [],
              amountPaise: 800_000,
              createdAt: NOW,
              expiresAt: null,
              refunds: [{ amountPaise: back, updatedAt: NOW }],
            },
          ],
        },
      },
    ],
    subscriptions: [],
    webinars: [],
    classes: [],
    trials: [],
  } as unknown as TConsulteeEventsResponse;
  const [vm] = mapConsulteeEvents(events, NOW);
  expect(appointmentStatusChip(vm, "consultee").label).toBe(label);
});
