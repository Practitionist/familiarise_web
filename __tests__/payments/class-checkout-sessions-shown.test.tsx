/**
 * The class checkout page sends the session numbers it shows, and reads the
 * offer again when checkout answers that they changed.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import * as React from "react";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { useClassCheckout } from "@/app/checkout/plans/adapters/use-class-checkout";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPENED_AT = new Date("2031-03-10T06:00:00.000Z").getTime();
const SEARCH = { eventId: "class-1" };

const session = (
  ordinal: number,
  startsAt: number,
  over: Record<string, unknown> = {},
) => ({
  id: `s${ordinal}`,
  ordinal,
  startsAt: new Date(startsAt).toISOString(),
  endsAt: new Date(startsAt + HOUR).toISOString(),
  completionStatus: "SCHEDULED",
  deletedAt: null,
  hostCancelledAt: null,
  voidedAt: null,
  seatsSettledAt: null,
  outcome: null,
  outcomeConfirmedAt: null,
  ...over,
});

/** Four sessions at ₹1,000: 1 ran, 2 starts in an hour, 3 was missed and refunded, 4 is next week. */
const PLAN = {
  data: {
    id: "plan-1",
    title: "Pottery",
    pricePaise: 100_000,
    totalSessions: 4,
    sessionsPerWeek: 1,
    durationInMonths: 1,
    maxParticipants: 10,
    lateJoinUntilSession: 4,
    expertProfile: {
      id: "expert-1",
      headline: "Potter",
      user: { name: "Asha" },
    },
    classes: [
      {
        id: "class-1",
        status: "SCHEDULED",
        deletedAt: null,
        appointment: {
          _count: { participants: 0 },
          occurrences: [
            session(1, OPENED_AT - 14 * DAY),
            session(3, OPENED_AT - 7 * DAY, {
              completionStatus: "CANCELLED",
              hostCancelledAt: new Date(OPENED_AT - 8 * DAY).toISOString(),
              seatsSettledAt: new Date(OPENED_AT - 6 * DAY).toISOString(),
            }),
            session(2, OPENED_AT + HOUR),
            session(4, OPENED_AT + 7 * DAY),
          ],
        },
      },
    ],
  },
};

const fetchPlan = vi.fn(async function () {
  return {
    ok: true,
    status: 200,
    // A fresh copy per read, as a response body is.
    json: async () => JSON.parse(JSON.stringify(PLAN)) as typeof PLAN,
  };
});

async function openCheckout() {
  const queryClient = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const page = renderHook(() => useClassCheckout("plan-1", SEARCH), {
    wrapper,
  });
  await waitFor(() => expect(page.result.current.isLoading).toBe(false));
  return page.result;
}

/** The text of the details the page shows the buyer. */
const shownDetails = (adapter: ReturnType<typeof useClassCheckout>) =>
  render(
    <>
      {adapter.detailsBanner}
      {adapter.detailRows}
    </>,
  ).container.textContent;

beforeEach(() => {
  // Only the clock is faked: the query and the hook keep their real timers.
  vi.useFakeTimers({
    now: OPENED_AT,
    toNotFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "queueMicrotask",
      "nextTick",
      "performance",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
  fetchPlan.mockClear();
  globalThis.fetch = fetchPlan as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
});

it("sends the session numbers its 'You are buying' row shows", async () => {
  const page = await openCheckout();

  expect(shownDetails(page.current)).toContain("Sessions 2 and 4 of 4");
  expect(page.current.basePricePaise).toBe(50_000);
  expect(page.current.checkoutPlanFields).toEqual({
    appointmentType: "CLASS",
    planId: "plan-1",
    eventId: "class-1",
    classSessionsShown: [2, 4],
  });
});

it("reads the offer again on CLASS_PRICE_CHANGED, shows the new sessions and price, and says they changed", async () => {
  const page = await openCheckout();
  expect(fetchPlan).toHaveBeenCalledTimes(1);
  // Session 2 starts while the page is open; the plan itself is unchanged.
  vi.setSystemTime(OPENED_AT + 2 * HOUR);

  let toldBuyer: boolean | undefined;
  act(() => {
    toldBuyer = page.current.onCheckoutRefusal?.({
      error: "The sessions on offer for this batch changed.",
      errorType: "BOOKING_RULE_ERROR",
      code: "CLASS_PRICE_CHANGED",
    });
  });

  await waitFor(() =>
    expect(page.current.checkoutPlanFields?.classSessionsShown).toEqual([4]),
  );
  expect(fetchPlan).toHaveBeenCalledTimes(2);
  // The shell still shows the refusal's own sentence as a toast.
  expect(toldBuyer).toBe(false);
  expect(page.current.basePricePaise).toBe(25_000);
  const details = shownDetails(page.current);
  expect(details).toContain("Session 4 of 4");
  expect(details).toContain(
    "The sessions on offer changed. Check the sessions and the price, then confirm again. You have not been charged.",
  );
});

it("leaves every other refusal to the shell and keeps what it shows", async () => {
  const page = await openCheckout();

  let toldBuyer: boolean | undefined;
  act(() => {
    toldBuyer = page.current.onCheckoutRefusal?.({
      error: "Class is full",
      errorType: "EVENT_FULL",
    });
  });

  expect(toldBuyer).toBe(false);
  expect(fetchPlan).toHaveBeenCalledTimes(1);
  expect(page.current.detailsBanner).toBeUndefined();
  expect(page.current.checkoutPlanFields?.classSessionsShown).toEqual([2, 4]);
});
