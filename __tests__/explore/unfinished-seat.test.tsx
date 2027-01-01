/**
 * A seat held on an unfinished payment is not a registration: the plan pages
 * say so, and lead to the buyer's own open order. Which seats count as held is
 * covered in `__tests__/db/booking/viewer-seats.db.test.ts`.
 */
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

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

vi.mock("@/app/checkout/plans/components/BuyerBusyHint", () => ({
  BuyerBusyHint: () => null,
}));

import { BatchSchedule } from "@/app/explore/programs/plans/classes/[classPlanId]/components/BatchSchedule";
import { ClientClassRegistration } from "@/app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration";
import { ClientWebinarRegistration } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration";
import { deriveBatchCards } from "@/lib/booking/batch-cards";
import type { UnfinishedSeat } from "@/lib/data/viewer-seats";
import { seatGatewayDeadline } from "@/lib/payments/constants";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

const MIN = 60_000;
const DAY = 1440 * MIN;
const inMinutes = (n: number) => new Date(Date.now() + n * MIN);

const held = (): UnfinishedSeat => ({
  appointmentId: "appt-1",
  paymentId: "pay-1",
  heldUntil: inMinutes(9),
  payable: true,
});

/** A webinar of one seat, as the viewer who holds it, or no one, sees it. */
function showWebinar(viewer: {
  registered?: true;
  unfinished?: UnfinishedSeat;
  refusal?: string;
}) {
  render(
    <ClientWebinarRegistration
      webinarPlanId="wp-1"
      webinarId="web-1"
      pricePaise={50_000}
      nextSessionDate={inMinutes(DAY / MIN)}
      sessionStatus="Upcoming"
      isRegistered={!!viewer.registered}
      unfinishedSeat={viewer.unfinished ?? null}
      seatRefusal={viewer.refusal ?? null}
      isWaiting={false}
      viewerUserId="u-1"
      waitlistEnabled
      seatsTaken={viewer.registered || viewer.unfinished ? 1 : 0}
      maxParticipants={1}
    />,
  );
}

it("tells a buyer with a running hold that the payment is not finished, and leads to it", () => {
  const seat = held();
  showWebinar({ unfinished: seat });

  expect(screen.getByText("Your payment is not finished")).toBeVisible();
  // The same last moment to pay as the pay page: the hold less the time kept for a slow payment.
  const payBy = seatGatewayDeadline(seat.heldUntil!);
  expect(
    screen.getByText(
      `We hold your seat until ${formatInViewerZone(payBy, Intl.DateTimeFormat().resolvedOptions().timeZone, "d MMM, h:mm a zzz")}. Finish paying to keep it.`,
    ),
  ).toBeVisible();
  expect(
    screen.getByRole("link", { name: "Finish your payment" }),
  ).toHaveAttribute("href", "/checkout/pay/pay-1");
  expect(screen.queryByText(/Already registered/)).toBeNull();
  expect(screen.queryByText(/Sold out/)).toBeNull();
});

it("offers nothing to pay in the hold's last minutes, when the pay page takes nothing, and says when to come back", () => {
  const seat = { ...held(), heldUntil: inMinutes(2), payable: false };
  showWebinar({ unfinished: seat });

  expect(
    screen.getByText("The time to pay for this seat has ended"),
  ).toBeVisible();
  const again = formatInViewerZone(
    seat.heldUntil,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    "d MMM, h:mm a zzz",
  );
  expect(
    screen.getByText(
      `If you already paid, don't pay again: we confirm your seat or refund you in full. If you didn't pay, you can take a seat again after ${again}.`,
    ),
  ).toBeVisible();
  expect(screen.queryByRole("link", { name: /payment|Register/ })).toBeNull();
  expect(screen.queryByText(/Sold out/)).toBeNull();
});

it("gives the normal buy button once the hold has ended", () => {
  showWebinar({});

  expect(screen.getByRole("link", { name: /Register Now/ })).toHaveAttribute(
    "href",
    "/checkout/plans/webinar/wp-1?eventId=web-1",
  );
  expect(screen.queryByText(/not finished|Already registered/)).toBeNull();
});

it("a registered viewer reads registered", () => {
  showWebinar({ registered: true });
  expect(screen.getByText(/Already registered/)).toBeVisible();
});

const REMOVED =
  "The organiser removed you from this event. Contact support if you think this was a mistake.";

it("a removed learner reads why before the click, with a way to support and nothing to buy", () => {
  showWebinar({ refusal: REMOVED });

  expect(screen.getByText(REMOVED)).toBeVisible();
  expect(screen.getByRole("link", { name: "Contact support" })).toBeVisible();
  expect(screen.queryByRole("link", { name: /Register/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Notify me" })).toBeNull();
});

/** The class page's panel and its list, for a class of one batch whose one seat is `taken` or free. */
function showClass(viewer: { unfinished?: UnfinishedSeat; refusal?: string }) {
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
          _count: { participants: viewer.unfinished ? 1 : 0 },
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
    enrolledAppointmentIds: [],
    unfinishedSeats: viewer.unfinished ? [viewer.unfinished] : [],
    refusedSeats: viewer.refusal
      ? [{ appointmentId: "appt-1", reason: viewer.refusal }]
      : [],
    waitingAppointmentIds: [],
    viewerUserId: "u-1",
  };
  render(
    <>
      <ClientClassRegistration {...shared} waitlistEnabled batch={cards[0]} />
      <BatchSchedule {...shared} cards={cards} />
    </>,
  );
}

it("the class page shows an unfinished seat in the panel and beside the batch, never a waitlist", () => {
  showClass({ unfinished: held() });

  const links = screen.getAllByRole("link", { name: "Finish your payment" });
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/checkout/pay/pay-1",
    "/checkout/pay/pay-1",
  ]);
  expect(screen.queryByText(/enrolled/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Notify me" })).toBeNull();
});

it("the class page says why in both places, and offers the batch to nobody it would refuse", () => {
  showClass({ refusal: REMOVED });

  expect(screen.getAllByText(REMOVED)).toHaveLength(2);
  expect(screen.queryByRole("link", { name: /Register|Enrol/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Notify me" })).toBeNull();
});
