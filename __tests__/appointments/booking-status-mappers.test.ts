/**
 * One stored booking, one word: a pay-first hold reads "Awaiting payment"
 * through every mapper that builds the status input, and a seat the learner
 * left says so instead of blaming the host.
 */

import { describe, expect, it } from "vitest";
import { staffStatus } from "@/components/dashboard/shared/staff-appointment-status";
import { bookingStatus } from "@/lib/appointments/booking-status";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import { appointmentStatusChip } from "@/lib/appointments/occurrences";
import type { StaffAppointment } from "@/lib/data/staff-appointments-schema";
import type { TLearnerEventsResponse } from "@/types/learner-events";

const NOW = new Date();
const inFifteen = new Date(NOW.getTime() + 15 * 60_000);
const payment = {
  id: "pay-1",
  paymentStatus: "PENDING",
  expiresAt: inFifteen,
  amountPaise: 50_000,
  currency: "INR",
  refunds: [],
};
const occurrence = {
  id: "occ-1",
  appointmentId: "appt-1",
  startsAt: new Date(NOW.getTime() + 86_400_000),
  endsAt: new Date(NOW.getTime() + 90_000_000),
  isTentative: true,
  completionStatus: "SCHEDULED",
  deletedAt: null,
  meeting: null,
};
const plan = {
  title: "Strategy call",
  expertProfile: {
    id: "cp-1",
    user: { id: "u-e", name: "Hannah", image: null },
  },
};
const consultation = {
  id: "c-1",
  status: "PENDING",
  bookingSource: "DIRECT_CHECKOUT",
  pendingPaymentUrl: null,
  consultationPlan: plan,
  requestedBy: { user: { id: "u-l", name: "Charlotte", image: null } },
};

describe("a pay-first hold reads the same word on every surface", () => {
  it.each([
    [
      "the one status function",
      () =>
        bookingStatus(
          {
            kind: "CONSULTATION",
            status: "PENDING",
            source: "DIRECT_CHECKOUT",
            payDeadline: inFifteen,
          },
          "LEARNER",
        ).label,
    ],
    [
      "the learner's list",
      () => {
        const [vm] = mapLearnerEvents(
          {
            consultations: [
              {
                ...consultation,
                appointment: {
                  id: "appt-1",
                  organizationId: null,
                  occurrences: [occurrence],
                  payments: [payment],
                },
              },
            ],
          } as unknown as TLearnerEventsResponse,
          NOW,
        );
        return appointmentStatusChip(vm, "learner").label;
      },
    ],
    [
      "the expert's list",
      () => {
        const [vm] = mapExpertAppointments(
          {
            expertId: "cp-1",
            appointments: [
              {
                id: "appt-1",
                appointmentType: "CONSULTATION",
                organizationId: null,
                occurrences: [occurrence],
                payments: [payment],
                consultation,
              },
            ],
          } as unknown as Parameters<typeof mapExpertAppointments>[0],
          NOW,
        );
        return appointmentStatusChip(vm, "expert").label;
      },
    ],
    [
      "the back office",
      () =>
        staffStatus({
          type: "consultation",
          status: "pending",
          bookingSource: "DIRECT_CHECKOUT",
          payment: { status: "PENDING" },
          reschedule: null,
        } as StaffAppointment).label,
    ],
  ])("%s", (_surface, read) => {
    expect(read()).toBe("Awaiting payment");
  });
});

describe("a released seat names what happened", () => {
  const seat = (eventStatus: string, by?: "EXPERT" | "OTHER") =>
    bookingStatus(
      {
        kind: "WEBINAR",
        status: eventStatus,
        seatStatus: "CANCELLED",
        seatReleasedAt: new Date("2026-11-13T10:00:00Z"),
        history: by && [{ fromStatus: "SCHEDULED", toStatus: "CANCELLED", by }],
      },
      "LEARNER",
      { zone: "UTC" },
    ).line;

  it("leaving a running event is a released place, not a host cancel", () => {
    expect(seat("SCHEDULED")).toBe(
      "Your place on this event was released on 13 Nov.",
    );
  });

  it.each([
    ["HOST", "The host removed you from this event on 13 Nov."],
    ["OTHER", "You were removed from this event on 13 Nov."],
  ] as const)("a seat removed by %s says so", (seatRemovedBy, line) => {
    expect(
      bookingStatus(
        {
          kind: "CLASS",
          status: "SCHEDULED",
          seatStatus: "CANCELLED",
          seatReleasedAt: new Date("2026-11-13T10:00:00Z"),
          seatRemovedBy,
        },
        "LEARNER",
        { zone: "UTC" },
      ).line,
    ).toBe(line);
  });

  it("a cancelled event names who the notice named, and nobody when that is unknown", () => {
    expect(seat("CANCELLED", "EXPERT")).toBe(
      "This event was cancelled by the host.",
    );
    expect(seat("CANCELLED", "OTHER")).toBe(
      "This event was cancelled by the platform.",
    );
    expect(seat("CANCELLED")).toBe("This event was cancelled.");
  });
});
