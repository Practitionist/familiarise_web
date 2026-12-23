/**
 * @jest-environment node
 */

/** A webinar is sold until its session starts; the commit's handler re-decides it inside the checkout transaction. */
jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
const mockRecorded = jest.fn();
jest.mock("../../lib/booking/participants", () => ({
  ...jest.requireActual("../../lib/booking/participants"),
  recordParticipants: (...args: unknown[]) => mockRecorded(...args),
}));
jest.mock("../../lib/payments/checkout/seats", () => ({
  ...jest.requireActual("../../lib/payments/checkout/seats"),
  findPriorSeatPayment: async () => null,
  stampRecordedSeat: async () => undefined,
}));

import type { Tx } from "@/lib/prisma";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { handleWebinarCheckout } from "@/lib/payments/checkout/handlers/webinar";
import type { CheckoutInput } from "@/schemas/checkout";

/** A scheduled ₹500 webinar whose one session starts `startsInMs` from now. */
function webinarStarting(startsInMs: number, status = "SCHEDULED"): Tx {
  const startsAt = new Date(Date.now() + startsInMs);
  return {
    webinar: {
      findUnique: async () => ({
        id: "web-1",
        status,
        webinarPlan: {
          pricePaise: 50_000,
          maxParticipants: 50,
          refundWindowHours: 24,
          expertProfile: { userId: "host-1" },
        },
        appointment: {
          id: "appt-web",
          occurrences: [
            {
              id: "occ-1",
              startsAt,
              endsAt: new Date(startsAt.getTime() + 3_600_000),
            },
          ],
          participants: [],
        },
      }),
    },
    // The cutoff's own direct read of the first live session.
    appointmentOccurrence: { findFirst: async () => ({ startsAt }) },
  } as unknown as Tx;
}

const input = {
  appointmentType: "WEBINAR",
  planId: "plan-web",
  eventId: "web-1",
  paymentGateway: "RAZORPAY",
  clientIdempotencyKey: "key-1",
} as CheckoutInput;

beforeEach(() => mockRecorded.mockClear());

it("sells a seat before the session starts", async () => {
  const result = await handleWebinarCheckout(
    webinarStarting(60_000),
    input,
    "buyer-1",
    false,
  );
  expect(result.amount).toBe(50_000);
  expect(mockRecorded).toHaveBeenCalledTimes(1);
});

it("refuses one second after the session started, with a typed refusal and no seat", async () => {
  const refusal = await handleWebinarCheckout(
    webinarStarting(-1_000),
    input,
    "buyer-1",
    false,
  ).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(BookingRuleError);
  expect(refusal).toMatchObject({
    code: "WEBINAR_STARTED",
    httpStatus: 409,
    message: "This webinar has started.",
  });
  expect(mockRecorded).not.toHaveBeenCalled();
});

it("refuses a webinar set back to draft after its price was quoted", async () => {
  await expect(
    handleWebinarCheckout(
      webinarStarting(60_000, "DRAFT"),
      input,
      "buyer-1",
      false,
    ),
  ).rejects.toMatchObject({ code: "PLAN_NOT_PUBLISHED" });
  expect(mockRecorded).not.toHaveBeenCalled();
});
