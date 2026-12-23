/**
 * The checkout body carries no display currency: the page sends none, and a
 * stale client's `displayCurrency` is stripped by the route's schema like any
 * other unknown key, so it neither refuses the checkout nor reaches the server.
 */
import { expect, it } from "vitest";
import { checkoutSchema, createCheckoutData } from "@/schemas/checkout";

const seat = {
  appointmentType: "WEBINAR" as const,
  planId: "0196f0a0-0000-7000-8000-000000000001",
  eventId: "0196f0a0-0000-7000-8000-000000000002",
  paymentGateway: "RAZORPAY" as const,
  consumerStateCode: "29",
};

it("the checkout page's body names no currency and parses at the route", () => {
  const body = createCheckoutData(seat);

  expect(body).not.toHaveProperty("displayCurrency");
  const parsed = checkoutSchema.safeParse(JSON.parse(JSON.stringify(body)));
  expect(parsed.success).toBe(true);
});

it.each(["USD", "XYZ"])(
  "a stale body's displayCurrency %s is ignored, not refused",
  (code) => {
    const parsed = checkoutSchema.safeParse({ ...seat, displayCurrency: code });

    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty("displayCurrency");
  },
);
