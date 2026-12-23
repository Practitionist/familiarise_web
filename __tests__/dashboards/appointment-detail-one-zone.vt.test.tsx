/**
 * A booking page shows one zone. A New York expert on a laptop in India
 * switches the page to the device's zone: the headline, its date, the join
 * hint and every session row move together, and back. The clock and the
 * browser's zone are pinned, so the runner's own zone decides nothing.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../fixtures/detail-page-mocks.vt";
import { detailWorld } from "../fixtures/detail-page-modules.vt";
import { expert, learner, plan, wrapper } from "../fixtures/stored-bookings";

vi.mock("@/lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/detail-page-modules.vt")>(
      "../fixtures/detail-page-modules.vt",
    )
  ).detailPrismaModule(),
);
vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: () => null,
}));
vi.mock("../../components/appointments/detail/SessionAttendance", () => ({
  SessionAttendance: () => null,
}));

import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { SwitchableZoneProvider } from "@/lib/time/zoned-format";

const NOW = new Date("2027-10-30T12:00:00Z");
const HOUR = 3_600_000;

const session = (ordinal: number, startsAt: string) => ({
  id: `occ-${ordinal}`,
  appointmentId: "appt-1",
  ordinal,
  startsAt: new Date(startsAt),
  endsAt: new Date(new Date(startsAt).getTime() + HOUR),
  isTentative: false,
  completionStatus: "SCHEDULED",
  outcome: null,
  outcomeConfirmedAt: null,
  hostCancelledAt: null,
  voidedAt: null,
  seatsSettledAt: null,
  deletedAt: null,
  meeting: null,
});

const row = (startsAt: string[], status = "SCHEDULED") =>
  wrapper({
    appointmentType: "CLASS",
    classId: "cls-1",
    class: {
      id: "cls-1",
      status,
      schedulingTimezone: "America/New_York",
      createdAt: new Date("2027-09-01T00:00:00Z"),
      classPlan: {
        ...plan,
        title: "Design cohort",
        sessionsPerWeek: 1,
        totalSessions: startsAt.length,
        collaborators: [],
      },
    },
    occurrences: startsAt.map((at, i) => session(i + 1, at)),
    participants: [
      {
        id: "seat-1",
        userId: learner.userId,
        role: "LEARNER",
        status: "CONFIRMED",
        updatedAt: new Date("2027-09-02T00:00:00Z"),
        user: learner.user,
      },
    ],
    payments: [],
    organization: null,
    statusHistory: [],
  });

/** What a control on the page that asks for the viewer's zone is given. */
function ControlZone() {
  const { zone, own } = useViewerZone();
  return <p data-testid="control-zone">{`${zone} ${own}`}</p>;
}

async function openPage(
  profileZone: string,
  startsAt: string[],
  status?: string,
) {
  detailWorld.stored = row(startsAt, status);
  detailWorld.detail = await readAppointmentDetail("appt-1");
  detailWorld.viewerId = expert.userId;
  render(
    <SwitchableZoneProvider zone={profileZone}>
      <AppointmentDetailClient
        appointmentId="appt-1"
        role="consultant"
        adapter={{
          role: "consultant",
          detailHref: () => null,
          primaryAction: () => ({ kind: "view", label: "View" }),
          overflowItems: () => [],
          renderDialogs: () => null,
        }}
        backHref="/back"
        resourceHrefs={{ documents: "/d", recordings: "/r" }}
        supportRequestsBase="/support/requests"
        operatorView={false}
        consultantId={expert.id}
        renderNotices={() => <ControlZone />}
      />
    </SwitchableZoneProvider>,
  );
}

const headline = () =>
  screen.getByText("Next session").parentElement?.textContent ?? "";
const rows = () =>
  screen
    .getAllByRole("listitem")
    .map((item) => item.textContent ?? "")
    .filter((text) => text.includes("Session "));

beforeEach(() => {
  // The browser's zone is pinned before the fake timers wrap Intl.
  const real = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(
    function (this: Intl.DateTimeFormat) {
      return { ...real.call(this), timeZone: "Asia/Kolkata" };
    },
  );
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("switching to the device's zone moves the headline, the join hint and the rows together", async () => {
  await openPage("America/New_York", [
    "2027-10-31T05:30:00Z",
    "2027-11-07T05:30:00Z",
  ]);
  expect(headline()).toContain("1:30 AM – 2:30 AM");
  expect(screen.getByText("Opens at 1:15 AM")).toBeTruthy();
  // The night the clocks go back: the second row says which 1:30 is which.
  expect(rows()[0]).toContain("1:30 – 2:30 AM");
  expect(rows()[1]).toContain("1:30 AM EDT – 1:30 AM EST");
  expect(screen.getByTestId("zone-switch").textContent).toContain(
    "Times shown in EDT (UTC-04:00) and EST (UTC-05:00)",
  );

  fireEvent.click(
    screen.getByRole("button", { name: "Use my device's time zone" }),
  );
  expect(headline()).toContain("11:00 AM – 12:00 PM");
  expect(screen.getByText("Opens at 10:45 AM")).toBeTruthy();
  expect(rows().every((text) => text.includes("11:00 AM – 12:00 PM"))).toBe(
    true,
  );
  expect(screen.getByTestId("zone-switch").textContent).toContain(
    "Times shown in IST (UTC+05:30)",
  );
  // A control inside the page reads the same zone, and names it.
  expect(screen.getByTestId("control-zone").textContent).toBe(
    "Asia/Kolkata false",
  );

  fireEvent.click(
    screen.getByRole("button", { name: "Use my profile time zone" }),
  );
  expect(headline()).toContain("1:30 AM – 2:30 AM");
});

it("the headline's date follows the zone, and an end on the next day carries its date", async () => {
  // Monday in India, still Sunday evening in New York.
  await openPage("America/New_York", ["2027-11-15T04:30:00Z"]);
  expect(headline()).toContain("Sunday, 14 November 2027");
  expect(headline()).toContain("11:30 PM – 12:30 AM (Mon 15 Nov)");

  fireEvent.click(
    within(screen.getByTestId("zone-switch")).getByRole("button"),
  );
  expect(headline()).toContain("Monday, 15 November 2027");
  expect(headline()).toContain("10:00 AM – 11:00 AM");
});

it("captions the last session held on a cancelled booking as the last one, never as the next", async () => {
  await openPage(
    "America/New_York",
    ["2027-10-16T14:00:00Z", "2027-10-23T14:00:00Z"],
    "CANCELLED",
  );
  expect(screen.queryByText("Next session")).toBeNull();
  expect(
    screen.getByText("Last session").parentElement?.textContent ?? "",
  ).toContain("Saturday, 23 October 2027");
});
