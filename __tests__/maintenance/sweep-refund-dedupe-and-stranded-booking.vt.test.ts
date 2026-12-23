/**
 * @vitest-environment node
 */

/**
 * P0-4 — every automatic refund in the two maintenance sweeps carries a
 * `dedupeKey`, so `Refund`'s unique index is the at-most-once guarantee.
 *
 * Unkeyed, the only guard left was `refundPayment`'s re-derivation of the
 * refundable balance inside its own Serializable transaction. That is a
 * read-then-write, and `Refund` carries no unique constraint on `paymentId`, so
 * two concurrent unkeyed runs — which an expired `cron:lock:` grant allows, and
 * which is the exact situation these two jobs are locked for — both read
 * `refundable = amount`, both pass, and both create a Refund row. The money
 * leaves twice. `with-cron-lock` says the CAS guards, not the lock, are the
 * correctness backstop; an unkeyed refund was the one place that was untrue.
 *
 * The key is derived from the arm and the payment id ONLY, so a re-run produces
 * the identical string (a key that varied per run would never dedupe anything),
 * and each arm owns its own namespace so two sweeps that legitimately refund the
 * same payment for different reasons do not read each other's refund as their
 * own completed work.
 *
 * P0-3 — the paid-but-unallocated 48 h arm refuses a booking parked by a
 * declined reschedule. A reschedule releases a slot IN PLACE
 * (`isTentative: true` + `RESCHEDULED`), and a decline PUTS IT BACK — the
 * restore is withdraw's and expiry's path, so the released rows go back to
 * SCHEDULED and the parent leaves PENDING. Only when the original time was
 * taken while the proposal was open does the decline park the parent (settled
 * to its origin) with the sessions still released and a human to place them.
 * That parked booking is the shape this arm must refuse: a whole-booking
 * reschedule also leaves the parent PENDING, which is exactly what the 48 h
 * arm selects, so a paid plan parked by a decline (or by a restore that could
 * not finish) was EXPIRED and refunded in full with nobody having cancelled it.
 * The predicate is stated on the LIVE SLOT, so it holds whatever parent status
 * the reschedule work chooses — a restored decline has no RESCHEDULED row left
 * and is an ordinary booking again — and it rides the CAS WHERE as well as the
 * cohort read.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { AppointmentStatus, PaymentStatus } from "@prisma/client";

const refundBookingPayment = vi.hoisted(() => vi.fn());
const mockDriveRefundOwed = vi.hoisted(() => vi.fn());
const isPartialMarkerPresenceQuery = (
  select: Record<string, unknown> | undefined,
) => select?.id === true && Object.keys(select).length === 1;
const forwardOwedMarker = async (marker: {
  paymentId: string;
  key: string;
  reason: string;
}) => {
  const result = await refundBookingPayment({
    paymentId: marker.paymentId,
    reason: marker.reason,
    initiatedByUserId: null,
    dedupeKey: marker.key,
  });
  return {
    kind: "refunded",
    refund: {
      refundId: "refund-1",
      amountRefundedPaise: result?.amountRefundedPaise ?? 150000,
      rail: result?.rail,
      status: "SUCCEEDED",
    },
  };
};
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: (...a: unknown[]) =>
    refundBookingPayment(...(a as [never])),
}));

vi.mock("../../lib/payments/operations/refund-owed", async () => ({
  ...(
    await vi.importActual<
      typeof import("../fixtures/booking-expiry-test-doubles.vt")
    >("../fixtures/booking-expiry-test-doubles.vt")
  ).refundOwedTestModule,
  driveRefundOwed: (...args: unknown[]) => mockDriveRefundOwed(...args),
}));

// The no-show detector moves money only on Stream's settled record: only the consultee was there.
vi.mock("../../lib/meetings/settle-attendance", () => ({
  __esModule: true,
  settleOccurrenceAttendance: vi.fn(async function () {
    return {
      kind: "settled",
      intervals: [
        {
          userId: "user-consultee",
          joinedAt: new Date(Date.now() - 4 * 3_600_000),
          leftAt: new Date(Date.now() - 3 * 3_600_000),
        },
      ],
    };
  }),
}));

vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn(async () => undefined);
  return {
    __esModule: true,
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
  };
});

vi.mock("../../lib/support/create-ticket", () => ({
  __esModule: true,
  createTicket: vi.fn(async function () {
    return { id: "ticket-1" };
  }),
  createSupportTicket: vi.fn(async function () {
    return { id: "ticket-1" };
  }),
}));

vi.mock("../../lib/novu/service", () => ({
  __esModule: true,
  notifyUnscheduledSubscriptionNudge: vi.fn(async function () {
    return { success: true };
  }),
  notifyAppointmentCancelled: vi.fn(async () => undefined),
  notifyRefundProcessed: vi.fn(async () => undefined),
}));

vi.mock("../../lib/novu/outbox", () => ({
  __esModule: true,
  deriveTransactionId: (...parts: unknown[]) => parts.join("|"),
}));

vi.mock("../../lib/novu/stage-bell", () => ({
  __esModule: true,
  stageBell: vi.fn(async () => undefined),
}));

vi.mock("../../lib/email", () => ({
  requestExpiringEntityRef: undefined,
  REQUEST_EXPIRING_EMAIL_TYPE: undefined,
  __esModule: true,
  EMAIL_BUDGET_MS: { JOB: 1 },
  refundOnItsWay: (paise: number) => `₹${paise / 100}`,
  SUBSCRIPTION_UNSCHEDULED_NUDGE_EMAIL_TYPE: "SUB_NUDGE",
  unscheduledNudgeEntityRef: (id: string, s: number) => `sub:${id}:${s}`,
  stageUnscheduledSubscriptionNudgeEmail: vi.fn(async function () {
    return {
      staged: [],
      renderFailures: 0,
    };
  }),
  sendAppointmentCancelledEmail: vi.fn(async function () {
    return { sent: 1 };
  }),
  sendRefundProcessedEmail: vi.fn(async function () {
    return { sent: 1 };
  }),
}));

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  __esModule: true,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
}));

vi.mock("../../lib/prisma", async () => {
  const {
    bookingExpiryPrismaModels,
    withNoRefundOwedMarker,
    countRefundOwedBatch,
  } = await vi.importActual<
    typeof import("../fixtures/booking-expiry-test-doubles.vt")
  >("../fixtures/booking-expiry-test-doubles.vt");
  const paymentRows = vi.fn(async (): Promise<{ id: string }[]> => []);
  const db: Record<string, unknown> = {
    ...bookingExpiryPrismaModels(),
    payment: {
      findMany: paymentRows,
      updateMany: async () => ({ count: 1 }),
    },
    refund: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: async () => null,
    },
    emailOutbox: { findMany: vi.fn().mockResolvedValue([]) },
    // The no-show claim writes the expert's reliability strike.
    systemEvent: { create: vi.fn().mockResolvedValue({}) },
    supportTicket: { findFirst: vi.fn().mockResolvedValue(null) },
    maintenanceWindow: { findMany: vi.fn().mockResolvedValue([]) },
    platformIncident: { findMany: vi.fn().mockResolvedValue([]) },
    windowBackupInterest: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    notificationOutbox: {
      upsert: vi.fn(async function () {
        return {};
      }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    // The claim owes the cancelled booking's room access with its own rows.
    streamRevocationOutbox: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
      createMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    $queryRaw: vi.fn(async (query: { text: string }) => {
      if (query.text.includes('JOIN "Mentorship"')) return [];
      return withNoRefundOwedMarker(await paymentRows());
    }),
    $executeRaw: vi.fn((query: { values: unknown[] }) =>
      countRefundOwedBatch(query),
    ),
    $disconnect: vi.fn(),
  };
  // Every arm runs its CAS callback against this same client.
  db.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
});

import prisma from "../../lib/prisma";
import { expireStaleRequests } from "../../scripts/appointments/expire-stale-requests";
import { confirmConsultantNoShow } from "../../lib/booking/consultant-no-show";
import { createRunFailureReporter } from "../../lib/observability/run-failures";

const db = await vi.hoisted(async () => {
  const { default: prisma } = await import("../../lib/prisma");
  return prisma as unknown as Record<string, Record<string, Mock>> & {
    $transaction: Mock;
  };
});

const HOUR = 60 * 60 * 1000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR);

/** Every dedupeKey the two sweeps handed the front door, in call order. */
const refundKeys = (): string[] =>
  refundBookingPayment.mock.calls.map((c) => String(c[0].dedupeKey));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A paid, stale wrapper whose consultant never allocated a session. */
