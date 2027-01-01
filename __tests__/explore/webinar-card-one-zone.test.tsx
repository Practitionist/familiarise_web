/**
 * The webinar card prints the session time and the free-cancellation
 * deadline in one zone, the viewer's profile zone, each with its label.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/webinars/plan-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "u-1", timezone: "America/Los_Angeles" } },
    isPending: false,
  }),
}));
vi.mock("@/app/checkout/plans/components/BuyerBusyHint", () => ({
  BuyerBusyHint: () => null,
}));
vi.mock("@/components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
vi.mock("@/components/booking/NotifyMeButton", () => ({
  NotifyMeButton: () => null,
}));

import { ClientWebinarRegistration } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

const card = (
  pricePaise: number,
  over: Partial<Parameters<typeof ClientWebinarRegistration>[0]> = {},
) => (
  <ClientWebinarRegistration
    webinarPlanId="plan-1"
    webinarId="web-1"
    pricePaise={pricePaise}
    nextSessionDate={new Date("2026-12-11T10:00:00Z")}
    sessionStatus="Upcoming"
    isRegistered={false}
    isWaiting={false}
    viewerUserId="u-1"
    waitlistEnabled={false}
    seatsTaken={1}
    maxParticipants={10}
    refundWindowHours={24}
    {...over}
  />
);

it("prints the session and its free-cancellation deadline in the viewer's profile zone, both labelled", () => {
  render(card(50_000));
  expect(
    screen.getByText("Next session: December 11, 2026 at 2:00 AM PST"),
  ).toBeTruthy();
  expect(
    screen.getByText("Free cancellation until Thu 10 Dec, 2:00 AM PST."),
  ).toBeTruthy();
});

it("asks for no payment on a free webinar", () => {
  render(card(0));
  expect(screen.getByRole("link", { name: "Register Now" })).toBeTruthy();
});

it("says nothing of the plan's refund window to someone who holds a seat", () => {
  // Their seat keeps the window it was sold with, which this card does not know.
  render(card(50_000, { isRegistered: true, refundWindowHours: 720 }));
  expect(screen.getByText(/Already registered/)).toBeTruthy();
  expect(screen.queryByText(/Free cancellation/)).toBeNull();
});
