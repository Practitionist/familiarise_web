/**
 * @vitest-environment node
 */

/**
 * #1424 — the tentative-clear sweep of `reconcile-occurrence-availability` reads a
 * cohort of tentative slots whose payment succeeded and then stamps them
 * confirmed. The write used to be scoped by `id IN (...)` alone, so it did not
 * care whether a row was still in the cohort. A partial reschedule releases a
 * slot as `isTentative=true` / `completionStatus=RESCHEDULED` while leaving the
 * parent APPROVED, which the sweep's parent-status guard does not see; a slot
 * that moved that way between the read and the write was stamped confirmed and
 * blocked the expert's calendar for a session nobody would ever deliver.
 * ADR 21: a sweep repeats its own predicate in the WHERE it writes with.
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
vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    appointmentOccurrence: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointment: { findMany: vi.fn().mockResolvedValue([]) },
    expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
    $disconnect: vi.fn(),
  };
  return { __esModule: true, default: db };
});

vi.mock("../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  LONG_JOB_TTL_MS: 1,
  withCronLock: (_key: string, _opts: unknown, fn: () => unknown) => fn(),
}));

const reportSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: vi.fn(),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
}));
// The cross-run dedupe has its own suite; here every finding is new.
vi.mock("../../lib/observability/standing-finding", () => ({
  __esModule: true,
  reportStandingFinding: async (_args: unknown, report: () => void) => {
    report();
    return true;
  },
}));

const recordSystemErrorSafe = vi.hoisted(() => vi.fn());
vi.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemErrorSafe: (...a: unknown[]) => recordSystemErrorSafe(...a),
}));

const revalidateConflicts = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => ({ isValid: true })),
);
vi.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  __esModule: true,
  ScheduleValidationService: class {
    revalidateConflicts = (...a: unknown[]) => revalidateConflicts(...a);
  },
}));

// This job reads and repairs; it never places a session. Loading the
// allocator from it fails every test in this file.
vi.mock("../../lib/booking/allocation", () => {
  throw new Error("the reconcile job must not load the allocator");
});

import prisma from "../../lib/prisma";
import { reconcileOccurrenceAvailability } from "../../scripts/appointments/reconcile-occurrence-availability";
import { OccurrenceCompletionStatus } from "@prisma/client";
import {
  buildDeadHoldFilter,
  OCCUPYING_OCCURRENCE_WHERE,
} from "../../utils/scheduling-engine/occupancyPolicy";
import {
  eventAppointment,
  HOST,
  NOW,
  occupancyDb,
  SESSION,
} from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";
import type { Row } from "../fixtures/mem-db";

const EXPERT_SEAT = { userId: "u-host", role: "EXPERT" };
const LEARNER_SEAT = { userId: "u-learner", role: "LEARNER" };
/** A paid 1:1 session left tentative, as the sweep reads it. */
const row = (
  id: string,
  participants = [EXPERT_SEAT, LEARNER_SEAT],
  expertProfileId: string | null = "p-host",
) => ({
  id,
  appointmentId: `apt-${id}`,
  startsAt: new Date("2026-10-01T10:00:00Z"),
  endsAt: new Date("2026-10-01T10:30:00Z"),
  expertProfileId,
  appointment: { participants },
});

