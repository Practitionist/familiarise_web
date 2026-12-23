/**
 * @vitest-environment node
 */

/**
 * A subscription session released for a reschedule and never re-placed goes
 * back to the plan after 30 days: the ghost hold is released by the CAS
 * helper with its reason, both parties are told in the same commit, and one
 * SystemEvent records it. The entitlement then offers the session again and
 * plan-end settlement refunds it if it is never placed.
 */

import { expect, it, vi } from "vitest";
const STALE: Array<{
  id: string;
  appointmentId: string;
  startsAt: Date;
  expertProfileId?: string;
}> = vi.hoisted(() => [
  {
    id: "occ-r1",
    appointmentId: "apt-1",
    startsAt: new Date("2026-08-01T04:30:00Z"),
  },
]);
/** The rows the release's CAS actually moved, as its re-read sees them. */
const FREED: Array<{ id: string }> = vi.hoisted(() => []);

vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    consultation: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    mentorship: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointmentOccurrence: {
      // Only the stale-reschedule cohort read asks for RESCHEDULED rows.
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        where.completionStatus === "RESCHEDULED"
          ? STALE
          : where.completionStatus === "CANCELLED"
            ? FREED
            : [],
      ),
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
    },
    appointment: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue({
        id: "apt-1",
        organizationId: null,
        mentorship: {
          id: "sub-1",
          requestedBy: { user: { id: "u-learner", name: "Asha" } },
          mentorshipPlan: {
            title: "Mentoring",
            expertProfile: { user: { id: "u-expert", name: "Ravi" } },
          },
        },
      }),
    },
    user: { findMany: vi.fn().mockResolvedValue([]) },
    bookingStatusHistory: {
      create: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
    },
    payment: { findMany: vi.fn().mockResolvedValue([]) },
    windowBackupInterest: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    $disconnect: vi.fn(),
  };
  db.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  db.$queryRaw = vi.fn().mockResolvedValue([]);
  return { __esModule: true, default: db };
});

const transitionOccurrenceCompletion = vi.hoisted(() =>
  vi.fn(
    async (_tx: unknown, args: { where: { id?: { in?: string[] } } }) =>
      args.where.id?.in?.length ?? 0,
  ),
);
vi.mock("../../lib/booking/transitions", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/transitions")>(
    "../../lib/booking/transitions",
  )),
  transitionOccurrenceCompletion: (tx: unknown, args: never) =>
    transitionOccurrenceCompletion(tx, args),
}));
const stageBell = vi.hoisted(() =>
  vi.fn(async function (_tx: unknown, args: unknown) {
    return {
      staged: args,
    };
  }),
);
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: (tx: unknown, args: unknown) => stageBell(tx, args),
}));
const stageAppointmentCancelledEmail = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: () => stageAppointmentCancelledEmail(),
}));
const flushNotificationsAfter = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: () => flushNotificationsAfter(),
}));
const recordSystemEvent = vi.hoisted(() => vi.fn(async (_args: unknown) => {}));
vi.mock("../../lib/enterprise/system-events", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/enterprise/system-events")
  >("../../lib/enterprise/system-events")),
  recordSystemEvent: (args: unknown) => recordSystemEvent(args),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("../../lib/booking/expiry-notices", () => ({
  UNANSWERED_REQUEST_REASON: "unanswered",
  notifyConsulteeRequestExpired: vi.fn(),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyUnscheduledSubscriptionNudge: vi
    .fn()
    .mockResolvedValue({ success: true }),
}));
vi.mock("../../lib/novu/outbox", () => ({
  deriveTransactionId: (...parts: unknown[]) => parts.join("|"),
}));
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1 },
  stageUnscheduledSubscriptionNudgeEmail: vi
    .fn()
    .mockResolvedValue({ staged: [], renderFailures: 0 }),
}));
const stageNoticesForFreedWindows = vi.hoisted(() =>
  vi.fn(
    async (_tx: unknown, _host: string, _rows: Array<{ id: string }>) => {},
  ),
);
vi.mock("../../lib/booking/backup-interest", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/backup-interest")>(
    "../../lib/booking/backup-interest",
  )),
  stageNoticesForFreedWindows: (
    tx: unknown,
    host: string,
    rows: Array<{ id: string }>,
  ) => stageNoticesForFreedWindows(tx, host, rows),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

import { expireStaleRequests } from "@/scripts/appointments/expire-stale-requests";

it("returns a stale released session to the plan and tells both parties", async () => {
  await expireStaleRequests();

  const release = transitionOccurrenceCompletion.mock.calls.find(
    ([, args]) => (args as { where: { id?: unknown } }).where.id !== undefined,
  );
  expect(release?.[1]).toMatchObject({
    where: { id: { in: ["occ-r1"] }, isTentative: true, deletedAt: null },
    to: "CANCELLED",
    fromIn: ["RESCHEDULED"],
    reason: "STALE_RESCHEDULE_RETURNED",
  });

  const recipients = stageBell.mock.calls.map(
    ([, args]) => (args as { recipients: string[] }).recipients[0],
  );
  expect(recipients.sort()).toEqual(["u-expert", "u-learner"]);
  expect(stageBell.mock.calls[0][1]).toMatchObject({
    payload: expect.objectContaining({
      planTitle: "Mentoring",
      reason: expect.stringContaining("went back to the plan"),
    }),
  });
  expect(stageAppointmentCancelledEmail).toHaveBeenCalledTimes(1);
  expect(recordSystemEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      category: "BOOKING",
      context: expect.objectContaining({
        mentorshipId: "sub-1",
        released: 1,
      }),
    }),
  );
  expect(flushNotificationsAfter).toHaveBeenCalled();
});

it("tells waiters only about windows the release freed, under each row's host", async () => {
  STALE.splice(
    0,
    STALE.length,
    {
      id: "occ-a",
      appointmentId: "apt-1",
      startsAt: new Date("2026-08-01T04:30:00Z"),
      expertProfileId: "cp-a",
    },
    {
      id: "occ-b",
      appointmentId: "apt-1",
      startsAt: new Date("2026-08-02T04:30:00Z"),
      expertProfileId: "cp-b",
    },
    {
      id: "occ-c",
      appointmentId: "apt-1",
      startsAt: new Date("2026-08-03T04:30:00Z"),
      expertProfileId: "cp-b",
    },
  );
  FREED.splice(0, FREED.length, { id: "occ-a" }, { id: "occ-c" });
  stageNoticesForFreedWindows.mockClear();

  await expireStaleRequests();

  expect(
    stageNoticesForFreedWindows.mock.calls.map(([, host, rows]) => [
      host,
      rows.map((r) => r.id),
    ]),
  ).toEqual([
    ["cp-a", ["occ-a"]],
    ["cp-b", ["occ-c"]],
  ]);
});
