/**
 * How an ended booking explains itself: a hold the learner closed by
 * requesting again says so on the header, the list line and the Timeline,
 * for the learner and the expert alike, and a cancellation with no known
 * actor or date leaves the reason slot empty instead of repeating the chip.
 */

import { describe, expect, it } from "vitest";
import { bookingStatus } from "@/lib/appointments/booking-status";
import { moveSide } from "@/lib/appointments/move-side";
import {
  deriveBookingPresentation,
  type BookingPresentationInput,
} from "@/lib/dashboard/money-state";

const NOW = new Date("2026-11-20T18:05:00Z");
const CLOSED_AT = new Date("2026-11-20T18:05:00Z");
const WINDOW_END = new Date("2026-11-10T14:05:00Z");

const requestedAgain = {
  fromStatus: "PENDING",
  toStatus: "EXPIRED",
  reason: "REQUESTED_AGAIN",
  by: "REQUESTER" as const,
  createdAt: CLOSED_AT,
};

const lapsedHold = (history: BookingPresentationInput["history"]) =>
  deriveBookingPresentation(
    {
      appointmentType: "CONSULTATION",
      request: {
        status: "EXPIRED",
        kind: "CONSULTATION",
        bookedAt: new Date("2026-11-10T13:35:00Z"),
      },
      occurrences: [],
      payments: [
        {
          id: "pay-1",
          paymentStatus: "EXPIRED",
          paymentMethod: "CARD",
          paymentGateway: "RAZORPAY",
          receiptUrl: null,
          consumerInvoice: null,
          legs: [],
          createdAt: new Date("2026-11-10T13:35:00Z"),
          amountPaise: 50_000,
          currency: "INR",
          expiresAt: WINDOW_END,
          gatewayOrderMinted: true,
        },
      ],
      refunds: [],
      disputes: [],
      childPayments: [],
      sponsorOrgName: null,
      holdExpiresAt: WINDOW_END,
      history,
      source: "DIRECT_CHECKOUT",
      names: { payer: "Daniel Brown", expert: "Lauren Anderson" },
    },
    "LEARNER",
    { viewerZone: "UTC", now: NOW },
  );

const closedHold = (viewer: "LEARNER" | "EXPERT") =>
  bookingStatus(
    {
      kind: "CONSULTATION",
      status: "EXPIRED",
      source: "DIRECT_CHECKOUT",
      history: [requestedAgain],
      names: { payer: "Daniel Brown", expert: "Lauren Anderson" },
    },
    viewer,
    { now: NOW },
  );

describe("a hold closed by Request again", () => {
  it("says so on the header, and the expert side names the learner by role in both places", () => {
    expect(closedHold("LEARNER").line).toBe(
      "You closed this payment link and requested again.",
    );
    expect(closedHold("EXPERT").line).toBe(
      "The learner closed this payment link and requested again.",
    );
  });

  it("shows the request on the Timeline at the click, not the lapsed window", () => {
    const events = lapsedHold([requestedAgain]).timeline;
    const last = events.at(-1);
    expect(last?.label).toBe("You requested again");
    expect(last?.at?.toISOString()).toBe(CLOSED_AT.toISOString());
    expect(events.map((e) => e.label)).not.toContain("Payment link expired");
  });

  it("keeps the expired-link row at the window end for a hold that simply lapsed", () => {
    const last = lapsedHold([
      { fromStatus: "PENDING", toStatus: "EXPIRED", reason: null },
    ]).timeline.at(-1);
    expect(last?.label).toBe("Payment link expired");
    expect(last?.at?.toISOString()).toBe(WINDOW_END.toISOString());
  });
});

describe("a cancelled booking's reason line", () => {
  const cancelled = (extra: object) =>
    bookingStatus(
      { kind: "CONSULTATION", status: "CANCELLED", ...extra },
      "EXPERT",
      { now: NOW, zone: "UTC" },
    );

  it("is empty when no history edge or date says who or when", () => {
    expect(cancelled({}).line).toBe("");
  });

  it("names who and when once the history carries it", () => {
    expect(
      cancelled({
        history: [
          {
            fromStatus: "CONFIRMED",
            toStatus: "CANCELLED",
            by: "REQUESTER",
            createdAt: new Date("2026-11-12T10:00:00Z"),
          },
        ],
        names: { payer: "Daniel Brown", expert: "Lauren Anderson" },
      }).line,
    ).toBe("Cancelled by Daniel Brown on 12 Nov.");
  });
});

it.each([
  ["EXPERT", "Answer by"],
  ["LEARNER", "Lauren Anderson has until"],
] as const)(
  "a move support opened names support, and asks only the expert (%s)",
  (viewer, ask) => {
    const { line } = bookingStatus(
      {
        kind: "CONSULTATION",
        status: "PENDING",
        reschedule: {
          by: moveSide("OPERATOR"),
          proposedStartsAt: null,
          originalStartsAt: new Date("2026-11-24T10:00:00Z"),
          expiresAt: new Date("2026-11-21T10:00:00Z"),
        },
        names: { payer: "Daniel Brown", expert: "Lauren Anderson" },
      },
      viewer,
      { now: NOW, zone: "UTC" },
    );
    expect(line).toMatch(/^Familiarise support asked for a new time/);
    expect(line).toContain("the original time stands");
    expect(line).toContain(ask);
  },
);

describe("a refunded booking's reason line", () => {
  const refunded = (
    by: "EXPERT" | "REQUESTER" | null,
    viewer: "LEARNER" | "EXPERT",
  ) =>
    bookingStatus(
      {
        kind: "CONSULTATION",
        status: "CANCELLED",
        refunded: {
          paise: 50_000,
          paidPaise: 50_000,
          currency: "INR",
          at: new Date("2026-11-13T10:00:00Z"),
        },
        history: [
          {
            fromStatus: "APPROVED",
            toStatus: "CANCELLED",
            by,
            createdAt: new Date("2026-11-12T10:00:00Z"),
          },
        ],
        names: { payer: "Daniel Brown", expert: "Lauren Anderson" },
      },
      viewer,
      { now: NOW, zone: "UTC" },
    );

  it.each([
    ["EXPERT", "LEARNER", "Cancelled by Lauren Anderson on 12 Nov."],
    ["EXPERT", "EXPERT", "Cancelled by you on 12 Nov."],
    ["REQUESTER", "LEARNER", "Cancelled by you on 12 Nov."],
    [null, "LEARNER", "Cancelled on 12 Nov."],
  ] as const)(
    "names who cancelled before the refund (%s, read by %s)",
    (by, viewer, who) => {
      const status = refunded(by, viewer);
      expect(status.label).toBe("Refunded");
      expect(status.line).toBe(`${who} ₹500.00 refunded on 13 Nov.`);
    },
  );
});