describe("reconcile-occurrence-availability × tentative-clear race (#1424)", () => {
  it("reports a paid session whose time someone else holds, and confirms only the free one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValueOnce([
      row("held"),
      row("free"),
    ]);
    (prisma.appointmentOccurrence.updateMany as Mock).mockResolvedValueOnce({
      count: 1,
    });
    revalidateConflicts.mockResolvedValueOnce({ isValid: false });

    const result = await reconcileOccurrenceAvailability();

    expect(result).toMatchObject({ tentativeFlagsCleared: 1, errors: [] });
    expect(revalidateConflicts).toHaveBeenCalledWith(
      [new Date("2026-10-01T10:00:00Z")],
      "u-host",
      ["apt-held"],
      "u-learner",
      undefined,
      "p-host",
    );
    expect(
      (prisma.appointmentOccurrence.updateMany as Mock).mock.calls.map(
        (c) => c[0].where.id,
      ),
    ).toEqual(["free"]);
    expect(reportSentryMessage).toHaveBeenCalledWith(
      expect.stringContaining("another booking holds their time"),
      expect.objectContaining({
        extra: { count: 1, occurrenceIds: ["held"] },
      }),
    );
  });

  it("checks the calendar of the expert the session names when no expert is seated", async () => {
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValueOnce([
      row("unseated", [LEARNER_SEAT]),
    ]);
    (prisma.expertProfile.findUnique as Mock).mockResolvedValueOnce({
      userId: "u-host",
    });
    revalidateConflicts.mockResolvedValueOnce({ isValid: false });

    await expect(reconcileOccurrenceAvailability()).resolves.toMatchObject({
      tentativeFlagsCleared: 0,
    });

    expect(revalidateConflicts).toHaveBeenCalledWith(
      expect.anything(),
      "u-host",
      ["apt-unseated"],
      "u-learner",
      undefined,
      "p-host",
    );
    expect(prisma.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["no expert", row("unknown", [LEARNER_SEAT], null)],
    ["no learner", row("unknown", [EXPERT_SEAT])],
  ])(
    "leaves and reports a session with %s on record",
    async (_who, unchecked) => {
      (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValueOnce([
        unchecked,
      ]);

      await reconcileOccurrenceAvailability();

      expect(revalidateConflicts).not.toHaveBeenCalled();
      expect(prisma.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
      expect(reportSentryMessage).toHaveBeenCalledWith(
        expect.stringContaining("could not be checked"),
        expect.objectContaining({
          extra: { count: 1, occurrenceIds: ["unknown"] },
        }),
      );
    },
  );

  it("skips a slot whose completion status changed after the cohort read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Two slots read; one is moved to RESCHEDULED by a partial reschedule
    // before the write lands, so the CAS matches only the other.
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValueOnce([
      row("slot-live"),
      row("slot-rescheduled"),
    ]);
    (prisma.appointmentOccurrence.updateMany as Mock)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const result = await reconcileOccurrenceAvailability();

    const calls = (prisma.appointmentOccurrence.updateMany as Mock).mock.calls;
    expect(calls.map((c) => c[0].where.id)).toEqual([
      "slot-live",
      "slot-rescheduled",
    ]);
    const write = calls[0][0];
    expect(write.data).toEqual({ isTentative: false });
    // The cohort predicate is repeated at write time, so a row that left the
    // cohort cannot be stamped confirmed by its id alone.
    expect(write.where.isTentative).toBe(true);
    expect(write.where.deletedAt).toBeNull();
    expect(write.where.completionStatus.in).not.toContain(
      OccurrenceCompletionStatus.RESCHEDULED,
    );
    expect(write.where.completionStatus.in).not.toContain(
      OccurrenceCompletionStatus.CANCELLED,
    );
    expect(write.where.completionStatus.in).toContain(
      OccurrenceCompletionStatus.SCHEDULED,
    );

    // Only the row the write actually matched is counted, and the shortfall is
    // logged rather than swallowed.
    expect(result.tentativeFlagsCleared).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("reconcile_tentative_clear_raced"),
    );
    warn.mockRestore();
  });
});

describe("reconcile-occurrence-availability × overlapping tentative rows", () => {
  it("skips a row that would violate the overlap constraint and still clears the rest", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValueOnce([
      row("slot-overlap"),
      row("slot-clean"),
    ]);
    const exclusion = Object.assign(
      new Error(
        'conflicting key value violates exclusion constraint "occurrence_no_confirmed_overlap"',
      ),
      { code: "23P01" },
    );
    (prisma.appointmentOccurrence.updateMany as Mock)
      .mockRejectedValueOnce(exclusion)
      .mockResolvedValueOnce({ count: 1 });

    const result = await reconcileOccurrenceAvailability();

    expect(result.tentativeFlagsCleared).toBe(1);
    expect(reportSentryMessage).toHaveBeenCalledWith(
      expect.stringContaining("another booking holds their time"),
      expect.objectContaining({
        extra: { count: 1, occurrenceIds: ["slot-overlap"] },
      }),
    );
    warn.mockRestore();
  });

  it("leaves a session whose calendar can't be read, reports it, and still clears the others", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValueOnce([
      row("slot-first"),
      row("slot-unreadable"),
      row("slot-last"),
    ]);
    revalidateConflicts
      .mockResolvedValueOnce({ isValid: true })
      .mockRejectedValueOnce(new Error("connection lost"));
    (prisma.appointmentOccurrence.updateMany as Mock).mockResolvedValue({
      count: 1,
    });

    const result = await reconcileOccurrenceAvailability();

    const written = (
      prisma.appointmentOccurrence.updateMany as Mock
    ).mock.calls.map((c) => c[0].where.id);
    expect(written).toEqual(["slot-first", "slot-last"]);
    expect(result.tentativeFlagsCleared).toBe(2);
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([
      expect.stringMatching(/slot-unreadable.*connection lost/),
    ]);
    error.mockRestore();
  });

  it("never selects slots whose capture is parked for an auto-refund", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await reconcileOccurrenceAvailability();
    const where = (prisma.appointmentOccurrence.findMany as Mock).mock
      .calls[0][0].where;
    expect(JSON.stringify(where.appointment.NOT)).toContain(
      "Auto-refund pending:",
    );
  });
});

