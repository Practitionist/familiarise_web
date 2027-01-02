/**
 * "Move this session" on a sold class: the host reads the old and new time and
 * what learners may do before saving; a learner sees the old time and takes
 * the server's figure back through one confirm dialog.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Share = {
  amountPaise: number;
  cancelledPaise?: number;
  credit: boolean;
  taken: "refunded" | "pending" | "owed" | null;
};
let mockReadFails = vi.hoisted(() => false);
let mockMoved: {
  occurrenceId: string;
  movedFrom: string;
  share: Share | null;
}[] = vi.hoisted(() => []);
let mockAdded: {
  occurrenceId: string;
  outsideUsualDays: boolean;
  giveBackUntil: string | null;
  share: (Share & { toOrganisation?: true }) | null;
}[] = vi.hoisted(() => []);
const mockFetch = vi.hoisted(() =>
  vi.fn(async function (_url: string, init?: RequestInit) {
    return {
      ok: init?.method === "POST" || !mockReadFails,
      json: async () =>
        init?.method === "POST"
          ? { attendeesWithClash: 0 }
          : { sessions: mockMoved, added: mockAdded },
    };
  }),
);
vi.mock("../../lib/auth/identity-header", () => ({
  fetchWithIdentity: (url: string, init?: RequestInit) => mockFetch(url, init),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockPicker: { props: Record<string, unknown> | null } = vi.hoisted(
  () => ({ props: null }),
);
vi.mock(
  "../../components/ui/select",
  async () => await import("../fixtures/native-select"),
);
/** What the picker answers with; one hour each. */
let mockPick = vi.hoisted(() => "2099-03-11T06:00:00.000Z");
vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: (props: {
    onChange: (value: { startsAt: string; endsAt: string }) => void;
  }) => {
    mockPicker.props = props;
    return (
      <button
        type="button"
        onClick={() =>
          props.onChange({
            startsAt: mockPick,
            endsAt: new Date(Date.parse(mockPick) + 3_600_000).toISOString(),
          })
        }
      >
        pick
      </button>
    );
  },
}));

import type { ClassSessionRow } from "../../components/appointments/detail/ClassSessionControls";
import { GiveUpSessionSchema } from "../../schemas/seat-leave";
import { useClassSessionMoves } from "../../components/appointments/detail/ClassSessionMove";

const row = (n: number, startsAt: string, edit = {}): ClassSessionRow => ({
  id: `s${n}`,
  ordinal: n,
  startsAt,
  endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(),
  completionStatus: "SCHEDULED",
  ...edit,
});
const SESSIONS = [
  row(1, "2099-03-04T06:00:00.000Z"),
  row(2, "2099-03-10T06:00:00.000Z"),
  row(3, "2099-03-18T06:00:00.000Z"),
];

function Harness({
  sessions = SESSIONS,
  role = "expert",
  liveSeats = 1,
}: Readonly<{
  sessions?: ClassSessionRow[];
  role?: "expert" | "learner";
  liveSeats?: number;
}>) {
  const moves = useClassSessionMoves({
    appointmentId: "apt-1",
    classId: "class-1",
    expertProfileId: "profile-1",
    sessions,
    role,
    liveSeats,
    schedulingZone: "Asia/Kolkata",
    onChanged: vi.fn(),
  });
  return (
    <>
      {sessions.map((s) => (
        <div key={s.id} data-testid={s.id}>
          <span>{moves.rowNote(s.id)}</span>
          {moves.rowActions(s.id).map((a) => (
            <button
              key={a.key}
              type="button"
              disabled={a.disabled}
              title={a.blockedBecause}
              onClick={a.onSelect}
            >
              {a.label}
            </button>
          ))}
        </div>
      ))}
      {moves.problem}
      {moves.dialog}
    </>
  );
}
const show = (props: React.ComponentProps<typeof Harness> = {}) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Harness {...props} />
    </QueryClientProvider>,
  );
const action = (id: string) =>
  screen.getByTestId(id).querySelector<HTMLButtonElement>("button");
const ready = (id: string) =>
  waitFor(() => expect(action(id)?.disabled).toBe(false));
const posted = () =>
  mockFetch.mock.calls.filter(([, i]) => i?.method === "POST");

