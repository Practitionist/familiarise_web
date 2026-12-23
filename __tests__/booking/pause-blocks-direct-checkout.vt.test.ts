/**
 * @vitest-environment node
 */

// Invariant: a paused expert (isAcceptingRequests false) takes no new direct 1:1
// booking; webinar and class seats keep selling.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../booking-algorithm/setup.vt";
import {
  buildCheckoutInput,
  buyerRow,
  mockCreatePaymentIntent as createPaymentIntent,
  silenceConsole,
} from "./repro/checkout-harness/mocks/setup.vt";

import { handleCheckout } from "../../lib/payments/checkout";
import { resetDouble } from "./repro/checkout-harness/setup";
import type { CheckoutInput } from "../../schemas/checkout";

const pausedProfile = {
  id: "cons-profile",
  userId: "cons-user",
  deletedAt: null,
  verificationStatus: "VERIFIED",
  isAcceptingRequests: false,
  user: { id: "cons-user", timezone: "Asia/Kolkata" },
};
const plan = {
  id: "plan-1",
  pricePaise: 100_000,
  priceCurrency: "INR",
  durationInHours: 1,
  archivedAt: null,
  visibility: "PUBLIC",
  status: "PUBLISHED",
  organizationId: null,
  expertProfileId: "cons-profile",
  expertProfile: pausedProfile,
};
const event = { id: "event-1", status: "SCHEDULED", appointment: null };
const START = new Date(Date.now() + 72 * 3600_000);

const oneToOne: Array<
  [CheckoutInput["appointmentType"], Partial<CheckoutInput>]
> = [
  [
    "CONSULTATION",
    {
      availabilityWindowWeeklyId: "win-1",
      startsAt: START.toISOString(),
      endsAt: new Date(START.getTime() + 3600_000).toISOString(),
    },
  ],
  ["MENTORSHIP", {}],
];
const groupEvents: Array<
  [CheckoutInput["appointmentType"], Partial<CheckoutInput>]
> = [
  ["WEBINAR", { eventId: "event-1" }],
  ["CLASS", { eventId: "event-1" }],
];

beforeEach(() => {
  createPaymentIntent.mockReset();
  resetDouble({
    "user.findUnique": () => buyerRow(),
    "consultationPlan.findUnique": () => plan,
    "mentorshipPlan.findUnique": () => plan,
    "webinar.findUnique": () => ({ ...event, webinarPlan: plan }),
    "class.findUnique": () => ({ ...event, classPlan: plan }),
  });
  silenceConsole();
});
afterEach(() => vi.restoreAllMocks());

it.each(oneToOne)(
  "%s checkout refuses with 409 NOT_ACCEPTING_BOOKINGS before any gateway call",
  async (appointmentType, extra) => {
    const input = buildCheckoutInput({ appointmentType, ...extra });

    const error = await handleCheckout(input, "buyer").then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toMatchObject({
      httpStatus: 409,
      code: "NOT_ACCEPTING_BOOKINGS",
    });
    expect(createPaymentIntent).not.toHaveBeenCalled();
  },
);

it.each(groupEvents)(
  "%s seats keep selling while the expert pauses 1:1 bookings",
  async (appointmentType, extra) => {
    const input = buildCheckoutInput({ appointmentType, ...extra });

    const error = await handleCheckout(input, "buyer").then(
      () => null,
      (caught: unknown) => caught,
    );

    const code =
      error && typeof error === "object" && "code" in error ? error.code : null;
    expect(code).not.toBe("NOT_ACCEPTING_BOOKINGS");
  },
);
