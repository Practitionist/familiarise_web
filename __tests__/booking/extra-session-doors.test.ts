/**
 * @vitest-environment node
 */

/**
 * The host adds a free extra session to a sold class or mentorship and may cancel it before
 * it starts: who and what is refused, whose calendars hold it, who is told, and
 * that no money, strike or make-up comes of it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorld,
  HOUR,
  hosted,
  OPEN,
  paidSeat,
  VIEWER,
  WEEK,
} from "../fixtures/class-move-world";
import {
  addExtraSession,
  cancelExtraSession,
  moveExtraSession,
  readExtraSessions,
} from "@/lib/booking/extra-session-doors";
import { endExtrasOfPaidBackPlan } from "@/lib/booking/extra-session-end";
import type { ExtraParent } from "@/lib/booking/extra-session-parent";
import { syncExtraSeats } from "@/lib/booking/extra-session-seats";
import { attendeeClashes } from "@/lib/booking/retime-leave";
import { transitionMentorshipRequest } from "@/lib/booking/transitions";
import {
  stageAppointmentCancelledEmail,
  stageAppointmentRescheduledEmail,
} from "@/lib/email/senders/booking";
import {
  notifyAppointmentBooked,
  notifyAppointmentCancelled,
  notifyAppointmentRescheduled,
} from "@/lib/novu/service";
import prisma from "@/lib/prisma";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";
import { HOST } from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";
import { memTable, type Row } from "../fixtures/mem-db";

const DAY = 24 * HOUR;
const PARENT = {
  kind: "class",
  appointmentId: "class",
  organizationId: null,
  eventId: "class-event",
  plan: (hosted as unknown as { cls: { classPlan: ExtraParent["plan"] } }).cls
    .classPlan,
} satisfies ExtraParent;
/** The same booking sold as a mentorship; the fixture's booking keeps its name. */
const PLAN: ExtraParent = { ...PARENT, kind: "mentorship", eventId: "plan-1" };
/** Ten o'clock on the Wednesday of the class's second session, open for host and co-host. */
const TEN = new Date(OPEN.getTime() + WEEK);
const later = (ms: number, from = TEN) => new Date(from.getTime() + ms);

/** A class of four weekly sessions on Wednesday evenings, with the table its extras are written to. */
function world(
  seats = [paidSeat("learner")],
  { sessions = 4, status = "SCHEDULED" } = {},
) {
  const w = buildWorld("weekly", sessions, seats);
  const missed = w.occurrences.rows.findIndex((row) => row.id === "missed");
  if (missed >= 0) w.occurrences.rows.splice(missed, 1);
  const extras: Row[] = [];
  const table = memTable(extras, "extra");
  const create = vi.fn(async ({ data }: { data: Row }) => {
    const { occurrences, ...own } = data as Row & {
      occurrences: { create: Row };
    };
    const n = extras.length + 1;
    const appointment: Row = { id: `extra-${n}`, ...own };
    const occurrence: Row = {
      id: `extra-${n}-session`,
      appointmentId: appointment.id,
      appointment,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      ...occurrences.create,
    };
    w.occurrences.rows.push(occurrence);
    appointment.occurrences = [occurrence];
    extras.push(appointment);
    return { id: appointment.id, occurrences: [occurrence] };
  });
  const cls = { status, schedulingTimezone: "Asia/Kolkata" };
  const parts = {
    appointment: { ...w.tx.appointment, ...table, create },
    class: { findUnique: async () => cls },
  };
  Object.assign(w.tx, parts);
  Object.assign(prisma, parts);
  const copies = (extraId: string) =>
    w.tx.appointmentParticipant.rows
      .filter((row) => row.appointmentId === extraId)
      .map((row) => [row.userId, row.status]);
  return { ...w, extras, cls, copies };
}

const add = (
  startsAt = TEN,
  minutes = 60,
  actorUserId = HOST.userId,
  parent: ExtraParent = PARENT,
) =>
  addExtraSession({
    parent,
    startsAt,
    minutes,
    actorUserId,
    viewer: VIEWER,
  });