beforeEach(() => {
  mockFetch.mockClear();
  mockMoved = [];
  mockAdded = [];
  mockReadFails = false;
  mockPick = "2099-03-11T06:00:00.000Z";
});

describe("the host", () => {
  it("reads old → new, that the others stay and what learners may do, then moves that one session", async () => {
    show();
    await ready("s2");
    fireEvent.click(action("s2") as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Session 2 is on");
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "pick", hidden: true }));
    const summary = screen.getByRole("status").textContent ?? "";
    expect(summary).toMatch(/Tue 10 Mar.* → Wed 11 Mar/);
    expect(summary).toContain(
      "The other 2 upcoming sessions keep their times.",
    );
    expect(summary).toContain("take this session's share back until it starts");
    expect(posted()).toHaveLength(0);

    const save = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Move this session",
    );
    fireEvent.click(save as HTMLElement);
    await waitFor(() => expect(posted()).toHaveLength(1));
    const [url, init] = posted()[0];
    expect(url).toBe("/api/appointments/apt-1/move-sessions");
    expect(JSON.parse(String(init?.body))).toEqual({
      moves: [{ occurrenceId: "s2", startsAt: "2099-03-11T06:00:00.000Z" }],
    });
    expect(init?.headers).toMatchObject({
      "Idempotency-Key": expect.stringMatching(/^.{10,}$/),
    });
  });

  it("adds another session to the same move, and sends both in one request", async () => {
    show();
    await ready("s2");
    fireEvent.click(action("s2") as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    const inDialog = (name: string) =>
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
      );
    // The first session needs its time before another joins.
    expect(screen.queryByLabelText("Move another session too")).toBeNull();
    fireEvent.click(inDialog("pick") as HTMLElement);

    const more = screen.getByLabelText("Move another session too");
    expect(more.textContent).not.toContain("Session 2");
    fireEvent.change(more, { target: { value: "s3" } });
    expect(inDialog("Move 2 sessions")).toBeDisabled();
    // Session 2 is booked at its new time, not at the one it leaves.
    expect(mockPicker.props?.staying).toEqual([
      {
        startMs: Date.parse("2099-03-04T06:00:00.000Z"),
        endMs: Date.parse("2099-03-04T07:00:00.000Z"),
      },
      {
        startMs: Date.parse("2099-03-11T06:00:00.000Z"),
        endMs: Date.parse("2099-03-11T07:00:00.000Z"),
      },
    ]);
    mockPick = "2099-03-19T06:00:00.000Z";
    fireEvent.click(inDialog("pick") as HTMLElement);
    const summary = screen.getByRole("status").textContent ?? "";
    expect(summary).toMatch(/Tue 10 Mar.* → Wed 11 Mar/);
    expect(summary).toMatch(/Wed 18 Mar.* → Thu 19 Mar/);
    expect(summary).toContain("The other upcoming session keeps its time.");

    fireEvent.click(inDialog("Move 2 sessions") as HTMLElement);
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(JSON.parse(String(posted()[0][1]?.body))).toEqual({
      moves: [
        { occurrenceId: "s2", startsAt: "2099-03-11T06:00:00.000Z" },
        { occurrenceId: "s3", startsAt: "2099-03-19T06:00:00.000Z" },
      ],
    });
  });

  it("offers only sessions that may move, and one can be taken out again", async () => {
    mockMoved = [
      {
        occurrenceId: "s1",
        movedFrom: "2099-03-03T06:00:00.000Z",
        share: null,
      },
    ];
    show();
    await ready("s2");
    fireEvent.click(action("s2") as HTMLElement);
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByText("pick"));
    const more = screen.getByLabelText("Move another session too");
    expect(more.textContent).toContain("Session 3");
    expect(more.textContent).not.toContain("Session 1");
    fireEvent.change(more, { target: { value: "s3" } });
    fireEvent.click(screen.getByLabelText("Keep session 3 where it is"));
    expect(screen.getByText("Session 2 is on", { exact: false })).toBeTruthy();
    expect(
      screen
        .getAllByText("Move this session")
        .some((b) => b.closest('[role="dialog"] button:not(:disabled)')),
    ).toBe(true);
  });

  it("lets the picker show times outside the host's own hours, with the class's other sessions as booked", async () => {
    show();
    await ready("s2");
    fireEvent.click(action("s2") as HTMLElement);
    await screen.findByRole("dialog");
    expect(mockPicker.props).toMatchObject({
      purpose: "retime",
      event: { classId: "class-1", moving: true },
      staying: [1, 3].map((n) => {
        const startMs = Date.parse(String(SESSIONS[n - 1].startsAt));
        return { startMs, endMs: startMs + 3_600_000 };
      }),
    });
    expect(mockPicker.props).not.toHaveProperty("ownHoursOnly");
  });

  it("is told why a session cannot move", async () => {
    mockMoved = [
      {
        occurrenceId: "s1",
        movedFrom: "2099-03-03T06:00:00.000Z",
        share: null,
      },
    ];
    show({
      sessions: [
        SESSIONS[0],
        row(2, new Date(Date.now() + 3_600_000).toISOString()),
        row(3, "2099-03-01T06:00:00.000Z", {
          id: "missed",
          completionStatus: "CANCELLED",
          hostCancelledAt: "2099-02-20T06:00:00.000Z",
        }),
        SESSIONS[2],
      ],
    });
    await waitFor(() =>
      expect(action("s1")?.title).toBe(
        "Already moved once. Cancel it and schedule a make-up instead.",
      ),
    );
    expect(screen.getByTestId("s1").textContent).toMatch(
      /Moved from Tue 3 Mar/,
    );
    expect(action("s2")?.title).toBe(
      "Starts in less than 24 hours. Cancel it and schedule a make-up instead.",
    );
    expect(action("s3")?.title).toBe("A make-up can't be moved.");
    expect(action("missed")).toBeNull();
    for (const id of ["s1", "s2", "s3"])
      expect(action(id)?.disabled).toBe(true);
  });

  it("sees no move on a class nobody has bought", async () => {
    show({ liveSeats: 0 });
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(action("s2")).toBeNull();
  });
});

