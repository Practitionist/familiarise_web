/**
 * @vitest-environment node
 */

/**
 * The stale-request sweep isolates each row, shares one start deadline across
 * its arms, and reports its failures once per run.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
import "../booking-algorithm/setup";

vi.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: vi.fn(),
}));

vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/booking-expiry-test-doubles")
    >("../fixtures/booking-expiry-test-doubles")
  ).bookingExpiryPrismaModule(),
);

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  __esModule: true,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));

const driveRefundOwed = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      kind: "refunded",
    };
  }),
);
vi.mock("../../lib/payments/operations/refund-owed", async () => ({
  ...(
    await vi.importActual<
      typeof import("../fixtures/booking-expiry-test-doubles")
    >("../fixtures/booking-expiry-test-doubles")
  ).refundOwedTestModule,
  driveRefundOwed: (...a: unknown[]) => driveRefundOwed(...a),
}));

const lapseApprovedRequest = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/lapse-approved-request", () => ({
  lapseApprovedRequest: (...a: unknown[]) => lapseApprovedRequest(...a),
}));

const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));

import prisma from "../../lib/prisma";
import { expireStaleRequests } from "../../scripts/appointments/expire-stale-requests";
import { SWEEP_START_DEADLINE_MS } from "../../lib/cron/run-deadline";
import { AppointmentStatus, type Prisma } from "@prisma/client";

const consultations = prisma.consultation as unknown as {
  findMany: Mock;
  updateMany: Mock;
};

type CohortRead = {
  where?: Prisma.ConsultationWhereInput & {
    appointment?: { payment?: unknown };
  };
  orderBy?: { updatedAt?: string };
};
/** The unanswered-PENDING cohort read: its where names "no partial refund marker". */
const isStalePendingRead = (args: CohortRead) =>
  args.where?.status === AppointmentStatus.PENDING &&
  JSON.stringify(args.where.appointment?.payments ?? null).includes('"none"');
/** The awaiting-payment cohort read: oldest `updatedAt` first. */
const isPaymentPendingRead = (args: CohortRead) =>
  args.orderBy?.updatedAt === "asc";

/** One cohort read returns `ids`; every other consultation read is empty. */
function cohort(matches: (args: CohortRead) => boolean, ids: string[]) {
  consultations.findMany.mockImplementation(async (args: CohortRead) =>
    matches(args)
      ? ids.map((id) => ({ id, appointment: { id: `apt-${id}` } }))
      : [],
  );
}
const stalePendingConsultations = (ids: string[]) =>
  cohort(isStalePendingRead, ids);

const expiredWrites = () =>
  consultations.updateMany.mock.calls
    .map(([args]) => args)
    .filter((args) => args?.data?.status === AppointmentStatus.EXPIRED)
    .map((args) => args.where.id);

beforeEach(() => {
  vi.clearAllMocks();
  consultations.findMany.mockResolvedValue([]);
  consultations.updateMany.mockResolvedValue({ count: 1 });
  (prisma.mentorship.findMany as Mock).mockResolvedValue([]);
  (prisma.appointment.findMany as Mock).mockResolvedValue([]);
});

it("a row that fails does not stop the rows after it, and the run reports the failures once", async () => {
  stalePendingConsultations(["cons-1", "cons-2", "cons-3", "cons-4"]);
  consultations.updateMany.mockImplementation(
    async ({ where }: { where: { id?: string } }) => {
      if (where.id === "cons-2" || where.id === "cons-3") {
        throw new Error(`connection reset on ${where.id}`);
      }
      return { count: 1 };
    },
  );

  const result = await expireStaleRequests();

  expect(expiredWrites()).toEqual(["cons-1", "cons-2", "cons-3", "cons-4"]);
  expect(result.consultationsExpired).toBe(2);
  expect(result.success).toBe(false);
  // One line for the arm and one Sentry event for the op, however many rows failed.
  expect(
    result.errors.filter((e) => /pending consultation/i.test(e)),
  ).toHaveLength(1);
  const reports = reportSentryError.mock.calls.filter(
    ([, opts]) => opts?.op === "expire-pending-consultation",
  );
  expect(reports).toHaveLength(1);
  expect(reports[0][1].extra).toMatchObject({
    count: 2,
    sample: [{ consultationId: "cons-2" }, { consultationId: "cons-3" }],
  });
});

it("the awaiting-payment arm isolates its rows the same way", async () => {
  cohort(isPaymentPendingRead, ["cons-a", "cons-b", "cons-c"]);
  lapseApprovedRequest.mockImplementation(
    async (_tx: unknown, args: { id: string }) => {
      if (args.id === "cons-b") throw new Error("connection reset");
      return { moved: 1, appointmentId: null };
    },
  );

  const result = await expireStaleRequests();

  expect(lapseApprovedRequest.mock.calls.map(([, args]) => args.id)).toEqual([
    "cons-a",
    "cons-b",
    "cons-c",
  ]);
  expect(result.paymentPendingExpired).toBe(2);
  expect(
    reportSentryError.mock.calls.filter(
      ([, opts]) => opts?.op === "expire-payment-pending-consultation",
    ),
  ).toHaveLength(1);
});

