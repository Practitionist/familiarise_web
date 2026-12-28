/**
 * A learner who gave a class seat back sees the day it ended, not "Unscheduled",
 * and none of the class's later dates; everyone else's row is unchanged.
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { AppointmentVM } from "@/lib/appointments/view-model";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useParams: () => ({}),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import { AppointmentList } from "@/components/appointments/AppointmentList";
import { AppointmentSheet } from "@/components/appointments/AppointmentSheet";

const session = (id: string, startsAt: string) => ({
  occurrenceId: id,
  appointmentId: "apt-1",
  startsAt: new Date(startsAt),
  endsAt: new Date(new Date(startsAt).getTime() + 3_600_000),
  isTentative: false,
  completionStatus: "SCHEDULED",
  meetingEndedAt: null,
  meetingEndedReason: null,
  parked: false,
});
const row = (over: Partial<AppointmentVM>) =>
  ({
    id: "class-c1",
    appointmentId: null,
    kind: "CLASS",
    title: "Algebra 101",
    counterpart: { name: "Asha", image: null },
    status: "SCHEDULED",
    bucket: "cancelled",
    needsActionReason: null,
    nextAt: null,
    occurrences: [
      session("held", "2025-12-16T05:00:00Z"),
      session("later", "2099-01-06T05:00:00Z"),
    ],
    group: null,
    meta: null,
    organizationId: null,
    collaborators: [],
    collaboratorRole: null,
    raw: {},
    ...over,
  }) as unknown as AppointmentVM;
const left = row({
  seatStatus: "CANCELLED",
  seatReleasedAt: "2025-12-20T05:00:00Z",
} as Partial<AppointmentVM>);
const adapter: AppointmentActionAdapter = {
  role: "learner",
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => [],
  renderDialogs: () => null,
};
/** A live row of the learner's, 4 sessions sold, with these on it. */
const withSessions = (kind: "MENTORSHIP" | "CLASS", statuses: string[]) =>
  row({
    kind,
    bucket: "upcoming",
    group: { total: 4, completed: 0 },
    occurrences: statuses.map((completionStatus, i) => ({
      ...session(`s-${i}`, "2099-01-06T05:00:00Z"),
      completionStatus,
    })),
  } as Partial<AppointmentVM>);
const list = (vm: AppointmentVM) =>
  render(
    <AppointmentList
      vms={[vm]}
      adapter={adapter}
      viewerZone={{ zone: "Asia/Kolkata", own: true }}
    />,
  );

it("files the row under the day the seat ended, with no time", () => {
  list(left);
  expect(screen.getByText("Saturday, 20 Dec 2025")).toBeTruthy();
  expect(screen.queryByText("Unscheduled")).toBeNull();
  expect(screen.queryByText("Not scheduled")).toBeNull();
});

it("still says so for a booking that never had a time", () => {
  list(row({ occurrences: [] }));
  expect(screen.getByText("Unscheduled")).toBeTruthy();
  expect(screen.getByText("Not scheduled")).toBeTruthy();
});

it("lists only the sessions from before the seat ended", () => {
  const { unmount } = render(
    <AppointmentSheet vm={left} onOpenChange={vi.fn()} adapter={adapter} />,
  );
  expect(document.body.textContent).toContain("Dec 16");
  expect(document.body.textContent).not.toContain("Jan 6");
  unmount();
  render(
    <AppointmentSheet
      vm={row({ bucket: "upcoming" })}
      onOpenChange={vi.fn()}
      adapter={adapter}
    />,
  );
  expect(document.body.textContent).toContain("Jan 6");
});

it("says how many sold sessions of a plan have no time, a session with a problem being one", () => {
  render(
    <AppointmentSheet
      vm={withSessions("MENTORSHIP", ["SCHEDULED", "VOIDED"])}
      onOpenChange={vi.fn()}
      adapter={adapter}
    />,
  );
  expect(screen.getByText(/^3 of 4 sessions have no time yet\./)).toBeVisible();
});

it("says nothing of the kind on a class, whose cancelled session is already refunded", () => {
  render(
    <AppointmentSheet
      vm={withSessions("CLASS", ["SCHEDULED", "CANCELLED", "SCHEDULED"])}
      onOpenChange={vi.fn()}
      adapter={adapter}
    />,
  );
  expect(screen.queryByText(/no time yet/)).toBeNull();
});
