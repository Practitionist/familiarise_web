/**
 * The expert list row, table row, side sheet and Home never address a host's own
 * webinar or class audience as a person; a 1:1 keeps the learner's name and a
 * co-host still sees the owner's. At phone width the list row's actions wrap
 * under its time instead of running off the card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/dashboard/expert/cp_aarav/home",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../hooks/scheduling/useLazyJoinMeeting", () => ({
  useLazyJoinMeeting: () => vi.fn(),
}));

import { AppointmentRow } from "@/components/appointments/AppointmentRow";
import { AppointmentSheet } from "@/components/appointments/AppointmentSheet";
import { AppointmentTable } from "@/components/appointments/AppointmentTable";
import { HomeTab } from "@/app/dashboard/expert/[expertId]/(features)/home/HomeTab";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import type { TAppointment } from "@/types/appointment";
import type { TExpertClientBooking } from "@/types/expert-events";

const NOW = new Date("2026-10-08T07:00:00Z");
const OWNER = "cp_aarav";
const viewerZone = { zone: "Asia/Kolkata", own: true };

const occurrence = (id: string) => ({
  id,
  startsAt: new Date("2026-10-08T08:00:00Z"),
  endsAt: new Date("2026-10-08T09:00:00Z"),
  isTentative: false,
  completionStatus: "SCHEDULED",
});

const owner = {
  id: OWNER,
  user: { name: "Aarav Anderson", image: null },
};

const webinar = {
  id: "appt_webinar",
  appointmentType: "WEBINAR",
  payments: [],
  participants: [],
  occurrences: [occurrence("occ_w")],
  webinar: {
    status: "SCHEDULED",
    webinarPlan: {
      id: "wp_1",
      title: "Expert Workshop Webinar",
      expertProfileId: OWNER,
      expertProfile: owner,
    },
  },
} as unknown as TAppointment;

const klass = {
  id: "appt_class",
  appointmentType: "CLASS",
  payments: [],
  participants: [],
  classId: "cls_1",
  occurrences: [occurrence("occ_c")],
  class: {
    status: "SCHEDULED",
    classPlan: {
      id: "clp_1",
      title: "System Design Cohort",
      expertProfileId: OWNER,
      expertProfile: owner,
    },
  },
} as unknown as TAppointment;

const consultation = {
  id: "appt_1to1",
  appointmentType: "CONSULTATION",
  payments: [],
  participants: [],
  occurrences: [occurrence("occ_1")],
  consultation: {
    status: "APPROVED",
    consultationPlan: { title: "Career chat" },
    requestedBy: { user: { name: "Priya Nair", image: null } },
  },
} as unknown as TAppointment;

const vmsFor = (expertId: string, appointments: TAppointment[]) =>
  mapExpertAppointments({ appointments, expertId }, NOW);

const byKind = (vms: AppointmentVM[], kind: AppointmentVM["kind"]) => {
  const vm = vms.find((v) => v.kind === kind);
  if (!vm) throw new Error(`${kind} row missing`);
  return vm;
};

const adapter: AppointmentActionAdapter = {
  role: "expert",
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => [],
  renderDialogs: () => null,
};

const surfaces: [string, (vm: AppointmentVM) => React.ReactElement][] = [
  [
    "list row",
    (vm) => (
      <AppointmentRow vm={vm} adapter={adapter} viewerZone={viewerZone} />
    ),
  ],
  [
    "side sheet",
    (vm) => (
      <AppointmentSheet vm={vm} adapter={adapter} onOpenChange={vi.fn()} />
    ),
  ],
  [
    "table row",
    (vm) => (
      <AppointmentTable
        vms={[vm]}
        sort="soonest"
        onSortChange={vi.fn()}
        adapter={adapter}
        viewerZone={viewerZone}
        onOpen={vi.fn()}
      />
    ),
  ],
];

const PLACEHOLDER = /Registered attendees|Enrolled learners/;

describe.each(surfaces)("the expert %s", (_name, renderSurface) => {
  it.each(["WEBINAR", "CLASS"] as const)(
    "names no placeholder audience on the host's own %s",
    (kind) => {
      const vm = byKind(vmsFor(OWNER, [webinar, klass]), kind);
      expect(vm.counterpart.audience).toBe(true);
      render(renderSurface(vm));
      // The sheet renders in a portal, so read the whole document.
      expect(document.body.textContent).not.toMatch(PLACEHOLDER);
      expect(document.body.textContent).not.toMatch(/\bwith\b/);
      expect(screen.queryByText(/^(RA|EL)$/)).toBeNull();
    },
  );

  it("keeps the learner's name on a 1:1", () => {
    const vm = byKind(vmsFor(OWNER, [consultation]), "CONSULTATION");
    render(renderSurface(vm));
    expect(document.body.textContent).toContain("Priya Nair");
  });

  it("shows a co-host the owner's name", () => {
    const vm = byKind(vmsFor("cp_guest", [webinar]), "WEBINAR");
    expect(vm.counterpart.audience).toBeUndefined();
    render(renderSurface(vm));
    expect(document.body.textContent).toContain("Aarav Anderson");
  });
});

describe("the expert list row at phone width", () => {
  it("wraps View and More actions onto their own line below sm, and keeps one line from sm", () => {
    const vm = byKind(vmsFor(OWNER, [consultation]), "CONSULTATION");
    render(
      <AppointmentRow
        vm={vm}
        adapter={{
          ...adapter,
          overflowItems: () => [
            { key: "cancel", label: "Cancel booking", onClick: vi.fn() },
          ],
        }}
        viewerZone={viewerZone}
        onOpen={vi.fn()}
      />,
    );
    const actions = screen.getByRole("button", {
      name: "More actions for Career chat",
    }).parentElement?.parentElement as HTMLElement;
    expect(actions).toContainElement(screen.getByText("View"));
    const classes = (el: HTMLElement | null) =>
      el?.className.split(/\s+/) ?? [];
    expect(classes(actions.parentElement)).toEqual(
      expect.arrayContaining(["flex-wrap", "sm:flex-nowrap"]),
    );
    expect(classes(actions)).toEqual(
      expect.arrayContaining(["ml-auto", "sm:ml-0"]),
    );
  });
});

describe("the expert Home's sessions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  const renderHome = (expertId: string, appointments: TAppointment[]) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <HomeTab
          appointments={appointments}
          expertId={expertId}
          payoutSetup={undefined}
          viewerZone={viewerZone}
        />
      </QueryClientProvider>,
    );

  it("titles the host's own webinar and class by their plan, with no placeholder audience", () => {
    renderHome(OWNER, [webinar, klass]);
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(PLACEHOLDER);
    expect(text).toContain("Expert Workshop Webinar");
    expect(text).toContain("System Design Cohort");
    expect(screen.queryByText(/^(RA|EL|AA)$/)).toBeNull();
  });

  it("keeps the learner's name on a 1:1", () => {
    renderHome(OWNER, [consultation]);
    expect(
      screen.getByRole("region", { name: "Next session" }).textContent,
    ).toContain("Priya Nair");
  });

  it("heads a co-host's session with the offering, and names its owner below", () => {
    renderHome("cp_guest", [webinar]);
    const next = screen.getByRole("region", { name: "Next session" });
    expect(next.textContent).toContain("Expert Workshop Webinar");
    expect(next.textContent).toContain("with Aarav Anderson");
  });
});

describe('the expert Home "Booked as a client" list', () => {
  const booking = (
    id: string,
    expertName: string,
    startsAt: string,
  ): TExpertClientBooking => ({
    occurrenceId: id,
    appointmentId: `appt-${id}`,
    startsAt,
    endsAt: null,
    expertName,
    href: `/dashboard/learner/ce-1/appointments/appt-${id}`,
  });

  it("names each Open button by its expert and date", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <HomeTab
          appointments={[]}
          expertId="cp-1"
          payoutSetup={undefined}
          viewerZone={{ zone: "Asia/Kolkata", own: true }}
          clientBookings={[
            booking("o1", "Meera Iyer", "2026-11-20T10:30:00.000Z"),
            booking("o2", "Rahul Verma", "2026-11-21T04:00:00.000Z"),
          ]}
        />
      </QueryClientProvider>,
    );
    const links = screen.getAllByRole("link", { name: /^Open session with/ });
    expect(links.map((l) => l.getAttribute("aria-label"))).toEqual([
      "Open session with Meera Iyer, Fri 20 Nov, 4:00 pm",
      "Open session with Rahul Verma, Sat 21 Nov, 9:30 am",
    ]);
    expect(links.map((l) => l.textContent)).toEqual(["Open", "Open"]);
    expect(links[0].getAttribute("href")).toBe(
      "/dashboard/learner/ce-1/appointments/appt-o1",
    );
  });
});