it("starts no arm once the run's deadline has passed", async () => {
  stalePendingConsultations(["cons-1"]);

  const result = await expireStaleRequests({
    startedAt: Date.now() - SWEEP_START_DEADLINE_MS - 1,
  });

  expect(consultations.findMany).not.toHaveBeenCalled();
  expect(prisma.mentorship.findMany).not.toHaveBeenCalled();
  expect(result).toMatchObject({ success: true, consultationsExpired: 0 });
});

it("stops starting rows when the deadline passes inside an arm", async () => {
  stalePendingConsultations(["cons-1", "cons-2", "cons-3"]);
  const startedAt = Date.now();
  const now = vi.spyOn(Date, "now");
  consultations.updateMany.mockImplementation(async () => {
    // The first row's write runs the clock past the run's deadline.
    now.mockReturnValue(startedAt + SWEEP_START_DEADLINE_MS + 1);
    return { count: 1 };
  });

  try {
    const result = await expireStaleRequests({ startedAt });
    expect(expiredWrites()).toEqual(["cons-1"]);
    expect(result.consultationsExpired).toBe(1);
  } finally {
    now.mockRestore();
  }
});

it("a slow first arm stops at its share of the time, and a later arm still handles its rows", async () => {
  consultations.findMany.mockImplementation(async (args: CohortRead) => {
    const ids = isStalePendingRead(args)
      ? ["cons-1", "cons-2", "cons-3"]
      : isPaymentPendingRead(args)
        ? ["cons-a"]
        : [];
    return ids.map((id) => ({ id, appointment: { id: `apt-${id}` } }));
  });
  lapseApprovedRequest.mockResolvedValue({ moved: 1, appointmentId: null });
  const startedAt = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(startedAt);
  consultations.updateMany.mockImplementation(async () => {
    // Each row of the first arm takes 45 % of the run's time.
    now.mockReturnValue(Date.now() + SWEEP_START_DEADLINE_MS * 0.45);
    return { count: 1 };
  });

  try {
    const result = await expireStaleRequests({ startedAt });
    expect(expiredWrites()).toEqual(["cons-1"]);
    expect(result).toMatchObject({
      consultationsExpired: 1,
      paymentPendingExpired: 1,
    });
  } finally {
    now.mockRestore();
  }
});

it("a refund owed by a row admitted before the deadline is not driven after it", async () => {
  stalePendingConsultations(["cons-1", "cons-2"]);
  const paymentsOf = prisma.$queryRaw as Mock;
  paymentsOf.mockResolvedValue([
    { id: "pay-1", refundOwedKey: null, refundOwedPaise: null },
  ]);
  const startedAt = Date.now();
  const now = vi.spyOn(Date, "now");
  consultations.updateMany.mockImplementation(async () => {
    now.mockReturnValue(startedAt + SWEEP_START_DEADLINE_MS + 1);
    return { count: 1 };
  });

  try {
    const result = await expireStaleRequests({ startedAt });
    // The marker is committed with the expiry; the refund retry job drives it.
    expect(expiredWrites()).toEqual(["cons-1"]);
    expect(driveRefundOwed).not.toHaveBeenCalled();
    expect(result).toMatchObject({ refundsIssued: 0, refundFailures: 0 });
  } finally {
    now.mockRestore();
    paymentsOf.mockResolvedValue([]);
  }
});

it("the stale-slot release checks the deadline before each booking's transaction", async () => {
  const occurrences = prisma.appointmentOccurrence.findMany as Mock;
  const at = new Date();
  occurrences.mockImplementation(
    async (args: { orderBy?: { updatedAt?: string } }) =>
      args.orderBy?.updatedAt === "asc"
        ? ["apt-1", "apt-2"].map((appointmentId) => ({
            id: `occ-${appointmentId}`,
            appointmentId,
            startsAt: at,
            endsAt: at,
            expertProfileId: "cp-1",
          }))
        : [],
  );
  const startedAt = Date.now();
  const now = vi.spyOn(Date, "now");
  const transactions = prisma.$transaction as Mock;
  transactions.mockImplementationOnce(async () => {
    // The first booking's release runs the clock past the run's deadline.
    now.mockReturnValue(startedAt + SWEEP_START_DEADLINE_MS + 1);
    throw new Error("slow release");
  });

  try {
    await expireStaleRequests({ startedAt });
    expect(transactions).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
    occurrences.mockResolvedValue([]);
  }
});
