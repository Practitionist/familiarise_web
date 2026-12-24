/** The webinar page puts its one way to register before the host and the details. */
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const viewer = vi.hoisted(() => ({ id: "u-1" as string | null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/webinars/wp-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: viewer.id ? { user: { id: viewer.id } } : null,
    isPending: false,
  }),
}));
vi.mock("next/image", () => ({ __esModule: true, default: () => null }));
vi.mock("@/app/checkout/plans/components/BuyerBusyHint", () => ({
  BuyerBusyHint: () => null,
}));

import { WebinarDetails } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/WebinarDetails";

const page = () => (
  <WebinarDetails
    plan={
      {
        id: "wp-1",
        title: "Raising a seed round",
        description: "What investors ask.",
        pricePaise: 50_000,
        durationInHours: 1,
        maxParticipants: 10,
        level: "BEGINNER",
        collaborators: [],
        publishedRating: null,
        ratedReviewerCount: 0,
        waitlistEnabled: false,
        expertProfile: { id: "ep-1", user: { name: "Coach", image: null } },
      } as never
    }
    nextSession={new Date(Date.now() + 3 * 86_400_000)}
    webinarId="web-1"
    seatsTaken={0}
    instanceMaxParticipants={null}
    isRegistered={false}
    isWaiting={false}
    viewerUserId={viewer.id}
  />
);

beforeEach(() => {
  viewer.id = "u-1";
});

it("registers before the host card and the details", () => {
  render(page());
  const register = screen.getByRole("link", { name: /Register Now/ });
  for (const later of [
    screen.getByText("Your Host"),
    screen.getByText("About this webinar"),
  ]) {
    expect(
      register.compareDocumentPosition(later) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  }
});

it("names the price to a guest beside the date", () => {
  viewer.id = null;
  render(page());
  const card = screen.getByText("Webinar Registration").closest("div")
    ?.parentElement as HTMLElement;
  expect(card.textContent).toMatch(/₹500/);
  expect(
    screen.getByRole("button", { name: "Sign in to Register" }),
  ).toBeInTheDocument();
});