const cancel = (extraId: string, parent: ExtraParent = PARENT) =>
  cancelExtraSession({ parent, extraId, actorUserId: HOST.userId });
const told = (notifier: unknown) =>
  vi
    .mocked(notifier as typeof notifyAppointmentBooked)
    .mock.calls.map(([userIds]) => userIds);

beforeEach(() => {
  vi.clearAllMocks();
  freezeDateAt("2026-12-21T08:00:00.000Z");
});
afterEach(() => vi.useRealTimers());

describe("adding an extra session", () => {
  it("makes a linked booking of its own, copies the buyers in and tells them", async () => {
    const w = world([
      paidSeat("asha"),
      paidSeat("ben", { seat: { status: "HELD" } }),
      paidSeat("chen", { seat: { status: "CANCELLED" } }),
    ]);
    await expect(add()).resolves.toEqual({
      extra: {
        id: "extra-1",
        occurrenceId: "extra-1-session",
        ordinal: 1,
        startsAt: TEN,
        endsAt: later(HOUR),
      },
      allowed: 1,
      used: 1,
      attendeesWithClash: 0,
    });
    expect(w.extras[0]).toMatchObject({
      appointmentType: "EXTRA_SESSION",
      extraOfAppointmentId: "class",
      organizationId: null,
    });
    expect(w.occurrences.rows.at(-1)).toMatchObject({
      expertProfileId: HOST.profileId,
      isTentative: false,
    });
    expect(w.copies("extra-1")).toEqual([["asha", "CONFIRMED"]]);
    expect(w.tx.bookingStatusHistory.rows).toEqual([
      expect.objectContaining({
        entity: "OCCURRENCE",
        entityId: "extra-1-session",
        toStatus: "SCHEDULED",
        actorUserId: HOST.userId,
        appointmentId: "extra-1",
        reason: "extra-session-added",
      }),
    ]);
    expect(notifyAppointmentBooked).toHaveBeenCalledTimes(1);
    expect(notifyAppointmentBooked).toHaveBeenCalledWith(
      ["asha"],
      expect.objectContaining({
        appointmentType: "EXTRA_SESSION",
        // The bell opens the class: an extra has no page of its own.
        appointmentId: "class",
        planTitle: "Spanish B1",
        dateTime: TEN.toISOString(),
      }),
      expect.objectContaining({ entityRef: "appointment:extra-1" }),
    );
  });

  it("writes no refund, payment change or system event, and leaves the class's sessions alone", async () => {
    const w = world();
    const sold = structuredClone(
      w.occurrences.rows.map(({ appointment: _a, ...row }) => row),
    );
    await add();
    expect(
      w.occurrences.rows
        .slice(0, sold.length)
        .map(({ appointment: _a, ...row }) => row),
    ).toEqual(sold);
    for (const table of [w.tx.refund, w.tx.systemEvent]) {
      expect(table.rows).toEqual([]);
    }
    expect(w.tx.payment.updateMany).not.toHaveBeenCalled();
  });

  it("tells the host when the organisation's operator added it", async () => {
    world();
    await add(TEN, 60, "operator");
    expect(told(notifyAppointmentBooked)).toEqual([["learner"], [HOST.userId]]);
  });

  it("answers a repeat of the same time with the first extra, and writes nothing", async () => {
    const w = world();
    const first = await add();
    await expect(add()).resolves.toEqual(first);
    expect(w.extras).toHaveLength(1);
    expect(notifyAppointmentBooked).toHaveBeenCalledTimes(1);
  });

  it("warns that a learner is busy then, and still adds it", async () => {
    world([paidSeat("asha"), paidSeat("ben")]);
    vi.mocked(attendeeClashes).mockResolvedValueOnce(["ben"]);
    await expect(add()).resolves.toMatchObject({ attendeesWithClash: 1 });
  });

  it("can follow the end of the class, once it is completed", async () => {
    world(undefined, { status: "COMPLETED", sessions: 2 });
    freezeDateAt("2027-01-01T08:00:00.000Z");
    await expect(
      add(new Date(OPEN.getTime() + 2 * WEEK)),
    ).resolves.toBeTruthy();
  });
});

