import {
  buildScheduleModel,
  lengthLabel,
  sessionsInNextWeek,
  weekRangeLabel,
} from "@/lib/appointments/session-schedule";

const at = (iso: string, minutes = 60) => ({
  key: iso,
  startsAt: new Date(iso),
  endsAt: new Date(new Date(iso).getTime() + minutes * 60_000),
});

describe("buildScheduleModel", () => {
  it("numbers sessions in start order and groups them into weeks of the zone's calendar", () => {
    const model = buildScheduleModel(
      [
        at("2026-11-23T03:30:00Z"), // Mon 09:00 IST
        at("2026-11-22T10:00:00Z"), // Sun 15:30 IST
        at("2026-11-29T09:00:00Z"), // Sun 14:30 IST, week 2
      ],
      "Asia/Kolkata",
      { sessionsPerWeek: 2 },
    );
    expect(model.sessions.map((s) => s.number)).toEqual([1, 2, 3]);
    expect(model.sessions[0].localDay).toBe("2026-11-22");
    expect(model.weeks.map((w) => w.sessions.length)).toEqual([2, 1]);
    expect(model.weeks[1].short).toBe(true);
    expect(model.weeks[0].short).toBe(false);
    expect(model.multiWeek).toBe(true);
  });

  it("splits weeks at the zone's midnight, not the runtime's", () => {
    // 20:00 UTC on Sat 28 Nov is 01:30 Sun 29 Nov in IST: one week after Sun 22.
    const model = buildScheduleModel(
      [at("2026-11-22T10:00:00Z"), at("2026-11-28T20:00:00Z")],
      "Asia/Kolkata",
    );
    expect(model.weeks).toHaveLength(2);
    expect(model.weeks[1].firstDay).toBe("2026-11-29");
  });

  it("keeps an empty week between sessions so a gap is visible", () => {
    const model = buildScheduleModel(
      [at("2026-11-02T04:30:00Z"), at("2026-11-16T04:30:00Z")],
      "Asia/Kolkata",
      { sessionsPerWeek: 1 },
    );
    expect(model.weeks.map((w) => w.sessions.length)).toEqual([1, 0, 1]);
    expect(model.weeks[1].short).toBe(true);
  });

  it("flags two sessions on one local day and mixed lengths", () => {
    const model = buildScheduleModel(
      [
        at("2026-12-21T03:30:00Z", 90),
        at("2026-12-21T05:00:00Z", 90),
        at("2026-12-22T10:00:00Z", 60),
      ],
      "Asia/Kolkata",
    );
    expect(model.sessions.map((s) => s.sharesDay)).toEqual([true, true, false]);
    expect(model.mixedLengths).toBe(true);
  });

  it("names a session by the stored number it carries, still listed in start order", () => {
    const model = buildScheduleModel(
      [
        { ...at("2026-11-22T10:00:00Z"), storedNumber: 1 },
        // Cancelled by the host, and the make-up that took its number.
        { ...at("2026-11-24T10:00:00Z"), storedNumber: 2 },
        { ...at("2026-11-28T10:00:00Z"), storedNumber: 2 },
        { ...at("2026-11-26T10:00:00Z"), storedNumber: 3 },
      ],
      "Asia/Kolkata",
    );
    expect(model.sessions.map((s) => s.number)).toEqual([1, 2, 3, 2]);
    expect(model.sessions.map((s) => s.session.key)).toEqual([
      "2026-11-22T10:00:00Z",
      "2026-11-24T10:00:00Z",
      "2026-11-26T10:00:00Z",
      "2026-11-28T10:00:00Z",
    ]);
  });

  it("returns an empty model for no sessions", () => {
    const model = buildScheduleModel([], "UTC");
    expect(model.weeks).toEqual([]);
    expect(model.multiWeek).toBe(false);
  });
});

describe("labels", () => {
  it("names a week range within and across months", () => {
    expect(weekRangeLabel("2026-11-16", "2026-11-22")).toBe("16–22 Nov");
    expect(weekRangeLabel("2026-11-28", "2026-12-04")).toBe("28 Nov – 4 Dec");
  });

  it("names a session length", () => {
    expect(lengthLabel(30)).toBe("30 min");
    expect(lengthLabel(60)).toBe("1 h");
    expect(lengthLabel(90)).toBe("1 h 30 min");
  });
});

describe("a mentorship's plan weeks", () => {
  // A plan bought on Tue 22 Dec in India; its first session is on the 23rd.
  const planWeeks = {
    startsAt: new Date("2026-12-22T06:00:00Z"),
    zone: "Asia/Kolkata",
  };
  const sessions = ["23", "24", "25", "29", "31"].map((d) =>
    at(`2026-12-${d}T12:30:00Z`),
  );

  it("counts weeks from the plan's start, not the first session", () => {
    const { weeks } = buildScheduleModel(sessions, "Asia/Kolkata", {
      sessionsPerWeek: 3,
      planWeeks,
    });
    expect(weeks.map((w) => [w.firstDay, w.lastDay, w.counted])).toEqual([
      ["2026-12-22", "2026-12-28", 3],
      ["2026-12-29", "2027-01-04", 2],
    ]);
    expect(weeks.map((w) => w.short)).toEqual([false, true]);
  });

  it("keeps the plan's weeks for a viewer in another zone, on their dates", () => {
    // 29 Dec 05:00 in India is still 28 Dec in New York.
    const { weeks } = buildScheduleModel(
      [sessions[0], at("2026-12-28T23:30:00Z")],
      "America/New_York",
      { planWeeks },
    );
    expect(weeks.map((w) => w.sessions.length)).toEqual([1, 1]);
    expect(weeks[1].firstDay).toBe("2026-12-28");
  });
});

describe("sessionsInNextWeek", () => {
  const now = new Date("2026-12-22T06:00:00Z");
  const session = (iso: string, over = {}) => ({
    occurrenceId: iso,
    startsAt: new Date(iso),
    endsAt: new Date(new Date(iso).getTime() + 3_600_000),
    isTentative: false,
    completionStatus: "SCHEDULED",
    ...over,
  });
  type VM = Parameters<typeof sessionsInNextWeek>[0][number];

  it("counts sessions, not bookings, and skips the ones that will not happen", () => {
    const vms = [
      {
        bucket: "upcoming",
        occurrences: [
          session("2026-12-23T12:30:00Z"),
          session("2026-12-24T12:30:00Z"),
          session("2026-12-25T12:30:00Z", { completionStatus: "CANCELLED" }),
          session("2026-12-26T12:30:00Z", { isTentative: true }),
          session("2026-12-31T12:30:00Z"),
        ],
      },
      { bucket: "cancelled", occurrences: [session("2026-12-23T12:30:00Z")] },
    ] as unknown as VM[];
    expect(sessionsInNextWeek(vms, now)).toBe(2);
  });
});
