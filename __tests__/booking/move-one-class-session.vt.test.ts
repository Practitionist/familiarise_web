/**
 * @vitest-environment node
 */

/**
 * The host moves chosen sessions of a sold class: old and new time told at
 * once, all or nothing, each session once, inside the host's and every
 * co-host's hours, with no cancel, no strike and no whole-class free leave.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  at,
  buildWorld,
  hosted,
  OPEN,
  paidSeat,
  VIEWER,
  WEEK,
} from "../fixtures/class-move-world.vt";
import { moveClassSessions } from "@/lib/booking/class-session-move";
import { attendeeClashes, extendRetimeLeave } from "@/lib/booking/retime-leave";
import { stageAppointmentRescheduledEmail } from "@/lib/email/senders/booking";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import {
  COHOST,
  eventAppointment,
  HOST,
} from "../fixtures/draft-hold-world.vt";
import type { Row } from "../fixtures/mem-db.vt";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";
import { freezeDateAt } from "../fixtures/frozen-date.vt";

const session = (n: number) => `class-session-${n}`;
const oldStart = (n: number) =>
  new Date(OPEN.getTime() + (n - 1) * WEEK + 8 * 3_600_000);
/** Session `n` to ten o'clock on its own Wednesday, or `hours` later. */
const tenOf = (n: number, hours = 0) =>
  new Date(OPEN.getTime() + (n - 1) * WEEK + hours * 3_600_000);
const move = (...moves: [n: number, startsAt: Date][]) =>
  moveClassSessions({
    hosted,
    moves: moves.map(([n, startsAt]) => ({
      occurrenceId: session(n),
      startsAt,
    })),
    actorUserId: HOST.userId,
    viewer: VIEWER,
  });
const world = (seats = [paidSeat("learner")]) => buildWorld("weekly", 4, seats);
const rowOf = (w: ReturnType<typeof world>, n: number) =>
  w.occurrences.rows.find((row) => row.id === session(n));
const bells = () =>
  vi.mocked(notifyAppointmentRescheduled, { deep: true }).mock.calls;

beforeEach(() => {
  vi.clearAllMocks();
  freezeDateAt("2026-12-21T08:00:00.000Z");
});
afterEach(() => vi.useRealTimers());

describe("what a move changes", () => {
  it("moves only session 3 of 4, keeps its row and number, and opens no whole-class leave", async () => {
    const w = world();
    await expect(move([3, tenOf(3)])).resolves.toEqual({
      moved: [{ occurrenceId: session(3), from: oldStart(3), to: tenOf(3) }],
      attendeesWithClash: 0,
    });
    expect([1, 2, 3, 4].map((n) => rowOf(w, n)?.startsAt)).toEqual([
      oldStart(1),
      oldStart(2),
      tenOf(3),
      oldStart(4),
    ]);
    expect(rowOf(w, 3)).toMatchObject({
      ordinal: 3,
      completionStatus: "SCHEDULED",
      hostCancelledAt: null,
      isTentative: false,
    });
    expect(rowOf(w, 3)?.movedAt ?? null).toBeNull();
    expect(extendRetimeLeave).not.toHaveBeenCalled();
  });

  it("records the old time and the actor on the session's own history", async () => {
    const w = world();
    await move([3, tenOf(3)]);
    expect(w.tx.bookingStatusHistory.rows).toEqual([
      expect.objectContaining({
        entity: "OCCURRENCE",
        entityId: session(3),
        actorUserId: HOST.userId,
        createdAt: new Date(),
        reason: `Host moved this session from ${oldStart(3).toISOString()}`,
      }),
    ]);
  });

  it("moves two sessions onto each other's old times in one go", async () => {
    const w = world();
    w.coverage.availabilityWindowWeekly.rows.forEach((row) =>
      Object.assign(row, { localStartMinutes: 1020, localEndMinutes: 1200 }),
    );
    await move([2, oldStart(3)], [3, oldStart(2)]);
    expect(rowOf(w, 2)?.startsAt).toEqual(oldStart(3));
    expect(rowOf(w, 3)?.startsAt).toEqual(oldStart(2));
  });
});

