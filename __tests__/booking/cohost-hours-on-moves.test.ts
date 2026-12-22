/**
 * @jest-environment node
 */

/**
 * The class series move, the make-up and the webinar move each refuse a time
 * outside an accepted co-host's published hours, as the hours stand inside the
 * write transaction. The refusal names the co-host and the time, and is not
 * the one a busy co-host gives. A refused move writes and stages nothing.
 */
jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("../../utils/appointmentlock", () => ({
  ...jest.requireActual("../fixtures/lock-mocks").lockDoubles(),
  withEventCheckoutLock: (_scope: unknown, run: () => unknown) => run(),
  withAppointmentLock: (_id: unknown, run: () => unknown) => run(),
}));
jest.mock("../../lib/booking/host-slot-batch", () => ({
  acceptedCohostProfileIds: async () => ["cohost-profile"],
  hostBatchEntries: () => [],
  lockHostBatchInTx: async () => undefined,
  lockPlanForMove: async () => undefined,
  withHostSlotBatch: (_entries: unknown, run: () => unknown) => run(),
}));
jest.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: jest.fn(() => ({
    revalidateConflicts: async () => ({ isValid: true }),
  })),
}));
jest.mock("../../lib/booking/retime-leave", () => ({
  attendeeClashes: async () => [],
  extendRetimeLeave: jest.fn(async () => new Date()),
  RETIME_TX_OPTIONS: {},
  retimeLeaveUntil: () => new Date(),
  splitByClash: () => [{ userIds: ["learner"], clash: false }],
}));
jest.mock("../../lib/booking/allocation/event-data", () => ({
  followClassSessions: async () => undefined,
}));
jest.mock("../../lib/payments/payouts/earnings-hold", () => ({
  recomputeEarningsHold: async () => undefined,
}));
jest.mock("../../lib/collaborators/recipients", () => ({
  collaboratorUserIds: async () => [],
}));
jest.mock("../../lib/novu/service", () => ({
  notifyAppointmentRescheduled: jest.fn(async () => []),
}));
jest.mock("../../lib/novu/stage-bell", () => ({
  stageBell: jest.fn(async () => undefined),
}));
jest.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: jest.fn(async () => undefined),
}));
jest.mock("../../lib/email/senders/booking", () => ({
  stageAppointmentRescheduledEmail: jest.fn(async () => []),
}));

import prisma from "@/lib/prisma";
import { retimeClassSeries } from "@/lib/booking/class-retime";
import {
  scheduleClassMakeUp,
  type HostedClass,
} from "@/lib/booking/class-sessions";
import { retimeWebinar } from "@/lib/booking/event-retime";
import { extendRetimeLeave } from "@/lib/booking/retime-leave";
import { stageAppointmentRescheduledEmail } from "@/lib/email/senders/booking";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import { stageBell } from "@/lib/novu/stage-bell";
import { COHOST, eventAppointment, HOST } from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";
import { memTable, type Row } from "../fixtures/mem-db";

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
/** 10:00 am on Wednesday 23 December 2026 in India, where the co-host publishes 10:00 to noon. */
const OPEN = new Date("2026-12-23T04:30:00.000Z");
const at = (hours: number) => new Date(OPEN.getTime() + hours * HOUR);
const VIEWER = { zone: "Asia/Kolkata", own: true };

type Hours = "weekly" | "custom";

