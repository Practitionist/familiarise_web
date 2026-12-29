/**
 * @vitest-environment node
 */

/**
 * withdrawRescheduleRequest — behaviour, not just the enum shape.
 *
 * State-based prisma mock (same idiom as cancel-pending-checkout.test.ts): the
 * tx stub mutates an in-memory store so the CAS guards run for real via the
 * mocked updateMany counts.
 *
 * The asymmetry under test: a WITHDRAWAL restores the booking, a DECLINE does
 * not. Both end the same request, and collapsing them would leave a learner
 * who was declined silently back where they started.
 */

import { describe, expect, it, vi } from "vitest";
interface SlotRow {
  id: string;
  isTentative: boolean;
  completionStatus: string;
}

interface RequestRow {
  id: string;
  status: string;
  initiatedById: string;
  releasedOccurrenceIds: string[];
  appointmentId: string;
  openForAppointmentId: string | null;
  createdAt: Date;
  appointment: {
    consultationId: string | null;
    mentorshipId: string | null;
  };
}

interface Store {
  request: RequestRow | null;
  slots: SlotRow[];
  consultation: { id: string; status: string } | null;
  mentorship: { id: string; status: string } | null;
  /** The from-status on the reschedule's PENDING re-stamp; undefined = no row. */
  origin?: string;
}

let state: Store;

type Data = Record<string, unknown>;
/** The CAS shape both request tables are guarded by. */
interface StatusCas {
  where: { id: string; status?: { in: string[] } };
  data: Data;
}
/** transitionOccurrenceCompletion's shape: the from-set is an `in` list. */
interface SlotCas {
  where: { id: { in: string[] }; completionStatus: { in: string[] } };
  data: Data;
}

function matchSlots(where: SlotCas["where"]): SlotRow[] {
  return state.slots.filter(
    (s) =>
      where.id.in.includes(s.id) &&
      where.completionStatus.in.includes(s.completionStatus),
  );
}

