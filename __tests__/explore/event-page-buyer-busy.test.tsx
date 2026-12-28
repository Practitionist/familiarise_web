/**
 * The webinar and class pages tell a signed-in viewer they are busy at a time
 * on sale before they go to checkout, and never stop them from going.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const viewer = vi.hoisted(() => ({ id: "u-1" as string | null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: viewer.id ? { user: { id: viewer.id } } : null,
    isPending: false,
  }),
}));
vi.mock("@/components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
vi.mock("@/components/events/FreeCancellationLine", () => ({
  FreeCancellationLine: () => null,
}));

import { BatchSchedule } from "@/app/explore/programs/plans/classes/[classPlanId]/components/BatchSchedule";
import { ClientClassRegistration } from "@/app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration";
import { ClientWebinarRegistration } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration";
import { deriveBatchCards } from "@/lib/booking/batch-cards";

const DAY = 86_400_000;
const fetchMock = vi.fn();
const asked = () =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).includes("/api/checkout/buyer-clashes"))
    .map(([, init]) => JSON.parse(String(init.body)).eventId);

/** Busy over the event named, free over any other. */
function busyAt(eventId: string, startsAt: Date) {
  const range = {
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + 3_600_000).toISOString(),
  };
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => ({
    ok: true,
    json: async () => ({
      clashes:
        JSON.parse(String(init.body)).eventId === eventId
          ? [
              {
                ...range,
                own: { appointmentId: "mine", isSeat: false, ...range },
              },
            ]
          : [],
    }),
  }));
}

const show = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
  );

const START = new Date(Date.now() + 3 * DAY);
const webinar = (over: { full?: boolean; registered?: boolean } = {}) => (
  <ClientWebinarRegistration
    webinarPlanId="wp-1"
    webinarId="web-1"
    pricePaise={0}
    nextSessionDate={START}
    sessionStatus="Upcoming"
    isRegistered={over.registered ?? false}
    isWaiting={false}
    viewerUserId={viewer.id}
    waitlistEnabled={false}
    seatsTaken={over.full ? 10 : 0}
    maxParticipants={10}
  />
);

beforeEach(() => {
  viewer.id = "u-1";
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

it("says the viewer is busy beside the webinar's date and still lets them register", async () => {
  busyAt("web-1", START);
  show(webinar());
  expect(
    await screen.findByText(/You already have a session booked during/),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: "Open that booking" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Register Now" })).toBeVisible();
});

it.each([
  ["a guest", null, {}],
  ["someone registered", "u-1", { registered: true }],
  ["a sold-out webinar", "u-1", { full: true }],
])("asks nothing for %s", async (_who, id, over) => {
  viewer.id = id;
  busyAt("web-1", START);
  show(webinar(over));
  await waitFor(() => expect(screen.getByText(/Next session/)).toBeVisible());
  expect(asked()).toEqual([]);
});

/** A class with two batches, 3 and 10 days ahead. */
const classPlan = () => {
  const batch = (id: string, inDays: number) => ({
    id,
    status: "SCHEDULED",
    maxParticipants: null,
    deletedAt: null,
    schedulingPeriodStartsAt: null,
    appointment: {
      id: `appt-${id}`,
      _count: { participants: 0 },
      occurrences: [
        {
          id: `s-${id}`,
          ordinal: 1,
          startsAt: new Date(Date.now() + inDays * DAY),
          endsAt: new Date(Date.now() + inDays * DAY + 3_600_000),
          completionStatus: "SCHEDULED",
          isTentative: false,
          deletedAt: null,
        },
      ],
    },
  });
  const plan = {
    id: "plan-1",
    pricePaise: 50_000,
    maxParticipants: 10,
    totalSessions: 1,
    sessionsPerWeek: 1,
    lateJoinUntilSession: null,
    waitlistEnabled: true,
    classes: [batch("cls-1", 3), batch("cls-2", 10)],
  } as never as Parameters<typeof BatchSchedule>[0]["plan"] &
    Parameters<typeof ClientClassRegistration>[0]["plan"];
  return { plan, cards: deriveBatchCards(plan, plan.classes, new Date()) };
};

it("marks only the class batch that clashes, and leaves the chosen one to the join panel", async () => {
  const { plan, cards } = classPlan();
  busyAt("cls-2", new Date(Date.now() + 10 * DAY));
  show(
    <BatchSchedule
      plan={plan}
      cards={cards}
      zone="UTC"
      enrolledAppointmentIds={[]}
      waitingAppointmentIds={[]}
      viewerUserId="u-1"
    />,
  );
  expect(
    await screen.findAllByText(/You already have a session booked during/),
  ).toHaveLength(1);
  expect(asked()).toEqual(["cls-2"]);
  expect(
    screen.getAllByRole("link", { name: "Enrol in this batch" }),
  ).toHaveLength(2);
});

it("says in the class join panel that the viewer is busy, and still lets them register", async () => {
  const { plan, cards } = classPlan();
  busyAt("cls-1", new Date(Date.now() + 3 * DAY));
  show(
    <ClientClassRegistration
      plan={plan}
      enrolledAppointmentIds={[]}
      waitingAppointmentIds={[]}
      viewerUserId="u-1"
      waitlistEnabled
      batch={cards[0]}
      zone="UTC"
    />,
  );
  expect(
    await screen.findByText(/You already have a session booked during/),
  ).toBeVisible();
  expect(asked()).toEqual(["cls-1"]);
  expect(screen.getByRole("link", { name: /Register Now/ })).toBeVisible();
});
