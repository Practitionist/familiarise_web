/**
 * @vitest-environment node
 */

// Invariant: a checkout rule refusal is titled by its own copy, never the
// gateway's "Payment Failed … contact your bank" fallback.

import { beforeEach, expect, it } from "vitest";
import { createRazorpayCheckoutHandlers } from "@/app/checkout/plans/utils";
import { PLAN_CLIENTS_FULL_MESSAGE } from "@/schemas/plan-clients";

const toasts: { title?: unknown; description?: unknown }[] = [];
const { onPaymentError } = createRazorpayCheckoutHandlers(((t: object) => {
  toasts.push(t);
  return { id: "t", dismiss: () => {}, update: () => {} };
}) as never);

beforeEach(() => {
  toasts.length = 0;
});

it("a full expert gets its own fully-booked copy, with no raw code", () => {
  onPaymentError({
    description: "This expert's mentorship plans are fully booked right now.",
    code: "PLAN_CLIENTS_FULL",
    errorType: "PLAN_CLIENTS_FULL_ERROR",
  });
  const [toast] = toasts;
  expect(toast.title).toBe("This expert is fully booked");
  // The same sentence the checkout banner and the server refusal use.
  expect(toast.description).toBe(PLAN_CLIENTS_FULL_MESSAGE);
  expect(JSON.stringify(toast)).not.toMatch(/contact your bank|PLAN_CLIENTS/);
});

it.each([
  ["ROOM_UNCONFIRMED_ERROR", undefined, "Some sessions may not get a time"],
  ["PLAN_START_MOVED_ERROR", undefined, "Your plan starts later"],
  ["EXPERT_NO_FREE_TIME_ERROR", undefined, "This expert has no free time"],
  ["PLAN_TERMS_CHANGED_ERROR", undefined, "The plan changed"],
  [
    "BOOKING_RULE_ERROR",
    "NOT_ACCEPTING_BOOKINGS",
    "Not available for this booking",
  ],
  [
    "REQUEST_APPROVAL_REQUIRED_ERROR",
    "REQUEST_APPROVAL_REQUIRED",
    "This expert reviews requests first",
  ],
  ["MENTORSHIP_ALREADY_ACTIVE_ERROR", undefined, "You already have this plan"],
])("the %s refusal keeps its typed title", (errorType, code, title) => {
  onPaymentError({
    description: "The thrown sentence.",
    code: code ?? errorType,
    errorType,
  });
  expect(toasts[0].title).toBe(title);
  expect(String(toasts[0].description)).not.toMatch(/contact your bank/);
});

it("a gateway failure is worded by its reason, never by its raw text", () => {
  onPaymentError({
    fromGateway: true,
    description: "Card issuer unavailable.",
    reason: "issuer_technical_error",
  });
  expect(toasts[0].description).toBe(
    "Your bank or payment app had a problem with this payment. Try again in a few minutes, or choose another payment method.",
  );
});

it("a gateway failure with no reason is worded by its code, never by its raw text", () => {
  onPaymentError({
    fromGateway: true,
    description: "GW raw text",
    code: "GATEWAY_ERROR",
  });
  expect(toasts[0].description).toMatch(/had a problem with this payment/);
});

it("a refusal from our own route with no gateway reason keeps its message as written", () => {
  onPaymentError({ description: "Card issuer unavailable." });
  expect(toasts[0].description).toBe("Card issuer unavailable.");
});
