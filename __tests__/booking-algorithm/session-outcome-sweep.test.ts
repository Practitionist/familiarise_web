/**
 * @vitest-environment node
 */

// The webhooks only close the room (meeting-window-early-end pins that); the
// end + 1 h sweep settles Stream's record and writes the outcome.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const transition = vi.hoisted(() => vi.fn().mockResolvedValue(1));
vi.mock("../../lib/booking/transitions", () => ({
  transitionOccurrenceCompletion: (...a: unknown[]) => transition(...a),
}));
type Settlement = Awaited<
  ReturnType<
    typeof import("../../lib/meetings/settle-attendance").settleOccurrenceAttendance
  >
>;
const settle = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<Settlement>>(),
);
vi.mock("../../lib/meetings/settle-attendance", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/meetings/settle-attendance")
  >("../../lib/meetings/settle-attendance")),
  settleOccurrenceAttendance: (...a: unknown[]) => settle(...a),
}));
const stageBell = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: (...a: unknown[]) => stageBell(...a),
}));
const reportStandingFinding = vi.hoisted(() =>
  vi.fn(async (_args: unknown, report?: () => void) => {
    report?.();
    return true;
  }),
);
vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: (a: unknown, r?: () => void) =>
    reportStandingFinding(a, r),
}));
const reportSentryError = vi.hoisted(() => vi.fn());
const reportSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
}));
// The proposed-verdict notices: prepared before the write, staged only inside a write that moved the row.
const proposal = vi.hoisted(() => ({
  entityRef: "appointment:apt-1",
  bells: [],
  emails: null,
}));
const prepareProposed = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => proposal),
);
const stageNotices = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      bells: [],
      emails: [],
    };
  }),
);
vi.mock("../../lib/booking/outcome-notices", () => ({
  prepareProposedOutcomeNotices: (...a: unknown[]) => prepareProposed(...a),
  stageOutcomeNotices: (...a: unknown[]) => stageNotices(...a),
}));
/** The appointment lock as the pass takes it: what was asked, and what the lock answers. */
const lockAsks: { appointmentId: string; config: unknown }[] = vi.hoisted(
  () => [],
);
const mockLock: { refuse: Error | null; events: string[] } = vi.hoisted(() => ({
  refuse: null,
  events: [],
}));
vi.mock("../../utils/appointmentlock", async () => {
  const actual = await vi.importActual<
    typeof import("../../utils/appointmentlock")
  >("../../utils/appointmentlock");
  return {
    ...actual,
    withAppointmentLock: async (
      appointmentId: string,
      fn: () => Promise<unknown>,
      config: unknown,
    ) => {
      lockAsks.push({ appointmentId, config });
      if (mockLock.refuse) throw mockLock.refuse;
      mockLock.events.push("locked");
      try {
        return await fn();
      } finally {
        mockLock.events.push("released");
      }
    },
  };
});
// A plan's verdict settles its cycle in its own transaction, behind the plan's advisory lock.
const lockPlan = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
const settleCycle = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      bells: [],
      emails: [],
    };
  }),
);
const novu = vi.hoisted(() => ({ configured: true }));
vi.mock("../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => novu.configured,
  getNovuClient: () => {
    throw new Error("never sent here");
  },
}));
// A voided class session's bells and exit right, recorded as asked.
const classVoided = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => null));
vi.mock("../../lib/booking/class-sessions", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/class-sessions")>(
    "../../lib/booking/class-sessions",
  )),
  onClassSessionVoided: (...a: unknown[]) => classVoided(...a),
}));
vi.mock("../../lib/booking/mentorship-cycle", () => ({
  lockPlanTranches: (...a: unknown[]) => lockPlan(...a),
  settleMentorshipCycle: (...a: unknown[]) => settleCycle(...a),
}));
const recording = vi.hoisted(() => ({
  current: null as { id: string } | null,
}));
const seatUpdate = vi.hoisted(() => vi.fn().mockResolvedValue({ count: 1 }));
vi.mock("../../lib/prisma", () => {
  const client: Record<string, unknown> = {
    // A class whose plan records, with one present and one absent seat.
    appointment: {
      findUnique: async () => ({
        class: { classPlan: { title: "Python", recordingEnabled: true } },
        // No seat here is paid by the session.
        payments: [],
        occurrences: [],
        participants: ["0190a000-0000-7000-8000-000000000002", "absent"].map(
          (userId) => ({
            userId,
            user: { learnerProfileId: `cp-${userId}` },
          }),
        ),
      }),
    },
    recording: { findFirst: async () => recording.current },
    // The session is of no cancelled plan.
    appointmentOccurrence: { findUnique: async () => null },
    // The end fields the sweep re-reads after settling: the room as the fixture ended it.
    meeting: {
      findUnique: vi.fn(async function () {
        return {
          endedAt: new Date(Date.UTC(2026, 8, 25, 11, 0)),
          endedReason: "CALL_ENDED",
          streamCallId: "c",
          attendanceSettledAt: null,
        };
      }),
    },
    appointmentParticipant: {
      updateMany: (...a: unknown[]) => seatUpdate(...a),
      // No seat is read as owed money for a voided session here.
      findMany: vi.fn(async () => []),
    },
    // No pay on this booking sits in a payout.
    expertEarnings: { findMany: async () => [] },
    organizationEarnings: { findMany: async () => [] },
    user: { findMany: vi.fn().mockResolvedValue([]) },
    emailOutbox: { create: vi.fn().mockResolvedValue({ id: "fe-1" }) },
    emailSuppression: { findMany: vi.fn().mockResolvedValue([]) },
  };
  // Every write locks the rows and re-reads the room's end: unchanged and unsettled here.
  client.$executeRaw = vi.fn().mockResolvedValue(1);
  // A raw read returns the stored label, not the enum value.
  client.$queryRaw = vi.fn().mockResolvedValue([
    {
      endedAt: new Date(Date.UTC(2026, 8, 25, 11, 0)),
      endedReason: "call_ended",
      streamCallId: "c",
      settledAt: null,
    },
  ]);
  client.$transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(client));
  return { __esModule: true, default: client };
});

