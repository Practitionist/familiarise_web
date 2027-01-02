/**
 * "Move" on the organisation's booking page: the organisation that owns the
 * plan moves a sold webinar, a class's upcoming sessions, or chosen sessions.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/identity-header", () => ({ fetchWithIdentity: send }));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh }),
  useParams: () => ({}),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const picker = vi.hoisted(() => ({ ownHoursOnly: undefined as unknown }));
vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: (props: {
    ownHoursOnly?: boolean;
    onChange: (v: { startsAt: string; endsAt: string }) => void;
  }) => {
    picker.ownHoursOnly = props.ownHoursOnly;
    return (
      <button
        type="button"
        onClick={() =>
          props.onChange({
            startsAt: "2099-03-20T06:00:00.000Z",
            endsAt: "2099-03-20T07:00:00.000Z",
          })
        }
      >
        pick
      </button>
    );
  },
}));

import { orgEventMove } from "../../lib/appointments/org-event-move";
import { OrgEventMoveSection } from "../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/OrgEventMoveSection";

const NOW = new Date("2099-03-01T06:00:00.000Z");
const session = (n: number, startsAt: string) => ({
  id: `s${n}`,
  ordinal: n,
  startsAt,
  endsAt: new Date(Date.parse(startsAt) + 5_400_000).toISOString(),
  isTentative: false,
  completionStatus: "SCHEDULED",
});
const webinar = (
  startsAt: string,
  { status = "SCHEDULED", role = "LEARNER" } = {},
) => ({
  webinar: { id: "w-1", status },
  class: null,
  participants: [{ role, status: "CONFIRMED", sessionsSold: [] }],
  occurrences: [session(1, startsAt)],
});
const LATER = "2099-03-10T06:00:00.000Z";
const SOON = "2099-03-01T16:00:00.000Z";
const cls = {
  webinar: null,
  class: {
    id: "c-1",
    status: "SCHEDULED",
    schedulingTimezone: "Asia/Kolkata",
    classPlan: { sessionsPerWeek: 2, totalSessions: 2 },
  },
  participants: [
    { role: "LEARNER", status: "CONFIRMED", sessionsSold: [1, 2] },
  ],
  occurrences: [session(1, LATER), session(2, "2099-03-12T06:00:00.000Z")],
};

describe("orgEventMove", () => {
  it("moves a sold webinar, keeping its length", () => {
    expect(orgEventMove(webinar(LATER), NOW)).toEqual({
      kind: "WEBINAR",
      webinarId: "w-1",
      sessionMinutes: 90,
      blockedBecause: null,
    });
  });
  it("says why inside 24 hours, instead of hiding", () => {
    expect(orgEventMove(webinar(SOON), NOW)?.blockedBecause).toBe(
      "Starts in less than 24 hours. Cancel it instead.",
    );
  });
  it.each([
    ["nobody has booked", webinar(LATER, { role: "HOST" })],
    ["a draft", webinar(LATER, { status: "DRAFT" })],
    ["an ended one", webinar("2099-02-01T06:00:00.000Z")],
    ["a one-to-one", { ...webinar(LATER), webinar: null }],
  ])("offers nothing for %s", (_label, booking) => {
    expect(orgEventMove(booking, NOW)).toBeNull();
  });
});

describe("a webinar its expert missed", () => {
  const missed = (confirmedAt: string, edit = {}) => ({
    ...webinar("2099-02-28T06:00:00.000Z"),
    occurrences: [
      {
        ...session(1, "2099-02-28T06:00:00.000Z"),
        completionStatus: "VOIDED",
        outcome: "HOST_ABSENT",
        outcomeConfirmedAt: confirmedAt,
        ...edit,
      },
    ],
  });

  it("can get one new date for 3 days after the absence is confirmed, keeping its length", () => {
    expect(orgEventMove(missed("2099-02-28T12:00:00.000Z"), NOW)).toEqual({
      kind: "WEBINAR",
      webinarId: "w-1",
      sessionMinutes: 90,
      blockedBecause: null,
      newDate: {
        offerBy: new Date("2099-03-03T12:00:00.000Z"),
        latestStart: new Date("2099-03-14T12:00:00.000Z"),
      },
    });
  });
  it.each([
    ["the 3 days have passed", missed("2099-02-26T05:00:00.000Z")],
    [
      "the buyers were refunded",
      missed("2099-02-28T12:00:00.000Z", {
        seatsSettledAt: "2099-03-01T00:00:00.000Z",
      }),
    ],
  ])("gets none once %s", (_label, booking) => {
    expect(orgEventMove(booking, NOW)).toBeNull();
  });
});

describe("the organisation's Move", () => {
  const show = (move: ReturnType<typeof orgEventMove>) =>
    move &&
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OrgEventMoveSection
          move={move}
          appointmentId="apt-1"
          expertProfileId="ep-1"
          title="System design"
        />
      </QueryClientProvider>,
    );
  const posted = () =>
    send.mock.calls.filter(([, init]) => init?.method === "POST");
  beforeEach(() => {
    picker.ownHoursOnly = undefined;
    refresh.mockClear();
    send
      .mockReset()
      .mockImplementation(async (_url: string, init?: RequestInit) =>
        Response.json(
          init?.method === "POST"
            ? {
                attendeesWithClash: 0,
                retimeDeadlineAt: LATER,
                startsAt: LATER,
              }
            : { sessions: [], added: [], movesLeft: 2 },
        ),
      );
  });

  it("moves a webinar and reads the page again", async () => {
    show(orgEventMove(webinar(LATER), NOW));
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    fireEvent.click(await screen.findByText("pick"));
    // Only the expert may go outside their own hours.
    expect(picker.ownHoursOnly).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Move webinar" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(posted()[0][0]).toBe("/api/appointments/apt-1/retime");
    expect(JSON.parse(posted()[0][1].body)).toEqual({
      startsAt: "2099-03-20T06:00:00.000Z",
    });
  });

  it("sets a new date after a missed webinar, inside the expert's hours", async () => {
    show({
      kind: "WEBINAR",
      webinarId: "w-1",
      sessionMinutes: 60,
      blockedBecause: null,
      newDate: { offerBy: new Date(LATER), latestStart: new Date(LATER) },
    });
    expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set a new date" }));
    fireEvent.click(await screen.findByText("pick"));
    expect(picker.ownHoursOnly).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Set the new date" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(posted()[0][0]).toBe("/api/appointments/apt-1/retime");
  });

  it("greys Move with the reason when it is too late", () => {
    show(orgEventMove(webinar(SOON), NOW));
    expect(screen.getByRole("button", { name: "Move" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByText(/Cancel it instead/)).toBeTruthy();
  });

  it("moves one session of a class, beside its time", async () => {
    show(orgEventMove(cls, NOW));
    expect(screen.getByRole("button", { name: "Move" })).toBeTruthy();
    const rows = screen.getAllByRole("button", { name: "Move this session" });
    expect(rows).toHaveLength(2);
    await waitFor(() => expect(rows[1]).toHaveProperty("disabled", false));
    fireEvent.click(rows[1]);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(screen.getByText("pick"));
    expect(picker.ownHoursOnly).toBe(true);
    const save = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent === "Move this session",
    );
    fireEvent.click(save as HTMLElement);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(posted()[0][1].body)).toEqual({
      moves: [{ occurrenceId: "s2", startsAt: "2099-03-20T06:00:00.000Z" }],
    });
  });

  it("offers new dates for a class that still owes some, even with no session ahead to move", () => {
    const owing = {
      ...cls,
      // The learners bought four; the plan has since been cut to two.
      participants: [
        { role: "LEARNER", status: "CONFIRMED", sessionsSold: [1, 2, 3, 4] },
      ],
      occurrences: [
        {
          ...session(1, "2099-02-10T06:00:00.000Z"),
          completionStatus: "COMPLETED",
        },
        {
          ...session(2, "2099-02-12T06:00:00.000Z"),
          completionStatus: "COMPLETED",
        },
      ],
    };
    show(orgEventMove(owing, NOW));
    expect(screen.getByRole("button", { name: "Add dates" })).toBeEnabled();
    expect(screen.getByText(/Add dates instead/)).toBeVisible();
    expect(
      orgEventMove({ ...owing, participants: cls.participants }, NOW),
    ).toBeNull();
    // A seat still at checkout has bought nothing yet.
    const [seat] = owing.participants;
    const held = { ...seat, status: "HELD" };
    expect(orgEventMove({ ...owing, participants: [held] }, NOW)).toBeNull();
  });
});
