/**
 * What the pay page shows for each answer of `resolvePayPage`. How a stored
 * order comes to that answer is covered on real rows in
 * `__tests__/db/booking/viewer-seats.db.test.ts`.
 */
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type {
  PayPageState,
  PayPageSummary,
  resolvePayPage,
} from "@/lib/payments/pay-page";

const resolve = vi.hoisted(() => vi.fn<typeof resolvePayPage>());
vi.mock("@/lib/payments/pay-page", () => ({ resolvePayPage: resolve }));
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

// 13:05 in New York, 23:35 in India.
const NOW = new Date("2026-12-28T18:05:00Z");

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A ₹500 order that can be paid until 13:17 in New York. */
const payable = (summary: Partial<PayPageSummary> = {}): PayPageState => ({
  kind: "open",
  order: {
    orderId: "order_1",
    paymentId: "pay-1",
    amount: summary.amount ?? 50_000,
    currency: "INR",
    status: "PENDING",
  },
  summary: {
    amount: 50_000,
    taxAmount: 0,
    originalAmount: 50_000,
    discountCode: null,
    codeDiscount: 0,
    welcomeDiscount: 0,
    credits: 0,
    currency: "INR",
    title: "Career planning",
    planStart: null,
    isSeat: true,
    payBy: new Date("2026-12-28T18:17:00Z"),
    ...summary,
  },
  needsBuyerState: false,
  taxContext: { billingStateCode: "29" },
});

async function open(state: PayPageState) {
  resolve.mockResolvedValue(state);
  render(await PayPage({ params: Promise.resolve({ paymentId: "pay-1" }) }));
  expect(resolve).toHaveBeenLastCalledWith("pay-1", "u-1");
}
const payButton = () => screen.queryByRole("button", { name: /^Pay / });

it.each([
  ["a seat is held", true, "Your seat is held until"],
  ["a pay link is open", false, "This payment link is open until"],
])(
  "%s until its last moment to pay, in the buyer's own zone",
  async (_what, isSeat, label) => {
    await open(payable({ isSeat }));

    expect(screen.getByText("Career planning")).toBeVisible();
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByText("28 Dec, 1:17 PM EST")).toBeVisible();
    expect(payButton()).toBeEnabled();
  },
);

it("shows each discount and the credits that make up the total", async () => {
  await open(
    payable({
      amount: 40_740,
      taxAmount: 7_740,
      discountCode: "SAVE10",
      codeDiscount: 5_000,
      welcomeDiscount: 2_000,
      credits: 10_000,
    }),
  );

  const row = (label: string) => screen.getByText(label).parentElement;
  expect(row("Discount (SAVE10)")).toHaveTextContent("-₹50.00");
  expect(row("Welcome discount")).toHaveTextContent("-₹20.00");
  expect(row("GST")).toHaveTextContent("₹77.40");
  expect(row("Referral credits")).toHaveTextContent("-₹100.00");
});

it("a mentorship shows the day it starts, in its own zone", async () => {
  await open(
    payable({
      planStart: {
        at: new Date("2027-02-07T18:30:00Z"),
        zone: "Asia/Kolkata",
      },
    }),
  );
  expect(screen.getByText("Starts").parentElement).toHaveTextContent(
    "8 February 2027",
  );
});

it("an order that cannot be paid says why, opens nothing and leads to the event", async () => {
  await open({
    kind: "unpayable",
    message: "This webinar was cancelled.",
    doneHref: "/explore/programs/plans/webinars/plan-1",
    doneLabel: "Go to the webinar",
  });

  expect(screen.getByText("This webinar was cancelled.")).toBeVisible();
  expect(payButton()).toBeNull();
  expect(
    screen.getByRole("link", { name: "Go to the webinar" }),
  ).toHaveAttribute("href", "/explore/programs/plans/webinars/plan-1");
  expect(screen.queryByRole("link", { name: "Pick another time" })).toBeNull();
});

it("a request whose time was taken offers another time beside the booking", async () => {
  await open({
    kind: "unpayable",
    message: "The time you asked for is no longer free.",
    doneHref: "/dashboard/learner/lp-1/appointments/appt-1",
    pickHref: "/explore/experts/expert-1",
  });

  expect(payButton()).toBeNull();
  expect(
    screen.getByRole("link", { name: "Pick another time" }),
  ).toHaveAttribute("href", "/explore/experts/expert-1");
  expect(
    screen.getByRole("link", { name: "Go to your booking" }),
  ).toHaveAttribute("href", "/dashboard/learner/lp-1/appointments/appt-1");
});
