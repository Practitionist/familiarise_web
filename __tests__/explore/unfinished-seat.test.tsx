/**
 * A seat held on an unfinished payment is not a registration: the plan pages
 * and the explore cards say so, and lead to the buyer's own open order.
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { matchesWhere, type Row } from "../fixtures/mem-db";
import { projectRow } from "../fixtures/prisma-projection";

const db = vi.hoisted(() => ({ seats: [] as Record<string, unknown>[] }));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentParticipant: {
      findMany: async (args: Row) =>
        db.seats
          .filter((row) => matchesWhere(row, args.where as Row))
          .map((row) => projectRow(row, args)),
    },
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: "u-1" } } }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-1" } }, isPending: false }),
}));
vi.mock("@/components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
vi.mock("@/components/booking/NotifyMeButton", () => ({
  NotifyMeButton: () => <button type="button">Notify me</button>,
}));

import { GET as eventSeats } from "@/app/api/participants/event-seats/route";
import { BatchSchedule } from "@/app/explore/programs/plans/classes/[classPlanId]/components/BatchSchedule";
import { ClientClassRegistration } from "@/app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration";
import { ClientWebinarRegistration } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration";
import { deriveBatchCards } from "@/lib/booking/batch-cards";
import { viewerSeats } from "@/lib/data/viewer-seats";

const MIN = 60_000;
const DAY = 1440 * MIN;
const inMinutes = (n: number) => new Date(Date.now() + n * MIN);

/** The viewer's seat on appt-1 as the database holds it. */
function seat(status: string, payment: Record<string, unknown> | null) {
  db.seats = [
    {
      userId: "u-1",
      role: "LEARNER",
      appointmentId: "appt-1",
      status,
      paymentId: payment ? "pay-1" : null,
      payment: payment && {
        id: "pay-1",
        userId: "u-1",
        deletedAt: null,
        paymentIntent: "order_1",
        expiresAt: null,
        refundOwedKey: null,
        refunds: [],
        ...payment,
      },
      appointment: {
        webinarId: "web-1",
        classId: null,
        webinar: { webinarPlanId: "wp-1" },
        class: null,
      },
    },
  ];
}
const running = () => ({
  paymentStatus: "PENDING",
  expiresAt: inMinutes(9),
});

/** A last seat, taken by whoever holds appt-1. */
async function showWebinar() {
  const seats = await viewerSeats("u-1", ["appt-1"]);
  render(
    <ClientWebinarRegistration
      webinarPlanId="wp-1"
      webinarId="web-1"
      pricePaise={50_000}
      nextSessionDate={inMinutes(DAY / MIN)}
      sessionStatus="Upcoming"
      isRegistered={seats.registered.length > 0}
      unfinishedSeat={seats.unfinished[0] ?? null}
      isWaiting={false}
      viewerUserId="u-1"
      waitlistEnabled
      seatsTaken={seats.registered.length + seats.unfinished.length}
      maxParticipants={1}
    />,
  );
}

beforeEach(() => {
  db.seats = [];
});

it("tells a buyer with a running hold that the payment is not finished, and leads to it", async () => {
  seat("HELD", running());
  await showWebinar();

  expect(screen.getByText("Your payment is not finished")).toBeVisible();
  expect(screen.getByText(/^We hold your seat until .+/)).toBeVisible();
  expect(
    screen.getByRole("link", { name: "Finish your payment" }),
  ).toHaveAttribute("href", "/checkout/pay/pay-1");
  expect(screen.queryByText(/Already registered/)).toBeNull();
  expect(screen.queryByText(/Sold out/)).toBeNull();
});

it("gives the normal buy button once the hold has ended", async () => {
  seat("HELD", { paymentStatus: "PENDING", expiresAt: inMinutes(-1) });
  await showWebinar();

  expect(screen.getByRole("link", { name: /Register Now/ })).toHaveAttribute(
    "href",
    "/checkout/plans/webinar/wp-1?eventId=web-1",
  );
  expect(screen.queryByText(/not finished|Already registered/)).toBeNull();
});

it.each([
  ["paid", { paymentStatus: "SUCCEEDED" }],
  ["free", null],
])("a %s confirmed seat reads registered", async (_name, payment) => {
  seat("CONFIRMED", payment);
  await showWebinar();
  expect(screen.getByText(/Already registered/)).toBeVisible();
});

it("the explore cards count only registered seats", async () => {
  const mine = async () => (await (await eventSeats()).json()).data;
  seat("HELD", running());
  expect(await mine()).toEqual({ webinarPlanIds: [], classPlanIds: [] });
  seat("CONFIRMED", { paymentStatus: "SUCCEEDED" });
  expect(await mine()).toEqual({ webinarPlanIds: ["wp-1"], classPlanIds: [] });
});

it("the class page shows the same in the panel and beside the batch, never a waitlist", async () => {
  seat("HELD", running());
  const seats = await viewerSeats("u-1", ["appt-1"]);
  const plan = {
    id: "cp-1",
    pricePaise: 50_000,
    maxParticipants: 1,
    totalSessions: 1,
    sessionsPerWeek: 1,
    lateJoinUntilSession: null,
    waitlistEnabled: true,
    classes: [
      {
        id: "cls-1",
        status: "SCHEDULED",
        maxParticipants: null,
        deletedAt: null,
        schedulingPeriodStartsAt: null,
        appointment: {
          id: "appt-1",
          _count: { participants: 1 },
          occurrences: [
            {
              id: "s-1",
              ordinal: 1,
              startsAt: new Date(Date.now() + 2 * DAY),
              endsAt: new Date(Date.now() + 2 * DAY + 60 * MIN),
              completionStatus: "SCHEDULED",
              isTentative: false,
              deletedAt: null,
            },
          ],
        },
      },
    ],
  };
  const cards = deriveBatchCards(
    plan as never,
    plan.classes as never,
    new Date(),
  );
  const shared = {
    plan: plan as never,
    zone: "UTC",
    enrolledAppointmentIds: seats.registered,
    unfinishedSeats: seats.unfinished,
    waitingAppointmentIds: [],
    viewerUserId: "u-1",
  };
  render(
    <>
      <ClientClassRegistration {...shared} waitlistEnabled batch={cards[0]} />
      <BatchSchedule {...shared} cards={cards} />
    </>,
  );

  const links = screen.getAllByRole("link", { name: "Finish your payment" });
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/checkout/pay/pay-1",
    "/checkout/pay/pay-1",
  ]);
  expect(screen.queryByText(/enrolled/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Notify me" })).toBeNull();
});
