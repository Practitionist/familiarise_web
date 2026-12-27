/**
 * @vitest-environment node
 */

/**
 * A webinar its host confirmedly missed: within 3 days they may set one new
 * date, up to 14 days after the confirmation. Buyers may leave with a full
 * refund meanwhile and until the new webinar starts; with no new date, or when
 * that is missed too, everyone is due a refund.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  at,
  buildWorld,
  HOUR,
  OPEN,
  paidSeat,
  VIEWER,
  WEEK,
} from "../fixtures/class-move-world";
import { eventMovesLeft } from "@/lib/booking/event-move-limit";
import { retimeWebinar } from "@/lib/booking/event-retime";
import {
  openNewDateWindow,
  webinarAbsenceDueWhere,
} from "@/lib/booking/misses";
import {
  extendRetimeLeave,
  inRetimeFreeLeave,
} from "@/lib/booking/retime-leave";
import { startCutoffRefusal } from "@/lib/booking/seat-leave-cutoff";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import prisma from "@/lib/prisma";
import { HOST } from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";
import { matchesWhere, type Row } from "../fixtures/mem-db";

const DAY = 24 * HOUR;
const CONFIRMED = new Date("2026-12-20T12:00:00.000Z");
const NOW = "2026-12-21T01:00:00.000Z";

/** The webinar's one session, missed by its host and confirmed; `edit` changes that session. */
function world(edit: Row = {}) {
  const w = buildWorld(
    "weekly",
    1,
    [paidSeat("learner", { seat: { appointmentId: "webinar" } })],
    {
      startsAt: new Date("2026-12-19T04:30:00.000Z"),
      endsAt: new Date("2026-12-19T05:30:00.000Z"),
      completionStatus: "VOIDED",
      hostCancelledAt: null,
      voidedAt: new Date("2026-12-19T06:30:00.000Z"),
      outcome: "HOST_ABSENT",
      outcomeConfirmedAt: CONFIRMED,
      seatsSettledAt: null,
      deletedAt: null,
      movedAt: null,
      appointment: { webinarId: "webinar-event" },
      ...edit,
    },
  );
  const missed = w.occurrences.rows.find((r) => r.appointmentId === "webinar")!;
  const live = () =>
    w.occurrences.rows.filter(
      (r) =>
        r.appointmentId === "webinar" && r.completionStatus === "SCHEDULED",
    );
  return { ...w, missed, live };
}
const setDate = (startsAt: Date) =>
  retimeWebinar({
    appointmentId: "webinar",
    startsAt,
    actorUserId: HOST.userId,
    viewer: VIEWER,
  });
const due = (row: Row, now: Date) =>
  matchesWhere(row, webinarAbsenceDueWhere(now) as Row);

beforeEach(() => {
  vi.clearAllMocks();
  freezeDateAt(NOW);
});
afterEach(() => vi.useRealTimers());

describe("setting the new date", () => {
  it("replaces the missed session, opens the free leave until the new start, and spends no move", async () => {
    const w = world();
    const result = await setDate(OPEN);
    expect(w.missed).toMatchObject({
      completionStatus: "CANCELLED",
      outcome: "HOST_ABSENT",
      hostCancelledAt: null,
    });
    expect(w.live()).toEqual([
      expect.objectContaining({
        id: result.occurrenceId,
        ordinal: w.missed.ordinal,
        startsAt: OPEN,
        endsAt: at(1),
        movedAt: new Date(NOW),
      }),
    ]);
    expect(extendRetimeLeave).toHaveBeenCalledWith(
      expect.anything(),
      "webinar",
      "webinar-event",
      OPEN,
    );
    expect(notifyAppointmentRescheduled).toHaveBeenCalledWith(
      ["learner"],
      expect.objectContaining({
        outcome: "MOVED",
        newDateTime: OPEN.toISOString(),
      }),
      expect.objectContaining({
        required: { kind: "EVENT_MOVED", recipients: ["learner"] },
      }),
    );
    await expect(eventMovesLeft(prisma, "webinar")).resolves.toBe(2);
  });

  it("lets the leave run to the start even past the 7 days a move gives, and after moving the new date", async () => {
    const w = world();
    await setDate(new Date(OPEN.getTime() + WEEK));
    expect(vi.mocked(extendRetimeLeave).mock.lastCall?.[3]).toEqual(
      new Date(OPEN.getTime() + WEEK),
    );
    w.live()[0].appointment = { webinarId: "webinar-event" };
    await setDate(new Date(OPEN.getTime() + 2 * WEEK));
    expect(vi.mocked(extendRetimeLeave).mock.lastCall?.[3]).toEqual(
      new Date(OPEN.getTime() + 2 * WEEK),
    );
    await expect(eventMovesLeft(prisma, "webinar")).resolves.toBe(1);
  });

  it("is refused after 3 days, and the last moment before that is accepted", async () => {
    const w = world();
    const later = new Date(OPEN.getTime() + WEEK);
    freezeDateAt(new Date(CONFIRMED.getTime() + 3 * DAY).toISOString());
    await expect(setDate(later)).rejects.toMatchObject({
      code: "RETIME_NOT_ALLOWED",
      message: expect.stringContaining("3 days"),
    });
    w.expectNothingWritten();
    freezeDateAt(new Date(CONFIRMED.getTime() + 3 * DAY - 1).toISOString());
    await expect(setDate(later)).resolves.toBeDefined();
  });

  it.each([
    ["more than 14 days after the confirmation", OPEN.getTime() + 2 * WEEK],
    ["less than 24 hours ahead", new Date(NOW).getTime() + 23.5 * HOUR],
    ["off the half hour", OPEN.getTime() + HOUR / 4],
  ])("is refused %s", async (_label, start) => {
    const w = world();
    await expect(setDate(new Date(start))).rejects.toMatchObject({
      code: expect.stringMatching(/^RETIME_/),
    });
    w.expectNothingWritten();
  });

  it("is refused outside a co-host's hours, though not outside the host's own", async () => {
    const w = world();
    await expect(setDate(at(2))).rejects.toMatchObject({
      code: "COHOST_OUTSIDE_HOURS",
    });
    w.expectNothingWritten();
    w.coverage.availabilityWindowWeekly.rows.find(
      (r) => r.id === "host-weekly",
    )!.localEndMinutes = 570;
    await expect(setDate(OPEN)).resolves.toBeDefined();
  });

  it.each([
    ["not confirmed yet", { outcomeConfirmedAt: null }],
    ["cut short", { outcome: "CUT_SHORT" }],
    ["lost to an outage", { outcome: "PLATFORM_OUTAGE" }],
    ["already refunded", { seatsSettledAt: CONFIRMED }],
  ])("isn't offered for a session %s", async (_label, edit) => {
    const w = world(edit);
    await expect(setDate(OPEN)).rejects.toMatchObject({
      code: "RETIME_NOT_ALLOWED",
    });
    w.expectNothingWritten();
    expect(openNewDateWindow([w.missed], new Date(NOW))).toBeNull();
  });

  it("is given once: a new date missed too has no second one", async () => {
    const w = world();
    await setDate(OPEN);
    Object.assign(w.live()[0], {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeConfirmedAt: at(48),
      seatsSettledAt: null,
      deletedAt: null,
      appointment: { webinarId: "webinar-event" },
    });
    freezeDateAt(at(49).toISOString());
    await expect(
      setDate(new Date(OPEN.getTime() + WEEK)),
    ).rejects.toMatchObject({ code: "RETIME_NOT_ALLOWED" });
    const rows = w.occurrences.rows.filter(
      (r) => r.appointmentId === "webinar",
    );
    expect(openNewDateWindow(rows, at(49))).toBeNull();
  });
});