async function refused(
  w: ReturnType<typeof world>,
  run: Promise<unknown>,
  code: string,
  words: RegExp,
) {
  const before = w.extras.length;
  await expect(run).rejects.toMatchObject({
    code,
    message: expect.stringMatching(words),
  });
  expect(w.extras).toHaveLength(before);
}

describe("what an extra is refused for", () => {
  it.each(["DRAFT", "CANCELLED"])("a class that is %s", async (status) => {
    const w = world(undefined, { status });
    await refused(w, add(), "EXTRA_SESSION_NOT_ALLOWED", /published/);
  });

  it.each([
    ["no learner", []],
    ["only a checkout", [paidSeat("ben", { seat: { status: "HELD" } })]],
  ])("a class with %s", async (_label, seats) => {
    const w = world(seats);
    await refused(w, add(), "EXTRA_SESSION_NOT_ALLOWED", /learner/);
  });

  it("one more on the strength of a make-up, which shares the missed session's number", async () => {
    const w = world();
    w.occurrences.rows.push({
      ...w.occurrences.rows[0],
      id: "missed-1",
      completionStatus: "CANCELLED",
      hostCancelledAt: new Date(),
    });
    await expect(add()).resolves.toMatchObject({ allowed: 1 });
  });

  it("one more than one per four sold sessions", async () => {
    const w = world();
    await add();
    await refused(w, add(later(WEEK)), "EXTRA_SESSIONS_USED_UP", /1 of 1/);
  });

  it.each([
    ["less than 24 hours away", later(-WEEK - 30 * 60_000), 60, /24 hours/],
    ["off the half hour", later(10 * 60_000), 60, /half/i],
    ["more than 14 days after the last", later(5 * WEEK), 60, /14 days/],
    ["longer than the class's sessions", TEN, 90, /60 minutes/],
    ["not a half-hour step", TEN, 45, /half/i],
    ["no length", TEN, 0, /half/i],
  ])("%s", async (_label, startsAt, minutes, words) => {
    const w = world();
    if (_label.startsWith("less")) freezeDateAt("2026-12-22T08:00:00.000Z");
    await refused(w, add(startsAt, minutes), "EVENT_TIME_INVALID", words);
  });

  it("a time outside the host's, or a co-host's, published hours", async () => {
    const w = world();
    await refused(w, add(later(-HOUR / 2)), "COHOST_OUTSIDE_HOURS", /Arjun/);
    await refused(w, add(later(HOUR)), "HOST_OUTSIDE_HOURS", /published/);
  });

  it("a time the host is busy, the class's own sessions included", async () => {
    const w = world();
    const revalidateConflicts = vi.fn(async () => ({ isValid: false }));
    vi.mocked(ScheduleValidationService).mockImplementationOnce(function () {
      return { revalidateConflicts } as never;
    });
    await refused(w, add(), "SCHEDULE_CONFLICT", /calendar/);
    const [, , excluded] = revalidateConflicts.mock.calls[0] as unknown[];
    expect(excluded).toEqual([]);
  });

  it("a time the database says is taken", async () => {
    const w = world();
    vi.mocked(w.tx.appointment as never as { create: typeof vi.fn }).create = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("occurrence_no_confirmed_overlap"),
      ) as never;
    await refused(w, add(), "SCHEDULE_CONFLICT", /calendar/);
  });
});

