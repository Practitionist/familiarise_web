/**
 * @vitest-environment jsdom
 */

// Home's side column: the demand notice keeps its actions behind one button,
// and the share panel states the fee rule only for a page that is live.

import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const session = vi.hoisted(() => ({
  user: { id: "u_me", expertProfileId: "cp_me" },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: session, isPending: false }),
}));

import { DemandPanel } from "@/app/dashboard/expert/[expertId]/(features)/home/DemandPanel";
import { ShareProfilePrompt } from "@/app/dashboard/expert/[expertId]/(features)/home/ThisMonthCard";

const renderWith = (ui: React.ReactElement, seed: [unknown[], unknown][]) => {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  for (const [key, data] of seed) client.setQueryData(key, data);
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
};

const demand = {
  isAcceptingRequests: true,
  bookingMode: "INSTANT",
  openRequests: 6,
  maxOpenRequests: 6,
  nearestRequestExpiry: null,
  unplacedPlans: 0,
  oldestUnplacedPaidAt: null,
  nearestPlacementDeadline: null,
  bookedShare: 0.9,
  learnersWaiting: 2,
};

beforeEach(() => window.localStorage.clear());

describe("the demand notice on Home", () => {
  it("unfolds its actions from one button, and dismisses", () => {
    renderWith(<DemandPanel expertId="cp_me" />, [
      [["expert-demand", "cp_me"], demand],
    ]);
    const toggle = screen.getByRole("button", { name: "See your options" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByRole("link")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    for (const name of [
      "Pause new bookings",
      "Review requests first",
      "Dismiss for 7 days",
    ]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    for (const name of ["Limit plan clients", "Add more hours"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }

    fireEvent.click(screen.getByRole("button", { name: "Dismiss for 7 days" }));
    expect(screen.queryByText("You're in demand")).toBeNull();
  });
});

describe("Share your page", () => {
  const standing = (verificationStatus: string) =>
    renderWith(<ShareProfilePrompt expertId="cp_me" />, [
      [["verification-status", "u_me"], { verificationStatus }],
    ]);

  it("says which fee rate the expert pays once the page is live", () => {
    standing("VERIFIED");
    expect(
      screen.getByText(/you pay your personal-link fee rate/),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("?via=");
  });

  it("says only when the page goes live before that", () => {
    standing("UNDER_REVIEW");
    expect(screen.getByText(/once you are verified/)).toBeTruthy();
    expect(screen.queryByText(/fee rate/)).toBeNull();
  });
});
