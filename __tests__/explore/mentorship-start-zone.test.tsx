/**
 * A plan's start is a day of the expert's calendar: the dialog hands checkout
 * midnight in the expert's zone, not the learner's, so both print one date.
 */
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/font/google", () => ({
  Hanken_Grotesk: () => ({ variable: "", className: "" }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "buyer" } }, isPending: false }),
}));
vi.mock("@/app/explore/experts/[expertId]/hooks/usePlanBuyBlocked", () => ({
  usePlanBuyBlocked: () => false,
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({
    formatBuyerPrice: (paise: number) => `₹${paise / 100}`,
    formatBuyerPriceLabel: (paise: number) => `₹${paise / 100}`,
    noteFor: () => null,
  }),
}));
const room = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/hooks/use-plan-feasibility", () => ({
  usePlanFeasibility: () => room.value,
}));

import MentorshipPricingToggle from "@/app/explore/experts/[expertId]/components/MentorshipPricingToggle";

function openReview() {
  const onBook = vi.fn();
  render(
    <MentorshipPricingToggle
      mentorshipOptions={[
        {
          id: "plan-1",
          title: "Mentorship",
          description: "",
          pricePaise: 100_000,
          sessionsPerWeek: 3,
          durationInMonths: 1,
          totalSessions: 6,
        } as never,
      ]}
      selectedPlanId="plan-1"
      onSelectPlanId={() => undefined}
      expertDetails={{ id: "cp-1", mentorshipPlans: [] }}
      handleMentorshipBooking={onBook}
      timezone="Asia/Tokyo"
      planZone="Asia/Kolkata"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Start mentorship" }));
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  return onBook;
}

it("starts the plan at the expert's midnight for a learner in another zone", () => {
  // 01:00 on 4 Jan in Tokyo is still 3 Jan, 21:30, in India.
  vi.useFakeTimers({ now: new Date("2027-01-03T16:00:00Z"), toFake: ["Date"] });
  room.value = null;
  const onBook = openReview();
  expect(screen.getByText(/First cycle:/)).toHaveTextContent(
    "Jan 03, 2027 → Jan 09, 2027",
  );
  fireEvent.click(screen.getByRole("button", { name: "Continue to Checkout" }));
  expect(onBook.mock.calls[0][1].startDate.toISOString()).toBe(
    "2027-01-02T18:30:00.000Z",
  );
  vi.useRealTimers();
});

it("warns the learner before checkout how many sessions have no time, and lets them go on", () => {
  room.value = { fits: 2, needed: 6, weeks: 2, nextStartsAt: null };
  const onBook = openReview();
  expect(screen.getByRole("status")).toHaveTextContent(
    /^Only 2 of your 6 sessions in the first 2 weeks can get a time right now\. You pay for all 6 today\./,
  );
  fireEvent.click(screen.getByRole("button", { name: "Continue to Checkout" }));
  expect(onBook).toHaveBeenCalledTimes(1);
});

it("does not go on to checkout when the expert has no free time at all, and says why", () => {
  const noFreeTime =
    "This expert has no free time in the next 90 days. You can buy this plan once they open more hours.";
  room.value = { fits: 0, needed: 6, weeks: 2, noFreeTime };
  const onBook = openReview();
  expect(screen.getByRole("status").textContent).toBe(noFreeTime);
  const go = screen.getByRole("button", { name: "Continue to Checkout" });
  expect(go).toBeDisabled();
  fireEvent.click(go);
  expect(onBook).not.toHaveBeenCalled();
});

it("starts the plan in the expert's first free week by itself, and says so", () => {
  // Kolkata's 18 January starts at 18:30 UTC.
  room.value = {
    fits: 6,
    needed: 6,
    weeks: 2,
    nextStartsAt: "2027-01-17T18:30:00.000Z",
  };
  const onBook = openReview();
  expect(screen.getByRole("status").textContent).toBe(
    "Your plan starts on 18 January. Your expert is full before that.",
  );
  expect(screen.getByText(/First cycle:/)).toHaveTextContent(
    "Jan 18, 2027 → Jan 24, 2027",
  );
  fireEvent.click(screen.getByRole("button", { name: "Continue to Checkout" }));
  expect(onBook.mock.calls[0][1].startDate.toISOString()).toBe(
    "2027-01-17T18:30:00.000Z",
  );
});
