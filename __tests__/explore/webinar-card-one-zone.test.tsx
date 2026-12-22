/**
 * The webinar card prints the session time and the free-cancellation
 * deadline in one zone, the viewer's profile zone, each with its label.
 */
import { render, screen } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/explore/programs/plans/webinars/plan-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "u-1", timezone: "America/Los_Angeles" } },
    isPending: false,
  }),
}));
jest.mock("@/components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
jest.mock("@/components/booking/NotifyMeButton", () => ({
  NotifyMeButton: () => null,
}));

import { ClientWebinarRegistration } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration";

beforeEach(() => {
  jest.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z") });
});

afterEach(() => {
  jest.useRealTimers();
});

it("prints the session and its free-cancellation deadline in the viewer's profile zone, both labelled", () => {
  render(
    <ClientWebinarRegistration
      webinarPlanId="plan-1"
      webinarId="web-1"
      pricePaise={50_000}
      nextSessionDate={new Date("2026-12-11T10:00:00Z")}
      sessionStatus="Upcoming"
      isRegistered={false}
      isWaiting={false}
      viewerUserId="u-1"
      waitlistEnabled={false}
      seatsTaken={1}
      maxParticipants={10}
      refundWindowHours={24}
    />,
  );
  expect(
    screen.getByText("Next session: December 11, 2026 at 2:00 AM PST"),
  ).toBeTruthy();
  expect(
    screen.getByText("Free cancellation until Thu 10 Dec, 2:00 AM PST."),
  ).toBeTruthy();
});