import {
  alertStaleNeedsHuman,
  decideSlotOutcome,
  NOTICES_UNPREPARED_ESCALATE_HOURS,
  reportNoticesUnprepared,
  type OutcomeSlot,
} from "../../lib/booking/session-outcome-sweep";
import { RequiredEmailRenderError } from "../../lib/email/senders/shared";

const at = (m: number) => new Date(Date.UTC(2026, 8, 25, 10, 0) + m * 60_000);
const stays = (hostLeaves: number) => [
  {
    userId: "0190a000-0000-7000-8000-000000000001",
    joinedAt: at(0),
    leftAt: at(hostLeaves),
  },
  {
    userId: "0190a000-0000-7000-8000-000000000002",
    joinedAt: at(0),
    leftAt: at(60),
  },
];
const slot = (hostLeaves: number): OutcomeSlot => {
  settle.mockResolvedValue({ kind: "settled", intervals: stays(hostLeaves) });
  return {
    id: "occ-1",
    appointmentId: "apt-1",
    startsAt: at(0),
    endsAt: at(60),
    meeting: {
      id: "m-1",
      streamCallId: "c",
      extendedSeconds: 0,
      attendanceSettledAt: null,
      endedAt: at(60),
      endedReason: "CALL_ENDED",
    },
    appointment: {
      organizationId: null,
      mentorshipId: "sub-1",
      consultationId: null,
      classId: null,
      webinarId: null,
      mentorship: {
        mentorshipPlan: {
          expertProfile: { userId: "0190a000-0000-7000-8000-000000000001" },
        },
      },
    },
  } as unknown as OutcomeSlot;
};

/** The same session on a consultation, which has no plan to settle. */
const consultation = (hostLeaves: number): OutcomeSlot => {
  const target = slot(hostLeaves);
  return {
    ...target,
    appointment: {
      ...target.appointment,
      mentorshipId: null,
      consultationId: "con-1",
    },
  } as OutcomeSlot;
};

beforeEach(() => {
  vi.clearAllMocks();
  lockAsks.length = 0;
  mockLock.refuse = null;
  mockLock.events = [];
});