function paidPlanRow(id: string) {
  return {
    id,
    requestedAt: hoursAgo(40),
    requestedBy: { user: { id: "u-buyer", name: "Buyer" } },
    mentorshipPlan: {
      title: "Mentorship",
      expertProfile: {
        id: "cp-1",
        user: { id: "u-expert", name: "Expert" },
      },
    },
    appointment: {
      id: "apt-1",
      organizationId: null,
      occurrences: [],
      payments: [],
    },
  };
}

/** A paid, stale PENDING consultation, consultant never answered. */
function pendingConsultationRow(id: string) {
  return {
    id,
    requestedAt: hoursAgo(72),
    appointment: { id: "apt-c", organizationId: null, occurrences: [] },
    requestedBy: { user: { id: "u-buyer", name: "Buyer" } },
    consultationPlan: {
      title: "Career strategy",
      expertProfile: { user: { name: "Expert" } },
    },
  };
}

/** A proposed consultant no-show on `occ-1`, as the claim's read returns it. */
function noShowCandidate(paymentId: string) {
  return {
    id: "cons-1",
    status: "APPROVED",
    consultationPlan: {
      title: "Career strategy",
      expertProfileId: "cp-1",
      expertProfile: { userId: "user-consultant", user: { name: "C" } },
    },
    requestedBy: { userId: "user-consultee", user: { name: "K" } },
    appointment: {
      id: "apt-1",
      organizationId: null,
      payments: [{ id: paymentId, currency: "INR" }],
      occurrences: [
        {
          id: "occ-1",
          startsAt: hoursAgo(4),
          endsAt: hoursAgo(3),
          completionStatus: "UNVERIFIED",
          outcome: "HOST_ABSENT",
          outcomeConfirmedAt: null,
          seatsSettledAt: null,
          deletedAt: null,
          isTentative: false,
          meeting: { presences: [{ userId: "user-consultee" }] },
        },
      ],
    },
  };
}

