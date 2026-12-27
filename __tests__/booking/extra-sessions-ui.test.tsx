/**
 * "Extra sessions" on a sold class or mentorship: the host sees what is used, adds one after reading what it means, and cancels one
 * still ahead; a learner sees when it is and joins it from the same page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const HOUR = 3_600_000;
const mock = vi.hoisted(() => ({
  readFails: false,
  answer: {} as Record<string, unknown>,
  fetch: vi.fn(),
  join: vi.fn(async (_appointment: unknown, _session: unknown) => true),
  toast: vi.fn(),
  picker: null as Record<string, unknown> | null,
}));
vi.mock("../../lib/auth/identity-header", () => ({
  fetchWithIdentity: async (url: string, init?: RequestInit) => {
    mock.fetch(url, init);
    return {
      ok: init?.method === "POST" || !mock.readFails,
      json: async () =>
        init?.method === "POST"
          ? { attendeesWithClash: 2, allowed: 4, used: 2 }
          : mock.answer,
    };
  },
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mock.toast }),
}));
vi.mock("../../hooks/scheduling/useLazyJoinMeeting", () => ({
  useLazyJoinMeeting: () => mock.join,
}));
vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: (props: {
    onChange: (value: { startsAt: string; endsAt: string }) => void;
  }) => {
    mock.picker = props;
    return (
      <button
        type="button"
        onClick={() =>
          props.onChange({
            startsAt: "2099-03-11T06:00:00.000Z",
            endsAt: "2099-03-11T07:00:00.000Z",
          })
        }
      >
        pick
      </button>
    );
  },
}));

import { ExtraSessions } from "../../components/appointments/detail/ExtraSessions";

const extra = (ordinal: number, startsAt: string, cancelled = false) => ({
  id: `extra-${ordinal}`,
  occurrenceId: `extra-${ordinal}-session`,
  ordinal,
  startsAt,
  endsAt: new Date(Date.parse(startsAt) + HOUR).toISOString(),
  cancelled,
  hasRecording: false,
});
const AHEAD = "2099-03-10T06:00:00.000Z";
const answer = (extras: unknown[], over = {}) => ({
  allowed: 4,
  used: 1,
  longestMinutes: 60,
  lastSoldEndsAt: "2099-03-18T07:00:00.000Z",
  extras,
  ...over,
});

const show = (
  role: "expert" | "learner",
  canAdd = true,
  classId: string | null = "class-1",
) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ExtraSessions
        appointmentId="apt-1"
        classId={classId}
        expertProfileId="profile-1"
        role={role}
        canManage={canAdd}
        recordingsHref={(id) => `/bookings/${id}/recordings`}
      />
    </QueryClientProvider>,
  );
const posted = () =>
  mock.fetch.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([url, init]) => [url, init.body && JSON.parse(init.body)]);

beforeEach(() => {
  vi.clearAllMocks();
  mock.readFails = false;
  mock.answer = answer([extra(1, AHEAD)]);
});
afterEach(() => vi.useRealTimers());

describe("the host", () => {
  it("sees what is used and adds one, told first that it is free and who is told", async () => {
    show("expert");
    expect(await screen.findByText("1 of 4 used")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Add an extra session" }),
    );
    fireEvent.click(await screen.findByText("pick"));
    // The class's own sessions stay in the way, and only the host's published hours are offered.
    expect(mock.picker).toMatchObject({
      purpose: "retime",
      ownHoursOnly: true,
      sessionMinutes: 60,
      event: { classId: "class-1" },
      latestStart: new Date("2099-04-01T07:00:00.000Z"),
    });
    const summary = screen.getByRole("status");
    expect(summary.textContent).toMatch(/free/i);
    expect(summary.textContent).toMatch(/every learner/i);
    fireEvent.click(screen.getByRole("button", { name: "Add it" }));
    await waitFor(() =>
      expect(posted()).toEqual([
        [
          "/api/appointments/apt-1/extra-sessions",
          { startsAt: "2099-03-11T06:00:00.000Z", minutes: 60 },
        ],
      ]),
    );
    await waitFor(() =>
      expect(mock.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringContaining("2 learners"),
        }),
      ),
    );
  });

  it("drops the picked time when the length changes", async () => {
    show("expert");
    fireEvent.click(
      await screen.findByRole("button", { name: "Add an extra session" }),
    );
    fireEvent.click(await screen.findByText("pick"));
    fireEvent.click(screen.getByRole("radio", { name: "30 min" }));
    expect(mock.picker).toMatchObject({ sessionMinutes: 30, value: null });
    expect(
      (screen.getByRole("button", { name: "Add it" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("can't add one when all are used, and reads why", async () => {
    mock.answer = answer([extra(1, AHEAD)], { used: 4 });
    show("expert");
    const add = await screen.findByRole("button", {
      name: "Add an extra session",
    });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/used all 4/i)).toBeTruthy();
  });

  it("cancels one still ahead after a confirm, and not one that has started", async () => {
    mock.answer = answer([
      extra(1, "2020-01-01T06:00:00.000Z"),
      extra(2, AHEAD),
    ]);
    show("expert");
    const cancels = await screen.findAllByRole("button", {
      name: /^Cancel Extra/,
    });
    expect(cancels).toHaveLength(1);
    fireEvent.click(cancels[0]);
    expect(posted()).toEqual([]);
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel this extra session" }),
    );
    await waitFor(() =>
      expect(posted()).toEqual([
        ["/api/appointments/apt-1/extra-sessions/extra-2/cancel", undefined],
      ]),
    );
  });

  it("moves one still a day away, shown the old and the new time, and keeps its length", async () => {
    mock.answer = answer([
      extra(1, new Date(Date.now() + 23 * HOUR).toISOString()),
      extra(2, AHEAD),
    ]);
    show("expert");
    const moves = await screen.findAllByRole("button", { name: /^Move Extra/ });
    expect(moves.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Move Extra 2",
    ]);
    fireEvent.click(moves[0]);
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(await screen.findByText("pick"));
    expect(mock.picker).toMatchObject({
      sessionMinutes: 60,
      ownHoursOnly: true,
      latestStart: new Date("2099-04-01T07:00:00.000Z"),
    });
    const summary = screen.getByRole("status").textContent;
    expect(summary).toMatch(/10 Mar.*→.*11 Mar/);
    expect(summary).toMatch(/told the old and the new time/);
    fireEvent.click(screen.getByRole("button", { name: "Move it" }));
    await waitFor(() =>
      expect(posted()).toEqual([
        [
          "/api/appointments/apt-1/extra-sessions/extra-2/move",
          { startsAt: "2099-03-11T06:00:00.000Z" },
        ],
      ]),
    );
    await waitFor(() =>
      expect(mock.toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Extra session moved" }),
      ),
    );
  });

  it("sees the list but no controls on a class they don't manage", async () => {
    show("expert", false);
    expect(await screen.findByText("Extra 1")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Add an extra session" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /^Cancel/ })).toBeNull();
  });
});

describe("the expert of a mentorship", () => {
  it("adds one told that it is for their learner and counts from the plan's end, and the grid names no class", async () => {
    show("expert", true, null);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add an extra session" }),
    );
    fireEvent.click(await screen.findByText("pick"));
    expect(mock.picker).toMatchObject({ ownHoursOnly: true });
    expect(mock.picker?.event).toBeUndefined();
    const dialog = screen.getByRole("dialog").textContent;
    expect(dialog).toMatch(/for your learner/);
    expect(dialog).toMatch(/14 days after the plan ends/);
    expect(dialog).toMatch(/Your learner is told now/);
    expect(dialog).not.toMatch(/class/);
  });

  it("reads a plan's own words when all are used and on a cancel", async () => {
    mock.answer = answer([extra(1, AHEAD)], { used: 4 });
    show("expert", true, null);
    expect(await screen.findByText(/A plan gets one/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel Extra 1" }));
    const dialog = (await screen.findByRole("alertdialog")).textContent;
    expect(dialog).toMatch(/Your learner is told/);
    expect(dialog).toMatch(/The plan itself goes ahead/);
  });
});

describe("a learner", () => {
  it("sees each extra with its time, a cancelled one as cancelled, and no host controls", async () => {
    mock.answer = answer([extra(1, AHEAD, true), extra(2, AHEAD)]);
    show("learner");
    expect(await screen.findByText("Extra 2")).toBeTruthy();
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(screen.queryByText(/used/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("joins one that is about to start, by its own booking and session", async () => {
    const soon = extra(1, new Date(Date.now() + 60_000).toISOString());
    mock.answer = answer([soon]);
    show("learner");
    fireEvent.click(await screen.findByRole("button", { name: "Join" }));
    expect(mock.join).toHaveBeenCalledWith(
      expect.objectContaining({ id: "extra-1" }),
      expect.objectContaining({
        id: "extra-1-session",
        appointmentId: "extra-1",
      }),
    );
  });

  it("sees nothing at all when the class has no extras", async () => {
    mock.answer = answer([]);
    const { container } = show("learner");
    await waitFor(() => expect(mock.fetch).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });
});

it("says so with a retry when the extras can't be read, and offers no add", async () => {
  mock.readFails = true;
  show("expert");
  expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Add an extra session" }),
  ).toBeNull();
});

it.each(["expert", "learner"] as const)(
  "links the %s to the recording of an extra that has one they may see",
  async (role) => {
    mock.answer = answer([
      { ...extra(1, "2020-03-10T06:00:00.000Z"), hasRecording: true },
      extra(2, "2020-03-12T06:00:00.000Z"),
    ]);
    show(role);
    const links = await screen.findAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/bookings/extra-1/recordings",
    ]);
  },
);