describe("a void, and any verdict on a plan, take turns with the booking's doors", () => {
  it("writes a void under the booking's appointment lock, each lock call bounded by the run's time left; a consultation's held session takes no lock", async () => {
    transition.mockImplementationOnce(async () => {
      mockLock.events.push("write");
      return 1;
    });
    const deadlineAt = Date.now() + 10_000;

    const d = await decideSlotOutcome(slot(30), {
      now: at(120),
      outages: [],
      settleDeadlineAt: deadlineAt,
    });

    expect(d).toMatchObject({ kind: "written", to: "VOIDED", moved: true });
    expect(mockLock.events).toEqual(["locked", "write", "released"]);
    expect(lockAsks).toEqual([
      {
        appointmentId: "apt-1",
        config: expect.objectContaining({ deadlineAt }),
      },
    ]);

    lockAsks.length = 0;
    lockPlan.mockClear();
    settleCycle.mockClear();
    await decideSlotOutcome(consultation(60), { now: at(120), outages: [] });
    expect(lockAsks).toEqual([]);
    expect(lockPlan).not.toHaveBeenCalled();
    expect(settleCycle).not.toHaveBeenCalled();
  });

  it("writes a plan's held verdict under the lock, the plan's advisory lock before any row lock, and settles the cycle only when the write moved the row", async () => {
    const db = (await import("../../lib/prisma")).default as unknown as {
      $executeRaw: Mock;
    };
    const d = await decideSlotOutcome(slot(60), { now: at(120), outages: [] });

    expect(d).toMatchObject({ kind: "written", to: "COMPLETED", moved: true });
    expect(lockAsks.map((ask) => ask.appointmentId)).toEqual(["apt-1"]);
    expect(lockPlan).toHaveBeenCalledWith(db, "apt-1");
    expect(lockPlan.mock.invocationCallOrder[0]).toBeLessThan(
      db.$executeRaw.mock.invocationCallOrder[0],
    );
    expect(settleCycle).toHaveBeenCalledWith(db, {
      appointmentId: "apt-1",
      now: at(120),
    });

    settleCycle.mockClear();
    transition.mockResolvedValueOnce(0);
    await decideSlotOutcome(slot(60), { now: at(120), outages: [] });
    expect(settleCycle).not.toHaveBeenCalled();
  });

  it("a cycle bell staged while Novu is not configured in production goes to the run's reporter, not to Sentry per plan", async () => {
    const env = process.env.NODE_ENV;
    novu.configured = false;
    Object.assign(process.env, { NODE_ENV: "production" });
    const bell = {
      id: "outbox-1",
      transactionId: "t",
      workflowId: "mentorship-renewed",
      kind: "SINGLE",
      recipients: ["learner"],
      payload: {},
      attempts: 0,
      status: "PENDING",
    };
    settleCycle.mockResolvedValueOnce({ bells: [bell], emails: [] } as never);
    const failures = { add: vi.fn(), flush: vi.fn() };
    try {
      await decideSlotOutcome(slot(60), {
        now: at(120),
        outages: [],
        failures,
      });
    } finally {
      novu.configured = true;
      Object.assign(process.env, { NODE_ENV: env });
    }
    expect(failures.add).toHaveBeenCalledTimes(1);
    expect(failures.add).toHaveBeenCalledWith(
      "session-outcome-sweep.novu-unconfigured",
      expect.any(Error),
      { occurrenceId: "occ-1" },
      { level: "warning" },
    );
    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it("a plan verdict whose required cycle email does not render is deferred, reported to the run once per pass, and escalated past the bound", async () => {
    const failed = () => new RequiredEmailRenderError("MENTORSHIP_RENEWED", 1);
    settleCycle.mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed());
    const failures = { add: vi.fn(), flush: vi.fn() };
    const stuck: string[] = [];
    const pass = (hours: number) =>
      decideSlotOutcome(slot(60), {
        now: new Date(at(60).getTime() + hours * 3_600_000),
        outages: [],
        failures,
        onNoticesStuck: (id) => stuck.push(id),
      });

    expect(await pass(1)).toEqual({
      kind: "deferred",
      reason: "notices-unprepared",
    });
    await pass(NOTICES_UNPREPARED_ESCALATE_HOURS);
    expect(stuck).toEqual(["occ-1"]);
    expect(failures.add).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "a door holds the booking",
      async () =>
        new (
          await vi.importActual<typeof import("../../utils/appointmentlock")>(
            "../../utils/appointmentlock",
          )
        ).AppointmentBusyError("apt-1"),
    ],
    [
      "the lock service does not answer",
      async () =>
        new (
          await vi.importActual<typeof import("../../utils/appointmentlock")>(
            "../../utils/appointmentlock",
          )
        ).BookingLockUnavailableError("appointment"),
    ],
  ])(
    "while %s neither a plan's void nor its held verdict is written: the session stays SCHEDULED for the next run",
    async (_label, refusal) => {
      mockLock.refuse = await refusal();

      for (const hostLeaves of [30, 60]) {
        expect(
          await decideSlotOutcome(slot(hostLeaves), {
            now: at(120),
            outages: [],
          }),
        ).toEqual({ kind: "deferred", reason: "appointment-busy" });
      }
      expect(transition).not.toHaveBeenCalled();
    },
  );

  it("does not ask for the lock once the run's time is spent", async () => {
    const d = await decideSlotOutcome(slot(30), {
      now: at(120),
      outages: [],
      settleDeadlineAt: Date.now() - 1,
    });

    expect(d).toEqual({ kind: "deferred", reason: "appointment-busy" });
    expect(lockAsks).toEqual([]);
    expect(transition).not.toHaveBeenCalled();
  });
});