/** The window-close pass confirming that proposal: the claim, then its refund. */
const confirmNoShow = () =>
  confirmConsultantNoShow("occ-1", {
    now: new Date(),
    guard: {},
    siblingGuard: () => null,
    errors: [],
    failures: createRunFailureReporter("bookings"),
  });

/** The 48 h arm is the cohort that names a capture clock; the others do not. */
function isPaidUnallocatedCohort(where: Record<string, unknown>): boolean {
  const clauses = where.AND as Record<string, unknown>[] | undefined;
  return (
    Array.isArray(clauses) &&
    clauses.some((c) => JSON.stringify(c).includes("capturedAt"))
  );
}

/** Only the 30-day PENDING cohort filters on requestedAt among the PENDING reads. */
function isThirtyDayPendingCohort(where: Record<string, unknown>): boolean {
  return where.status === AppointmentStatus.PENDING && "requestedAt" in where;
}

function isApprovedUnallocatedCohort(where: Record<string, unknown>): boolean {
  const serialized = JSON.stringify(where);
  return (
    serialized.includes('"status":"APPROVED"') &&
    serialized.includes('"updatedAt"') &&
    serialized.includes('"NOT":{"appointment":{"payments":{"some"')
  );
}

/** The one released-still-awaiting-replacement occurrence, as the slot states it. */
const RELEASED_SLOT = {
  NOT: {
    appointment: {
      occurrences: {
        some: { completionStatus: "RESCHEDULED", deletedAt: null },
      },
    },
  },
};

// ---------------------------------------------------------------------------
// P0-4 — the keys
// ---------------------------------------------------------------------------

