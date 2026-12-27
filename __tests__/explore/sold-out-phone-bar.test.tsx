/**
 * A sold-out class on a phone: the bar offers a waitlist only when there is
 * one, and its button moves focus to the panel's own.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/classes/plan-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-1" } }, isPending: false }),
}));
vi.mock("@/components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
vi.mock("@/components/booking/NotifyMeButton", () => ({
  NotifyMeButton: () => <button type="button">join the list</button>,
}));

import { ClientClassRegistration } from "@/app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration";
import { deriveBatchCards } from "@/lib/booking/batch-cards";

const DAY = 86_400_000;

function show(waitlistEnabled: boolean) {
  const plan = {
    id: "plan-1",
    pricePaise: 50_000,
    maxParticipants: 10,
    totalSessions: 1,
    sessionsPerWeek: 1,
    lateJoinUntilSession: null,
    waitlistEnabled,
    classes: [
      {
        id: "cls-1",
        status: "SCHEDULED",
        maxParticipants: null,
        deletedAt: null,
        schedulingPeriodStartsAt: null,
        appointment: {
          id: "appt-1",
          _count: { participants: 10 },
          occurrences: [
            {
              id: "s-1",
              ordinal: 1,
              startsAt: new Date(Date.now() + 2 * DAY),
              endsAt: new Date(Date.now() + 2 * DAY + 3_600_000),
              completionStatus: "SCHEDULED",
              isTentative: false,
              deletedAt: null,
            },
          ],
        },
      },
    ],
  };
  type Props = Parameters<typeof ClientClassRegistration>[0];
  const typed = plan as never as Parameters<typeof deriveBatchCards>[0] &
    Props["plan"];
  render(
    <ClientClassRegistration
      {...({
        plan: typed,
        enrolledAppointmentIds: [],
        unfinishedSeats: [],
        waitingAppointmentIds: [],
        viewerUserId: "u-1",
        zone: "UTC",
        waitlistEnabled,
        batch: deriveBatchCards(typed, plan.classes as never, new Date())[0],
      } as never as Props)}
    />,
  );
  // The panel has scrolled away above.
  act(() => {
    fireEvent.scroll(window);
  });
  return within(
    screen.getByRole("region", { name: "Price and main action" }),
  ).getByRole("button");
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    bottom: -1,
  } as DOMRect);
});

it("offers the waitlist and moves focus to it", () => {
  const bar = show(true);
  expect(bar).toHaveTextContent("Notify me");
  fireEvent.click(bar);
  expect(screen.getByRole("button", { name: "join the list" })).toHaveFocus();
});

it("says sold out, and offers nothing, when there is no waitlist", () => {
  const bar = show(false);
  expect(bar).toHaveTextContent("Sold out");
  expect(bar).toBeDisabled();
});