it("a room rotated while its record was settled leaves the session SCHEDULED: the write fences on the call id loaded before the settle", async () => {
  const db = (await import("../../lib/prisma")).default as unknown as {
    meeting: { findUnique: Mock };
    $queryRaw: Mock;
  };
  const rotated = {
    endedAt: new Date(Date.UTC(2026, 8, 25, 11, 0)),
    endedReason: "CALL_ENDED",
    streamCallId: "c-r2",
  };
  db.meeting.findUnique.mockResolvedValueOnce({
    ...rotated,
    attendanceSettledAt: null,
  });
  db.$queryRaw.mockResolvedValueOnce([
    { ...rotated, endedReason: "call_ended", settledAt: null },
  ]);

  const d = await decideSlotOutcome(slot(60), { now: at(120), outages: [] });

  expect(d).toMatchObject({ kind: "written", moved: false });
  expect(transition).not.toHaveBeenCalled();
});

it.each([
  [60, "COMPLETED", { outcome: "HELD", completedAt: at(120) }],
  [30, "VOIDED", { outcome: "CUT_SHORT", voidedAt: at(120), lostMinutes: 30 }],
])(
  "host leaves at %i → %s with the outcome in one SCHEDULED-only CAS",
  async (hostLeaves, to, data) => {
    const d = await decideSlotOutcome(slot(hostLeaves), {
      now: at(120),
      outages: [],
    });
    expect(d).toMatchObject({ kind: "written", to, moved: true });
    expect(transition).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        to,
        fromIn: ["SCHEDULED"],
        where: expect.objectContaining({ id: "occ-1", voidedAt: null }),
        data: expect.objectContaining(data),
      }),
    );
  },
);

it.each([
  [60, 1],
  [30, 0],
])(
  "host leaves at %i → %i seat write: present learners move CONFIRMED → ATTENDED only on COMPLETED",
  async (hostLeaves, writes) => {
    await decideSlotOutcome(slot(hostLeaves), {
      now: at(120),
      outages: [],
    });
    expect(seatUpdate.mock.calls).toEqual(
      Array.from({ length: writes }, () => [
        {
          where: {
            AND: [
              {
                appointmentId: "apt-1",
                role: "LEARNER",
                userId: {
                  in: [
                    "0190a000-0000-7000-8000-000000000001",
                    "0190a000-0000-7000-8000-000000000002",
                  ],
                },
              },
              { status: { in: ["CONFIRMED"] } },
            ],
          },
          data: { status: "ATTENDED" },
        },
      ]),
    );
  },
);

it.each([
  [{ id: "rec-1" }, 1],
  [null, 0],
])(
  "owner decision — a group seat absent from a HELD session: recording %j → %i bell",
  async (rec, bells) => {
    recording.current = rec;
    const group = slot(60);
    group.appointment = {
      ...group.appointment,
      mentorshipId: null,
      classId: "cls-1",
    } as OutcomeSlot["appointment"];
    await decideSlotOutcome(group, {
      now: at(120),
      outages: [],
    });
    // Only the absent seat, keyed per seat.
    expect(stageBell.mock.calls.map((c) => c[1])).toEqual(
      Array.from({ length: bells }, () =>
        expect.objectContaining({
          workflowId: "session-missed-recording",
          recipients: ["absent"],
          dedupeKey: "no-show:occ-1:absent",
        }),
      ),
    );
  },
);