describe("one notice", () => {
  it("lists every move, with the bell and the email both required", async () => {
    world();
    await move([2, tenOf(2)], [3, tenOf(3)]);
    expect(bells()).toHaveLength(1);
    const [recipients, payload, options] = bells()[0];
    expect(recipients).toEqual(["learner"]);
    expect(payload).toMatchObject({
      outcome: "MOVED",
      onlySessions: true,
      shareBack: true,
      moves: [2, 3].map((n) => ({
        from: oldStart(n).toISOString(),
        to: tenOf(n).toISOString(),
      })),
    });
    expect(payload).not.toHaveProperty("leaveBy", expect.anything());
    expect(options).toMatchObject({
      required: { recipients: ["learner"] },
    });
    expect(stageAppointmentRescheduledEmail).toHaveBeenCalledTimes(1);
    expect(stageAppointmentRescheduledEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        onlySessions: true,
        shareBack: true,
        requiredFor: ["learner"],
      }),
    );
  });

  it("offers the share only to a seat that paid and holds the session, and flags a clash only to the learner who has it", async () => {
    world([
      paidSeat("learner"),
      paidSeat("busy"),
      paidSeat("free", {
        payment: {
          paymentIntent: "free_seat",
          amountPaise: 0,
          originalAmountPaise: 0,
        },
      }),
      paidSeat("without-3", { seat: { sessionsSold: [4] } }),
    ]);
    vi.mocked(attendeeClashes, { deep: true }).mockResolvedValue(["busy"]);
    await expect(move([3, tenOf(3)])).resolves.toMatchObject({
      attendeesWithClash: 1,
    });
    expect(
      bells().map(([to, payload]) => [
        to,
        payload.shareBack ?? false,
        payload.clash,
      ]),
    ).toEqual([
      [["busy"], true, true],
      [["learner"], true, false],
      [["free", "without-3"], false, false],
    ]);
    vi.mocked(attendeeClashes, { deep: true }).mockResolvedValue([]);
  });
});

describe("no share is promised that the page and the door would refuse", () => {
  const refund = (dedupeKey: string, amountPaise: number) => ({
    dedupeKey,
    amountPaise,
    status: "SUCCEEDED",
    metadata: null,
  });
  it.each<[string, Row, Row[]]>([
    [
      "a payment already refunded in full",
      { refunds: [refund("ops:x", 400_000)] },
      [],
    ],
    [
      "a session they already took back",
      { refunds: [refund("occ:class-session-3:pay:pay-refused", 100_000)] },
      [],
    ],
    [
      "a session whose refund is owed and not sent yet",
      { refundOwedKey: "occ:class-session-3:pay:pay-refused" },
      [],
    ],
    [
      "a payment under an open bank dispute",
      {},
      [{ id: "dispute-1", paymentId: "pay-refused", status: "NEEDS_RESPONSE" }],
    ],
  ])("to a learner with %s", async (_label, payment, disputes) => {
    const { tx } = world([
      paidSeat("learner"),
      paidSeat("refused", { payment }),
    ]);
    tx.dispute.rows.push(...disputes);

    await move([3, tenOf(3)]);

    expect(
      bells().map(([to, payload]) => [to, payload.shareBack ?? false]),
    ).toEqual([
      [["learner"], true],
      [["refused"], false],
    ]);
  });
});

