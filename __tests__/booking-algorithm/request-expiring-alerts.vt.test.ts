/**
 * @vitest-environment node
 */

/**
 * The request-expiring arm stages its bells through a transaction, so an
 * outbox write failure propagates to the arm instead of reaching Sentry once
 * per request; the arm reports the failures once per run.
 */
import { expect, it, vi, type Mock } from "vitest";
const mockCapture = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => mockCapture(...a),
  captureMessage: vi.fn(),
  metrics: { count: vi.fn() },
}));
const HOUR = vi.hoisted(() => 60 * 60 * 1000);
const expiringRow = vi.hoisted(() => (id: string) => ({
  id,
  requestedAt: new Date(Date.now() - 43 * HOUR),
  requestedBy: { user: { name: "Olivia" } },
  consultationPlan: {
    title: "Mentorship",
    expertProfile: { id: `cp_${id}`, user: { id: `u_${id}` } },
  },
  appointment: { organizationId: null },
}));
vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    consultation: {
      findMany: vi.fn(async ({ where }: { where: unknown }) =>
        JSON.stringify(where).includes('"requestedAt":{"gte"')
          ? [expiringRow("c1"), expiringRow("c2")]
          : [],
      ),
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(),
    },
    mentorship: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(),
    },
    appointmentOccurrence: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    appointment: { findMany: vi.fn(async () => []) },
    user: {
      findMany: vi.fn(async () => [
        { id: "u_c1", erasedAt: null, notificationPreferences: null },
        { id: "u_c2", erasedAt: null, notificationPreferences: null },
      ]),
    },
    orgMembership: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => []),
    notificationOutbox: {
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async () => {
        throw new Error("outbox insert timed out");
      }),
    },
    emailOutbox: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: db };
});
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
const mockLease = vi.hoisted(() => ({ controller: new AbortController() }));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (
    _job: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: mockLease.controller.signal }),
}));
vi.mock("../../lib/booking/expiry-notices", () => ({
  UNANSWERED_REQUEST_REASON: "unanswered",
  notifyConsulteeRequestExpired: vi.fn(),
}));
vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({ trigger: vi.fn(), triggerBulk: vi.fn() }),
}));
vi.mock("../../lib/email", async () => ({
  ...(await vi.importActual<typeof import("../../lib/email")>(
    "../../lib/email",
  )),
  stageRequestExpiringEmail: vi.fn(async function () {
    return {
      staged: [{}],
      renderFailures: 0,
    };
  }),
}));

import { expireStaleRequests } from "../../scripts/appointments/expire-stale-requests";

it("a bell write failure is reported once per run, never per request", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  const result = await expireStaleRequests();

  expect(mockCapture).not.toHaveBeenCalled();
  expect(result.errors.filter((e) => e.includes("bell"))).toEqual([
    "2 request-expiring bell(s) failed to stage; retried next run",
  ]);
});

it("a lease lost while one request's alert stages starts no alert for the next", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const db = (await import("../../lib/prisma")).default as unknown as {
    notificationOutbox: { upsert: Mock };
  };
  db.notificationOutbox.upsert.mockClear();
  db.notificationOutbox.upsert.mockImplementationOnce(async () => {
    mockLease.controller.abort();
    throw new Error("outbox insert timed out");
  });

  await expireStaleRequests().finally(() => {
    mockLease.controller = new AbortController();
  });

  expect(db.notificationOutbox.upsert).toHaveBeenCalledTimes(1);
});