describe("when the moved sessions can't be read", () => {
  const tryAgain = () => screen.findByRole("button", { name: "Try again" });

  it("keeps the host's move off and says why, until a retry reads them", async () => {
    mockReadFails = true;
    show();
    const retry = await tryAgain();
    expect(screen.getByRole("alert").textContent).toContain(
      "Couldn't check which sessions were moved.",
    );
    expect(action("s2")?.disabled).toBe(true);
    expect(action("s2")?.title).toBe(
      "Couldn't check whether this session was moved before.",
    );

    mockReadFails = false;
    fireEvent.click(retry);

    await ready("s2");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tells the learner instead of dropping their refund, until a retry reads it", async () => {
    mockReadFails = true;
    mockMoved = [
      {
        occurrenceId: "s2",
        movedFrom: "2099-03-09T06:00:00.000Z",
        share: { amountPaise: 100_000, credit: false, taken: null },
      },
    ];
    show({ role: "learner" });
    const retry = await tryAgain();

    mockReadFails = false;
    fireEvent.click(retry);

    await screen.findByRole("button", { name: /Can't make it\?/ });
  });
});

describe("the learner", () => {
  const offer = (share: Share | null) => {
    mockMoved = [
      { occurrenceId: "s2", movedFrom: "2099-03-09T06:00:00.000Z", share },
    ];
    show({ role: "learner" });
  };

  it("sees the old time and takes the server's figure back after confirming", async () => {
    offer({ amountPaise: 100_000, credit: false, taken: null });
    const button = await screen.findByRole("button", {
      name: /^Can't make it\? Get ₹1,000(\.00)? back$/,
    });
    expect(screen.getByTestId("s2").textContent).toMatch(
      /Moved from Mon 9 Mar/,
    );
    expect(action("s1")).toBeNull();
    fireEvent.click(button);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "You keep your seat for the other sessions",
    );
    expect(posted()).toHaveLength(0);
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find((b) =>
        b.textContent?.startsWith("Get ₹"),
      ) as HTMLElement,
    );
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0][0]).toBe(
      "/api/appointments/apt-1/occurrences/s2/give-up",
    );
    expect(JSON.parse(String(posted()[0][1]?.body))).toEqual({
      amountPaise: 100_000,
      credit: false,
    });
  });

  it("who has not paid is offered a lower charge, never ₹0.00, and confirms that figure", async () => {
    offer({
      amountPaise: 0,
      cancelledPaise: 131_924,
      credit: false,
      taken: null,
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Can't make it? Pay ₹1,319.24 less",
      }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "₹1,319.24 of your extra charge is cancelled",
    );
    expect(dialog.textContent).not.toContain("₹0");
    fireEvent.click(screen.getByRole("button", { name: "Pay ₹1,319.24 less" }));
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(
      GiveUpSessionSchema.parse(JSON.parse(String(posted()[0][1]?.body))),
    ).toEqual({ amountPaise: 0, cancelledPaise: 131_924, credit: false });
  });

  it("who has not paid reads what came off their charge once taken", async () => {
    offer({
      amountPaise: 0,
      cancelledPaise: 131_924,
      credit: false,
      taken: "refunded",
    });
    await waitFor(() =>
      expect(screen.getByTestId("s2").textContent).toContain(
        "₹1,319.24 taken off your extra charge",
      ),
    );
  });

  it("is offered nothing on a free seat, and nothing again once taken", async () => {
    offer(null);
    await waitFor(() =>
      expect(screen.getByTestId("s2").textContent).toMatch(/Moved from/),
    );
    expect(action("s2")).toBeNull();
  });

  it.each([
    ["refunded", /₹1,000(\.00)? returned to you/],
    ["pending", /₹1,000(\.00)? refund on its way/],
    ["owed", /₹1,000(\.00)? refund due, not sent yet/],
  ] as const)("reads a share that is %s as just that", async (taken, words) => {
    offer({ amountPaise: 100_000, credit: false, taken });
    await waitFor(() =>
      expect(screen.getByTestId("s2").textContent).toMatch(words),
    );
    expect(action("s2")).toBeNull();
  });
});

