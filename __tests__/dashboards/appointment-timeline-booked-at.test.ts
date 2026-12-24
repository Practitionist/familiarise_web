/**
 * @vitest-environment node
 */

/**
 * The timeline's "Booked by" row names when the booking was made. A move
 * restarts the request's hold clock (`requestedAt`), so the row reads the
 * row's creation time, through the detail page's real query.
 */
import { expect, it, vi } from "vitest";
import { projectRow } from "../fixtures/prisma-projection";
import {
  later,
  payment,
  plan,
  request,
  wrapper,
} from "../fixtures/stored-bookings";

type Row = Record<string, unknown>;
let mockStored: Row;
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findUnique: (args: Row) => Promise.resolve(projectRow(mockStored, args)),
    },
  },
}));

import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { toPresentationInput } from "@/lib/appointments/presentation-input";
import { deriveBookingPresentation } from "@/lib/dashboard/money-state";

const HOUR = 3_600_000;

function storeBooking(at: {
  bookedAt: Date;
  movedAt: Date;
  paidCreatedAt?: Date;
  capturedAt: Date;
}) {
  const { bookedAt, movedAt } = at;
  mockStored = wrapper({
    appointmentType: "CONSULTATION",
    consultationId: "c-1",
    consultation: {
      id: "c-1",
      ...request("APPROVED"),
      requestedAt: movedAt,
      createdAt: bookedAt,
      consultationPlanId: "plan-1",
      consultationPlan: plan,
    },
    occurrences: [
      {
        id: "occ-1",
        appointmentId: "appt-1",
        ordinal: 1,
        startsAt: later(24 * HOUR),
        endsAt: later(25 * HOUR),
        isTentative: false,
        completionStatus: "SCHEDULED",
        outcome: null,
        deletedAt: null,
        meeting: null,
      },
    ],
    payments: [
      {
        ...payment("paid"),
        ...(at.paidCreatedAt ? { createdAt: at.paidCreatedAt } : {}),
        taxAmountPaise: 0,
        paymentGateway: "RAZORPAY",
        receiptUrl: null,
        capturedAt: at.capturedAt,
        consumerInvoice: null,
        disputes: [],
        legs: [],
        childPayments: [],
      },
    ],
    organization: null,
    statusHistory: [],
    rescheduleRequests: [],
  });
}

/** The timeline through the detail page's real read. */
async function storedTimeline() {
  const detail = await readAppointmentDetail("appt-1");
  if (!detail) throw new Error("detail not read");
  const { timeline } = deriveBookingPresentation(
    toPresentationInput(detail, {
      viewerId: null,
      names: { payer: "Charlotte", consultant: "Hannah" },
      sponsorOrgName: null,
    }),
    "EXPERT",
    { viewerZone: "Asia/Kolkata" },
  );
  return timeline;
}

it("shows the booking's creation time after a move restarted the hold clock", async () => {
  const bookedAt = later(-48 * HOUR);
  storeBooking({
    bookedAt,
    movedAt: later(-HOUR),
    capturedAt: later(-47 * HOUR),
  });

  const timeline = await storedTimeline();
  const booked = timeline.find((e) => e.label.startsWith("Booked by"));
  expect(booked?.at?.toISOString()).toBe(bookedAt.toISOString());
});

it("puts Paid at the capture, not at when the order was opened", async () => {
  const capturedAt = later(-60_000);
  storeBooking({
    bookedAt: later(-48 * HOUR),
    movedAt: later(-HOUR),
    paidCreatedAt: later(-5 * 60_000),
    capturedAt,
  });

  const timeline = await storedTimeline();
  const paid = timeline.find((e) => e.label === "Paid");
  expect(paid?.at?.toISOString()).toBe(capturedAt.toISOString());
});
