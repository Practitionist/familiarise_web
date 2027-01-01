/**
 * The mentorship checkout names the item it buys only once the plan has loaded,
 * so the page's reads about that item are never sent for an empty plan id. A
 * buyer who already holds the plan is told so, not that the expert has no time.
 * Sessions without an open time are sold only after the buyer ticks their count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import { useCheckoutAttemptKey } from "@/app/checkout/plans/utils";
import type { FooterContext } from "@/app/checkout/plans/components/PlanCheckoutShell";
import { checkoutSchema } from "@/schemas/checkout";
import { useMentorshipCheckout } from "@/app/checkout/plans/adapters/use-mentorship-checkout";

const PLAN_ID = "0196f0a0-0000-7000-8000-000000000001";
const START = "2030-01-07T00:00:00.000Z";

const plan = {
  data: {
    id: PLAN_ID,
    title: "Mentorship",
    pricePaise: 400_000,
    sessionsPerWeek: 1,
    durationInMonths: 1,
    durationInWeeks: null,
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
  global.fetch = vi.fn(async (url: RequestInfo | URL) => {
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
    () => useMentorshipCheckout(PLAN_ID, { schedulingPeriodStartsAt: START }),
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
      renewsMentorshipId: undefined,
      // What the page shows is what is sold, or the sale is refused.
      planTermsShown: {
        sessionsPerWeek: 1,
        sessionDurationInHours: 1,
        durationInMonths: 1,
        durationInWeeks: null,
      },
    }),
  );
  // As the browser sends it, the route's own schema reads it.
  expect(
    checkoutSchema.shape.planTermsShown.parse(
      JSON.parse(JSON.stringify(result.current.checkoutPlanFields))
        .planTermsShown,
    ),
  ).toEqual(result.current.checkoutPlanFields?.planTermsShown);
});

it.each([
  [
    "holds the plan reads that, not that the expert has no free time",
    {
      alreadyHeld:
        "You already have this plan with 4 sessions left to schedule.",
      noFreeTime: "This expert has no free time in the next 90 days.",
    },
    "You already have this plan",
  ],
  [
    "finds no free time at all reads that",
    { noFreeTime: "This expert has no free time in the next 90 days." },
    "No free time",
  ],
])("a buyer who %s, and can't pay", async (_who, answer, label) => {
  global.fetch = vi.fn(
    async (url: RequestInfo | URL) =>
      ({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes("/feasibility")
            ? {
                fits: 0,
                needed: 4,
                weeks: 4,
                fullyBooked: false,
                ...answer,
                zone: "Asia/Kolkata",
                renewalStartsAt: null,
              }
            : plan,
      }) as Response,
  );
  const { result } = renderHook(
    () => useMentorshipCheckout(PLAN_ID, { schedulingPeriodStartsAt: START }),
    { wrapper: Wrapper },
  );
  await waitFor(() => expect(result.current.soldOut).toBe(true));
  expect(result.current.soldOutLabel).toBe(label);
  render(<>{result.current.detailsBanner}</>);
  expect(screen.getByRole("alert").textContent).toBe(Object.values(answer)[0]);
  // No tick is offered for a plan they cannot buy.
  expect(result.current.renderAbovePay?.(paidBy("gateway"))).toBeNull();
});

/** The figures the page hands the tick, for who pays this order. */
const paidBy = (kind: string, total = 472_000) =>
  ({
    pricing: { total },
    purchaseFunding: { kind },
  }) as unknown as FooterContext;

