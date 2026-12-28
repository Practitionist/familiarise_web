/**
 * The allocate page's way on: a "Next request" link in its header and on the
 * saved page when another booking awaits the expert, the list otherwise.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

const push = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const invalidateQueries = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));
vi.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => {},
}));
vi.mock("@/components/scheduling/TimePicker", () => ({
  TimePicker: (props: { policy: { onSubmit: (s: object) => void } }) => (
    <button type="button" onClick={() => props.policy.onSubmit({})}>
      Grid saved
    </button>
  ),
}));

import type { PlanWeek } from "@/lib/booking/plan-weeks";
import { AllocateClient } from "@/app/dashboard/expert/[expertId]/(features)/requests/[requestId]/allocate/AllocateClient";

const BACK = "/dashboard/expert/c1/requests";
const NEXT = "/dashboard/expert/c1/requests/r2/allocate?type=subscription";

const weeks: PlanWeek[] = [1, 2].map((number) => ({
  number,
  startsAt: new Date("2026-12-28T00:00:00Z"),
  lastInstant: new Date("2027-01-03T23:59:59Z"),
  state: number === 1 ? "open" : "later",
  note: number === 1 ? "0 of 5 placed" : "Opens later",
}));

function page(
  nextRequestHref: string | null,
  over: { planWeeks?: PlanWeek[]; eventType?: "mentorship" | "consultation" },
) {
  return (
    <AllocateClient
      subject={{
        expertProfileId: "c1",
        eventType: over.eventType ?? "mentorship",
        eventId: "r1",
      }}
      planWeeks={over.planWeeks}
      settled
      backHref={BACK}
      title="Spanish B1"
      viewerZone="Asia/Kolkata"
      nextRequestHref={nextRequestHref}
    />
  );
}
const renderPage = (
  nextRequestHref: string | null,
  over: Parameters<typeof page>[1] = {},
) => render(page(nextRequestHref, over));

beforeEach(() => {
  push.mockClear();
  refresh.mockClear();
});

describe("AllocateClient next request", () => {
  it("links to the next request from the header", () => {
    renderPage(NEXT);
    expect(screen.getByRole("link", { name: "Next request" })).toHaveAttribute(
      "href",
      NEXT,
    );
  });

  it("offers the next request once the times are saved, and still leads back to the list", () => {
    renderPage(NEXT);
    fireEvent.click(screen.getByRole("button", { name: "Grid saved" }));

    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain(
      "The times for Spanish B1 are saved.",
    );
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["requests-inbox", "c1"],
    });
    expect(screen.getByRole("link", { name: "Next request" })).toHaveAttribute(
      "href",
      NEXT,
    );
    // The grid is gone: the picks are saved.
    expect(screen.queryByRole("button", { name: "Grid saved" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back to requests" }));
    expect(push).toHaveBeenCalledWith(BACK);
    expect(refresh).toHaveBeenCalled();
  });

  it("reads a mentorship's weeks again after a save, and keeps the way on whatever that read finds", () => {
    const shown = renderPage(NEXT, { planWeeks: weeks });
    fireEvent.click(screen.getByRole("button", { name: "Grid saved" }));
    expect(refresh).toHaveBeenCalledTimes(1);

    shown.rerender(page(null, { planWeeks: [...weeks] }));
    expect(screen.getByRole("link", { name: "Next request" })).toHaveAttribute(
      "href",
      NEXT,
    );
  });

  it("does not read a consultation's page again: once placed it has no grid, and the way on would go with it", () => {
    renderPage(NEXT, { eventType: "consultation" });
    fireEvent.click(screen.getByRole("button", { name: "Grid saved" }));
    expect(refresh).not.toHaveBeenCalled();
  });

  it("takes the week cards from before the save off the page while it leaves", () => {
    renderPage(null, { planWeeks: weeks });
    expect(screen.getByText("Open now: 0 of 5 placed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Grid saved" }));
    expect(screen.queryByText("Open now: 0 of 5 placed")).toBeNull();
  });

  it("shows no link and goes back to the list when nothing else awaits the expert", () => {
    renderPage(null);
    expect(screen.queryByRole("link", { name: "Next request" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Grid saved" }));
    expect(push).toHaveBeenCalledWith(BACK);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