describe("P0-4 — every automatic sweep refund is keyed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refundBookingPayment.mockResolvedValue({
      amountRefundedPaise: 150000,
      rail: "GATEWAY",
    });
    mockDriveRefundOwed.mockImplementation(forwardOwedMarker);
    db.consultation.findMany.mockResolvedValue([]);
    db.mentorship.findMany.mockResolvedValue([]);
    db.appointment.findMany.mockResolvedValue([]);
    db.payment.findMany.mockResolvedValue([]);
    db.refund.findMany.mockResolvedValue([]);
    db.bookingStatusHistory.findMany.mockResolvedValue([]);
    db.bookingStatusHistory.create.mockResolvedValue({});
    db.notificationOutbox.findMany.mockResolvedValue([]);
    db.emailOutbox.findMany.mockResolvedValue([]);
    db.mentorship.updateMany.mockResolvedValue({ count: 1 });
    db.consultation.updateMany.mockResolvedValue({ count: 1 });
  });

  it("keys the PENDING-consultation expiry arm on its own arm name", async () => {
    db.payment.findMany.mockResolvedValue([{ id: "pay-1" }]);
    db.consultation.findMany.mockImplementation(
      async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, unknown>;
      }) => {
        if (isPartialMarkerPresenceQuery(select)) return [];
        return where.status === AppointmentStatus.PENDING
          ? [pendingConsultationRow("cons-p")]
          : [];
      },
    );
    db.appointment.findMany.mockResolvedValue([
      { id: "apt-c", payments: [{ id: "pay-1", paymentStatus: "SUCCEEDED" }] },
    ]);

    await expireStaleRequests();

    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(refundBookingPayment.mock.calls[0][0]).toMatchObject({
      paymentId: "pay-1",
      dedupeKey: "pending-consultation:pay-1",
    });
  });

  // The APPROVED-unallocated arm is the immortal cohort: APPROVED, zero
  // confirmed sessions, stale. It is a different arm from the PENDING expiry
  // above, so the same payment must not collide.
  it("keys the APPROVED-unallocated arm separately from the PENDING arm", async () => {
    db.payment.findMany.mockResolvedValue([{ id: "pay-1" }]);
    db.mentorship.findMany.mockImplementation(
      async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, unknown>;
      }) => {
        if (isPartialMarkerPresenceQuery(select)) return [];
        return isApprovedUnallocatedCohort(where) ? [{ id: "sub-a" }] : [];
      },
    );
    db.appointment.findMany.mockResolvedValue([
      { id: "apt-a", payments: [{ id: "pay-1", paymentStatus: "SUCCEEDED" }] },
    ]);

    await expireStaleRequests();

    expect(refundKeys()).toContain("approved-unallocated:pay-1");
    expect(refundKeys()).not.toContain("pending-consultation:pay-1");
  });

  // Pinned for completeness: the PENDING-subscription arm cannot reach a
  // SUCCEEDED payment in production (its cohort carries
  // NOT: HAS_SUCCEEDED_PAYMENT), but the key it WOULD use has to stay distinct
  // from the APPROVED arm's — both are subscription arms, which is exactly why
  // the key cannot be built from the wrapper.
  it("keys the PENDING-subscription arm separately from the APPROVED arm", async () => {
    db.mentorship.findMany.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) =>
        isThirtyDayPendingCohort(where) ? [paidPlanRow("sub-p")] : [],
    );
    db.appointment.findMany.mockResolvedValue([
      { id: "apt-p", payments: [{ id: "pay-1", paymentStatus: "SUCCEEDED" }] },
    ]);

    await expireStaleRequests();

    expect(refundKeys()).toEqual(["pending-subscription:pay-1"]);
  });

  it("keys the consultant no-show refund under its own arm", async () => {
    db.consultation.findFirst.mockResolvedValue(noShowCandidate("pay-1"));
    db.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([
      { id: "occ-1", appointmentId: "apt-1" },
    ]);

    const result = await confirmNoShow();

    expect(result).toMatchObject({ kind: "claimed", refunded: true });
    expect(refundBookingPayment.mock.calls[0][0]).toMatchObject({
      paymentId: "pay-1",
      dedupeKey: "consultant-no-show:pay-1",
    });
  });

  // The whole point of naming the arm: one payment, four reasons, four keys.
  // A shared key would let the second arm read the first arm's refund as its
  // own completed work and report "issued" while moving no money.
  it("gives four arms refunding the same payment four distinct keys", async () => {
    db.payment.findMany.mockResolvedValue([{ id: "pay-1" }]);
    db.consultation.findMany.mockImplementation(
      async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, unknown>;
      }) => {
        if (isPartialMarkerPresenceQuery(select)) return [];
        if (where.status === AppointmentStatus.PENDING) {
          return [pendingConsultationRow("cons-p")];
        }
        // The no-show cohort reads APPROVED/SCHEDULED as an `in` list.
        if (where.status === AppointmentStatus.APPROVED_PENDING_PAYMENT) {
          return [];
        }
        return [];
      },
    );
    db.consultation.findFirst.mockResolvedValue(noShowCandidate("pay-1"));
    db.mentorship.findMany.mockImplementation(
      async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, unknown>;
      }) => {
        if (isPartialMarkerPresenceQuery(select)) return [];
        if (isThirtyDayPendingCohort(where)) return [paidPlanRow("sub-p")];
        if (isApprovedUnallocatedCohort(where)) {
          return [{ id: "sub-a" }];
        }
        return [];
      },
    );
    // One appointment read per expiring arm, in the order the arms run.
    const wrapper = (id: string) => [
      { id, payments: [{ id: "pay-1", paymentStatus: "SUCCEEDED" }] },
    ];
    db.appointment.findMany
      .mockResolvedValueOnce(wrapper("apt-c"))
      .mockResolvedValueOnce(wrapper("apt-p"))
      .mockResolvedValueOnce(wrapper("apt-a"));
    db.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([
      { id: "occ-1", appointmentId: "apt-1" },
    ]);

    await expireStaleRequests();
    await confirmNoShow();

    expect([...refundKeys()].sort()).toEqual([
      "approved-unallocated:pay-1",
      "consultant-no-show:pay-1",
      "pending-consultation:pay-1",
      "pending-subscription:pay-1",
    ]);
  });

  it("derives the key from nothing that varies per run", async () => {
    db.consultation.findFirst.mockResolvedValue(noShowCandidate("pay-1"));
    db.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([
      { id: "occ-1", appointmentId: "apt-1" },
    ]);

    await confirmNoShow();
    await confirmNoShow();

    // A lost `cron:lock:` grant produces two runs of the same arm on the same
    // row. Identical strings are the whole point: the unique index only
    // dedupes if the second run asks for the same key.
    expect(refundKeys()).toEqual([
      "consultant-no-show:pay-1",
      "consultant-no-show:pay-1",
    ]);
  });
});