it("a proposed negative verdict stages both sides' notices once, inside the write that moved the row", async () => {
  const db = (await import("../../lib/prisma")).default;
  await decideSlotOutcome(slot(30), { now: at(120), outages: [] });
  expect(prepareProposed).toHaveBeenCalledWith({
    occurrenceId: "occ-1",
    appointmentId: "apt-1",
    startsAt: at(0),
    endsAt: at(60),
    outcome: "CUT_SHORT",
    outcomeAt: at(120),
  });
  expect(stageNotices).toHaveBeenCalledTimes(1);
  expect(stageNotices).toHaveBeenCalledWith(db, proposal);
});

it("a proposal whose notices cannot be prepared is deferred, so the next pass writes the verdict and its notices together", async () => {
  const failures = { add: vi.fn(), flush: vi.fn() };
  prepareProposed.mockRejectedValueOnce(new Error("recipient read timed out"));

  const first = await decideSlotOutcome(slot(30), {
    now: at(120),
    outages: [],
    failures,
  });
  expect(first).toEqual({ kind: "deferred", reason: "notices-unprepared" });
  // Nothing written: no outcomeAt, so the report window has not started.
  expect(transition).not.toHaveBeenCalled();
  expect(stageNotices).not.toHaveBeenCalled();
  expect(failures.add).toHaveBeenCalledTimes(1);

  const next = await decideSlotOutcome(slot(30), {
    now: at(130),
    outages: [],
    failures,
  });
  expect(next).toMatchObject({ kind: "written", to: "VOIDED", moved: true });
  expect(transition).toHaveBeenCalledTimes(1);
  expect(transition.mock.calls[0][1].data.outcomeAt).toEqual(at(130));
  expect(prepareProposed).toHaveBeenLastCalledWith(
    expect.objectContaining({ outcomeAt: at(130) }),
  );
  expect(stageNotices).toHaveBeenCalledTimes(1);
});

it("a session whose notices keep failing escalates once it is past the bound, in one finding per run, and is still never written", async () => {
  const broken = new Error("renderer bundle broken");
  prepareProposed
    .mockRejectedValueOnce(broken)
    .mockRejectedValueOnce(broken)
    .mockRejectedValueOnce(broken);
  const stuck: string[] = [];
  const hours = (h: number) => new Date(at(60).getTime() + h * 3_600_000);
  const pass = (now: Date) =>
    decideSlotOutcome(slot(30), {
      now,
      outages: [],
      onNoticesStuck: (id) => stuck.push(id),
    });

  // Decidable since the room ended at 60 (no settle stamp here): under the bound, a plain deferral.
  await pass(hours(NOTICES_UNPREPARED_ESCALATE_HOURS - 1));
  expect(stuck).toEqual([]);
  await pass(hours(NOTICES_UNPREPARED_ESCALATE_HOURS));
  await pass(hours(NOTICES_UNPREPARED_ESCALATE_HOURS + 1));
  expect(stuck).toEqual(["occ-1", "occ-1"]);
  expect(transition).not.toHaveBeenCalled();
  expect(stageNotices).not.toHaveBeenCalled();

  await reportNoticesUnprepared(stuck);
  expect(reportStandingFinding).toHaveBeenCalledTimes(1);
  expect(reportStandingFinding).toHaveBeenCalledWith(
    expect.objectContaining({
      key: "session-outcome-sweep:notices-unprepared",
      ids: ["occ-1", "count:1"],
    }),
    expect.any(Function),
  );
  expect(reportSentryMessage).toHaveBeenCalledTimes(1);
});

it.each([
  ["a held session", 60, 1],
  ["a lost CAS", 30, 0],
])(
  "%s stages no proposed-verdict notice",
  async (_label, hostLeaves, moved) => {
    transition.mockResolvedValueOnce(moved);
    await decideSlotOutcome(slot(hostLeaves), { now: at(120), outages: [] });
    expect(stageNotices).not.toHaveBeenCalled();
  },
);

