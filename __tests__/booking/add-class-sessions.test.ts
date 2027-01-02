/**
 * @vitest-environment node
 */

/**
 * The host gives a sold class's undated sessions their dates: at least 7 days
 * ahead, never more than was sold, before the class ends, all or none. A
 * learner already busy then may give that session back for 48 hours.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorld,
  hosted,
  OPEN,
  paidSeat,
  VIEWER,
  WEEK,
} from "../fixtures/class-move-world";
const refundBookingPayment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (args: unknown) => refundBookingPayment(args),
}));

import prisma from "@/lib/prisma";
import { undatedSoldNumbers } from "@/lib/appointments/class-progress";
import { addClassSessions } from "@/lib/booking/class-session-add";
import {
  giveUpMovedSession,
  readSeatAddedSessions,
} from "@/lib/booking/moved-session-share";
import { attendeeClashes } from "@/lib/booking/retime-leave";
import { readSeatOrder } from "@/lib/booking/seat-session-refund";
import { stageClassDatesAddedEmails } from "@/lib/email/senders/booking";
import { stageBell } from "@/lib/novu/stage-bell";
import { HOST } from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";

const HOUR = 3_600_000;
const UNIT = 100_000;
/** Ten o'clock on the Wednesday `weeks` after the first session's. */
const week = (weeks: number, hours = 0) =>
  new Date(OPEN.getTime() + weeks * WEEK + hours * HOUR);
const FIFTH = week(4);
const SIXTH = week(5);

/** A class sold for `sold` sessions, four of them dated, ending after its seventh Wednesday. */
function world(
  sold = 6,
  cls: Record<string, unknown> = {},
  learners: string[] = ["learner"],
) {
  const built = buildWorld(
    "weekly",
    4,
    learners.map((id) =>
      paidSeat(id, {
        seat: {
          sessionsSold: Array.from({ length: sold }, (_, i) => i + 1),
          payment: { paymentStatus: "SUCCEEDED" },
        },
        payment: { amountPaise: sold * UNIT },
      }),
    ),
  );
  const row = {
    status: "SCHEDULED",
    schedulingTimezone: "Asia/Kolkata",
    schedulingPeriodEndsAt: week(6, 12),
    promisedTimes: [] as number[],
    classPlan: { expertProfileId: HOST.profileId, organizationId: null },
    ...cls,
  };
  Object.assign(built.tx.class, { findUnique: async () => row });
  return built;
}
const add = (
  starts: Date[],
  as: { actorUserId?: string; stillHost?: () => Promise<boolean> } = {},
) =>
  addClassSessions({
    hosted,
    starts,
    actorUserId: HOST.userId,
    viewer: VIEWER,
    stillHost: async () => true,
    ...as,
  });
const added = (w: ReturnType<typeof world>) =>
  w.occurrences.rows.filter(
    (row) => Number(row.ordinal) > 4 && row.ordinal !== 90,
  );
const busyAt = (...starts: Date[]) =>
  vi
    .mocked(attendeeClashes)
    .mockImplementation(async (_db, _id, userIds, { startsAt }) =>
      starts.some((s) => s.getTime() === startsAt.getTime())
        ? userIds.filter((id) => id === "learner")
        : [],
    );
const bellPayloads = () =>
  vi.mocked(stageBell).mock.calls.map(([, bell]) => bell);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(attendeeClashes).mockImplementation(async () => []);
  freezeDateAt("2026-12-21T08:00:00.000Z");
});
afterEach(() => vi.useRealTimers());

describe("the dates", () => {
  it("take the undated numbers in date order, with the class's session length", async () => {
    const w = world();
    await expect(add([SIXTH, FIFTH])).resolves.toMatchObject({
      added: [
        { ordinal: 5, startsAt: FIFTH },
        { ordinal: 6, startsAt: SIXTH },
      ],
      attendeesWithClash: 0,
    });
    expect(added(w)).toMatchObject([
      { ordinal: 5, startsAt: FIFTH, endsAt: week(4, 1), isTentative: false },
      { ordinal: 6, startsAt: SIXTH, endsAt: week(5, 1), isTentative: false },
    ]);
  });

  it.each([
    [
      "more dates than sold sessions left",
      [FIFTH, SIXTH],
      5,
      "CLASS_DATES_FULL",
    ],
    ["a class with every session dated", [FIFTH], 4, "CLASS_DATES_FULL"],
    ["a date six days ahead", [week(0, 96)], 6, "EVENT_TIME_INVALID"],
    ["two dates that overlap", [FIFTH, week(4, 0.5)], 6, "EVENT_TIME_INVALID"],
  ])("refuses %s and writes nothing", async (_case, starts, sold, code) => {
    const w = world(sold);
    await expect(add(starts)).rejects.toMatchObject({ code });
    expect(added(w)).toEqual([]);
    expect(stageBell).not.toHaveBeenCalled();
  });

  it("refuses a date after the class's end, naming the end", async () => {
    world(6, { schedulingPeriodEndsAt: week(4, 12) });
    await expect(add([FIFTH, SIXTH])).rejects.toMatchObject({
      code: "EVENT_TIME_INVALID",
      message:
        "This class ends on Wed 20 Jan 2027, 10:00 PM. Pick dates before that.",
    });
  });

  it("refuses when the plan's expert may no longer hold sessions for the organisation", async () => {
    const w = world(6, {
      classPlan: { expertProfileId: HOST.profileId, organizationId: "org" },
    });
    Object.assign(w.tx, {
      orgMembership: { count: async () => 0, findFirst: async () => null },
    });
    await expect(
      add([FIFTH], { actorUserId: "org-admin" }),
    ).rejects.toMatchObject({ code: "NOT_ACTIVE_ORG_EXPERT" });
  });

  it("keeps organisation staff inside the expert's open hours, not the expert", async () => {
    // Eleven to noon: the co-host is open, the host only until half past.
    const late = week(4, 1);
    world();
    await expect(
      add([late], { actorUserId: "org-admin" }),
    ).rejects.toMatchObject({ code: "HOST_OUTSIDE_HOURS" });
    await expect(add([late])).resolves.toMatchObject({
      added: [{ ordinal: 5 }],
    });
  });

  it("writes nothing for someone who lost the role while waiting", async () => {
    const w = world();
    await expect(
      add([FIFTH], { stillHost: async () => false }),
    ).resolves.toBeNull();
    expect(added(w)).toEqual([]);
  });

  it("answers the same list again as the first time and adds nothing", async () => {
    const w = world(5);
    const first = await add([FIFTH]);
    await expect(add([FIFTH])).resolves.toEqual(first);
    expect(added(w)).toHaveLength(1);
  });

  it("never offers a number a missed session holds", () => {
    expect(
      undatedSoldNumbers(
        [{ sessionsSold: [3, 4, 5] }, { sessionsSold: [1, 2, 3, 4, 5, 6] }],
        [1, 2, 3, 5].map((ordinal) => ({ ordinal })),
      ),
    ).toEqual([4, 6]);
  });
});