describe("cancelling an extra session", () => {
  it("gives its place back but not its number, and tells its people the class goes on", async () => {
    const w = world([paidSeat("asha")]);
    await add();
    await expect(cancel("extra-1")).resolves.toEqual({
      extraId: "extra-1",
      allowed: 1,
      used: 0,
    });
    expect(w.occurrences.rows.at(-1)).toMatchObject({
      completionStatus: "CANCELLED",
      deletedAt: new Date(),
    });
    // Not a host miss: nothing that a strike, a make-up or a refund starts from.
    expect(w.occurrences.rows.at(-1)).not.toHaveProperty("hostCancelledAt");
    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      ["asha"],
      expect.objectContaining({
        appointmentType: "EXTRA_SESSION",
        appointmentId: "class",
        cancelledBy: "expert",
        reason: expect.stringContaining("class itself"),
      }),
      expect.objectContaining({
        required: { kind: "CANCELLED_BY_HOST", recipients: ["asha"] },
      }),
    );
    expect(stageAppointmentCancelledEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        appointmentId: "extra-1",
        userIds: ["asha"],
        requiredFor: ["asha"],
        startsAt: TEN,
      }),
    );
    await expect(add(later(WEEK))).resolves.toMatchObject({
      extra: { ordinal: 2 },
      used: 1,
    });
  });

  it("by staff, says staff did it and does not say the class goes on", async () => {
    world([paidSeat("asha")]);
    await add();
    await cancelExtraSession({
      parent: PARENT,
      extraId: "extra-1",
      actorUserId: "admin",
      byStaff: true,
    });
    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      ["asha"],
      expect.objectContaining({ cancelledBy: "system", reason: "MODERATION" }),
      expect.objectContaining({
        required: { kind: "CANCELLED_BY_STAFF", recipients: ["asha"] },
      }),
    );
    expect(stageAppointmentCancelledEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cancelledBy: "Familiarise",
        reason: "Account moderation",
      }),
    );
  });

  it("answers a repeat the same way and tells nobody again", async () => {
    world();
    await add();
    const first = await cancel("extra-1");
    await expect(cancel("extra-1")).resolves.toEqual(first);
    expect(notifyAppointmentCancelled).toHaveBeenCalledTimes(1);
  });

  it("is refused from the moment the extra starts, and for another class's session", async () => {
    const w = world();
    await add();
    freezeDateAt(TEN.toISOString());
    await expect(cancel("extra-1")).rejects.toMatchObject({
      code: "SESSION_NOT_CANCELLABLE",
      message: expect.stringContaining("before it starts"),
    });
    await expect(cancel("class")).rejects.toMatchObject({
      code: "SESSION_NOT_CANCELLABLE",
    });
    w.extras[0].extraOfAppointmentId = "another-class";
    await expect(cancel("extra-1")).rejects.toMatchObject({
      message: expect.stringContaining("isn't part of this class"),
    });
  });
});