describe("reconcile-occurrence-availability result semantics (QA #1741)", () => {
  it("reports a completed run with findings as success: true, not a failed run", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const overlap = (id: string, appointmentId: string) => ({
      id,
      appointmentId,
      startsAt: new Date("2026-10-01T10:00:00Z"),
      endsAt: new Date("2026-10-01T11:00:00Z"),
      appointment: {
        consultation: {
          consultationPlan: {
            expertProfile: {
              id: "cp-1",
              user: { id: "u-c", name: "Olivia", email: "o@x.test" },
            },
          },
        },
        mentorship: null,
        webinar: null,
        class: null,
        trial: null,
      },
    });
    // First read: the tentative-clear cohort (empty); second: the double-
    // booking page with two overlapping occurrences for one expert.
    (prisma.appointmentOccurrence.findMany as Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        overlap("occ-1", "apt-1"),
        overlap("occ-2", "apt-2"),
      ]);
    (
      prisma as unknown as {
        systemEvent: { findFirst: Mock; findMany: Mock };
      }
    ).systemEvent = {
      findFirst: vi.fn().mockResolvedValue({ id: "seen" }),
      findMany: vi.fn().mockResolvedValue([]),
    };

    const result = await reconcileOccurrenceAvailability();

    expect(result.doubleBookingsDetected).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
  });
});

describe("reconcile-occurrence-availability × participant drift", () => {
  it("reports drift once per run, with the count and ids in the extras", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    (prisma.appointment.findMany as Mock).mockResolvedValueOnce(
      ["apt-1", "apt-2", "apt-3"].map((id) => ({
        id,
        appointmentType: "WEBINAR",
      })),
    );

    await reconcileOccurrenceAvailability();

    const drift = reportSentryMessage.mock.calls.filter(
      ([, opts]) =>
        opts.op === "reconcile-occurrence-availability.participant-drift",
    );
    expect(drift).toHaveLength(1);
    expect(drift[0][1].extra).toEqual({
      count: 3,
      appointmentIds: ["apt-1", "apt-2", "apt-3"],
    });
  });
});

/**
 * The double-booking scan reads what the rest of the system counts as holding
 * an expert's time: an occurrence that still occupies (not soft-deleted, not
 * host-cancelled, not CANCELLED) on a booking that is not a dead hold, judged
 * on one clock for the run. A true overlap among those rows is still a finding.
 */