describe("a date the host added", () => {
  const added = (edit: Partial<(typeof mockAdded)[number]> = {}) => {
    mockAdded = [
      {
        occurrenceId: "s2",
        outsideUsualDays: true,
        giveBackUntil: "2099-03-03T12:30:00.000Z",
        share: { amountPaise: 100_000, credit: false, taken: null },
        ...edit,
      },
    ];
    show({ role: "learner" });
  };

  it("stops being offered at its deadline, on a page left open", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      shouldAdvanceTime: true,
      now: new Date("2099-03-03T12:29:00.000Z"),
    });
    try {
      added();
      await screen.findByRole("button", { name: /^Can't make it/ });
      act(() => void vi.advanceTimersByTime(60_000));
      expect(
        screen.queryByRole("button", { name: /^Can't make it/ }),
      ).toBeNull();
      expect(screen.getByTestId("s2")).not.toHaveTextContent("give it back");
      expect(screen.getByTestId("s2")).toHaveTextContent("New date");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says it is not a usual day, and goes back for the shown refund until the notice's deadline", async () => {
    added();
    const button = await screen.findByRole("button", {
      name: /^Can't make it\? Get ₹1,000(\.00)? back$/,
    });
    const note = screen.getByTestId("s2").textContent ?? "";
    expect(note).toContain("New date · not one of the class's usual days");
    expect(note).toMatch(/give it back until Tue 3 Mar/);
    fireEvent.click(button);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toMatch(/You can do this until Tue 3 Mar/);
    fireEvent.click(
      screen.getByRole("button", { name: /^Get ₹1,000(\.00)? back$/ }),
    );
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(
      GiveUpSessionSchema.parse(JSON.parse(String(posted()[0][1]?.body))),
    ).toMatchObject({ amountPaise: 100_000, credit: false });
  });

  it("names the organisation that gets the money back for a seat it paid for", async () => {
    added({
      share: {
        amountPaise: 118_000,
        credit: false,
        toOrganisation: true,
        taken: null,
      },
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Can't make it? Give this session back",
      }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toMatch(
      /₹1,180(\.00)? goes back to the organisation that paid for your seat/,
    );
    expect(dialog.textContent).not.toContain("back to you");
  });

  it("offers nothing when it suits the learner or the time is over", async () => {
    added({ outsideUsualDays: false, giveBackUntil: null, share: null });
    await waitFor(() =>
      expect(screen.getByTestId("s2").textContent).toBe("New date"),
    );
    expect(action("s2")).toBeNull();
  });
});