const hoursPastEnd = (hours: number) =>
  new Date(at(60).getTime() + hours * 3_600_000);
const FAILED_REQUEST = { kind: "unavailable", throttled: false } as const;

it.each([
  [{ kind: "not-final" }, 71],
  [FAILED_REQUEST, 71],
  // A request that failed says nothing about the session: it is retried at any age, never parked.
  [FAILED_REQUEST, 73],
  [FAILED_REQUEST, 2000],
] as const)(
  "Stream answers %j %i h past the end: deferred, nothing written",
  async (settlement, hours) => {
    const target = slot(60);
    settle.mockResolvedValue(settlement);
    const d = await decideSlotOutcome(target, {
      now: hoursPastEnd(hours),
      outages: [],
    });
    expect(d).toEqual({ kind: "deferred", reason: "attendance-unsettled" });
    expect(transition).not.toHaveBeenCalled();
  },
);

it("a room too fresh to ask Stream is never parked, however old the session; a too-early answer after a read still ages into the park", async () => {
  const now = hoursPastEnd(80);
  const base = slot(60);
  // Rejoined an hour before this run: Stream is not asked yet, so nothing is known.
  const fresh = {
    ...base,
    meeting: {
      ...base.meeting,
      lastJoinedAt: new Date(now.getTime() - 3_600_000),
    },
  } as unknown as OutcomeSlot;
  settle.mockResolvedValue({ kind: "too-early" });
  expect(await decideSlotOutcome(fresh, { now, outages: [] })).toEqual({
    kind: "deferred",
    reason: "attendance-unsettled",
  });
  expect(transition).not.toHaveBeenCalled();

  // The room was readable, so this too-early is Stream's own answer about a late session.
  const asked = await decideSlotOutcome(base, { now, outages: [] });
  expect(asked).not.toEqual({
    kind: "deferred",
    reason: "attendance-unsettled",
  });
});

it("a stored record answered after this run's own read was throttled still stops the run's Stream reads", async () => {
  const stream = { throttled: false, deferred: 0 };
  const ctx = { now: hoursPastEnd(80), outages: [], stream };
  const first = slot(60);
  settle.mockResolvedValueOnce({
    kind: "settled",
    intervals: stays(60),
    throttled: true,
  } as Settlement);
  const decided = await decideSlotOutcome(first, ctx);
  expect(decided.kind).not.toBe("deferred");
  expect(stream).toEqual({ throttled: true, deferred: 0 });
});

it("after the first throttled read the run asks Stream nothing more: unsettled sessions wait, a stored record is still judged", async () => {
  const stream = { throttled: false, deferred: 0 };
  const ctx = { now: hoursPastEnd(80), outages: [], stream };
  const first = slot(60);
  settle.mockResolvedValueOnce({ kind: "unavailable", throttled: true });
  expect(await decideSlotOutcome(first, ctx)).toEqual({
    kind: "deferred",
    reason: "attendance-unsettled",
  });
  expect(stream).toEqual({ throttled: true, deferred: 1 });

  settle.mockClear();
  expect(await decideSlotOutcome(slot(60), ctx)).toEqual({
    kind: "deferred",
    reason: "attendance-unsettled",
  });
  expect(settle).not.toHaveBeenCalled();
  expect(stream.deferred).toBe(2);

  const stored = slot(60);
  stored.meeting = { ...stored.meeting!, attendanceSettledAt: at(400) };
  expect(await decideSlotOutcome(stored, ctx)).toMatchObject({
    kind: "written",
    to: "COMPLETED",
  });
  expect(stream.deferred).toBe(2);
});

it.each([
  ["not-final", 73],
  ["expired", 2],
] as const)(
  "Stream answers %s %i h past the end: parked UNVERIFIED as INCONCLUSIVE, no host attribution",
  async (kind, hours) => {
    const target = slot(60);
    settle.mockResolvedValue({ kind });
    const onUnreadable = vi.fn();
    const d = await decideSlotOutcome(target, {
      now: new Date(at(60).getTime() + hours * 3_600_000),
      outages: [],
      onUnreadable,
    });
    expect(d).toMatchObject({
      kind: "written",
      to: "UNVERIFIED",
      verdict: { outcome: "INCONCLUSIVE", hostAttributed: false },
    });
    expect(onUnreadable).toHaveBeenCalledWith("occ-1");
  },
);

