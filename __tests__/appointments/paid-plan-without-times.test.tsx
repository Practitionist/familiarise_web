/**
 * A paid mentorship with no session yet is stored PENDING. Each list reads it
 * through its own mapper: it shows the sessions sold and waits on the expert,
 * while an unpaid request keeps reading as a request. The reads themselves are
 * covered in `__tests__/db/booking/paid-plan-without-times.db.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  THIS_WEEK_1,
  THIS_WEEK_2,
  mentorshipRow,
} from "../fixtures/mentorship-plan-row";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useParams: () => ({}),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import { AppointmentSheet } from "@/components/appointments/AppointmentSheet";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import {
  appointmentStatusChip,
  appointmentStatusLine,
} from "@/lib/appointments/occurrences";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import type { TLearnerEventsResponse } from "@/types/learner-events";

const NOW = new Date("2026-10-07T06:00:00Z");
const payment = (paymentStatus: string) => ({
  id: "pay-1",
  userId: "u-learner",
  paymentStatus,
  amountPaise: 800_000,
  paymentIntent: "order_1",
  currency: "INR",
  createdAt: new Date("2026-10-06T06:00:00Z"),
  capturedAt: new Date("2026-10-06T06:00:00Z"),
  expiresAt: null,
  deletedAt: null,
  legs: [],
  refunds: [],
  childPayments: [],
  disputes: [],
});
const plan = (paymentStatus: string | null) =>
  mentorshipRow([], {
    status: "PENDING",
    payments: paymentStatus ? [payment(paymentStatus)] : [],
  });

function expertRow(stored: ReturnType<typeof mentorshipRow>) {
  return mapExpertAppointments(
    { expertId: "cp-1", appointments: [stored] } as unknown as Parameters<
      typeof mapExpertAppointments
    >[0],
    NOW,
  )[0];
}

/** The learner's events read: every Mentorship column with its wrapper. */
function learnerRow(stored: ReturnType<typeof mentorshipRow>) {
  const { mentorship, ...appointment } = stored;
  return mapLearnerEvents(
    {
      consultations: [],
      mentorships: [
        { ...mentorship, appointment: { ...appointment, parkedSessions: 0 } },
      ],
      webinars: [],
      classes: [],
      trials: [],
    } as unknown as TLearnerEventsResponse,
    NOW,
  )[0];
}

describe("a paid plan with no times yet", () => {
  it("counts its sold sessions and waits for the expert under Needs action", () => {
    const vm = expertRow(plan("SUCCEEDED"));
    expect(vm).toMatchObject({
      group: { total: 8, completed: 0 },
      bucket: "needsAction",
      needsActionReason: "AWAITING_SCHEDULING",
      meta: "Paid, needs times",
    });
    expect(appointmentStatusChip(vm, "expert").label).toBe("Confirmed");
    expect(appointmentStatusLine(vm, "expert")).toBe(
      "Paid. Set times for the first sessions within 48 hours of the payment.",
    );
  });

  it("tells the learner the expert is arranging the times", () => {
    const vm = learnerRow(plan("SUCCEEDED"));
    expect(vm).toMatchObject({
      group: { total: 8, completed: 0 },
      bucket: "waiting",
      needsActionReason: "AWAITING_SCHEDULING",
    });
    expect(appointmentStatusChip(vm, "learner").label).toBe("Confirmed");
    expect(appointmentStatusLine(vm, "learner")).toBe(
      "Paid. Your expert is arranging times (within 48 hours).",
    );
  });

  it("does not ask for times while a move of all its sessions waits for an answer", () => {
    const vm = expertRow(
      mentorshipRow(
        [{ ...THIS_WEEK_1, tentative: true, status: "RESCHEDULED" }],
        {
          status: "PENDING",
          payments: [payment("SUCCEEDED")],
          rescheduleRequests: [
            {
              id: "rr-1",
              status: "PENDING_REVIEW",
              reason: null,
              expiresAt: new Date("2099-01-01T00:00:00Z"),
              originStatus: "APPROVED",
              initiatorRole: "LEARNER",
              initiatedById: "u-learner",
              proposedTimes: [],
            },
          ],
        },
      ),
    );
    expect(vm.reschedule).toBeTruthy();
    expect(vm.meta).toBeNull();
  });

  it("is an ordinary plan once a session is placed", () => {
    const vm = expertRow(
      mentorshipRow([THIS_WEEK_1], { payments: [payment("SUCCEEDED")] }),
    );
    expect(vm).toMatchObject({ bucket: "upcoming", meta: null });
  });
});

it.each([null, "PENDING", "FAILED"])(
  "an unpaid request (payment %s) still reads as a request",
  (paymentStatus) => {
    const stored = plan(paymentStatus);
    const vm = expertRow({
      ...stored,
      mentorship: { ...stored.mentorship, bookingSource: "REQUEST_SUBMITTED" },
    });
    expect(vm).toMatchObject({
      group: { total: 0, completed: 0 },
      bucket: "inRequests",
      needsActionReason: "PENDING_APPROVAL",
      meta: null,
    });
    expect(appointmentStatusChip(vm, "expert").label).toBe("Requested");
  },
);

describe("the booking sheet's count of sold sessions with no time", () => {
  const learner: AppointmentActionAdapter = {
    role: "learner",
    detailHref: () => null,
    primaryAction: () => ({ kind: "view", label: "View" }),
    overflowItems: () => [],
    renderDialogs: () => null,
  };
  const open = (vm: AppointmentVM) =>
    render(
      <AppointmentSheet vm={vm} onOpenChange={vi.fn()} adapter={learner} />,
    );

  it("counts a voided session as one that still needs a time", () => {
    const vm = learnerRow(
      mentorshipRow([THIS_WEEK_1, { ...THIS_WEEK_2, status: "VOIDED" }]),
    );
    open(vm);
    expect(
      screen.getByText(/^7 of 8 sessions have no time yet\./),
    ).toBeVisible();
  });

  it("is not shown on a class, whose cancelled session is already returned", () => {
    const vm = learnerRow(
      mentorshipRow([THIS_WEEK_1, { ...THIS_WEEK_2, status: "CANCELLED" }]),
    );
    open({ ...vm, kind: "CLASS", group: { total: 2, completed: 0 } });
    expect(screen.queryByText(/no time yet/)).toBeNull();
  });
});
