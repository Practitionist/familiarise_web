/**
 * A published class whose sessions have no times yet: the public page says so,
 * offers "Notify me" and no way to pay.
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const viewer = vi.hoisted(() => ({ id: "u-1" as string | null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/classes/plan-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: viewer.id ? { user: { id: viewer.id } } : null,
    isPending: false,
  }),
}));
vi.mock("@/app/checkout/plans/components/BuyerBusyHint", () => ({
  BuyerBusyHint: () => null,
}));
vi.mock("../../components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
vi.mock("../../components/booking/NotifyMeButton", () => ({
  NotifyMeButton: (props: { waiting: boolean; until?: string }) => (
    <button>{props.waiting ? "leave-list" : `join-list-${props.until}`}</button>
  ),
}));

import { ClientClassRegistration } from "../../app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration";
import { BatchSchedule } from "../../app/explore/programs/plans/classes/[classPlanId]/components/BatchSchedule";
import { deriveBatchCards } from "../../lib/booking/batch-cards";

const DAY = 86_400_000;

function show(over: {
  status?: string;
  placed?: number;
  waiting?: boolean;
  waitlist?: boolean;
  pricePaise?: number;
}) {
  const plan = {
    id: "plan-1",
    pricePaise: over.pricePaise ?? 50_000,
    maxParticipants: 10,
    totalSessions: 2,
    sessionsPerWeek: 1,
    lateJoinUntilSession: null,
    waitlistEnabled: over.waitlist ?? true,
    classes: [
      {
        id: "cls-1",
        status: over.status ?? "SCHEDULED",
        maxParticipants: null,
        deletedAt: null,
        schedulingPeriodStartsAt: null,
        appointment: {
          id: "appt-1",
          _count: { participants: 0 },
          occurrences: Array.from({ length: over.placed ?? 0 }, (_, i) => ({
            id: `s-${i}`,
            ordinal: i + 1,
            startsAt: new Date(Date.now() + (i + 2) * DAY),
            endsAt: new Date(Date.now() + (i + 2) * DAY + 3_600_000),
            completionStatus: "SCHEDULED",
            isTentative: false,
            deletedAt: null,
          })),
        },
      },
    ],
  } as never as Parameters<typeof BatchSchedule>[0]["plan"];
  const cards = deriveBatchCards(plan, plan.classes, new Date());
  const shared = {
    plan,
    enrolledAppointmentIds: [],
    waitingAppointmentIds: over.waiting ? ["appt-1"] : [],
    viewerUserId: viewer.id,
    zone: "UTC",
  };
  render(
    <>
      <ClientClassRegistration
        {...(shared as never as Parameters<typeof ClientClassRegistration>[0])}
        waitlistEnabled={plan.waitlistEnabled}
        batch={cards[0]}
      />
      <BatchSchedule {...shared} cards={cards} />
    </>,
  );
}

beforeEach(() => {
  viewer.id = "u-1";
});

describe("a class with dates to be announced", () => {
  it.each([
    ["a learner", "u-1"],
    ["a guest", null],
  ])("lets %s ask to be told, never to pay", (_who, id) => {
    viewer.id = id;
    show({});
    expect(screen.getAllByText(/^Dates to be announced/)).not.toHaveLength(0);
    expect(screen.getAllByText("join-list-dates")).toHaveLength(2);
    expect(screen.queryByRole("link", { name: /pay|enrol/i })).toBeNull();
    expect(screen.queryByText(/register/i, { selector: "button" })).toBeNull();
  });

  it("treats a partly scheduled class the same", () => {
    show({ placed: 1 });
    expect(screen.getAllByText("join-list-dates")).toHaveLength(2);
    expect(screen.queryByRole("link", { name: /pay|enrol/i })).toBeNull();
  });

  it("lets someone on the list leave it", () => {
    show({ waiting: true });
    expect(screen.getAllByText("leave-list")).toHaveLength(2);
  });

  it("takes names even when the host takes no waitlist for a sold-out class", () => {
    show({ waitlist: false });
    expect(screen.getAllByText("join-list-dates")).toHaveLength(2);
  });

  it("offers no list on the host's own draft", () => {
    show({ status: "DRAFT" });
    expect(screen.queryByText("join-list-dates")).toBeNull();
  });

  it("sells once every session has a time", () => {
    show({ placed: 2 });
    expect(screen.getByRole("link", { name: /Register Now/ })).toBeTruthy();
    expect(screen.queryByText("join-list-dates")).toBeNull();
  });

  it.each([
    ["names the price of a paid class", 50_000, /^Pay ₹500.* & Register Now$/],
    ["asks for no payment for a free one", 0, /^Register Now$/],
  ])("%s", (_what, pricePaise, name) => {
    show({ placed: 2, pricePaise });
    expect(screen.getByRole("link", { name })).toBeTruthy();
  });
});
