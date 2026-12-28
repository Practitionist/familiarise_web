/**
 * The pay page for an order that already exists. The rows are what the page's
 * own select returns; the same reads on a real database are in
 * `__tests__/db/booking/viewer-seats.db.test.ts`.
 */
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readPayment, update } = vi.hoisted(() => ({
  readPayment: vi.fn(),
  update: vi.fn(async () => ({ count: 0 })),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findUnique: readPayment, findFirst: vi.fn(async () => null) },
    consultation: { updateMany: update },
    trial: { updateMany: update },
  },
}));
const session = { user: { id: "u-1", timezone: "America/New_York" } };
vi.mock("@/lib/auth-server", () => ({ getSession: async () => session }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: session, isPending: false }),
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn() }),
}));

import PayPage from "@/app/checkout/pay/[paymentId]/page";

const MIN = 60_000;
// 13:05 in New York, 23:35 in India.
const NOW = new Date("2026-12-28T18:05:00Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * MIN);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

const plan = (title: string) => ({
  id: "plan-1",
  title,
  expertProfile: {
    id: "expert-1",
    verificationStatus: "VERIFIED",
    deletedAt: null,
  },
});

/** A buyer's open ₹500 order; `appointment` says what it is for. */
const order = (appointment: object, over: object = {}) => ({
  id: "pay-1",
  userId: "u-1",
  deletedAt: null,
  paymentStatus: "PENDING",
  paymentGateway: "RAZORPAY",
  paymentIntent: "order_1",
  amountPaise: 50_000,
  originalAmountPaise: 50_000,
  taxAmountPaise: 0,
  welcomeDiscountPaise: null,
  discountCode: null,
  legs: [],
  appointmentParticipants: [{ status: "HELD" }],
  expiresAt: at(15),
  consumerStateCode: "29",
  appointmentId: "appt-1",
  user: { learnerProfile: { id: "lp-1", billingStateCode: "29" } },
  appointment: {
    webinar: null,
    class: null,
    consultation: null,
    mentorship: null,
    trial: null,
    occurrences: [{ endsAt: at(6 * 1440) }],
    ...appointment,
  },
  ...over,
});
const seat = (kind: "webinar" | "class", event: object = {}) =>
  kind === "webinar"
    ? {
        appointmentType: "WEBINAR",
        webinar: {
          status: "SCHEDULED",
          deletedAt: null,
          webinarPlan: plan("Career planning"),
          ...event,
        },
      }
    : {
        appointmentType: "CLASS",
        class: {
          status: "SCHEDULED",
          deletedAt: null,
          classPlan: plan("Career planning"),
          ...event,
        },
      };

async function open(row: object) {
  readPayment.mockResolvedValue(row);
  render(await PayPage({ params: Promise.resolve({ paymentId: "pay-1" }) }));
}
const payButton = () => screen.queryByRole("button", { name: /^Pay / });

describe("an order that can be paid", () => {
  it.each(["webinar", "class"] as const)(
    "a %s seat names the event and ends when checkout said, in the buyer's own zone",
    async (kind) => {
      await open(order(seat(kind)));

      expect(screen.getByText("Career planning")).toBeVisible();
      expect(screen.getByText("Your seat is held until")).toBeVisible();
      // The hold less the time kept for a slow payment.
      expect(screen.getByText("28 Dec, 1:17 PM EST")).toBeVisible();
      expect(payButton()).toBeEnabled();
    },
  );

  it("an approval pay link keeps its whole window and names the plan", async () => {
    await open(
      order({
        appointmentType: "CONSULTATION",
        consultation: {
          id: "c-1",
          status: "APPROVED_PENDING_PAYMENT",
          pendingPaymentUrl: "order_1",
          consultationPlan: plan("Mock interview"),
        },
      }),
    );

    expect(screen.getByText("Mock interview")).toBeVisible();
    expect(screen.getByText("This payment link is open until")).toBeVisible();
    expect(screen.getByText("28 Dec, 1:20 PM EST")).toBeVisible();
  });

  it("shows the code and the credits that make up the total", async () => {
    await open(
      order(seat("webinar"), {
        // 500 - 10% + 18% GST - 100 of credits
        amountPaise: 43_100,
        taxAmountPaise: 8_100,
        discountCode: { code: "SAVE10" },
        legs: [{ source: "REFERRAL_CREDIT", amountPaise: 10_000 }],
      }),
    );

    expect(
      screen.getByText("Discount (SAVE10)").parentElement,
    ).toHaveTextContent("-₹50.00");
    expect(
      screen.getByText("Referral credits").parentElement,
    ).toHaveTextContent("-₹100.00");
  });
});

describe("a seat that can no longer be paid for opens no order and leads to its event", () => {
  it.each([
    [
      "its time to pay is over",
      "webinar",
      order(seat("webinar"), { expiresAt: at(-1) }),
      /^The time to pay for this seat has ended/,
    ],
    [
      "only the time kept for a slow payment is left",
      "webinar",
      order(seat("webinar"), { expiresAt: at(2) }),
      /^The time to pay for this seat has ended/,
    ],
    [
      "the seat was given back",
      "webinar",
      order(seat("webinar"), {
        appointmentParticipants: [{ status: "CANCELLED" }],
      }),
      /^This seat is no longer held for you/,
    ],
    [
      "the webinar was cancelled",
      "webinar",
      order(seat("webinar", { status: "CANCELLED" })),
      /^This webinar was cancelled or has ended/,
    ],
    [
      "the class has no session left",
      "class",
      order({ ...seat("class"), occurrences: [] }),
      /^This class was cancelled or has ended/,
    ],
  ] as const)("%s", async (_why, kind, row, message) => {
    await open(row);

    expect(screen.getByText(message)).toBeVisible();
    expect(payButton()).toBeNull();
    const path = kind === "webinar" ? "webinars" : "classes";
    expect(
      screen.getByRole("link", { name: `Go to the ${kind}` }),
    ).toHaveAttribute("href", `/explore/programs/plans/${path}/plan-1`);
    expect(screen.queryByText(/request it again/)).toBeNull();
  });
});