// ---------------------------------------------------------------------------
// P0-3 — a reschedule-stranded booking is not auto-refunded
// ---------------------------------------------------------------------------

describe("P0-3 — the 48 h arm refuses a booking parked by a reschedule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refundBookingPayment.mockResolvedValue({
      amountRefundedPaise: 150000,
      rail: "GATEWAY",
    });
    db.consultation.findMany.mockResolvedValue([]);
    db.mentorship.findMany.mockResolvedValue([]);
    db.appointment.findMany.mockResolvedValue([]);
    db.payment.findMany.mockResolvedValue([]);
    db.refund.findMany.mockResolvedValue([]);
    db.bookingStatusHistory.findMany.mockResolvedValue([]);
    db.notificationOutbox.findMany.mockResolvedValue([]);
    db.emailOutbox.findMany.mockResolvedValue([]);
    db.mentorship.updateMany.mockResolvedValue({ count: 1 });
  });

  it("excludes a live RESCHEDULED occurrence from the cohort read", async () => {
    await expireStaleRequests();

    const cohort = db.mentorship.findMany.mock.calls
      .map(([args]) => args.where as Record<string, unknown>)
      .find(isPaidUnallocatedCohort);
    expect(cohort).toBeDefined();
    // Optional-chained: `toBeDefined()` does not narrow, and a cohort that was
    // never read must fail the assertion rather than throw on `undefined`.
    expect(cohort?.AND).toEqual(expect.arrayContaining([RELEASED_SLOT]));
  });

  // The window this closes: the cohort read and the write are two statements.
  // A booking whose slot was released in between still matches the cohort but
  // must not be expired — the re-stated predicate in the CAS WHERE is what
  // turns that into zero rows and a skip rather than a refund.
  it("re-states the exclusion in the CAS WHERE, so a release between read and write skips the row", async () => {
    db.mentorship.findMany.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) =>
        isPaidUnallocatedCohort(where) ? [paidPlanRow("sub-stranded")] : [],
    );
    // The release landed after the cohort read: the CAS matches nothing.
    db.mentorship.updateMany.mockResolvedValue({ count: 0 });
    db.payment.findMany.mockResolvedValue([{ id: "pay-1" }]);

    const result = await expireStaleRequests();

    const cas = db.mentorship.updateMany.mock.calls
      .map(([args]) => args.where as Record<string, unknown>)
      .find((where) => where.id === "sub-stranded");
    expect(cas).toBeDefined();
    expect(cas?.AND).toEqual(expect.arrayContaining([RELEASED_SLOT]));
    // The lost race moves no money and reports nothing expired.
    expect(refundBookingPayment).not.toHaveBeenCalled();
    expect(result.refundsIssued).toBe(0);
    expect(result.subscriptionsExpired).toBe(0);
  });

  it("still expires and refunds an ordinary unallocated paid plan", async () => {
    db.mentorship.findMany.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) =>
        isPaidUnallocatedCohort(where) ? [paidPlanRow("sub-plain")] : [],
    );
    db.payment.findMany.mockResolvedValue([{ id: "pay-1" }]);

    const result = await expireStaleRequests();

    expect(result.subscriptionsExpired).toBe(1);
    // The 48 h arm's own pre-existing key is untouched by this change.
    expect(refundKeys()).toEqual(["sub-unalloc:pay-1"]);
  });

  it("leaves the paid money predicate and the live-session guard in place", async () => {
    await expireStaleRequests();

    const cohort = db.mentorship.findMany.mock.calls
      .map(([args]) => args.where as Record<string, unknown>)
      .find(isPaidUnallocatedCohort)!;
    const serialised = JSON.stringify(cohort);
    expect(serialised).toContain(PaymentStatus.SUCCEEDED);
    // Zero live CONFIRMED sessions is still required — a half-allocated plan
    // is not this arm's either.
    expect(serialised).toContain("isTentative");
  });
});