describe("reconcile-occurrence-availability × double-booking scan", () => {
  const occurrenceFindMany = prisma.appointmentOccurrence.findMany as Mock;

  type ScanRead = {
    orderBy?: unknown;
    where: {
      endsAt: { gt: Date };
      startsAt: { lt: Date };
      appointment: { AND: unknown[] };
    };
  };

  /** The scan's page read is the one ordered by start and id; the tentative-clear cohort is not ordered. */
  function scanRead(): ScanRead {
    const read = occurrenceFindMany.mock.calls
      .map(([args]) => args as ScanRead)
      .find((args) => Array.isArray(args.orderBy));
    if (!read) throw new Error("the double-booking scan did not read");
    return read;
  }

  const host = { id: "ep-1", user: { id: "u-host", name: "Hannah" } };

  /** An hour-long session of the host's own consultation plan. */
  function session(id: string, startsAt: string) {
    const start = new Date(startsAt);
    return {
      id,
      appointmentId: `apt-${id}`,
      startsAt: start,
      endsAt: new Date(start.getTime() + 60 * 60_000),
      appointment: {
        consultation: { consultationPlan: { expertProfile: host } },
        mentorship: null,
        webinar: null,
        class: null,
        trial: null,
      },
    };
  }

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("reads only occurrences that still hold their time", async () => {
    await reconcileOccurrenceAvailability();

    // A host-cancelled class session keeps its row and frees its time.
    expect(scanRead().where).toMatchObject(OCCUPYING_OCCURRENCE_WHERE);
  });

  it("subtracts dead holds on the same clock the scan's window uses", async () => {
    await reconcileOccurrenceAvailability();

    const { where } = scanRead();
    const now = where.endsAt.gt;
    // A lapsed pay-link no longer holds its time, so a rebooking over it is not a finding.
    expect(where.appointment.AND).toContainEqual({
      NOT: buildDeadHoldFilter(now),
    });
    expect(where.startsAt.lt.getTime() - now.getTime()).toBe(
      60 * 24 * 60 * 60 * 1000,
    );
  });

  describe("a draft class's session", () => {
    const owner = {
      id: HOST.profileId,
      user: { id: HOST.userId, name: "Hannah" },
    };
    /** The host's draft class, readable as the scan resolves its expert. */
    const draftClass = (session: Row = {}) => {
      const appointment = eventAppointment({
        id: "draft",
        sessions: [session],
      });
      Object.assign((appointment.class as { classPlan: Row }).classPlan, {
        expertProfile: owner,
      });
      return appointment;
    };
    /** Another booking of the host's at the draft session's hour. */
    const booking = (kind: Row, isTentative: boolean): Row => {
      const appointment: Row = {
        id: "booking",
        consultation: null,
        mentorship: null,
        webinar: null,
        class: null,
        trial: null,
        participants: [],
        payments: [],
        rescheduleRequests: [],
        ...kind,
      };
      appointment.occurrences = [
        {
          id: "booking-session",
          appointmentId: "booking",
          appointment,
          ...SESSION,
          isTentative,
          deletedAt: null,
          hostCancelledAt: null,
          completionStatus: "SCHEDULED",
        },
      ];
      return appointment;
    };
    const SOLD_SESSION = booking(
      {
        consultation: {
          status: "APPROVED",
          consultationPlan: { expertProfile: owner },
        },
      },
      false,
    );
    const UNPAID_TRIAL_HOLD = booking(
      {
        trial: {
          status: "AWAITING_PAYMENT",
          expertProfileId: HOST.profileId,
          expertProfile: owner,
        },
      },
      true,
    );
    /** One run over `appointments`, the scan's page answered by its own where. */
    const scan = (appointments: Row[]) => {
      occurrenceFindMany
        .mockResolvedValueOnce([])
        .mockImplementationOnce(
          occupancyDb(appointments).appointmentOccurrence.findMany,
        );
      (prisma as unknown as { systemEvent: { findFirst: Mock } }).systemEvent =
        { findFirst: vi.fn().mockResolvedValue(null) };
      return reconcileOccurrenceAvailability();
    };

    beforeEach(() => {
      freezeDateAt(NOW.toISOString());
      recordSystemErrorSafe.mockClear();
    });
    afterEach(() => vi.useRealTimers());

    it("raises nothing while it is tentative, even over a sold session", async () => {
      const result = await scan([
        draftClass({ isTentative: true }),
        SOLD_SESSION,
      ]);
      expect(result.doubleBookingsDetected).toBe(0);
      expect(recordSystemErrorSafe).not.toHaveBeenCalled();
    });

    it("once confirmed, is reported once against a live hold on its time and named as a draft", async () => {
      const result = await scan([draftClass(), UNPAID_TRIAL_HOLD]);
      expect(result.doubleBookings).toEqual([
        expect.objectContaining({
          expertId: HOST.userId,
          appointments: ["draft", "booking"],
        }),
      ]);
      expect(recordSystemErrorSafe).toHaveBeenCalledTimes(1);
      expect(recordSystemErrorSafe).toHaveBeenCalledWith(
        expect.objectContaining({
          summary: `double-booking detected for expert ${HOST.profileId}`,
          context: expect.objectContaining({ eventStatuses: ["DRAFT", null] }),
        }),
      );
    });
  });

  it("still reports a true overlap between the rows it reads", async () => {
    // The tentative-clear cohort is empty; the scan's page holds an unpaid but
    // committed hold and a confirmed session at the same hour.
    occurrenceFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        session("confirmed", "2027-01-11T04:30:00Z"),
        session("held", "2027-01-11T04:30:00Z"),
      ]);
    (prisma as unknown as { systemEvent: { findFirst: Mock } }).systemEvent = {
      findFirst: vi.fn().mockResolvedValue(null),
    };

    const result = await reconcileOccurrenceAvailability();

    expect(result.doubleBookingsDetected).toBe(1);
    expect(result.doubleBookings[0]).toMatchObject({
      expertId: "u-host",
      appointments: ["apt-confirmed", "apt-held"],
    });
    expect(recordSystemErrorSafe).toHaveBeenCalledTimes(1);
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  });
});
