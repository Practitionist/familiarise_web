/**
 * @vitest-environment node
 */

/**
 * The host adds a free extra session to a sold class and may cancel it before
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
} from "../fixtures/class-move-world.vt";
import {
  addClassExtraSession,
  cancelClassExtraSession,
  readClassExtraSessions,
} from "@/lib/booking/class-extra-session";
import { syncExtraSeats } from "@/lib/booking/extra-session-seats";
import { attendeeClashes } from "@/lib/booking/retime-leave";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import {
  notifyAppointmentBooked,
  notifyAppointmentCancelled,
} from "@/lib/novu/service";
import prisma from "@/lib/prisma";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";
import { HOST } from "../fixtures/draft-hold-world.vt";
import { freezeDateAt } from "../fixtures/frozen-date.vt";
import { memTable, type Row } from "../fixtures/mem-db.vt";

const DAY = 24 * HOUR;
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

const add = (startsAt = TEN, minutes = 60, actorUserId = HOST.userId) =>
  addClassExtraSession({
    hosted,
    startsAt,
    minutes,
    actorUserId,
    viewer: VIEWER,
  });
const cancel = (extraId: string, actorUserId = HOST.userId) =>
  cancelClassExtraSession({ hosted, extraId, actorUserId });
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

describe("what an extra is refused for", () => {
  const refused = async (
    w: ReturnType<typeof world>,
    run: Promise<unknown>,
    code: string,
    words: RegExp,
  ) => {
    const before = w.extras.length;
    await expect(run).rejects.toMatchObject({
      code,
      message: expect.stringMatching(words),
    });
    expect(w.extras).toHaveLength(before);
  };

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
        cancelledBy: "consultant",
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
    await cancelClassExtraSession({
      hosted,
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
  await expect(readClassExtraSessions(prisma, "class")).resolves.toMatchObject({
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