it("shows the host the same window the server keeps", () => {
  const { missed } = world();
  expect(openNewDateWindow([missed], new Date(NOW))).toEqual({
    offerBy: new Date(CONFIRMED.getTime() + 3 * DAY),
    latestStart: new Date(CONFIRMED.getTime() + 14 * DAY),
  });
  expect(
    openNewDateWindow([missed], new Date(CONFIRMED.getTime() + 3 * DAY)),
  ).toBeNull();
});

describe("a buyer's leave", () => {
  const cutoff = (now: Date) =>
    startCutoffRefusal("webinar", "webinar-event", now);

  it("is open while the confirmed absence waits, though the webinar's time is past", async () => {
    world();
    await expect(cutoff(new Date(NOW))).resolves.toBeNull();
  });

  it.each([
    ["before the confirmation", { outcomeConfirmedAt: null }],
    ["once everyone is refunded", { seatsSettledAt: CONFIRMED }],
    ["when it was cut short", { outcome: "CUT_SHORT" }],
  ])("stays closed %s", async (_label, edit) => {
    world(edit);
    await expect(cutoff(new Date(NOW))).resolves.toMatchObject({
      code: "EVENT_STARTED",
    });
  });

  it("is a full refund until the new webinar starts for who bought before, never for who bought after", async () => {
    const w = world();
    await setDate(OPEN);
    w.live()[0].appointment = { webinarId: "webinar-event" };
    const tx = {
      webinar: {
        findUnique: async () => ({
          retimeDeadlineAt: OPEN,
          appointment: { id: "webinar" },
        }),
      },
      appointmentOccurrence: w.occurrences,
    } as never;
    const free = (joinedAt: Date, now: Date) =>
      inRetimeFreeLeave(tx, "webinar", "webinar-event", joinedAt, now);
    const before = new Date("2026-12-01T00:00:00.000Z");
    const after = new Date(new Date(NOW).getTime() + HOUR);
    const lastMoment = new Date(OPEN.getTime() - 1);
    await expect(free(before, lastMoment)).resolves.toBe(true);
    await expect(free(after, lastMoment)).resolves.toBe(false);
    await expect(cutoff(lastMoment)).resolves.toBeNull();
    await expect(cutoff(OPEN)).resolves.toMatchObject({
      code: "EVENT_STARTED",
    });
  });
});

describe("the refund for everyone", () => {
  const appointment = (rows: Row[]) => ({
    webinarId: "webinar-event",
    occurrences: rows,
  });

  it("is due 3 days after the confirmation when no new date was set", () => {
    const { missed } = world();
    missed.appointment = appointment([missed]);
    const close = CONFIRMED.getTime() + 3 * DAY;
    expect(due(missed, new Date(close - 1))).toBe(false);
    expect(due(missed, new Date(close))).toBe(true);
  });

  it("is due at once when the new date is missed too", async () => {
    const w = world();
    await setDate(OPEN);
    const [again] = w.live();
    Object.assign(again, {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeConfirmedAt: at(48),
      seatsSettledAt: null,
      deletedAt: null,
      appointment: appointment([w.missed, again]),
    });
    expect(due(again, at(48))).toBe(true);
    expect(due(w.missed, new Date(OPEN.getTime() + WEEK))).toBe(false);
  });

  it.each([
    ["cut short", { outcome: "CUT_SHORT" }],
    ["lost to an outage", { outcome: "PLATFORM_OUTAGE" }],
    ["not confirmed", { outcomeConfirmedAt: null }],
    ["a class", { appointment: { webinarId: null, occurrences: [] } }],
  ])("isn't due after 3 days for one %s", (_label, edit) => {
    const { missed } = world(edit);
    expect(due(missed, new Date(CONFIRMED.getTime() + 4 * DAY))).toBe(false);
  });
});