describe("refusals, which write nothing and tell nobody", () => {
  const nothing = { code: "RETIME_NOT_ALLOWED" };
  it.each([
    [
      "a new time under 24 hours away",
      () => move([3, new Date("2026-12-22T07:30:00.000Z")]),
      {
        code: "EVENT_TIME_INVALID",
        message: "Pick a start time at least 24 hours from now.",
      },
    ],
    [
      "a time outside the host's own hours",
      () => move([3, tenOf(3, 1)]),
      {
        code: "HOST_OUTSIDE_HOURS",
        message:
          "Your published hours don't cover Wed 6 Jan, 11:00 AM. Pick another time.",
      },
    ],
    [
      "a time outside a co-host's hours",
      () => move([3, tenOf(3, -1)]),
      {
        code: "COHOST_OUTSIDE_HOURS",
        message:
          "Arjun Mehta's published hours don't cover Wed 6 Jan, 9:00 AM. Pick another time.",
      },
    ],
    [
      "two moved sessions that overlap",
      () => move([2, tenOf(3)], [3, tenOf(3, 0.5)]),
      { code: "EVENT_TIME_INVALID" },
    ],
    [
      "the same session twice",
      () => move([3, tenOf(3)], [3, tenOf(4)]),
      { code: "EVENT_TIME_INVALID" },
    ],
    [
      "its own current time",
      () => move([3, oldStart(3)]),
      {
        code: "EVENT_TIME_INVALID",
        message: "This session is already at that time. Pick another.",
      },
    ],
    ["a session that is not in the class", () => move([9, tenOf(3)]), nothing],
    [
      "one bad time in a list of two",
      () => move([2, tenOf(2)], [3, tenOf(3, 4)]),
      { code: "COHOST_OUTSIDE_HOURS" },
    ],
  ])("%s", async (_what, attempt, refusal) => {
    const w = world();
    await expect(attempt()).rejects.toMatchObject(refusal);
    w.expectNothingWritten();
  });

  it("a session under 24 hours away, and one exactly 24 hours away is allowed", async () => {
    const w = world();
    vi.setSystemTime(new Date(oldStart(1).getTime() - 24 * 3_600_000 + 1));
    await expect(move([1, tenOf(2)])).rejects.toMatchObject({
      ...nothing,
      message:
        "A session can only move while it is at least 24 hours away. Cancel it and schedule a make-up instead.",
    });
    w.expectNothingWritten();
    vi.setSystemTime(new Date(oldStart(1).getTime() - 24 * 3_600_000));
    await expect(move([1, tenOf(2)])).resolves.toBeDefined();
  });

  it("a make-up, and a cancelled session", async () => {
    const w = world();
    Object.assign(w.occurrences.rows.find((row) => row.id === "missed") ?? {}, {
      ordinal: 3,
    });
    await expect(move([3, tenOf(3)])).rejects.toMatchObject({
      ...nothing,
      message: "A make-up can't be moved. Cancel it and schedule another one.",
    });
    Object.assign(rowOf(w, 2) ?? {}, { completionStatus: "CANCELLED" });
    await expect(move([2, tenOf(2)])).rejects.toMatchObject(nothing);
    w.expectNothingWritten();
  });

  it("a class nobody has bought answers with Timings", async () => {
    const w = world([]);
    await expect(move([3, tenOf(3)])).rejects.toMatchObject({
      code: "USE_TIMINGS",
    });
    w.expectNothingWritten();
  });

  it("a class that is no longer published", async () => {
    const w = world();
    w.tx.class.findUnique = async () => ({
      status: "CANCELLED",
      schedulingTimezone: "Asia/Kolkata",
    });
    await expect(move([3, tenOf(3)])).rejects.toMatchObject(nothing);
    w.expectNothingWritten();
  });

  it("a time the host is busy, and a time a co-host is busy", async () => {
    const w = world();
    vi.mocked(ScheduleValidationService).mockImplementationOnce(function () {
      return { revalidateConflicts: async () => ({ isValid: false }) } as never;
    });
    await expect(move([3, tenOf(3)])).rejects.toMatchObject({
      code: "SCHEDULE_CONFLICT",
      message: "That time conflicts with another session on your calendar.",
    });
    w.occurrences.rows.push(
      ...(eventAppointment({
        id: "own-class",
        status: "SCHEDULED",
        host: COHOST,
        sessions: [{ startsAt: tenOf(3), endsAt: tenOf(3, 1) }],
      }).occurrences as Row[]),
    );
    await expect(move([3, tenOf(3)])).rejects.toMatchObject({
      code: "SCHEDULE_CONFLICT",
      message: "Co-host(s) unavailable at the selected time: Arjun Mehta",
    });
    expect(rowOf(w, 3)?.startsAt).toEqual(oldStart(3));
    expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();
  });

  it("a third session on one day", async () => {
    const w = world();
    Object.assign(rowOf(w, 4) ?? {}, {
      startsAt: tenOf(3, 9),
      endsAt: tenOf(3, 10),
    });
    await expect(move([2, tenOf(3)])).rejects.toMatchObject({
      code: "EVENT_TIME_INVALID",
      message: expect.stringContaining("at most 2 times a day"),
    });
    expect(rowOf(w, 2)?.startsAt).toEqual(oldStart(2));
    expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();
  });
});

describe("once per session", () => {
  it("refuses a second move of a session, while another session still moves", async () => {
    world();
    await move([3, tenOf(3)]);
    await expect(move([3, tenOf(4)])).rejects.toMatchObject({
      code: "RETIME_NOT_ALLOWED",
      message:
        "This session was already moved once. Cancel it and schedule a make-up instead.",
    });
    await expect(move([2, tenOf(2)])).resolves.toBeDefined();
  });

  it("lets a session the whole-series move already moved go once more", async () => {
    const w = world();
    Object.assign(rowOf(w, 3) ?? {}, {
      movedAt: new Date("2026-12-10T00:00:00.000Z"),
    });
    w.tx.bookingStatusHistory.rows.push({
      entity: "OCCURRENCE",
      entityId: session(3),
      reason: "Moved to a new time",
      createdAt: new Date("2026-12-10T00:00:00.000Z"),
    });
    await expect(move([3, tenOf(3)])).resolves.toBeDefined();
  });

  it("answers the same request again with the first answer, writing and sending nothing", async () => {
    const w = world();
    const first = await move([2, tenOf(2)], [3, tenOf(3)]);
    vi.clearAllMocks();
    // Even once the moved session is under 24 hours away.
    vi.setSystemTime(new Date(tenOf(2).getTime() - 3_600_000));
    await expect(move([2, tenOf(2)], [3, tenOf(3)])).resolves.toEqual(first);
    expect(w.tx.bookingStatusHistory.create).not.toHaveBeenCalled();
    expect(w.occurrences.updateManyAndReturn).not.toHaveBeenCalled();
    expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();
    expect(stageAppointmentRescheduledEmail).not.toHaveBeenCalled();
  });
});

it("refuses hours the host closed after the picker loaded", async () => {
  const w = world();
  w.beforeWrite.mockImplementation(() => {
    const rows = w.coverage.availabilityWindowWeekly.rows;
    rows.splice(
      rows.findIndex((row) => row.id === "host-weekly"),
      1,
    );
  });
  await expect(move([3, tenOf(3)])).rejects.toMatchObject({
    code: "HOST_OUTSIDE_HOURS",
  });
  w.expectNothingWritten();
});

it("keeps every session that did not move out of the answer", async () => {
  world();
  const { moved } = await move([1, at(0)]);
  expect(moved).toHaveLength(1);
});
