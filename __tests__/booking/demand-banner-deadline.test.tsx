/**
 * The demand banner's placement line states a deadline only while it is
 * ahead; past it, the line says the first plan is overdue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ExpertDemand } from "@/schemas/expert-demand";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
const demand: { data: ExpertDemand | undefined } = vi.hoisted(() => ({
  data: undefined,
}));
vi.mock(
  "../../app/dashboard/expert/[expertId]/(features)/settings/use-expert-demand",
  () => ({
    expertDemandQueryKey: (id: string) => ["expert-demand", id],
    useExpertDemand: () => ({ data: demand.data }),
  }),
);
vi.mock(
  "../../app/dashboard/expert/[expertId]/(features)/settings/use-save-booking-request-settings",
  () => ({
    useSaveBookingRequestSettings: () => ({
      isPending: false,
      mutate: vi.fn(),
    }),
  }),
);

import { DemandBanner } from "@/app/dashboard/expert/[expertId]/(features)/requests/DemandBanner";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

// Captured 11 Nov 15:17 UTC; the 48-hour deadline is Fri 13 Nov, 8:47 PM IST.
const CAPTURED = "2026-11-11T15:17:00.000Z";
const DEADLINE = "2026-11-13T15:17:00.000Z";

function renderAt(nowIso: string) {
  vi.setSystemTime(new Date(nowIso));
  demand.data = {
    isAcceptingRequests: true,
    bookingMode: "REQUEST",
    openRequests: 0,
    maxOpenRequests: null,
    nearestRequestExpiry: null,
    unplacedPlans: 2,
    oldestUnplacedPaidAt: CAPTURED,
    nearestPlacementDeadline: DEADLINE,
    bookedShare: null,
    learnersWaiting: 0,
    owedSessions: 0,
    owedSessionsThatFit: 0,
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DisplayZoneProvider zone="Asia/Kolkata">
        <DemandBanner expertId="cp-1" />
      </DisplayZoneProvider>
    </QueryClientProvider>,
  );
  return screen.getByRole("region", { name: "You're in demand" }).textContent;
}

describe("the demand banner's placement deadline", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("names the deadline while it is ahead", () => {
    expect(renderAt("2026-11-12T18:00:00.000Z")).toContain(
      "2 paid plans are waiting for times; place the first by Fri 13 Nov, 8:47 PM.",
    );
  });

  it("says the first plan is overdue once the deadline has passed", () => {
    const text = renderAt("2026-11-19T02:00:00.000Z");
    expect(text).toContain(
      "2 paid plans are waiting for times; the first was due by Fri 13 Nov, 8:47 PM. Place it now.",
    );
    expect(text).not.toContain("place the first by");
  });

  it("turns overdue in an open tab when the deadline passes", () => {
    expect(renderAt("2026-11-13T15:16:50.000Z")).toContain(
      "place the first by",
    );
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(
      screen.getByRole("region", { name: "You're in demand" }).textContent,
    ).toContain("the first was due by Fri 13 Nov, 8:47 PM. Place it now.");
  });
});

describe("the demand banner's shortage line", () => {
  const short = {
    isAcceptingRequests: false,
    bookingMode: "INSTANT" as const,
    openRequests: 0,
    maxOpenRequests: null,
    nearestRequestExpiry: null,
    unplacedPlans: 0,
    oldestUnplacedPaidAt: null,
    nearestPlacementDeadline: null,
    bookedShare: 0.8,
    learnersWaiting: 0,
    owedSessions: 6,
    owedSessionsThatFit: 4,
  };

  it("warns a paused expert too, without offering to pause", () => {
    demand.data = short;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DisplayZoneProvider zone="Asia/Kolkata">
          <DemandBanner expertId="cp-short" />
        </DisplayZoneProvider>
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("region", { name: "You need more open hours" })
        .textContent,
    ).toContain(
      "6 paid mentorship sessions need a time in the coming weeks, but only 4 fit in your open hours.",
    );
    expect(screen.getByRole("link", { name: "Add more hours" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Pause/ })).toBeNull();
  });

  it("comes back after a dismissal once more sessions are short, not when fewer are", () => {
    const show = (owedSessions: number, owedSessionsThatFit: number) => {
      demand.data = { ...short, owedSessions, owedSessionsThatFit };
      const view = render(
        <QueryClientProvider client={new QueryClient()}>
          <DisplayZoneProvider zone="Asia/Kolkata">
            <DemandBanner expertId="cp-grows" />
          </DisplayZoneProvider>
        </QueryClientProvider>,
      );
      const shown = screen.queryByRole("region") !== null;
      return { shown, view };
    };
    const first = show(6, 4);
    expect(first.shown).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
    expect(screen.queryByRole("region")).toBeNull();
    first.view.unmount();
    // Two short, then one: still dismissed. Nine short: shown again.
    for (const [owed, fit, shown] of [
      [7, 5, false],
      [7, 6, false],
      [13, 4, true],
    ] as const) {
      const again = show(owed, fit);
      expect(again.shown).toBe(shown);
      again.view.unmount();
    }
  });

  it("uses the singular when one session fits", () => {
    demand.data = { ...short, owedSessions: 2, owedSessionsThatFit: 1 };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DisplayZoneProvider zone="Asia/Kolkata">
          <DemandBanner expertId="cp-short" />
        </DisplayZoneProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("region").textContent).toContain(
      "but only 1 fits in your open hours.",
    );
  });
});