describe("whose calendars hold an extra still ahead", () => {
  const sync = (w: ReturnType<typeof world>) =>
    syncExtraSeats(w.tx as never, "class", new Date());

  it("copies in a later joiner, releases a leaver, and brings a returning one back", async () => {
    const w = world([paidSeat("asha")]);
    await add();
    const seats = w.tx.appointmentParticipant.rows;
    seats.push(paidSeat("ben").seat);
    seats[0].status = "REFUNDED";
    await sync(w);
    expect(w.copies("extra-1")).toEqual([
      ["asha", "CANCELLED"],
      ["ben", "CONFIRMED"],
    ]);
    seats[0].status = "CONFIRMED";
    await sync(w);
    await sync(w);
    expect(w.copies("extra-1")).toEqual([
      ["asha", "CONFIRMED"],
      ["ben", "CONFIRMED"],
    ]);
  });

  // Each door that confirms or ends a sold class seat, with how many places in it do.
  it.each([
    ["lib/payments/webhooks/handlers.ts", 1],
    ["lib/payments/checkout/commit/payment-row.ts", 1],
    ["lib/payments/operations/refund-seat.ts", 1],
    ["lib/payments/operations/booking-refund.ts", 2],
    ["lib/booking/seat-leave.ts", 1],
    ["lib/booking/conduct-removal.ts", 1],
    ["lib/booking/dispute-freeze.ts", 1],
    ["lib/moderation/cancel-user-engagements.ts", 1],
  ])("%s keeps the copies in line in its own transaction", (file, places) => {
    const source = readFileSync(join(process.cwd(), file), "utf8");
    expect(source.match(/await syncExtraSeats\(\s*tx,/g)).toHaveLength(places);
  });

  it("leaves a started extra as it was, and reads once for a class with none ahead", async () => {
    const w = world([paidSeat("asha")]);
    await add();
    freezeDateAt(TEN.toISOString());
    w.tx.appointmentParticipant.rows[0].status = "REFUNDED";
    w.tx.appointmentParticipant.findMany.mockClear();
    await sync(w);
    expect(w.copies("extra-1")).toEqual([["asha", "CONFIRMED"]]);
    expect(w.tx.appointmentParticipant.findMany).not.toHaveBeenCalled();
  });
});

it("lists the class's extras in time order with the allowance", async () => {
  world();
  await add();
  await cancel("extra-1");
  await add(later(WEEK), 30);
  await expect(readExtraSessions(prisma, PARENT)).resolves.toMatchObject({
    allowed: 1,
    used: 1,
    longestMinutes: 60,
    extras: [
      { id: "extra-1", ordinal: 1, cancelled: true },
      {
        id: "extra-2",
        ordinal: 2,
        cancelled: false,
        endsAt: later(WEEK + DAY / 48),
      },
    ],
  });
});

describe("moving an extra session", () => {
  const move = (
    startsAt: Date,
    {
      extraId = "extra-1",
      actorUserId = HOST.userId,
      parent = PARENT,
      operationId = null as string | null,
    } = {},
  ) =>
    moveExtraSession({
      parent,
      extraId,
      startsAt,
      actorUserId,
      viewer: VIEWER,
      operationId,
    });

  it("a retry of a move that committed leaves a later move alone and tells nobody", async () => {
    const w = world();
    await add();
    const first = await move(later(WEEK), { operationId: "op-1" });
    await move(TEN, { operationId: "op-2" });
    vi.clearAllMocks();
    const rows = w.tx.bookingStatusHistory.rows.length;
    await expect(
      move(later(WEEK), { operationId: "op-1" }),
    ).resolves.toMatchObject({ extra: first.extra });
    expect(w.occurrences.rows.at(-1)).toMatchObject({ startsAt: TEN });
    expect(w.tx.bookingStatusHistory.rows).toHaveLength(rows);
    expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();
  });

  it("keeps the same extra, its number, length and place, and tells its learners the old and the new time", async () => {
    const w = world([paidSeat("asha"), paidSeat("ben")]);
    await add(TEN, 30);
    vi.mocked(attendeeClashes).mockResolvedValueOnce(["ben"]);
    await expect(move(later(WEEK))).resolves.toEqual({
      extra: {
        id: "extra-1",
        occurrenceId: "extra-1-session",
        ordinal: 1,
        startsAt: later(WEEK),
        endsAt: later(WEEK + HOUR / 2),
      },
      allowed: 1,
      used: 1,
      attendeesWithClash: 1,
    });
    expect(w.extras).toHaveLength(1);
    expect(w.occurrences.rows.at(-1)).toMatchObject({
      startsAt: later(WEEK),
      completionStatus: "SCHEDULED",
      isTentative: false,
      deletedAt: null,
    });
    // The class's own free leave after a move reads this stamp.
    expect(w.occurrences.rows.at(-1)).not.toHaveProperty("movedAt");
    expect(w.tx.bookingStatusHistory.rows.at(-1)).toMatchObject({
      entityId: "extra-1-session",
      actorUserId: HOST.userId,
      reason: expect.stringContaining(TEN.toISOString()),
    });
    // Its own old place is no conflict.
    expect(attendeeClashes).toHaveBeenLastCalledWith(
      expect.anything(),
      "extra-1",
      ["asha", "ben"],
      { startsAt: later(WEEK), endsAt: later(WEEK + HOUR / 2) },
    );
    expect(told(notifyAppointmentRescheduled)).toEqual([["ben"], ["asha"]]);
    expect(notifyAppointmentRescheduled).toHaveBeenCalledWith(
      ["asha"],
      expect.objectContaining({
        appointmentId: "class",
        appointmentType: "EXTRA_SESSION",
        outcome: "MOVED",
        oldDateTime: TEN.toISOString(),
        newDateTime: later(WEEK).toISOString(),
        clash: false,
      }),
      expect.objectContaining({
        required: { kind: "EVENT_MOVED", recipients: ["asha"] },
      }),
    );
    expect(stageAppointmentRescheduledEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        appointmentId: "extra-1",
        userIds: ["asha"],
        requiredFor: ["asha"],
        oldStartsAt: TEN,
        newStartsAt: later(WEEK),
      }),
    );
  });

  it("answers a repeat of the same time the same way and tells nobody again; a move back is told", async () => {
    world();
    await add();
    const first = await move(later(WEEK));
    await expect(move(later(WEEK))).resolves.toEqual(first);
    expect(notifyAppointmentRescheduled).toHaveBeenCalledTimes(1);
    await move(TEN);
    expect(notifyAppointmentRescheduled).toHaveBeenCalledTimes(2);
  });

  it("tells the host when the organisation's operator moved it", async () => {
    world();
    await add();
    await move(later(WEEK), { actorUserId: "operator" });
    expect(told(notifyAppointmentRescheduled)).toEqual([
      ["learner"],
      [HOST.userId],
    ]);
  });

  /** One extra at TEN; a refused move leaves it there and tells nobody. */
  async function stays(
    w: ReturnType<typeof world>,
    run: Promise<unknown>,
    code: string,
    words: RegExp,
  ) {
    await refused(w, run, code, words);
    expect(w.occurrences.rows.at(-1)).toMatchObject({ startsAt: TEN });
    expect(notifyAppointmentRescheduled).not.toHaveBeenCalled();
  }

  it("needs 24 hours before the old time as well as before the new one", async () => {
    const w = world();
    await add();
    freezeDateAt("2026-12-22T08:00:00.000Z");
    await stays(w, move(later(-WEEK - HOUR / 2)), "EVENT_TIME_INVALID", /24/);
    freezeDateAt(later(-DAY + 60_000).toISOString());
    await stays(w, move(later(WEEK)), "RETIME_NOT_ALLOWED", /24 hours away/);
  });

  it("keeps the limits of adding: 14 days, published hours, free calendars", async () => {
    const w = world();
    await add();
    const limits = [
      [later(5 * WEEK), "EVENT_TIME_INVALID", /14 days/],
      [later(HOUR), "HOST_OUTSIDE_HOURS", /published/],
      [later(-HOUR / 2), "COHOST_OUTSIDE_HOURS", /Arjun/],
    ] as const;
    for (const [startsAt, code, words] of limits) {
      await stays(w, move(startsAt), code, words);
    }
    const revalidateConflicts = vi.fn(async () => ({ isValid: false }));
    vi.mocked(ScheduleValidationService).mockImplementationOnce(function () {
      return { revalidateConflicts } as never;
    });
    await stays(w, move(later(WEEK)), "SCHEDULE_CONFLICT", /calendar/);
    const [, , excluded] = revalidateConflicts.mock.calls[0] as unknown[];
    expect(excluded).toEqual(["extra-1"]);
  });

  it("a time the database says is taken", async () => {
    const w = world();
    await add();
    w.occurrences.updateManyAndReturn.mockRejectedValueOnce(
      new Error("occurrence_no_confirmed_overlap"),
    );
    await stays(w, move(later(WEEK)), "SCHEDULE_CONFLICT", /calendar/);
  });

  it("is refused for a cancelled extra, for another class's, and on a class that is cancelled", async () => {
    const w = world();
    await add();
    w.cls.status = "CANCELLED";
    await stays(w, move(later(WEEK)), "EXTRA_SESSION_NOT_ALLOWED", /published/);
    w.cls.status = "SCHEDULED";
    await stays(
      w,
      move(later(WEEK), { extraId: "extra-9" }),
      "RETIME_NOT_ALLOWED",
      /isn't part of this class/,
    );
    await cancel("extra-1");
    await stays(w, move(later(WEEK)), "RETIME_NOT_ALLOWED", /cancelled/);
  });
});