describe("the notice", () => {
  it("names every date to everyone, and its own clash and deadline only to the learner it hits", async () => {
    world(6, {}, ["learner", "other"]);
    busyAt(SIXTH);
    await expect(add([FIFTH, SIXTH])).resolves.toMatchObject({
      attendeesWithClash: 1,
    });
    const [hit, free] = ["learner", "other"].map((id) =>
      bellPayloads().find((bell) => bell.recipients.includes(id)),
    );
    expect(hit?.payload).toMatchObject({
      dates: expect.stringMatching(/20 Jan 2027.*; .*27 Jan 2027/),
      clashes: expect.stringMatching(/^(?!.*20 Jan).*27 Jan 2027/),
      giveBackBy: expect.stringContaining("23 Dec 2026"),
    });
    expect(free?.payload).toMatchObject({ clashes: "", giveBackBy: "" });
    expect(hit?.required).toBe("SERIES_MOVED");
    expect(stageClassDatesAddedEmails).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userIds: ["learner"],
        dates: [FIFTH, SIXTH],
        clashes: [SIXTH],
      }),
    );
  });
});

it("names a date outside the promised days, with its deadline, to every learner", async () => {
  // The class promises Mondays; the date is a Wednesday.
  world(6, { promisedTimes: [1440 + 600] }, ["learner", "other"]);
  await add([FIFTH]);
  const bell = bellPayloads().find((b) => b.recipients.includes("other"));
  expect(bell?.payload).toMatchObject({
    clashes: "",
    outsideDays: expect.stringContaining("20 Jan 2027"),
    giveBackBy: expect.stringContaining("23 Dec 2026"),
  });
  expect(stageClassDatesAddedEmails).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ clashes: [], outsideDays: [FIFTH] }),
  );
});

it("tells a late joiner only of the sessions they bought", async () => {
  const w = world(6, {}, ["learner", "late"]);
  const late = w.tx.appointmentParticipant.rows.find(
    (row) => row.userId === "late",
  );
  Object.assign(late!, { sessionsSold: [6] });
  await add([FIFTH, SIXTH]);
  const bell = bellPayloads().find((b) => b.recipients.includes("late"));
  expect(bell?.payload.dates).toMatch(/^(?!.*20 Jan).*27 Jan 2027/);
});

describe("giving a session back", () => {
  const offers = async () =>
    readSeatAddedSessions(
      prisma,
      "class",
      await readSeatOrder(prisma, "class", "learner"),
    );
  const giveBack = (occurrenceId: string) =>
    giveUpMovedSession({
      appointmentId: "class",
      occurrenceId,
      userId: "learner",
      shown: { amountPaise: UNIT, credit: false },
    });

  it("offers each clashing session its own share, once each, and no other", async () => {
    world(7);
    busyAt(FIFTH, SIXTH);
    await add([FIFTH, SIXTH, week(6)]);
    const open = await offers();
    const share = { amountPaise: UNIT, credit: false, taken: null };
    expect(open).toMatchObject([
      { ordinal: 5, share },
      { ordinal: 6, share },
      { ordinal: 7, giveBackUntil: null, share: null },
    ]);
    refundBookingPayment.mockResolvedValue({ refundId: "refund-1" });
    await giveBack(open[0].occurrenceId);
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaise: UNIT,
        keepSeat: true,
        dedupeKey: expect.stringContaining(open[0].occurrenceId),
      }),
    );
    await expect(giveBack(open[2].occurrenceId)).rejects.toMatchObject({
      code: "MOVED_SHARE_UNAVAILABLE",
    });
  });

  it.each([
    ["the other booking came after the notice", () => busyAt(FIFTH), 0],
    ["the other booking is gone", () => busyAt(), 0],
    ["48 hours have passed", () => busyAt(FIFTH), 48],
  ])("offers nothing when %s", async (_case, later, hours) => {
    world();
    if (hours > 0 || _case.includes("gone")) busyAt(FIFTH);
    await add([FIFTH]);
    later();
    vi.setSystemTime(Date.now() + hours * HOUR);
    const [session] = await offers();
    expect(session.share).toBeNull();
    await expect(giveBack(session.occurrenceId)).rejects.toMatchObject({
      code: "MOVED_SHARE_UNAVAILABLE",
    });
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });
});