describe("a plan whose sessions don't all have an open time", () => {
  const LATER = "2030-01-14T00:00:00.000Z";
  const room = (fits: number) => ({
    fits,
    needed: 4,
    weeks: 4,
    fullyBooked: false,
    zone: "Asia/Kolkata",
    renewalStartsAt: null,
  });
  /** What the page's own read answers, by the start it asks about; undefined fails it. */
  let reads: (url: string) => object | undefined;
  const pressed: { go: boolean; accepted: number | undefined }[] = [];
  let handled: boolean | undefined;
  let sentStart: string | undefined;
  let sentTerms: object | undefined;
  const refusal = (fits: number) => ({
    error: "Some sessions have no time.",
    body: { code: "ROOM_UNCONFIRMED", fits, needed: 4, weeks: 4 },
  });

  /** The part of the checkout this plan type owns, with Pay as the shell wires it. */
  function Page({
    start = START,
    renews,
    payer = paidBy("gateway"),
    answer = refusal(1),
  }: Readonly<{
    start?: string;
    renews?: string;
    payer?: FooterContext;
    answer?: object;
  }>) {
    const adapter = useMentorshipCheckout(PLAN_ID, {
      schedulingPeriodStartsAt: start,
      ...(renews ? { renewsMentorshipId: renews } : {}),
    });
    if (!adapter.checkoutPlanFields) return null;
    return (
      <>
        {adapter.detailRows}
        {adapter.renderAbovePay?.(payer)}
        <button
          type="button"
          disabled={adapter.soldOut}
          onClick={async () => {
            sentStart = adapter.checkoutPlanFields?.schedulingPeriodStartsAt;
            sentTerms = adapter.checkoutPlanFields?.planTermsShown;
            pressed.push({
              go: (await adapter.beforePay?.()) ?? true,
              accepted: adapter.acceptedUnplacedSessions,
            });
          }}
        >
          Pay
        </button>
        <button
          type="button"
          onClick={() => {
            handled = adapter.onCheckoutRefusal?.(answer);
          }}
        >
          Refuse
        </button>
      </>
    );
  }
  const tick = () =>
    screen.findByRole("checkbox", {
      name: "I understand that some sessions may not get a time.",
    });
  const press = async (name: string) => {
    const button = await screen.findByRole("button", { name });
    await act(async () => {
      fireEvent.click(button);
    });
    return pressed.at(-1);
  };

  beforeEach(() => {
    pressed.length = 0;
    handled = undefined;
    reads = () => room(2);
    global.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const body = String(url).includes("/feasibility")
        ? reads(String(url))
        : plan;
      return {
        ok: body !== undefined,
        status: body ? 200 : 500,
        json: async () => body,
      } as Response;
    });
  });

  it("keeps Pay on, but sends nothing until the buyer ticks", async () => {
    render(<Page />, { wrapper: Wrapper });
    const box = await tick();
    expect(box).not.toBeChecked();
    expect(await press("Pay")).toEqual({ go: false, accepted: undefined });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Tick this box before you pay.",
    );
    expect(box).toHaveFocus();
    fireEvent.click(box);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await press("Pay")).toEqual({ go: true, accepted: 2 });
  });

  it("starts a new attempt once the page shows other terms", () => {
    const { result } = renderHook(() => useCheckoutAttemptKey());
    const keys = [1, 2].map((sessionsPerWeek) =>
      result.current({
        appointmentType: "MENTORSHIP",
        planId: PLAN_ID,
        paymentGateway: "RAZORPAY",
        planTermsShown: {
          sessionsPerWeek,
          sessionDurationInHours: 1,
          durationInMonths: 1,
          durationInWeeks: null,
        },
      }),
    );
    expect(new Set(keys).size).toBe(2);
  });

  it("starts a new attempt when another count is accepted", () => {
    const { result } = renderHook(() => useCheckoutAttemptKey());
    const keys = [undefined, 2, 6].map((acceptedUnplacedSessions) =>
      result.current({
        appointmentType: "MENTORSHIP",
        planId: PLAN_ID,
        paymentGateway: "RAZORPAY",
        acceptedUnplacedSessions,
      }),
    );
    expect(new Set(keys).size).toBe(3);
  });

  it("asks nothing when every session fits", async () => {
    reads = () => room(4);
    render(<Page />, { wrapper: Wrapper });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
    expect(await press("Pay")).toEqual({ go: true, accepted: undefined });
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("starts the plan in the first free week by itself: the dates, the count and Pay follow it", async () => {
    // Kolkata's 18 January, 2030.
    const nextStartsAt = "2030-01-17T18:30:00.000Z";
    reads = () => ({ ...room(3), nextStartsAt });
    render(<Page />, { wrapper: Wrapper });
    expect(
      await screen.findByText(
        "Your plan starts on 18 January. Your expert is full before that.",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/18 Jan 2030/)[0]).toBeInTheDocument();
    fireEvent.click(await tick());
    expect(await press("Pay")).toEqual({ go: true, accepted: 1 });
    expect(sentStart).toBe(nextStartsAt);
  });

  it.each<[string, string | undefined, boolean]>([
    ["a new plan", undefined, true],
    ["a renewal", "sub-1", true],
    ["a page whose own read fails", undefined, false],
  ])(
    "shows the new date, in the expert's zone, when checkout moves the start of %s",
    async (_what, renews, readsNext) => {
      const nextStartsAt = "2030-01-24T18:30:00.000Z";
      reads = (url) => {
        const asked = new URL(url, "http://x").searchParams.get("startsAt");
        if (asked === nextStartsAt) return readsNext ? room(4) : undefined;
        return { ...room(4), renewalStartsAt: renews ? START : null };
      };
      const answer = {
        error: "Your plan starts on 25 January.",
        body: { code: "PLAN_START_MOVED", nextStartsAt, zone: "Asia/Kolkata" },
      };
      render(<Page renews={renews} answer={answer} />, { wrapper: Wrapper });
      await press("Refuse");
      expect(handled).toBe(true);
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Your plan starts on 25 January. Your expert is full before that.This changed while you were on the page. You have not been charged.",
        ),
      );
      expect(screen.getAllByText(/25 Jan 2030/)[0]).toBeInTheDocument();
      await press("Pay");
      expect(sentStart).toBe(nextStartsAt);
    },
  );

  it("a renewal sends the start it shows, and says so when the plan it renews ends later", async () => {
    const shown = "2030-01-31T18:30:00.000Z";
    const nextStartsAt = "2030-02-07T18:30:00.000Z";
    reads = (url) => {
      const asked = new URL(url, "http://x").searchParams.get("startsAt");
      return {
        ...room(4),
        renewalStartsAt: asked === nextStartsAt ? nextStartsAt : shown,
      };
    };
    const body = {
      code: "PLAN_START_MOVED",
      nextStartsAt,
      zone: "Asia/Kolkata",
      afterRenewedPlan: true,
    };
    render(<Page renews="sub-1" answer={{ error: "moved", body }} />, {
      wrapper: Wrapper,
    });
    expect((await screen.findAllByText(/1 Feb 2030/))[0]).toBeInTheDocument();
    await press("Pay");
    expect(sentStart).toBe(shown);

    await press("Refuse");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your plan starts on 8 February, when the plan you renew ends.This changed while you were on the page. You have not been charged.",
    );
    expect(screen.getAllByText(/8 Feb 2030/)[0]).toBeInTheDocument();
    await press("Pay");
    expect(sentStart).toBe(nextStartsAt);
  });

  it("another start date takes the tick away, even with the same count", async () => {
    const { rerender } = render(<Page />, { wrapper: Wrapper });
    fireEvent.click(await tick());
    rerender(<Page start={LATER} />);
    expect(await tick()).not.toBeChecked();
    expect((await press("Pay"))?.go).toBe(false);
  });

  it("a changed count from checkout clears the tick and shows the new numbers", async () => {
    render(<Page />, { wrapper: Wrapper });
    fireEvent.click(await tick());
    await press("Refuse");
    expect(handled).toBe(true);
    expect(await tick()).not.toBeChecked();
    expect(await tick()).toHaveFocus();
    expect(screen.getByText(/^Only 1 of your 4 sessions/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "You have not been charged.",
    );
    fireEvent.click(await tick());
    expect(await press("Pay")).toEqual({ go: true, accepted: 3 });
  });

  it.each<[string, string | undefined, typeof reads]>([
    ["the page's own read failed", undefined, () => undefined],
    ["a renewal the read could not judge", "sub-1", () => room(1)],
  ])(
    "checkout's answer still ends in a tick when %s",
    async (_what, renews, read) => {
      reads = read;
      render(<Page renews={renews} />, { wrapper: Wrapper });
      expect((await press("Pay"))?.go).toBe(true);
      expect(screen.queryByRole("checkbox")).toBeNull();
      await press("Refuse");
      fireEvent.click(await tick());
      expect(await press("Pay")).toEqual({ go: true, accepted: 3 });
    },
  );

  it("shows the changed plan by itself, keeps the start and takes the tick away", async () => {
    let served: object = plan;
    const byRoom = global.fetch;
    global.fetch = vi.fn(async (...args: Parameters<typeof fetch>) =>
      String(args[0]).includes("/feasibility")
        ? byRoom(...args)
        : ({ ok: true, status: 200, json: async () => served } as Response),
    );
    const answer = {
      error: "The expert changed this plan. Refresh the page.",
      body: { code: "PLAN_TERMS_CHANGED" },
    };
    render(<Page answer={answer} />, { wrapper: Wrapper });
    fireEvent.click(await tick());
    await press("Pay");
    expect(sentTerms).toMatchObject({ sessionsPerWeek: 1 });

    served = { data: { ...plan.data, sessionsPerWeek: 2, totalSessions: 8 } };
    await press("Refuse");
    expect(handled).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The expert changed this plan, so this page now shows what it includes today. You have not been charged.",
    );
    expect(await screen.findByText("8 sessions")).toBeInTheDocument();
    expect(await tick()).not.toBeChecked();
    fireEvent.click(await tick());
    await press("Pay");
    expect(sentTerms).toMatchObject({ sessionsPerWeek: 2 });
    expect(sentStart).toBe(START);
  });

  it("leaves any other refusal to the page", async () => {
    render(<Page answer={{ error: "x", code: "PLAN_CLIENTS_FULL" }} />, {
      wrapper: Wrapper,
    });
    await press("Refuse");
    expect(handled).toBe(false);
  });

  it.each([
    ["an organisation pays", paidBy("organization")],
    ["credits cover it", paidBy("credits", 0)],
    ["the plan is free", paidBy("gateway", 0)],
  ])("says nothing about money when %s", async (_who, payer) => {
    render(<Page payer={payer} />, { wrapper: Wrapper });
    await tick();
    expect(
      screen.getByText(
        "Only 2 of your 4 sessions in the first 4 weeks can get a time right now.",
      ),
    ).toBeInTheDocument();
  });
});
