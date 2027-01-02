/**
 * Scheduling a class or webinar with an accepted co-host: the automatic search
 * offers only time both experts publish and neither has taken, counts honestly
 * when too little fits, and both modes read the co-host's hours again inside
 * the write, so hours removed in between refuse the save by name.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import "../fixtures/no-open-dispute";
import "../fixtures/host-time-locks-free";
import "./setup";
import "../fixtures/allocator-world";
import {
  mockRevalidateConflictsFn,
  mockValidateFn,
} from "../fixtures/allocator-world";

import prisma from "@/lib/prisma";
import { allocate } from "@/lib/booking/allocation";
import type { AllocationRequest } from "@/utils/scheduling-engine/types";
import { tryLockSlotBatch } from "@/utils/appointmentlock";
import {
  COHOST,
  eventAppointment,
  HOST,
  NOW,
  occupancyDb,
} from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";
import { groupAllocationTx, weeklyRow } from "../fixtures/group-allocation-tx";
import { memTable, type Row } from "../fixtures/mem-db";

// The promise is read from real rows in the database tier.
vi.mock("../../lib/booking/class-promise", () => ({
  storeClassPromise: async () => undefined,
  promiseMovedSeries: async () => undefined,
}));

const { ScheduleValidationService: RealValidator } = await vi.importActual<
  typeof import("../../utils/scheduling-engine/ScheduleValidationService")
>("../../utils/scheduling-engine/ScheduleValidationService");

const HOUR = 3_600_000;
/** Tue 11 June 2030: host-only time sits here, a day before any shared time. */
const at = (day: number, time: string) =>
  new Date(`2030-06-${String(day).padStart(2, "0")}T${time}:00.000Z`);
const span = (day: number, from: string, to: string) => ({
  id: `custom-${day}-${from}`,
  startsAt: at(day, from),
  endsAt: at(day, to),
});
const atomsOf = (...starts: Date[]) =>
  starts.flatMap((s) =>
    [s, new Date(s.getTime() + HOUR / 2)].map((d) => d.toISOString()),
  );

type Hours = {
  custom?: ReturnType<typeof span>[];
  weekly?: ReturnType<typeof weeklyRow>[];
};

function buildWorld(input: {
  host: Hours;
  cohost?: Hours;
  sessions?: number;
  booked?: Row[];
  startsOn?: Date;
}) {
  const profile = (
    who: { profileId: string; userId: string },
    name: string,
    hours: Hours,
  ) => ({
    id: who.profileId,
    userId: who.userId,
    deletedAt: null,
    scheduleType: hours.weekly ? "WEEKLY" : "CUSTOM",
    availabilityWindowsWeekly: hours.weekly ?? [],
    availabilityWindowsCustom: hours.custom ?? [],
    user: { id: who.userId, name, timezone: "UTC" },
  });
  const host = profile(HOST, "Hannah", input.host);
  const cohost = input.cohost && profile(COHOST, "Arjun Mehta", input.cohost);
  const people = [host, ...(cohost ? [cohost] : [])];
  const team = cohost
    ? ["classPlanId", "webinarPlanId"].map((key) => ({
        [key]: "plan-1",
        status: "ACCEPTED",
        expertProfileId: cohost.id,
        expertProfile: cohost,
      }))
    : [];
  const plan = {
    id: "plan-1",
    expertProfileId: host.id,
    expertProfile: host,
    collaborators: team.slice(0, 1),
    durationInMonths: 1,
    sessionsPerWeek: 1,
    sessionDurationInHours: 1,
    durationInHours: 1,
    totalSessions: input.sessions ?? 4,
    classContents: [],
  };
  const event = {
    id: "event-1",
    classPlanId: "plan-1",
    webinarPlanId: "plan-1",
    classPlan: plan,
    webinarPlan: plan,
    schedulingPeriodStartsAt: input.startsOn ?? at(10, "00:00"),
    schedulingPeriodEndsAt: new Date("2030-07-08T00:00:00.000Z"),
    schedulingTimezone: "UTC",
    appointment: null,
    appointments: [],
  };
  const rowsOf = (
    key: "availabilityWindowsWeekly" | "availabilityWindowsCustom",
  ) => ({
    findMany: vi.fn(
      async ({ where }: { where: { expertProfileId: string } }) => [
        ...(people.find((p) => p.id === where.expertProfileId)?.[key] ?? []),
      ],
    ),
  });
  const reads = {
    ...occupancyDb(input.booked ?? []),
    collaborator: memTable(team),
    availabilityWindowWeekly: rowsOf("availabilityWindowsWeekly"),
    availabilityWindowCustom: rowsOf("availabilityWindowsCustom"),
    class: { findUnique: vi.fn(async () => event) },
    webinar: { findUnique: vi.fn(async () => event) },
    expertProfile: memTable(people),
  };
  const tx = groupAllocationTx();
  const inTx = {
    ...tx,
    ...reads,
    class: { ...tx.class, ...reads.class },
    webinar: { ...tx.webinar, ...reads.webinar },
    appointment: { ...tx.appointment, ...reads.appointment },
    appointmentOccurrence: {
      ...tx.appointmentOccurrence,
      ...reads.appointmentOccurrence,
    },
  };
  const beforeWrite = vi.fn();
  Object.assign(prisma, {
    ...reads,
    appointmentOccurrence: {
      ...reads.appointmentOccurrence,
      count: vi.fn(async () => 0),
    },
    $transaction: async (run: (t: unknown) => unknown) => {
      beforeWrite();
      return run(inTx);
    },
  });
  mockValidateFn.mockImplementation((...args) =>
    new RealValidator(prisma).validate(
      ...(args as Parameters<InstanceType<typeof RealValidator>["validate"]>),
    ),
  );
  mockRevalidateConflictsFn.mockImplementation((...args) =>
    new RealValidator(prisma).revalidateConflicts(
      ...(args as Parameters<
        InstanceType<typeof RealValidator>["revalidateConflicts"]
      >),
    ),
  );
  return { cohost, reads, beforeWrite, created: tx.appointment.create };
}