function makeTx() {
  return {
    bookingStatusHistory: {
      create: vi.fn().mockResolvedValue({}),
      // #1589 R-P1-01 — the origin read: the row the reschedule route wrote.
      findFirst: vi.fn(async () =>
        state.origin === undefined ? null : { fromStatus: state.origin },
      ),
    },
    rescheduleRequest: {
      findUnique: vi.fn(async () => state.request),
      updateMany: vi.fn(async ({ where, data }: StatusCas) => {
        const row = state.request;
        if (!row || row.id !== where.id) return { count: 0 };
        // The CAS: the from-set is the state machine.
        if (where.status?.in && !where.status.in.includes(row.status)) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    // A restore re-anchors the payout hold; these bookings carry no earnings.
    appointment: { findUnique: vi.fn(async () => null) },
    appointmentOccurrence: {
      findMany: vi.fn(async ({ where }: SlotCas) =>
        matchSlots(where).map((s) => ({
          id: s.id,
          completionStatus: s.completionStatus,
        })),
      ),
      updateManyAndReturn: vi.fn(async ({ where, data }: SlotCas) => {
        const targets = matchSlots(where);
        targets.forEach((s) => Object.assign(s, data));
        return targets.map((s) => ({ id: s.id }));
      }),
    },
    mentorship: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.mentorship && state.mentorship.id === where.id
          ? { status: state.mentorship.status }
          : null,
      ),
      updateMany: vi.fn(async ({ where, data }: StatusCas) => {
        const row = state.mentorship;
        if (!row || row.id !== where.id) return { count: 0 };
        if (where.status?.in && !where.status.in.includes(row.status)) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    consultation: {
      findUnique: vi.fn(async () => state.consultation ?? null),
      updateMany: vi.fn(async ({ where, data }: StatusCas) => {
        const row = state.consultation;
        if (!row || row.id !== where.id) return { count: 0 };
        if (where.status?.in && !where.status.in.includes(row.status)) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
}

let tx: ReturnType<typeof makeTx>;

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    rescheduleRequest: {
      findUnique: vi.fn(async () => state.request),
    },
    $transaction: vi.fn(async (fn: (t: ReturnType<typeof makeTx>) => unknown) =>
      fn(tx),
    ),
  },
}));

const reportSentryError = vi.hoisted(() => vi.fn());
const reportSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: (...args: unknown[]) => reportSentryError(...args),
  reportSentryMessage: (...args: unknown[]) => reportSentryMessage(...args),
}));

// #1583 A-P0-04 — the withdraw runs under the appointment atom; the lock is
// Redis-backed, so it is a pass-through here and pinned by the call below.
const withAppointmentLock = vi.hoisted(() =>
  vi.fn((_appointmentId: string, fn: () => unknown) => fn()),
);
const { AppointmentBusyError, BookingLockUnavailableError } = vi.hoisted(
  () => ({
    AppointmentBusyError: class AppointmentBusyError extends Error {},
    BookingLockUnavailableError: class BookingLockUnavailableError extends Error {},
  }),
);
vi.mock("../../utils/appointmentlock", () => ({
  __esModule: true,
  AppointmentBusyError,
  BookingLockUnavailableError,
  withAppointmentLock: (...args: [string, () => unknown]) =>
    withAppointmentLock(...args),
}));

import "../fixtures/no-open-dispute";
import { withdrawRescheduleRequest } from "../../lib/booking/reschedule-withdraw";

const INITIATOR = "user-learner";
const OTHER = "user-expert";

function seed(
  overrides: Partial<{
    status: string;
    slots: SlotRow[];
    consultationId: string | null;
    mentorshipId: string | null;
    consultationStatus: string;
    mentorshipStatus: string;
    origin: string;
  }> = {},
) {
  const slots = overrides.slots ?? [
    { id: "slot-1", isTentative: true, completionStatus: "RESCHEDULED" },
    { id: "slot-2", isTentative: true, completionStatus: "RESCHEDULED" },
  ];
  const consultationId =
    overrides.consultationId === undefined
      ? "cons-1"
      : overrides.consultationId;

  state = {
    request: {
      id: "req-1",
      status: overrides.status ?? "PENDING_REVIEW",
      initiatedById: INITIATOR,
      releasedOccurrenceIds: slots.map((s) => s.id),
      appointmentId: "appt-1",
      openForAppointmentId: "appt-1",
      createdAt: new Date("2026-09-19T10:00:00Z"),
      appointment: {
        consultationId,
        mentorshipId: overrides.mentorshipId ?? null,
      },
    },
    slots,
    // The common case: the request was APPROVED when the reschedule opened.
    origin: overrides.origin === undefined ? "APPROVED" : overrides.origin,
    consultation: consultationId
      ? {
          id: consultationId,
          status: overrides.consultationStatus ?? "PENDING",
        }
      : null,
    mentorship: overrides.mentorshipId
      ? {
          id: overrides.mentorshipId,
          status: overrides.mentorshipStatus ?? "PENDING",
        }
      : null,
  };
  tx = makeTx();
  reportSentryError.mockClear();
  reportSentryMessage.mockClear();
  withAppointmentLock.mockClear();
}

describe("withdrawRescheduleRequest", () => {
  it("restores the released slots and reopens the appointment's lock", async () => {
    seed();

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: true });
    expect(state.slots).toEqual([
      { id: "slot-1", isTentative: false, completionStatus: "SCHEDULED" },
      { id: "slot-2", isTentative: false, completionStatus: "SCHEDULED" },
    ]);
    expect(state.request?.status).toBe("WITHDRAWN");
    // Terminal, so the nullable-unique stops reserving the appointment. Miss
    // this and every later reschedule of this booking is blocked forever.
    expect(state.request?.openForAppointmentId).toBeNull();
  });

  it("lets someone the caller vouched for as acting for the initiator's side withdraw", async () => {
    seed();

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: OTHER,
      sameSideActor: true,
    });

    expect(result).toEqual({ withdrawn: true });
    expect(state.request?.status).toBe("WITHDRAWN");
    expect(state.slots.every((s) => s.completionStatus === "SCHEDULED")).toBe(
      true,
    );
  });

  it("refuses anyone who did not open it, and touches nothing", async () => {
    seed();

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: OTHER,
    });

    expect(result).toEqual({ withdrawn: false, reason: "NOT_INITIATOR" });
    expect(state.request?.status).toBe("PENDING_REVIEW");
    expect(state.slots.every((s) => s.completionStatus === "RESCHEDULED")).toBe(
      true,
    );
  });

  it("refuses a request that already resolved", async () => {
    seed({ status: "ACCEPTED" });

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: false, reason: "PROPOSAL_NOT_OPEN" });
    expect(state.slots.every((s) => s.completionStatus === "RESCHEDULED")).toBe(
      true,
    );
  });

  it("reports a lost CAS as PROPOSAL_NOT_OPEN, not as an error", async () => {
    seed();
    // The other party answers between the open-status read and the CAS. The
    // transition then matches zero rows and throws IllegalTransitionError —
    // a modelled outcome, so it must not reach Sentry or become a 500.
    tx.rescheduleRequest.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: false, reason: "PROPOSAL_NOT_OPEN" });
    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it.each([
    new AppointmentBusyError("appt-1"),
    new BookingLockUnavailableError("appointment"),
  ])(
    "hands the route a held or unreachable lock (%s) without reporting it",
    async (held) => {
      seed();
      withAppointmentLock.mockRejectedValueOnce(held);

      await expect(
        withdrawRescheduleRequest({
          rescheduleRequestId: "req-1",
          withdrawnById: INITIATOR,
        }),
      ).rejects.toBe(held);
      expect(reportSentryError).not.toHaveBeenCalled();
    },
  );

  it("puts a consultation back to APPROVED so it leaves the allocate queue", async () => {
    seed();

    await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(state.consultation?.status).toBe("APPROVED");
    expect(withAppointmentLock).toHaveBeenCalledWith(
      "appt-1",
      expect.any(Function),
    );
  });

  // #1589 R-P1-01 / R-P1-04 — the restore target is the ORIGIN status.
  it("writes no parent transition when the request was PENDING all along", async () => {
    seed({ origin: "PENDING" });

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: true });
    expect(state.consultation?.status).toBe("PENDING");
    expect(tx.consultation.updateMany).not.toHaveBeenCalled();
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });

  it("restores an unpaid origin to APPROVED_PENDING_PAYMENT, never APPROVED", async () => {
    seed({ origin: "APPROVED_PENDING_PAYMENT" });

    await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(state.consultation?.status).toBe("APPROVED_PENDING_PAYMENT");
  });

  it("treats a literal UNKNOWN pre-image as no origin", async () => {
    // appendHistory writes "UNKNOWN" when its pre-read lost a race (A12).
    seed({ origin: "UNKNOWN" });

    await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(state.consultation?.status).toBe("PENDING");
    expect(tx.consultation.updateMany).not.toHaveBeenCalled();
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  });

  it("refuses to guess APPROVED and reports once when no origin row exists", async () => {
    seed({ origin: undefined });
    state.origin = undefined;

    await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(state.consultation?.status).toBe("PENDING");
    expect(tx.consultation.updateMany).not.toHaveBeenCalled();
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  });

  it("restores a WHOLE-subscription reschedule to APPROVED", async () => {
    // E2E-audit P1 fix. A whole-booking reschedule (no slotIds) flips the
    // mentorship to PENDING via the reschedule route. Withdrawing used to
    // leave it there, stranded in the expert's request queue, where
    // expirePendingMentorships could EXPIRE + fully refund a plan that
    // still owed — or had already delivered — sessions.
    seed({
      consultationId: null,
      mentorshipId: "sub-1",
      mentorshipStatus: "PENDING",
    });

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: true });
    expect(state.mentorship?.status).toBe("APPROVED");
    expect(tx.consultation.updateMany).not.toHaveBeenCalled();
    // The slots still restore alongside the parent.
    expect(state.slots.every((s) => s.completionStatus === "SCHEDULED")).toBe(
      true,
    );
  });

  it("never promotes a PENDING mentorship when no origin row exists", async () => {
    // A partial proposal on a never-approved mentorship leaves the parent
    // PENDING and writes no origin row; the request row cannot tell it from a
    // whole-booking flip, so the safe direction is no write (reported once).
    seed({
      consultationId: null,
      mentorshipId: "sub-1",
      mentorshipStatus: "PENDING",
      origin: undefined,
    });
    state.origin = undefined;

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: true });
    expect(state.mentorship?.status).toBe("PENDING");
    expect(tx.mentorship.updateMany).not.toHaveBeenCalled();
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  });

  it("leaves a PARTIAL mentorship proposal's parent alone (#448)", async () => {
    // #448's guarantee survives: a partial (per-session) proposal never
    // flipped the parent, so it sits at APPROVED and the restore must not
    // touch it. The PENDING-only read is what distinguishes the two.
    seed({
      consultationId: null,
      mentorshipId: "sub-1",
      mentorshipStatus: "APPROVED",
    });

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: true });
    expect(state.mentorship?.status).toBe("APPROVED");
    expect(tx.mentorship.updateMany).not.toHaveBeenCalled();
    expect(state.slots.every((s) => s.completionStatus === "SCHEDULED")).toBe(
      true,
    );
  });

  it("answers ORIGINAL_TIME_TAKEN when the restore meets the overlap constraint (#1846 SM-B15)", async () => {
    seed();
    tx.appointmentOccurrence.updateManyAndReturn.mockRejectedValueOnce(
      new Error(
        'violates exclusion constraint "occurrence_no_confirmed_overlap"',
      ),
    );

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: false, reason: "ORIGINAL_TIME_TAKEN" });
    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it("reports a partial restore instead of claiming success silently", async () => {
    // One row's status drifted, so the RESCHEDULED-filtered updateMany skips
    // it. The withdrawal is committed and correct, but the booking is
    // half-restored and nothing else would ever say so.
    seed({
      slots: [
        { id: "slot-1", isTentative: true, completionStatus: "RESCHEDULED" },
        { id: "slot-2", isTentative: true, completionStatus: "CANCELLED" },
      ],
    });

    const result = await withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
    });

    expect(result).toEqual({ withdrawn: true });
    expect(reportSentryError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("restored 1 of 2"),
      }),
      expect.objectContaining({ op: "reschedule-withdraw-partial" }),
    );
  });
});

it("writes nothing when the caller's role is gone by the time the lock is held", async () => {
  seed();
  const before = structuredClone(state);
  await expect(
    withdrawRescheduleRequest({
      rescheduleRequestId: "req-1",
      withdrawnById: INITIATOR,
      refusalNow: async () => "NO_LONGER_A_PARTY",
    }),
  ).resolves.toMatchObject({
    withdrawn: false,
    refusal: "NO_LONGER_A_PARTY",
  });
  expect(state).toEqual(before);
});