function buildWorld(hours: Hours, sessions = 1) {
  const old = (i: number) => new Date(OPEN.getTime() + i * WEEK + 8 * HOUR);
  const eventOf = (kind: "class" | "webinar", rows: Row[]) =>
    eventAppointment({
      id: kind,
      kind,
      status: "SCHEDULED",
      cohostProfileIds: [COHOST.profileId],
      sessions: rows,
    });
  const live = Array.from({ length: sessions }, (_, i) => ({
    ordinal: i + 1,
    startsAt: old(i),
    endsAt: new Date(old(i).getTime() + HOUR),
  }));
  const missed = {
    id: "missed",
    ordinal: 90,
    startsAt: new Date("2026-12-22T04:30:00.000Z"),
    endsAt: new Date("2026-12-22T05:30:00.000Z"),
    completionStatus: "CANCELLED",
    hostCancelledAt: new Date("2026-12-20T04:30:00.000Z"),
    voidedAt: null,
    outcome: null,
    outcomeConfirmedAt: null,
    seatsSettledAt: null,
  };
  const occurrences = memTable(
    [
      eventOf("class", [...live, missed]),
      eventOf("webinar", live.slice(0, 1)),
    ].flatMap((appointment) => appointment.occurrences as Row[]),
  );
  const team = (planKey: string) => ({
    [planKey]: "plan",
    status: "ACCEPTED",
    expertProfileId: COHOST.profileId,
    expertProfile: {
      deletedAt: null,
      user: { id: COHOST.userId, name: "Arjun Mehta" },
    },
  });
  const coverage = {
    expertProfile: memTable([
      {
        id: COHOST.profileId,
        deletedAt: null,
        scheduleType: hours.toUpperCase(),
      },
    ]),
    availabilityWindowWeekly: memTable([
      {
        id: "weekly",
        expertProfileId: COHOST.profileId,
        timezone: "Asia/Kolkata",
        localStartDay: "WEDNESDAY",
        localEndDay: "WEDNESDAY",
        localStartMinutes: 600,
        localEndMinutes: 720,
      },
    ]),
    availabilityWindowCustom: memTable(
      Array.from({ length: Math.max(1, sessions) }, (_, i) => ({
        expertProfileId: COHOST.profileId,
        startsAt: new Date(OPEN.getTime() + i * WEEK),
        endsAt: new Date(OPEN.getTime() + i * WEEK + 2 * HOUR),
      })),
    ),
  };
  const client = {
    class: {
      findUnique: async () => ({
        status: "SCHEDULED",
        schedulingTimezone: "Asia/Kolkata",
      }),
    },
    appointment: {
      findUnique: async () => ({
        organizationId: null,
        webinar: {
          id: "webinar-event",
          status: "SCHEDULED",
          webinarPlan: plan,
        },
        occurrences: occurrences.rows.filter(
          (row) => row.appointmentId === "webinar",
        ),
      }),
    },
    appointmentOccurrence: occurrences,
    user: { findMany: async () => [] },
  };
  const tx = {
    ...client,
    ...coverage,
    collaborator: memTable([team("classPlanId"), team("webinarPlanId")]),
    appointmentParticipant: { findMany: async () => [{ userId: "learner" }] },
    bookingStatusHistory: { create: jest.fn(async () => ({})) },
  };
  // Published hours are readable inside the transaction only.
  const beforeWrite = jest.fn();
  Object.assign(prisma, client, {
    $transaction: async (run: (t: unknown) => unknown) => {
      beforeWrite();
      return run(tx);
    },
  });
  const before = structuredClone(
    occurrences.rows.map(({ id, startsAt, movedAt }) => [
      id,
      startsAt,
      movedAt,
    ]),
  );
  return {
    tx,
    coverage,
    occurrences,
    beforeWrite,
    expectNothingWritten: () => {
      expect(
        occurrences.rows.map((row) => [row.id, row.startsAt, row.movedAt]),
      ).toEqual(before);
      expect(tx.bookingStatusHistory.create).not.toHaveBeenCalled();
      for (const staged of [
        extendRetimeLeave,
        notifyAppointmentRescheduled,
        stageBell,
        stageAppointmentRescheduledEmail,
      ]) {
        expect(staged).not.toHaveBeenCalled();
      }
    },
  };
}

const plan = {
  id: "plan",
  title: "Spanish B1",
  expertProfileId: HOST.profileId,
  expertProfile: { user: { id: HOST.userId, name: "Hannah" } },
};
const hosted = {
  found: true,
  appointment: { id: "class", organizationId: null },
  cls: { id: "class-event", classPlan: plan },
} as unknown as HostedClass;

const moveSeries = (starts: Date[]) =>
  retimeClassSeries({
    hosted,
    starts,
    actorUserId: HOST.userId,
    viewer: VIEWER,
  });
const doors = {
  "class series move": (start: Date) => moveSeries([start]),
  "make-up": (start: Date) =>
    scheduleClassMakeUp(hosted, "missed", start, { viewer: VIEWER }),
  "webinar move": (start: Date) =>
    retimeWebinar({
      appointmentId: "webinar",
      startsAt: start,
      actorUserId: HOST.userId,
      viewer: VIEWER,
    }),
};
const cases = Object.entries(doors).flatMap(([name, move]) =>
  (["weekly", "custom"] as const).map((hours) => ({ name, move, hours })),
);
const refusedAt = (when: string) => ({
  code: "COHOST_OUTSIDE_HOURS",
  httpStatus: 409,
  message: `Arjun Mehta's published hours don't cover ${when}. Pick another time.`,
});