const schedule = (request: Partial<AllocationRequest> = {}) =>
  allocate({
    eventType: "class",
    eventId: "event-1",
    mode: "auto",
    viewer: { zone: "Asia/Kolkata", own: true },
    ...request,
  });

/** The session starts the run locked for the host, which are the ones it placed. */
const placedStarts = () => {
  const [entries] = (tryLockSlotBatch as Mock).mock.calls.at(-1) as [
    { expertProfileId: string; startsAt: Date }[],
  ];
  return entries
    .filter((e) => e.expertProfileId === HOST.profileId)
    .map((e) => e.startsAt.toISOString());
};

/** A one-hour booking of `who`'s own with a client. */
const mentorshipOf = (
  who: { profileId: string; userId: string },
  startsAt: Date,
): Row => {
  const booking = eventAppointment({
    id: `mentorship-${startsAt.toISOString()}`,
    host: who,
    sessions: [{ startsAt, endsAt: new Date(startsAt.getTime() + HOUR) }],
  });
  return Object.assign(booking, {
    class: null,
    mentorship: {
      status: "APPROVED",
      bookingSource: "DIRECT_CHECKOUT",
      requestedAt: NOW,
      mentorshipPlan: { expertProfileId: who.profileId },
    },
  });
};

const WEDNESDAYS = [12, 19, 26];
const JULY_3 = new Date("2030-07-03T10:00:00.000Z");
const SHARED = [...WEDNESDAYS.map((d) => at(d, "10:00")), JULY_3];
const hostCustom = [
  // Host-only: earlier in the day and on other days than the co-host's Wednesdays.
  span(11, "04:00", "09:00"),
  ...WEDNESDAYS.map((d) => span(d, "06:00", "12:00")),
  {
    id: "custom-july",
    startsAt: new Date("2030-07-03T06:00:00.000Z"),
    endsAt: new Date("2030-07-03T12:00:00.000Z"),
  },
];
const cohostWednesdays = [weeklyRow("WEDNESDAY", 10, 14)];

beforeEach(() => {
  vi.clearAllMocks();
  (tryLockSlotBatch as Mock)
    .mockReset()
    .mockResolvedValue({ ok: true, grant: [] });
  freezeDateAt(NOW.toISOString());
});
afterEach(() => vi.useRealTimers());

