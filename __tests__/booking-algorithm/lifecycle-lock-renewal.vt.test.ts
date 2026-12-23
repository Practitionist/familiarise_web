/** @vitest-environment node */
/**
 * A lifecycle mutation's retry loop must not outlive its lock.
 *
 * `withAppointmentLock` grants `APPOINTMENT_LOCK_TTL_MS` (75 s) once. Two
 * callers wrap `withSerializableRetry` — four attempts — AROUND that grant
 * without renewing it:
 *
 * - `lib/booking/abandon.ts`: 4 × (10 s maxWait + 15 s timeout) ≈ 100 s
 * - `lib/booking/lapse-approved-request.ts`: 4 × (10 s + 30 s) ≈ 160 s
 *
 * So the grant can lapse mid-run and a second writer can take the key. The
 * damage is bounded and this file says exactly how: every CAS in both bodies
 * carries its state (and money) predicate in the UPDATE's WHERE, so the second
 * writer matches zero rows and answers with its own typed refusal. What lapsing
 * costs is the SERIALISATION, which is the whole reason the coarsest key exists.
 *
 * Both now re-grant per attempt, the shape the approval path already uses
 * through `renewApprovalLock` (#1319).
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "./setup.vt";

vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    // The withdrawal's ownership read, and the CAS body. `updateMany` matching
    // zero rows is the honest answer here — the request is not
    // APPROVED_PENDING_PAYMENT — and it is exactly what makes the pin below
    // about the RENEWAL rather than about a successful withdrawal.
    consultation: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointment: {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointmentOccurrence: {
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // `refusalFor` reads this to tell NOT_ABANDONABLE from ALREADY_PAID once the
    // CAS misses, so without it the withdrawal ends on a TypeError instead of the
    // typed refusal the renewal is then asserted against.
    payment: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
  };
  db.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
});

const lockRenewals: unknown[] = vi.hoisted(() => []);
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: async (
    id: string,
    fn: (lock: unknown) => Promise<unknown>,
  ) => fn({ key: `appointment-lock:${id}` }),
  renewAppointmentLock: vi.fn(async (lock: unknown) => {
    lockRenewals.push(lock);
    return true;
  }),
}));

vi.mock("../../scripts/payments/cleanup-abandoned-payments", () => ({
  cancelPaymentIntent: vi.fn().mockResolvedValue(undefined),
}));

// Both modules under test reach the notification and refund world only AFTER
// their CAS has matched, and neither assertion below depends on any of it:
// `stageNoticesForAppointmentHolds` and `notifyConsulteeRequestExpired` stage
// outbox rows, and `softCancelTrialAppointmentInTx` refunds. Left real they drag
// `lib/email` (resend + react-email), `lib/novu/{service,outbox}` and
// `lib/payments/operations/*` in behind them — and `lib/novu/client` evaluates
// `@novu/api` at import time, whose module scope reads the `Request` global the
// jsdom environment lacks. The suite then dies with `ReferenceError: Request is
// not defined` before a single test runs. The shared `./setup` mock of the
// `lib/novu` barrel is not enough: these chains import the leaves directly.
vi.mock("../../lib/booking/backup-interest", () => ({
  flushBackupInterestNotices: vi.fn().mockResolvedValue(undefined),
  stageNoticesForAppointmentHolds: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/booking/expiry-notices", () => ({
  notifyConsulteeRequestExpired: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/trials/cancellation", () => ({
  softCancelTrialAppointmentInTx: vi.fn().mockResolvedValue(0),
}));

import { abandonBooking } from "@/lib/booking/abandon";
import { withdrawApproval } from "@/lib/booking/lapse-approved-request";
import prisma from "@/lib/prisma";

const db = await vi.hoisted(async () => {
  const { default: prisma } = await import("@/lib/prisma");
  return prisma as unknown as {
    appointment: { findFirst: Mock; findUnique: Mock };
    consultation: { findUnique: Mock };
  };
});

const CONSULTATION_ROW = {
  id: "consult-1",
  status: "APPROVED_PENDING_PAYMENT",
  consultationPlan: { expertProfileId: "cp-1" },
  requestedBy: { user: { id: "buyer-1", name: "Buyer" } },
  appointment: {
    id: "appt-1",
    organizationId: null,
    occurrences: [{ startsAt: new Date("2026-09-24T09:00:00Z") }],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  lockRenewals.length = 0;
  db.appointment.findUnique.mockResolvedValue(null);
  db.appointment.findFirst.mockResolvedValue(null);
  db.consultation.findUnique.mockResolvedValue(CONSULTATION_ROW);
});

describe("abandon re-grants the appointment lock on every attempt", () => {
  it("calls the renewal with the grant the lock handed it", async () => {
    // Executed through `withAppointmentLock`'s own shape: the mock hands the
    // grant to the callback exactly as the real wrapper does, so a caller that
    // stopped threading it through would be visible here.
    db.appointment.findUnique.mockResolvedValue({
      id: "appt-1",
      deletedAt: null,
      organizationId: null,
      consultation: { id: "consult-1", requestedBy: { userId: "buyer-1" } },
      mentorship: null,
      trial: null,
      webinar: null,
      class: null,
    });
    db.consultation.findUnique.mockResolvedValue({
      ...CONSULTATION_ROW,
      // The CAS pre-read the transition helper takes.
      status: "PENDING",
    });

    // Whatever this answers (the CAS body is not what is under test here, and a
    // refusal is a perfectly good outcome), the renewal is the first statement
    // of the attempt and must have run.
    await abandonBooking({
      appointmentId: "appt-1",
      userId: "buyer-1",
    }).catch(() => undefined);

    expect(lockRenewals).toEqual([{ key: "appointment-lock:appt-1" }]);
  });
});

describe("withdrawApproval re-grants it too", () => {
  it("calls it once per attempt, with the grant the lock handed over", async () => {
    const renewLock = vi.fn().mockResolvedValue(undefined);

    // The renewal is the first statement of the attempt, so it fires even
    // though the CAS below then refuses (this request is not
    // APPROVED_PENDING_PAYMENT at write time) and the route answers 409.
    await withdrawApproval({
      id: "consult-1",
      actor: {
        userId: "consultant-1",
        expertProfileId: "cp-1",
        privileged: false,
      },
      lock: async (_id, fn) => fn({ key: "appointment-lock:appt-1" }),
      renewLock,
    }).catch(() => undefined);

    expect(renewLock).toHaveBeenCalledWith({ key: "appointment-lock:appt-1" });
  });
});
