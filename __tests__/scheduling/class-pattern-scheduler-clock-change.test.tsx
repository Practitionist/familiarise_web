/**
 * The class pattern scheduler on New York's spring-forward Sunday, 14 Mar 2027,
 * when 02:00–03:00 does not exist: what the preview lists and what Save sends.
 */
import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("@/lib/scheduling/use-availability-window", () => ({
  ...jest.requireActual("@/lib/scheduling/use-availability-window"),
  useAvailabilityWindow: () => ({ data: undefined }),
}));
// With no published hours every session is "outside your hours", so Save asks first.
jest.mock("@/components/dashboard/ConfirmDialog", () => ({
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
jest.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2027-03-01T12:00:00.000Z"),
}));

import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";

const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  global.fetch = fetchMock as unknown as typeof fetch;
});

/** Rows as [weekday, minutes past local midnight] in `zone`, from `startDate`. */
function renderRows(
  zone: string,
  startDate: string,
  rows: [number, number][],
  totalSessions: number,
) {
  render(
    <ClassPatternScheduler
      classId="class-1"
      consultantId="cp-1"
      zone={zone}
      sessionMinutes={30}
      totalSessions={totalSessions}
      sessionsPerWeek={2}
      hasSessions={false}
      onSaved={jest.fn()}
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

/** Two Sunday rows at `first` and `second` minutes past local midnight, from 14 Mar 2027. */
function renderSundays(first: number, second: number, totalSessions: number) {
  renderRows(
    "America/New_York",
    "2027-03-14",
    [
      [0, first],
      [0, second],
    ],
    totalSessions,
  );
}

/** Press Save and confirm the outside-hours question. */
function save() {
  fireEvent.click(
    screen.getByRole("button", { name: /^Schedule \d+ sessions$/ }),
  );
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

it("keeps the earlier session when one is left: 03:00 EDT, not the moved 02:30", () => {
  // 02:30 moves to 03:30 EDT (07:30Z); 03:00 is 03:00 EDT (07:00Z) and comes first.
  renderSundays(150, 180, 1);
  save();
  expect(sentSlots()).toEqual(["2027-03-14T07:00:00.000Z"]);
});

it("names a collision, blocks Save and never sends the same time twice", () => {
  // 02:30 moves to 03:30 EDT, where the 03:30 row already is.
  renderSundays(150, 210, 2);
  expect(
    screen.getByText(
      "On Sun 14 Mar 2027 the clocks go forward an hour, so 02:30 doesn't exist that day: the 02:30 session would move to 03:30 and run into the 03:30 session. Change one of the two times.",
    ),
  ).toBeInTheDocument();
  const listed = screen
    .getAllByRole("listitem")
    .map((item) => item.textContent);
  expect(new Set(listed).size).toBe(listed.length);
  const button = screen.getByRole("button", {
    name: /^Schedule \d+ sessions$/,
  });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("names both dates when the clock moves a session across midnight, and sends nothing", () => {
  // Nuuk skips Sat 27 Mar 2027 23:00–24:00: Saturday 23:30 lands on Sunday 00:30.
  renderRows(
    "America/Nuuk",
    "2027-03-27",
    [
      [6, 23 * 60 + 30],
      [0, 30],
    ],
    2,
  );
  expect(
    screen.getByText(
      "The clock change moves the Sat 27 Mar 23:30 session to Sun 28 Mar at 00:30, where it overlaps the Sun 28 Mar 00:30 session. Change one of the two times.",
    ),
  ).toBeInTheDocument();
  const listed = screen
    .getAllByRole("listitem")
    .map((item) => item.textContent);
  expect(new Set(listed).size).toBe(listed.length);
  const button = screen.getByRole("button", {
    name: /^Schedule \d+ sessions$/,
  });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(fetchMock).not.toHaveBeenCalled();
});