/** What this run reads with no co-host on the plan. */
const BASELINE_READS = 22;

describe("the automatic search", () => {
  it("passes over host-only time and places the whole class in shared time", async () => {
    buildWorld({
      host: { custom: hostCustom },
      cohost: { weekly: cohostWednesdays },
    });
    await expect(schedule()).resolves.toMatchObject({ success: true });
    expect(placedStarts()).toEqual(atomsOf(...SHARED));
  });

  it("follows a custom co-host's one irregular date", async () => {
    buildWorld({
      host: { weekly: [weeklyRow("WEDNESDAY", 9, 14)] },
      cohost: {
        custom: [
          span(12, "10:00", "11:00"),
          span(19, "10:00", "11:00"),
          span(26, "13:00", "14:00"),
        ],
      },
      sessions: 3,
    });
    await expect(schedule()).resolves.toMatchObject({ success: true });
    expect(placedStarts()).toEqual(
      atomsOf(at(12, "10:00"), at(19, "10:00"), at(26, "13:00")),
    );
  });

  it.each([
    ["none", 0],
    ["fewer than the class needs", 2],
  ])(
    "answers a shortage with the true count when shared time is %s",
    async (_what, shared) => {
      const world = buildWorld({
        host: { custom: hostCustom },
        cohost: {
          custom: WEDNESDAYS.slice(0, shared).map((d) =>
            span(d, "10:00", "11:00"),
          ),
        },
      });
      const result = await schedule();
      expect(result).toMatchObject({
        success: false,
        errorCode: "SLOT_SHORTAGE",
        placeableSessions: shared,
        requiredSessions: 4,
      });
      expect(result.error).toContain(`${shared} of 4 sessions`);
      expect(result.error).toContain("co-host");
      expect(world.created).not.toHaveBeenCalled();
    },
  );

  it("goes around both experts' bookings, and may start as one ends", async () => {
    buildWorld({
      host: { custom: hostCustom },
      cohost: { weekly: cohostWednesdays },
      sessions: 2,
      booked: [
        mentorshipOf(COHOST, at(12, "10:00")),
        mentorshipOf(HOST, at(19, "10:00")),
        mentorshipOf(COHOST, at(19, "11:00")),
      ],
    });
    await expect(schedule()).resolves.toMatchObject({ success: true });
    expect(placedStarts()).toEqual(atomsOf(at(12, "11:00"), at(26, "10:00")));
  });

  it("finds a webinar the first shared hour", async () => {
    buildWorld({
      host: { custom: hostCustom },
      cohost: { weekly: cohostWednesdays },
    });
    await expect(schedule({ eventType: "webinar" })).resolves.toMatchObject({
      success: true,
    });
    expect(placedStarts()).toEqual(atomsOf(at(12, "10:00")));
  });

  it("reads the co-host's time once, however often it searches", async () => {
    const readsFor = async (refusals: number) => {
      const world = buildWorld({
        host: { custom: hostCustom },
        cohost: { weekly: cohostWednesdays },
      });
      for (let i = 0; i < refusals; i += 1) {
        (tryLockSlotBatch as Mock).mockResolvedValueOnce({
          ok: false,
          heldKeys: [],
        });
      }
      await expect(schedule()).resolves.toMatchObject({ success: true });
      return [
        world.reads.availabilityWindowWeekly.findMany.mock.calls.length,
        // The co-hosts' commitments; the class's own sessions are another read.
        world.reads.appointmentOccurrence.findMany.mock.calls.filter(([args]) =>
          JSON.stringify(args).includes(COHOST.profileId),
        ).length,
        world.reads.collaborator.findMany.mock.calls.length,
      ];
    };
    expect(await readsFor(2)).toEqual(await readsFor(0));
  });

  it("spends the search budget on the co-host's time, and answers a timeout when that uses it up", async () => {
    const world = buildWorld({
      host: { custom: hostCustom },
      cohost: { weekly: cohostWednesdays },
    });
    world.reads.availabilityWindowWeekly.findMany.mockImplementationOnce(
      async () => {
        vi.setSystemTime(NOW.getTime() + 11_000);
        return cohostWednesdays;
      },
    );
    await expect(schedule()).resolves.toMatchObject({
      success: false,
      errorCode: "SEARCH_TIMEOUT",
      httpStatus: 503,
    });
    // Stopped inside the co-host scan: the host's calendar was never searched.
    expect(world.reads.appointment.findMany).toHaveBeenCalledTimes(1);
  });

  it("reads no co-host hours before the class's first day", async () => {
    const world = buildWorld({
      host: { custom: hostCustom },
      cohost: { custom: hostCustom.slice(1) },
      startsOn: at(17, "00:00"),
      sessions: 3,
    });
    await expect(schedule()).resolves.toMatchObject({ success: true });
    expect(placedStarts()).toEqual(
      atomsOf(
        at(19, "06:00"),
        at(26, "06:00"),
        new Date("2030-07-03T06:00:00.000Z"),
      ),
    );
    const [[{ where }]] = world.reads.availabilityWindowCustom.findMany.mock
      .calls as unknown as [[{ where: Row }]];
    expect(where).toMatchObject({
      expertProfileId: COHOST.profileId,
      endsAt: { gt: at(17, "00:00") },
    });
  });

  it("runs no extra read for a class without a co-host", async () => {
    const { reads } = buildWorld({ host: { custom: hostCustom } });
    await expect(schedule()).resolves.toMatchObject({ success: true });
    const count = Object.values(reads)
      .flatMap((delegate) => Object.values(delegate))
      .reduce(
        (sum: number, read) =>
          sum + (vi.isMockFunction(read) ? read.mock.calls.length : 0),
        0,
      );
    expect(count).toBe(BASELINE_READS);
  });
});

