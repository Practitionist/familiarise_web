/**
 * A waiter keeps a way to leave the notify-me list after a seat opens and the
 * registration card stops reading sold out; a non-waiter sees only the buy button.
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/webinars/plan-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-1" } }, isPending: false }),
}));
vi.mock("@/components/events/FreeCancellationLine", () => ({
  FreeCancellationLine: () => null,
}));
vi.mock("@/app/checkout/plans/components/BuyerBusyHint", () => ({
  BuyerBusyHint: () => null,
}));
vi.mock("@/components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
vi.mock("@/components/booking/NotifyMeButton", () => ({
  NotifyMeButton: ({ waiting }: { waiting: boolean }) => (
    <button>{waiting ? "leave-list" : "join-list"}</button>
  ),
}));

import { ClientWebinarRegistration } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration";
import { ClientClassRegistration } from "@/app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration";
import type { BatchCard } from "@/lib/booking/batch-cards";

const startsAt = new Date(Date.now() + 48 * 3_600_000);

function webinar(
  isWaiting: boolean,
  { pricePaise = 50_000, seatsTaken = 1 } = {},
) {
  return (
    <ClientWebinarRegistration
      webinarPlanId="plan-1"
      webinarId="web-1"
      pricePaise={pricePaise}
      nextSessionDate={startsAt}
      sessionStatus="Upcoming"
      isRegistered={false}
      isWaiting={isWaiting}
      viewerUserId="u-1"
      waitlistEnabled
      seatsTaken={seatsTaken}
      maxParticipants={2}
    />
  );
}

it.each([
  [true, 1],
  [false, 0],
])(
  "an open webinar seat, waiting=%s, shows %i leave control",
  (isWaiting, count) => {
    render(webinar(isWaiting));
    expect(screen.getByText(/Register Now/)).toBeTruthy();
    expect(screen.queryAllByText("leave-list")).toHaveLength(count);
    expect(screen.queryAllByText("join-list")).toHaveLength(0);
  },
);

/** A class batch of two places with `taken` of them sold. */
function classBatch(taken: number, pricePaise = 50_000) {
  const batch = {
    classId: "cls-1",
    phase: "upcoming",
    startsAt,
    endsAt: null,
    label: "Starts soon",
    seatsLeft: 2 - taken,
    isFull: taken === 2,
    enrolment: { state: "open", basePaise: pricePaise },
    freeCancellationUntil: null,
    canEnrol: taken < 2,
    nextBatchStartsAt: null,
  } as unknown as BatchCard;
  return (
    <ClientClassRegistration
      plan={
        {
          id: "plan-1",
          pricePaise,
          maxParticipants: 2,
          classes: [
            {
              id: "cls-1",
              maxParticipants: null,
              appointment: { id: "appt-1", _count: { participants: taken } },
            },
          ],
        } as never
      }
      enrolledAppointmentIds={[]}
      waitingAppointmentIds={["appt-1"]}
      viewerUserId="u-1"
      waitlistEnabled
      batch={batch}
      zone="UTC"
    />
  );
}

it("keeps the leave control on a class batch that has a seat again", () => {
  render(classBatch(1));
  expect(screen.getByText(/Register Now/)).toBeTruthy();
  expect(screen.getByText("leave-list")).toBeTruthy();
});

it.each([
  [0, "the first to register gets it."],
  [50_000, "the first to pay gets it."],
])("sold out at %i paise, a freed seat goes to: %s", (pricePaise, words) => {
  const full = render(webinar(false, { pricePaise, seatsTaken: 2 }));
  expect(screen.getByText(/Ask to be notified/)).toHaveTextContent(words);
  full.unmount();
  render(classBatch(2, pricePaise));
  expect(screen.getByText(/Ask to be notified/)).toHaveTextContent(words);
});
