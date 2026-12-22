/**
 * The mentorship checkout names the item it buys only once the plan has loaded,
 * so the page's reads about that item are never sent for an empty plan id.
 */
import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import { useSubscriptionCheckout } from "@/app/checkout/plans/adapters/use-subscription-checkout";

const PLAN_ID = "0196f0a0-0000-7000-8000-000000000001";
const START = "2030-01-07T00:00:00.000Z";

const plan = {
  data: {
    id: PLAN_ID,
    title: "Mentorship",
    pricePaise: 400_000,
    sessionsPerWeek: 1,
    durationInMonths: 1,
    sessionDurationInHours: 1,
    totalSessions: 4,
    expertProfile: { id: "cp-1", user: { id: "u-e", name: "Hannah" } },
  },
};

let sendPlan: (body: unknown) => void;
const originalFetch = global.fetch;

beforeEach(() => {
  const planBody = new Promise<unknown>((resolve) => {
    sendPlan = resolve;
  });
  global.fetch = jest.fn(async (url: RequestInfo | URL) => {
    const ok = !String(url).includes("/feasibility");
    return {
      ok,
      status: ok ? 200 : 404,
      json: () => planBody,
    } as Response;
  });
});
afterEach(() => {
  global.fetch = originalFetch;
});

function Wrapper({ children }: Readonly<{ children: React.ReactNode }>) {
  const [client] = React.useState(() => new QueryClient());
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

it("names no item while the plan loads, then the loaded plan's id", async () => {
  const { result } = renderHook(
    () => useSubscriptionCheckout(PLAN_ID, { schedulingPeriodStartsAt: START }),
    { wrapper: Wrapper },
  );
  expect(result.current.isLoading).toBe(true);
  expect(result.current.checkoutPlanFields).toBeNull();

  sendPlan(plan);
  await waitFor(() =>
    expect(result.current.checkoutPlanFields).toEqual({
      appointmentType: "MENTORSHIP",
      planId: PLAN_ID,
      schedulingPeriodStartsAt: START,
      renewsSubscriptionId: undefined,
    }),
  );
});
