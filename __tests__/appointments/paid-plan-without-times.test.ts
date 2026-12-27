/**
 * A paid mentorship with no session yet is stored PENDING. Each list reads it
 * through its own query's select: it shows the sessions sold and waits on the
 * expert, while an unpaid request keeps reading as a request.
 */
import { describe, expect, it, vi } from "vitest";
import { THIS_WEEK_1, mentorshipRow } from "../fixtures/mentorship-plan-row";

type Row = Record<string, unknown>;
let mockStored: Row = vi.hoisted(() => ({}));
const mockProjected = await vi.hoisted(async () => {
  const { projectRow } = await import("../fixtures/prisma-projection");
  return (args: Row, row: Row) => projectRow(row, args);
});
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (args: Row) =>
        Promise.resolve([mockProjected(args, mockStored)]),
      findUnique: (args: Row) =>
        Promise.resolve(mockProjected(args, mockStored)),
    },
  },
}));

import {
  appointmentStatusChip,
  appointmentStatusLine,
} from "@/lib/appointments/occurrences";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { readExpertAppointmentsPage } from "@/lib/data/expert-appointments";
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

async function expertRow(stored: Row) {
  mockStored = stored;
  const page = await readExpertAppointmentsPage({
    expertProfileId: "cp-1",
    scope: { kind: "personal" },
    now: NOW,
  });
  return mapExpertAppointments(
    { expertId: "cp-1", appointments: page.rows.slice(0, 1) },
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
  it("counts its sold sessions and waits for the expert under Needs action", async () => {
    const vm = await expertRow(plan("SUCCEEDED"));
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

  it("reads the same on the booking page", async () => {
    mockStored = plan("SUCCEEDED");
    const detail = await readAppointmentDetail("appt-1");
    if (!detail) throw new Error("the booking page read nothing");
    expect(
      mapAppointmentDetail(detail, "expert", NOW, "cp-1").vm,
    ).toMatchObject({
      group: { total: 8, completed: 0 },
      bucket: "needsAction",
    });
  });

  it("is an ordinary plan once a session is placed", async () => {
    const vm = await expertRow(
      mentorshipRow([THIS_WEEK_1], { payments: [payment("SUCCEEDED")] }),
    );
    expect(vm).toMatchObject({ bucket: "upcoming", meta: null });
  });
});

it.each([null, "PENDING", "FAILED"])(
  "an unpaid request (payment %s) still reads as a request",
  async (paymentStatus) => {
    const vm = await expertRow(plan(paymentStatus));
    expect(vm).toMatchObject({
      group: { total: 0, completed: 0 },
      bucket: "inRequests",
      needsActionReason: "PENDING_APPROVAL",
      meta: null,
    });
    expect(appointmentStatusChip(vm, "expert").label).toBe("Requested");
  },
);
