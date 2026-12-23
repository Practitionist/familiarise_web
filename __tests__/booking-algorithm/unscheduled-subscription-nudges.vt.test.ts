/**
 * @vitest-environment node
 */

/**
 * #1703 / #1775 C-4 — consultant nudges for a paid plan that still has no
 * session times: the stage is the latest of hour 12 / 24 / 36 since the
 * capture the row has reached, the
 * bell is keyed per stage through the notification outbox and the email
 * through its own EmailOutbox row, so a re-run repeats neither.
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
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    consultation: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
    },
    mentorship: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
    },
    appointmentOccurrence: { findMany: vi.fn().mockResolvedValue([]) },
    appointment: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn(async () => []),
    notificationOutbox: { findMany: vi.fn().mockResolvedValue([]) },
    emailOutbox: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: db };
});
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));
vi.mock("../../lib/booking/expiry-notices", () => ({
  UNANSWERED_REQUEST_REASON: "unanswered",
  notifyConsulteeRequestExpired: vi.fn(),
}));
const mockNudgeBell = vi.hoisted(() =>
  vi.fn(async function () {
    return { success: true };
  }),
);
vi.mock("../../lib/novu/service", () => ({
  notifyUnscheduledSubscriptionNudge: (...a: unknown[]) =>
    mockNudgeBell(...(a as [])),
}));
const mockNudgeEmail = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      staged: [{}],
      renderFailures: 0,
    };
  }),
);
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1 },
  SUBSCRIPTION_UNSCHEDULED_NUDGE_EMAIL_TYPE: "SUBSCRIPTION_UNSCHEDULED_NUDGE",
  unscheduledNudgeEntityRef: (id: string, hour: number) =>
    `subscription:${id}:h${hour}`,
  stageUnscheduledSubscriptionNudgeEmail: (...a: unknown[]) =>
    mockNudgeEmail(...a),
}));

import prisma from "../../lib/prisma";
import { deriveTransactionId } from "../../lib/novu/outbox";
import {
  expireStaleRequests,
  nudgeStageFor,
  subscriptionNudgeDedupeKey,
} from "../../scripts/appointments/expire-stale-requests";

const HOUR = 60 * 60 * 1000;
const db = await vi.hoisted(async () => {
  const { default: prisma } = await import("../../lib/prisma");
  return prisma as unknown as {
    mentorship: { findMany: Mock };
    notificationOutbox: { findMany: Mock };
    emailOutbox: { findMany: Mock };
  };
});

function waitingSubscription(ageHours: number) {
  const capturedAt = new Date(Date.now() - ageHours * HOUR);
  return {
    id: "sub_1",
    requestedBy: { user: { name: "Olivia" } },
    mentorshipPlan: {
      title: "Mentorship",
      expertProfile: { id: "cp_1", user: { id: "u_consultant" } },
    },
    appointment: {
      id: "apt_1",
      organizationId: null,
      payments: [{ capturedAt, createdAt: capturedAt }],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  db.notificationOutbox.findMany.mockResolvedValue([]);
  db.emailOutbox.findMany.mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

describe("nudge stage", () => {
  it("is the latest of 12 / 24 / 36 hours the row has reached", () => {
    expect(nudgeStageFor(11 * HOUR)).toBeNull();
    expect(nudgeStageFor(12 * HOUR)).toBe(12);
    // #1775 C-4 pin — 30 h since capture → stage 24 only.
    expect(nudgeStageFor(30 * HOUR)).toBe(24);
    expect(nudgeStageFor(47 * HOUR)).toBe(36);
  });
});

describe("nudgeUnscheduledSubscriptions", () => {
  it("sends the stage once — bell keyed through the outbox, then the email", async () => {
    // The nudge read is the one subscription cohort that pins deletedAt.
    db.mentorship.findMany.mockImplementation(
      async (args: { where: { deletedAt?: null } }) =>
        args.where.deletedAt === null ? [waitingSubscription(30)] : [],
    );
    const result = await expireStaleRequests();
    expect(result.subscriptionNudgesSent).toBe(1);
    const dedupeKey = subscriptionNudgeDedupeKey("sub_1", 24);
    expect(mockNudgeBell).toHaveBeenCalledWith(
      "u_consultant",
      expect.objectContaining({
        consulteeName: "Olivia",
        planTitle: "Mentorship",
        nudgeHours: 24,
        dashboardUrl: expect.stringMatching(
          /\/dashboard\/consultant\/cp_1\/appointments\/apt_1\/timings$/,
        ),
      }),
      dedupeKey,
      { tx: expect.anything(), deferAttempt: true },
    );
    expect(mockNudgeEmail).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: "sub_1", nudgeHours: 24 }),
    );

    // Each arm's staged row is its own claim: with the bell's row but no
    // email row, only the email is retried; with both, nothing is.
    db.notificationOutbox.findMany.mockResolvedValue([
      {
        transactionId: deriveTransactionId(
          "new-booking-request",
          ["u_consultant"],
          {},
          dedupeKey,
        ),
      },
    ]);
    const emailOnly = await expireStaleRequests();
    expect(emailOnly.subscriptionNudgesSent).toBe(1);
    expect(mockNudgeBell).toHaveBeenCalledTimes(1);
    expect(mockNudgeEmail).toHaveBeenCalledTimes(2);

    db.emailOutbox.findMany.mockResolvedValue([
      { entityRef: "subscription:sub_1:h24" },
    ]);
    const again = await expireStaleRequests();
    expect(again.subscriptionNudgesSent).toBe(0);
    expect(mockNudgeBell).toHaveBeenCalledTimes(1);
    expect(mockNudgeEmail).toHaveBeenCalledTimes(2);
  });
});

describe("render failures across the cohort", () => {
  it("are reported once per run, never per plan", async () => {
    const capture = (await import("@sentry/nextjs")) as unknown as {
      captureException: Mock;
    };
    db.mentorship.findMany.mockImplementation(
      async (args: { where: { deletedAt?: null } }) =>
        args.where.deletedAt === null
          ? [
              waitingSubscription(30),
              { ...waitingSubscription(30), id: "sub_2" },
            ]
          : [],
    );
    mockNudgeEmail.mockResolvedValue({ staged: [], renderFailures: 1 });

    const result = await expireStaleRequests();

    expect(result.errors.filter((e) => e.includes("failed to render"))).toEqual(
      ["2 unscheduled-plan nudge email(s) failed to render; retried next run"],
    );
    expect(capture.captureException).not.toHaveBeenCalled();
  });
});
