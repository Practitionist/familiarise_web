/**
 * The class pattern scheduler on a spring-forward night (New York's Sun 14 Mar
 * 2027, Nuuk's Sat 27 Mar 2027): what the preview says and what Save sends.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/lib/scheduling/use-availability-window", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/scheduling/use-availability-window")
  >("@/lib/scheduling/use-availability-window")),
  useAvailabilityWindow: () => ({ data: undefined }),
}));
// With no published hours every session is "outside your hours", so Save asks first.
vi.mock("@/components/dashboard/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
  }: {
    open: boolean;
    onConfirm: () => void;
  }) =>
    open ? (
      <button type="button" onClick={onConfirm}>
        Confirm outside hours
      </button>
    ) : null,
}));
vi.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2027-03-01T12:00:00.000Z"),
}));

import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  global.fetch = fetchMock as unknown as typeof fetch;
});

interface Arrange {
  zone: string;
  startDate: string;
  /** [weekday, minutes past local midnight] per row. */
  rows: [number, number][];
  totalSessions: number;
  sessionMinutes?: number;
}

/** Render the scheduler and enter the start date and rows. */
function arrange({
  zone,
  startDate,
  rows,
  totalSessions,
  sessionMinutes = 30,
}: Arrange) {
  render(
    <ClassPatternScheduler
      classId="class-1"
      consultantId="cp-1"
      zone={zone}
      sessionMinutes={sessionMinutes}
      totalSessions={totalSessions}
      sessionsPerWeek={2}
      hasSessions={false}
      onSaved={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByLabelText("First possible day"), {
    target: { value: startDate },
  });
  rows.forEach(([weekday, minutes], index) => {
    fireEvent.change(screen.getByLabelText(`Day ${index + 1}`), {
      target: { value: String(weekday) },
    });
    fireEvent.change(screen.getByLabelText(`Time ${index + 1}`), {
      target: { value: String(minutes) },
    });
  });
}

const NEW_YORK_SPRING = { zone: "America/New_York", startDate: "2027-03-14" };
const NUUK_SPRING = { zone: "America/Nuuk", startDate: "2027-03-27" };

const saveButton = () =>
  screen.getByRole("button", { name: /^Schedule \d+ sessions$/ });

/** Press Save and confirm the outside-hours question. */
function save() {
  fireEvent.click(saveButton());
  fireEvent.click(
    screen.getByRole("button", { name: "Confirm outside hours" }),
  );
}

/** The atoms the one PATCH to the allocator carried. */
function sentSlots(): string[] {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [, init] = fetchMock.mock.calls[0];
  return JSON.parse(init.body).slots;
}

/** What the host sees and what Save does: the notice, distinct times, Save off, nothing sent. */
function refusal(notice: string) {
  const listed = screen
    .getAllByRole("listitem")
    .map((item) => item.textContent);
  const button = saveButton();
  const disabled = button.hasAttribute("disabled");
  fireEvent.click(button);
  return {
    shown: screen.queryByText(notice) !== null,
    distinct: new Set(listed).size === listed.length,
    disabled,
    sent: fetchMock.mock.calls.length,
  };
}

const REFUSED = { shown: true, distinct: true, disabled: true, sent: 0 };

it("keeps the earlier session when one is left: 03:00 EDT, not the moved 02:30", () => {
  // 02:30 moves to 03:30 EDT (07:30Z); 03:00 is 03:00 EDT (07:00Z) and comes first.
  arrange({
    ...NEW_YORK_SPRING,
    rows: [
      [0, 150],
      [0, 180],
    ],
    totalSessions: 1,
  });
  save();
  expect(sentSlots()).toEqual(["2027-03-14T07:00:00.000Z"]);
});

it("names a collision, blocks Save and never sends the same time twice", () => {
  // 02:30 moves to 03:30 EDT, where the 03:30 row already is.
  arrange({
    ...NEW_YORK_SPRING,
    rows: [
      [0, 150],
      [0, 210],
    ],
    totalSessions: 2,
  });
  const notice =
    "On Sun, 14 Mar the clocks go forward an hour, so 2:30 am doesn't exist that day: the 2:30 am session would move to 3:30 am and run into the 3:30 am session. Change one of the two times.";
  expect(refusal(notice)).toEqual(REFUSED);
});

it("names both dates when the clock moves a session across midnight, and sends nothing", () => {
  // Nuuk skips Sat 27 Mar 2027 23:00–24:00: Saturday 23:30 lands on Sunday 00:30.
  arrange({
    ...NUUK_SPRING,
    rows: [
      [6, 23 * 60 + 30],
      [0, 30],
    ],
    totalSessions: 2,
  });
  const notice =
    "The clock change moves the Sat, 27 Mar, 11:30 pm session to Sun, 28 Mar, 12:30 am, where it overlaps the Sun, 28 Mar, 12:30 am session. Change one of the two times.";
  expect(refusal(notice)).toEqual(REFUSED);
  // The notice prints the held session exactly as the preview list does.
  expect(screen.getAllByRole("listitem")[0].textContent).toContain(
    "Sun, 28 Mar, 12:30 am",
  );
});

it.each([
  {
    place: "Nuuk, across midnight",
    rows: [
      [6, 22 * 60 + 30],
      [0, 60],
    ] as [number, number][],
    sessionMinutes: 120,
    where: NUUK_SPRING,
    notice:
      "The clocks skip an hour between the Sat, 27 Mar, 10:30 pm session and the Sun, 28 Mar, 1:00 am session, so they are closer together than they look and overlap. Change one of the two times.",
  },
  {
    place: "New York, one day",
    rows: [
      [0, 90],
      [0, 180],
    ] as [number, number][],
    sessionMinutes: 90,
    where: NEW_YORK_SPRING,
    notice:
      "The clocks skip an hour between the Sun, 14 Mar, 1:30 am session and the Sun, 14 Mar, 3:00 am session, so they are closer together than they look and overlap. Change one of the two times.",
  },
])(
  "says the skipped hour brings two unmoved sessions together ($place)",
  ({ rows, sessionMinutes, where, notice }) => {
    arrange({ ...where, rows, totalSessions: 2, sessionMinutes });
    expect(refusal(notice)).toEqual(REFUSED);
  },
);
