/**
 * Two sold-out batches of one class: a learner back from signing in to one
 * batch's waitlist lands on that batch, and reads the enrol action instead when
 * a seat has opened there.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const state = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/classes/plan-1",
  useSearchParams: () => new URLSearchParams(state.query),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-1" } }, isPending: false }),
}));

import { BatchSchedule } from "@/app/explore/programs/plans/classes/[classPlanId]/components/BatchSchedule";
import type { BatchCard } from "@/lib/booking/batch-cards";

const card = (classId: string, isFull: boolean) =>
  ({
    classId,
    phase: "upcoming",
    startsAt: null,
    endsAt: null,
    label: `Batch ${classId}`,
    seatsLeft: isFull ? 0 : 1,
    isFull,
    enrolment: {
      state: "open",
      basePaise: 50_000,
      remaining: 4,
      N: 4,
      isLateJoin: false,
    },
    canEnrol: !isFull,
    nextBatchStartsAt: null,
  }) as unknown as BatchCard;

const scrolled: Element[] = [];
beforeEach(() => {
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
    scrolled.push(this);
  };
  state.query = "waitlist=cls-2";
});

function show(second: BatchCard) {
  const classes = ["cls-1", "cls-2"].map((id) => ({
    id,
    appointment: { id: `appt-${id}`, occurrences: [] },
  }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BatchSchedule
        plan={
          {
            id: "plan-1",
            sessionsPerWeek: 1,
            waitlistEnabled: true,
            classes,
          } as never
        }
        cards={[card("cls-1", true), second]}
        zone="UTC"
        enrolledAppointmentIds={[]}
        unfinishedSeats={[]}
        waitingAppointmentIds={[]}
        viewerUserId="u-1"
      />
    </QueryClientProvider>,
  );
}

it("scrolls to the batch the learner signed in for and asks for the one press left", () => {
  show(card("cls-2", true));
  expect(scrolled).toHaveLength(1);
  const panel = within(scrolled[0] as HTMLElement);
  expect(panel.getByText("Batch cls-2")).toBeInTheDocument();
  expect(panel.getByRole("status")).toHaveTextContent(/Press the button/);
  expect(screen.getAllByRole("status")).toHaveLength(1);
});

it("shows enrolment, not the waitlist, when a seat opened during sign-in", () => {
  show(card("cls-2", false));
  const panel = within(scrolled[0] as HTMLElement);
  expect(panel.getByRole("status")).toHaveTextContent(/A seat is open/);
  expect(
    panel.getByRole("link", { name: "Enrol in this batch" }),
  ).toBeVisible();
  expect(panel.queryByRole("button")).toBeNull();
});