describe("hours a co-host removes or never published", () => {
  const refusal = (start: Date, when: string) => ({
    success: false,
    errorCode: "COHOST_OUTSIDE_HOURS",
    httpStatus: 409,
    error: `Arjun Mehta's published hours don't cover ${when}. Pick another time.`,
    takenSlotStarts: [start.toISOString()],
  });
  const picks = atomsOf(...SHARED);

  it.each<[string, Partial<AllocationRequest>, Date, string]>([
    ["auto", {}, at(19, "06:00"), "Wed 19 Jun, 11:30 AM"],
    [
      "manual",
      { mode: "manual", slots: picks },
      at(19, "10:00"),
      "Wed 19 Jun, 3:30 PM",
    ],
    [
      "manual with the host's override",
      { mode: "manual", slots: picks, override: true },
      at(19, "10:00"),
      "Wed 19 Jun, 3:30 PM",
    ],
  ])(
    "%s refuses hours that vanish between the check and the write",
    async (_mode, request, lost, when) => {
      const world = buildWorld({
        host: { custom: hostCustom },
        cohost: { custom: hostCustom.slice(1) },
      });
      world.beforeWrite.mockImplementation(() => {
        world.cohost?.availabilityWindowsCustom.splice(1, 1);
      });
      await expect(schedule(request)).resolves.toMatchObject(
        refusal(lost, when),
      );
      expect(world.created).not.toHaveBeenCalled();
    },
  );

  it("names the co-host and the one closed session before the write too", async () => {
    const world = buildWorld({
      host: { custom: hostCustom },
      cohost: { weekly: cohostWednesdays },
      sessions: 2,
    });
    const result = await schedule({
      mode: "manual",
      override: true,
      // The second session's last half-hour runs past the co-host's 2 pm end.
      slots: atomsOf(at(12, "10:00"), at(19, "13:30")),
    });
    expect(result).toMatchObject(
      refusal(at(19, "13:30"), "Wed 19 Jun, 7:00 PM"),
    );
    expect(world.beforeWrite).not.toHaveBeenCalled();
  });

  it("lets the host's override waive only the host's hours, up to the co-host's boundary", async () => {
    buildWorld({
      host: { custom: hostCustom },
      cohost: { weekly: cohostWednesdays },
      sessions: 1,
    });
    await expect(
      schedule({
        mode: "manual",
        override: true,
        slots: atomsOf(at(12, "13:00")),
      }),
    ).resolves.toMatchObject({ success: true });
  });
});