beforeEach(() => {
  jest.clearAllMocks();
  freezeDateAt("2026-12-21T08:00:00.000Z");
});
afterEach(() => jest.useRealTimers());

describe.each(cases)("$name, co-host on $hours hours", ({ move, hours }) => {
  it("takes a session that ends exactly when the co-host's window does", async () => {
    const world = buildWorld(hours);
    await expect(move(at(1))).resolves.toBeDefined();
    expect(
      world.occurrences.rows.some(
        (row) => (row.startsAt as Date).getTime() === at(1).getTime(),
      ),
    ).toBe(true);
  });

  it.each([
    ["starts when the window ends", 2, "Wed 23 Dec, 12:00 PM"],
    ["runs past the window's end", 1.5, "Wed 23 Dec, 11:30 AM"],
  ])("refuses one that %s, and changes nothing", async (_what, h, when) => {
    const world = buildWorld(hours);
    await expect(move(at(h))).rejects.toMatchObject(refusedAt(when));
    world.expectNothingWritten();
  });

  it("refuses a time the co-host closed after the picker loaded", async () => {
    const world = buildWorld(hours);
    world.beforeWrite.mockImplementation(() => {
      world.coverage.availabilityWindowWeekly.rows.length = 0;
      world.coverage.availabilityWindowCustom.rows.length = 0;
    });
    await expect(move(at(0))).rejects.toMatchObject(
      refusedAt("Wed 23 Dec, 10:00 AM"),
    );
    world.expectNothingWritten();
  });
});

describe.each(Object.entries(doors))("%s", (_name, move) => {
  it("answers a busy co-host as a clash, not as closed hours", async () => {
    const world = buildWorld("weekly");
    world.occurrences.rows.push(
      ...(eventAppointment({
        id: "own-class",
        status: "SCHEDULED",
        host: COHOST,
        sessions: [{ startsAt: at(0), endsAt: at(1) }],
      }).occurrences as Row[]),
    );
    await expect(move(at(0))).rejects.toMatchObject({
      code: "SCHEDULE_CONFLICT",
      message: "Co-host(s) unavailable at the selected time: Arjun Mehta",
    });
  });
});

it("refuses a series move onto the draft the co-host owns and the host co-hosts", async () => {
  const world = buildWorld("weekly");
  world.occurrences.rows.push(
    ...(eventAppointment({
      id: "swapped-draft",
      status: "DRAFT",
      host: COHOST,
      cohostProfileIds: [HOST.profileId],
      sessions: [{ startsAt: at(0), endsAt: at(1) }],
    }).occurrences as Row[]),
  );
  await expect(moveSeries([at(0)])).rejects.toMatchObject({
    code: "SCHEDULE_CONFLICT",
  });
  // Starting as the draft's session ends is no overlap.
  await expect(moveSeries([at(1)])).resolves.toMatchObject({ moved: 1 });
});

it("names the one date of a series the co-host has not published", async () => {
  const world = buildWorld("custom", 4);
  world.coverage.availabilityWindowCustom.rows.pop();
  await expect(
    moveSeries([0, 1, 2, 3].map((i) => new Date(OPEN.getTime() + i * WEEK))),
  ).rejects.toMatchObject(refusedAt("Wed 13 Jan, 10:00 AM"));
  world.expectNothingWritten();
});

it.each(["weekly", "custom"] as const)(
  "reads a co-host's %s hours once, however many sessions move",
  async (hours) => {
    const readsFor = async (sessions: number) => {
      const world = buildWorld(hours, sessions);
      await moveSeries(
        Array.from(
          { length: sessions },
          (_, i) => new Date(OPEN.getTime() + i * WEEK),
        ),
      );
      return [
        world.coverage.expertProfile.findUnique,
        world.coverage.availabilityWindowWeekly.findMany,
        world.coverage.availabilityWindowCustom.findMany,
        world.tx.collaborator.findMany,
      ].map((read) => read.mock.calls.length);
    };
    const one = await readsFor(1);
    expect(one[0]).toBe(1);
    expect(await readsFor(32)).toEqual(one);
  },
);