it("a declared incident voids before any Stream read, so a Stream outage never blocks it", async () => {
  const target = slot(60);
  const d = await decideSlotOutcome(target, {
    now: at(120),
    outages: [{ startsAt: at(10), endsAt: at(20), source: "incident" }],
  });
  expect(settle).not.toHaveBeenCalled();
  expect(d).toMatchObject({
    kind: "written",
    to: "VOIDED",
    verdict: { outcome: "PLATFORM_OUTAGE" },
  });
});

it("a needs-human item older than 72 h records one finding keyed on the queued ids, not a Sentry event", async () => {
  const db = {
    appointmentOccurrence: {
      count: vi.fn(async () => 2),
      findMany: vi.fn(async () => [{ id: "o1" }, { id: "o2" }]),
    },
  };
  await alertStaleNeedsHuman(db as never, at(0));
  expect(reportStandingFinding).toHaveBeenCalledWith(
    expect.objectContaining({ ids: ["o1", "o2", "count:2"] }),
    undefined,
  );
  expect(reportSentryError).not.toHaveBeenCalled();
});

describe("the same attendance, judged before and after a roster edit, gets the same verdict", () => {
  const owner = "0190a000-0000-7000-8000-000000000001";
  const learner = "0190a000-0000-7000-8000-000000000002";
  const coPresenter = "0190a000-0000-7000-8000-000000000003";
  type Period = {
    status: string;
    acceptedAt: Date;
    endedAt: Date | null;
    deletedAt?: Date | null;
  };
  /** A class session the owner missed; `present` were in the room for all of it. */
  const classSlot = (present: string[], period: Period | null): OutcomeSlot => {
    const base = slot(60);
    settle.mockResolvedValue({
      kind: "settled",
      intervals: present.map((userId) => ({
        userId,
        joinedAt: at(0),
        leftAt: at(60),
      })),
    });
    return {
      ...base,
      appointment: {
        organizationId: null,
        mentorshipId: null,
        consultationId: null,
        classId: "cls-1",
        webinarId: null,
        class: {
          classPlan: {
            expertProfile: { userId: owner },
            collaborators: period
              ? [
                  {
                    status: period.status,
                    acceptedAt: period.acceptedAt,
                    endedAt: period.endedAt,
                    expertProfile: {
                      userId: coPresenter,
                      deletedAt: period.deletedAt ?? null,
                    },
                  },
                ]
              : [],
          },
        },
      },
    } as unknown as OutcomeSlot;
  };
  const judge = (s: OutcomeSlot) =>
    decideSlotOutcome(s, { now: at(8 * 60), outages: [] });

  it("a co-presenter removed and erased after delivering the session still delivered it", async () => {
    const accepted = {
      status: "ACCEPTED",
      acceptedAt: at(-600),
      endedAt: null,
    };
    const before = await judge(classSlot([coPresenter, learner], accepted));
    const firstWrite = transition.mock.calls.at(-1);

    const after = await judge(
      classSlot([coPresenter, learner], {
        status: "REMOVED",
        acceptedAt: at(-600),
        endedAt: at(7 * 60),
        deletedAt: at(7 * 60),
      }),
    );

    expect(before).toMatchObject({ kind: "written", to: "COMPLETED" });
    expect(after).toEqual(before);
    expect(transition.mock.calls.at(-1)).toEqual(firstWrite);
  });

  it("someone who joined the team only after the session is not counted as its host", async () => {
    const before = await judge(classSlot([coPresenter, learner], null));
    const firstWrite = transition.mock.calls.at(-1);

    const after = await judge(
      classSlot([coPresenter, learner], {
        status: "ACCEPTED",
        acceptedAt: at(7 * 60),
        endedAt: null,
      }),
    );

    expect(before).toMatchObject({ kind: "written", to: "VOIDED" });
    expect(after).toEqual(before);
    expect(transition.mock.calls.at(-1)).toEqual(firstWrite);
    // One class miss each time, judged the same way.
    expect(classVoided).toHaveBeenCalledTimes(2);
    expect(classVoided.mock.calls[1]).toEqual(classVoided.mock.calls[0]);
  });
});