describe("a mentorship's extra sessions", () => {
  /** Ten sessions sold, two of them refunded by support, on a plan that ends a week after TEN. */
  function planWorld(over: Row = {}, payment: Row = {}) {
    const w = world([paidSeat("asha", { payment })]);
    const plan: Row = {
      id: "plan-1",
      status: "APPROVED",
      sessionsTotal: 10,
      sessionsRefunded: 2,
      planEndsAt: later(WEEK),
      mentorshipPlan: { totalSessions: 10, sessionDurationInHours: 1 },
      appointment: { id: "class", occurrences: [] },
      ...over,
    };
    const table = memTable([plan]);
    const parts = {
      mentorship: { ...table, findUniqueOrThrow: table.findUnique },
    };
    Object.assign(w.tx, parts);
    // This learner is not an expert.
    Object.assign(prisma, parts, {
      expertProfile: { findMany: async () => [] },
    });
    return { ...w, plan };
  }
  const addTo = (startsAt = TEN, minutes = 60) =>
    add(startsAt, minutes, HOST.userId, PLAN);

  it("are one for every four sessions sold and not refunded, and only the plan's learner is told", async () => {
    const w = planWorld();
    await expect(addTo()).resolves.toMatchObject({ allowed: 2, used: 1 });
    await expect(addTo(later(WEEK))).resolves.toMatchObject({ used: 2 });
    await refused(
      w,
      addTo(later(2 * WEEK)),
      "EXTRA_SESSIONS_USED_UP",
      /plan has used 2 of 2/,
    );
    expect(w.copies("extra-1")).toEqual([["asha", "CONFIRMED"]]);
    expect(told(notifyAppointmentBooked)).toEqual([["asha"], ["asha"]]);
  });

  it("run up to 14 days after the plan ends, also once it is over", async () => {
    const w = planWorld({ status: "COMPLETED" });
    await expect(addTo(later(3 * WEEK))).resolves.toBeTruthy();
    await refused(
      w,
      addTo(later(4 * WEEK)),
      "EVENT_TIME_INVALID",
      /14 days.*plan/,
    );
  });

  it("keep to the plan's usual length and the expert's own hours; a co-host's hours don't count", async () => {
    const w = planWorld();
    await refused(w, addTo(TEN, 90), "EVENT_TIME_INVALID", /60 minutes/);
    await refused(w, addTo(later(HOUR)), "HOST_OUTSIDE_HOURS", /published/);
    await expect(addTo(later(-HOUR / 2))).resolves.toBeTruthy();
  });

  it("are refused when the learner is busy then, without saying with what", async () => {
    const w = planWorld();
    vi.mocked(attendeeClashes).mockResolvedValueOnce(["asha"]);
    await refused(
      w,
      addTo(),
      "SCHEDULE_CONFLICT",
      /^Your learner already has another booking at that time\./,
    );
  });

  it("move under the plan's own limits, and not onto the learner's other booking", async () => {
    const w = planWorld();
    await addTo();
    const move = (startsAt: Date) =>
      moveExtraSession({
        parent: PLAN,
        extraId: "extra-1",
        startsAt,
        actorUserId: HOST.userId,
      });
    vi.mocked(attendeeClashes).mockResolvedValueOnce(["asha"]);
    await refused(w, move(later(WEEK)), "SCHEDULE_CONFLICT", /Your learner/);
    await refused(w, move(later(4 * WEEK)), "EVENT_TIME_INVALID", /14 days/);
    await expect(move(later(WEEK))).resolves.toMatchObject({
      extra: { id: "extra-1", ordinal: 1 },
      used: 1,
    });
    expect(told(notifyAppointmentRescheduled)).toEqual([["asha"]]);
  });

  it.each(["PENDING", "CANCELLED", "EXPIRED"])(
    "are refused on a plan that is %s",
    async (status) => {
      const w = planWorld({ status });
      await refused(w, addTo(), "EXTRA_SESSION_NOT_ALLOWED", /under way/);
    },
  );

  it.each([
    [
      "went back in full",
      { refunds: [{ amountPaise: 400_000, status: "SUCCEEDED" }] },
    ],
    ["was lost to the bank", { disputes: [{ id: "dispute-1" }] }],
  ])("are refused once the payment %s", async (_label, payment) => {
    const w = planWorld({}, payment);
    await refused(w, addTo(), "EXTRA_SESSION_NOT_ALLOWED", /went back/);
  });

  it("are refused while the payment is disputed", async () => {
    const w = planWorld();
    w.tx.dispute.rows.push({
      status: "UNDER_REVIEW",
      payment: { appointmentId: "class" },
    });
    await refused(w, addTo(), "EXTRA_SESSION_NOT_ALLOWED", /dispute/i);
  });

  it("say on a cancel that the plan goes on, and give the place back", async () => {
    planWorld();
    await addTo();
    await expect(cancel("extra-1", PLAN)).resolves.toMatchObject({ used: 0 });
    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      ["asha"],
      expect.objectContaining({
        reason: "The plan itself goes ahead as planned",
      }),
      expect.anything(),
    );
  });

  it("are cancelled once the plan's money went back, and the learner and the expert are told", async () => {
    const w = planWorld({ status: "COMPLETED" });
    await addTo();
    const { rows } = w.tx.appointmentParticipant;
    rows[0].status = "REFUNDED";
    const paidBack = () =>
      endExtrasOfPaidBackPlan(w.tx as never, "class", { at: new Date() });
    vi.spyOn(w.tx.appointment, "findUnique").mockResolvedValue({
      id: "class",
      organizationId: null,
      class: null,
      mentorship: { id: "plan-1", mentorshipPlan: PLAN.plan },
    } as never);
    await paidBack();
    expect(w.occurrences.rows.at(-1)).toMatchObject({
      completionStatus: "CANCELLED",
    });
    expect(w.occurrences.rows.at(-1)).not.toHaveProperty("hostCancelledAt");
    expect(told(notifyAppointmentCancelled)).toEqual([["asha"], [HOST.userId]]);
    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      ["asha"],
      expect.objectContaining({
        cancelledBy: "system",
        reason: "The payment for the plan went back",
      }),
      expect.objectContaining({
        required: { kind: "CANCELLED_BY_STAFF", recipients: ["asha"] },
      }),
    );
    expect(stageAppointmentCancelledEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userIds: ["asha"], startsAt: TEN }),
    );
    // Nothing is left ahead, so a second refund tells nobody again.
    await paidBack();
    expect(notifyAppointmentCancelled).toHaveBeenCalledTimes(2);
  });

  // Every place where a plan's payment can go back in full, or be lost to the bank.
  it.each([
    ["lib/payments/operations/refund-seat.ts", 1],
    ["lib/payments/operations/booking-refund.ts", 2],
    ["lib/booking/dispute-freeze.ts", 1],
  ])("%s ends them in its own transaction", (file, places) => {
    const source = readFileSync(join(process.cwd(), file), "utf8");
    expect(source.match(/await endExtrasOfPaidBackPlan\(\s*tx,/g)).toHaveLength(
      places,
    );
  });

  it.each([
    ["CANCELLED", "CANCELLED"],
    ["EXPIRED", "CANCELLED"],
    ["COMPLETED", "SCHEDULED"],
  ] as const)("on a plan that becomes %s are %s", async (to, extra) => {
    const w = planWorld();
    await addTo();
    await transitionMentorshipRequest(w.tx as never, {
      where: { id: "plan-1" },
      to,
      reason: "test",
    });
    expect(w.plan.status).toBe(to);
    expect(w.occurrences.rows.at(-1)).toMatchObject({
      completionStatus: extra,
    });
  });
});
