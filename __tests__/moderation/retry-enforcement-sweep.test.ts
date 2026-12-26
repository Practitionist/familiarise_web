/**
 * @vitest-environment node
 */

/**
 * #1270 — a moderation action whose Stream write failed was never retried.
 *
 * The failure was recorded in `ModerationAction.sideEffects` and left there:
 * the action route's 409 idempotency guard, which is what stops a double
 * refund, also blocks the only path that could have re-run the Stream step. So
 * a ban taken while Stream was down stayed unenforced on Stream until somebody
 * happened to read the JSON.
 *
 * The sweep drains exactly the rows whose recorded outcome says "failed". What
 * it must never do is re-enforce a ban that has since been lifted.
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
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// reportSentryError and the shared loggers capture through @sentry/core; share the one mock.
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));

const mockReportStandingFinding = vi.hoisted(() =>
  vi.fn(async (_args: { key: string }, report?: () => void) => {
    report?.();
    return true;
  }),
);
vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: (args: { key: string }, report?: () => void) =>
    mockReportStandingFinding(args, report),
}));

vi.mock("../../lib/prisma", () => {
  const db = {
    moderationAction: {
      findMany: vi.fn(async () => []),
      update: vi.fn(async function () {
        return {};
      }),
    },
    user: {
      findUnique: vi.fn(async function () {
        return { banned: true, banExpires: null };
      }),
    },
    expertProfile: { findUnique: vi.fn(async () => null) },
    // #1593 — the sweep also drains the erasure revocation outbox.
    streamRevocationOutbox: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      count: vi.fn(async () => 0),
    },
    vendorErasureOutbox: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      count: vi.fn(async () => 0),
    },
    // No completion notice is left to scrub.
    emailOutbox: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    erasureRequest: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async function () {
        return { noticeEmail: null };
      }),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    $disconnect: vi.fn(async () => undefined),
  };
  // A completion is one transaction on the same double.
  const $transaction = vi.fn(async (fn: (tx: typeof db) => unknown) => fn(db));
  return { __esModule: true, default: { ...db, $transaction } };
});

vi.mock("../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  withCronLock: vi.fn(
    (_name: string, _opts: unknown, fn: () => Promise<unknown>) => fn(),
  ),
  CronLockHeldError: class extends Error {},
}));

vi.mock("../../lib/stream/collaborator-access", () => ({
  driveCollaboratorRevocation: vi.fn(async () => null),
}));

let mockStreamConfigured = vi.hoisted(() => true);
vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => mockStreamConfigured,
}));

vi.mock("../../lib/stream/access-revocation", () => ({
  redriveAccessRevocation: vi.fn(async () => null),
}));

const mockOffboardNotificationVendor = vi.hoisted(() =>
  vi.fn(async (_userId: string) => ["novu down"]),
);
const mockRedriveStoredFiles = vi.hoisted(() =>
  vi.fn(async function (
    _db: unknown,
    _userId: string,
  ): Promise<VendorStepOutcome> {
    return {
      kind: "sent",
    };
  }),
);
vi.mock("../../lib/compliance/erasure/scrub-user", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/scrub-user")
  >("../../lib/compliance/erasure/scrub-user")),
  offboardNotificationVendor: (userId: string) =>
    mockOffboardNotificationVendor(userId),
  redriveErasedUserStoredFiles: (db: unknown, userId: string) =>
    mockRedriveStoredFiles(db, userId),
}));

vi.mock("../../lib/moderation/side-effects", () => ({
  __esModule: true,
  applyStreamEnforcement: vi.fn(async () => undefined),
  restoreStreamAccess: vi.fn(async () => undefined),
  streamErrorPrefix: (actionType: string) =>
    actionType === "CONTENT_REMOVED" ? "message-delete" : "stream",
}));

import {
  hasModerationRetryWork,
  retryModerationEnforcement,
} from "../../scripts/cleanup/retry-moderation-enforcement";
import type { VendorStepOutcome } from "../../lib/compliance/erasure/vendor-step";
import prisma from "../../lib/prisma";
import { applyStreamEnforcement } from "../../lib/moderation/side-effects";
import { driveCollaboratorRevocation } from "../../lib/stream/collaborator-access";
import { redriveAccessRevocation } from "../../lib/stream/access-revocation";
import * as Sentry from "@sentry/nextjs";

const DRAINABLE_WHERE = { in: ["PENDING", "RETRY", "IN_FLIGHT"] };

const findMany = prisma.moderationAction.findMany as Mock;
const update = prisma.moderationAction.update as Mock;
const outboxFindMany = prisma.streamRevocationOutbox.findMany as Mock;
const outboxUpdateMany = prisma.streamRevocationOutbox.updateMany as Mock;
const outboxCount = prisma.streamRevocationOutbox.count as Mock;
const vendorOutboxFindMany = prisma.vendorErasureOutbox.findMany as Mock;
const vendorOutboxUpdate = prisma.vendorErasureOutbox.updateMany as Mock;
const vendorOutboxFindUnique = prisma.vendorErasureOutbox.findUnique as Mock;
const vendorOutboxCount = prisma.vendorErasureOutbox.count as Mock;
const erasureRequestUpdateMany = prisma.erasureRequest.updateMany as Mock;
const findUser = prisma.user.findUnique as Mock;
const enforce = applyStreamEnforcement as Mock;
const driveCollaboratorRevocationMock = driveCollaboratorRevocation as Mock;
const redrive = redriveAccessRevocation as Mock;

const failedBan = (overrides: Record<string, unknown> = {}) => ({
  id: "action-1",
  actionType: "USER_BANNED",
  createdAt: new Date(),
  sideEffects: {
    stream: "failed",
    streamAttempts: 1,
    errors: ["stream: down"],
  },
  report: {
    id: "r1",
    type: "PROFILE",
    targetUserId: "u1",
    reviewId: null,
    streamMessageId: null,
  },
  ...overrides,
});

type StatusFilter = string | { in?: string[]; not?: string };

/** A vendor step's key, as its writes name it. */
const stepKey = (vendor: string, erasureRequestId = "er-1") => ({
  erasureRequestId,
  vendor,
  vendorRef: "u-erased",
});

/** Evaluates a Prisma enum filter the way Postgres would, for an in-memory row. */
const matchesStatus = (status: string, filter: StatusFilter): boolean =>
  typeof filter === "string"
    ? status === filter
    : (filter.in === undefined || filter.in.includes(status)) &&
      (filter.not === undefined || status !== filter.not);

const OWED = ["PENDING", "RETRY", "IN_FLIGHT", "FAILED", "DEAD_LETTER"];

/** The completion write: an IN_PROGRESS request with no owed outbox step. */
const completes = (id: string) => ({
  where: {
    id,
    status: "IN_PROGRESS",
    noticeEmail: null,
    streamRevocationRetries: { none: { status: { in: OWED } } },
    vendorErasureRetries: { none: { status: { in: OWED } } },
  },
  data: {
    status: "COMPLETED",
    completedAt: expect.any(Date),
    noticeEmail: null,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockStreamConfigured = true;
  mockOffboardNotificationVendor.mockResolvedValue(["novu down"]);
  vendorOutboxUpdate.mockResolvedValue({ count: 1 });
  vendorOutboxFindUnique.mockResolvedValue({ status: "RETRY", attempts: 1 });
  vendorOutboxCount.mockResolvedValue(0);
  erasureRequestUpdateMany.mockResolvedValue({ count: 1 });
  findUser.mockResolvedValue({ banned: true, banExpires: null });
  enforce.mockResolvedValue(undefined);
  outboxFindMany.mockResolvedValue([]);
  vendorOutboxFindMany.mockResolvedValue([]);
  // `clearMocks` clears call records, not implementations, so the delegates
  // are re-pinned here so a later case cannot inherit an override.
  outboxCount.mockResolvedValue(0);
  outboxUpdateMany.mockResolvedValue({ count: 1 });
  driveCollaboratorRevocationMock.mockResolvedValue(null);
});

describe("retryModerationEnforcement", () => {
  it("selects only the actions whose recorded Stream, collaborator or unpaid-sales outcome failed", async () => {
    await retryModerationEnforcement();

    expect(findMany.mock.calls[0][0].where).toMatchObject({
      OR: [
        {
          actionType: {
            in: [
              "USER_BANNED",
              "USER_SUSPENDED",
              "CONTENT_REMOVED",
              "USER_REINSTATED",
            ],
          },
          OR: [
            { sideEffects: { path: ["stream"], equals: "failed" } },
            {
              sideEffects: {
                path: ["collaboratorRevocation"],
                equals: "failed",
              },
            },
          ],
        },
        {
          actionType: "PROFILE_UNVERIFIED",
          sideEffects: { path: ["unpaidSales"], equals: "failed" },
        },
      ],
    });
  });

  it("stops starting action rows once its share of the run is spent, so the Stream drain still starts", async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    findMany.mockResolvedValueOnce([
      failedBan(),
      failedBan({ id: "action-2" }),
    ]);
    outboxFindMany.mockResolvedValueOnce([
      {
        id: "revoke-1",
        kind: "SEAT_ACCESS_REVOKE",
        erasureRequestId: null,
        userId: "u9",
        planType: "WEBINAR",
        planId: "wp-9",
        attempts: 0,
        nextRetryAt: null,
        createdAt: new Date(),
        erasureRequest: null,
      },
    ]);
    enforce.mockImplementationOnce(async () => {
      now += 9_000;
    });
    try {
      await retryModerationEnforcement();
    } finally {
      clock.mockRestore();
    }

    expect(enforce).toHaveBeenCalledTimes(1);
    // The drain still starts its due row in the time the action rows left it.
    expect(redrive).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "SEAT_ACCESS_REVOKE", userId: "u9" }),
      expect.anything(),
    );
    expect(outboxUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "revoke-1" }),
        data: expect.objectContaining({ status: "SENT" }),
      }),
    );
  });

  it("records a failed standing read for one ending and goes on to the next row", async () => {
    (prisma.expertProfile.findUnique as Mock).mockRejectedValueOnce(
      new Error("pool timeout"),
    );
    findMany.mockResolvedValueOnce([
      failedBan({
        id: "reject-1",
        actionType: "PROFILE_UNVERIFIED",
        sideEffects: {
          unpaidSales: "failed",
          unpaidSalesAttempts: 1,
          unverifiedExpertProfileId: "cp-1",
        },
      }),
      failedBan({ id: "action-2" }),
    ]);

    const result = await retryModerationEnforcement();

    expect(result.errors).toEqual(
      expect.arrayContaining([expect.stringContaining("pool timeout")]),
    );
    expect(enforce).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "reject-1" } }),
    );
  });

  // #1580 — a failed per-plan Stream revocation is re-driven from the same
  // queue, and the user-level step is left alone when it did not fail.
  it("re-drives a failed collaborator revocation without touching a landed Stream step", async () => {
    findMany.mockResolvedValueOnce([
      failedBan({
        sideEffects: {
          stream: "ok",
          collaboratorRevocation: "failed",
          collaborationsRemoved: [{ planType: "webinar", planId: "wp-1" }],
          errors: ["collaborator-revoke: webinar:wp-1"],
        },
      }),
    ]);

    const result = await retryModerationEnforcement();

    expect(driveCollaboratorRevocation).toHaveBeenCalledWith(
      { planType: "webinar", planId: "wp-1" },
      "u1",
      Number.POSITIVE_INFINITY,
    );
    expect(enforce).not.toHaveBeenCalled();
    expect(update.mock.calls[0][0].data.sideEffects).toMatchObject({
      stream: "ok",
      collaboratorRevocation: "ok",
      collaboratorRevocationAttempts: 2,
    });
    expect(result.collaboratorRecovered).toBe(1);
    expect(result.recovered).toBe(0);
  });

  it("re-drives the ban and records that it landed", async () => {
    findMany.mockResolvedValueOnce([failedBan()]);

    const result = await retryModerationEnforcement();

    expect(enforce).toHaveBeenCalledWith(
      "USER_BANNED",
      expect.objectContaining({ targetUserId: "u1" }),
      // Dates the ban, so an account Stream never held settles once its tokens expire.
      expect.any(Date),
    );
    expect(update.mock.calls[0][0].data.sideEffects).toMatchObject({
      stream: "ok",
      streamAttempts: 2,
    });
    expect(result.recovered).toBe(1);
  });

  it("never re-enforces a ban that was lifted while the retry was owed", async () => {
    findMany.mockResolvedValueOnce([failedBan()]);
    findUser.mockResolvedValue({ banned: false, banExpires: null });

    const result = await retryModerationEnforcement();

    expect(enforce).not.toHaveBeenCalled();
    expect(update.mock.calls[0][0].data.sideEffects.stream).toBe("skipped");
    expect(result.skipped).toBe(1);
  });

  it("treats an expired suspension as no longer enforceable", async () => {
    findMany.mockResolvedValueOnce([
      failedBan({ actionType: "USER_SUSPENDED" }),
    ]);
    findUser.mockResolvedValue({
      banned: true,
      banExpires: new Date(Date.now() - 60_000),
    });

    const result = await retryModerationEnforcement();

    expect(enforce).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
  });

  it("keeps the row queued and counts the attempt when the retry fails too", async () => {
    findMany.mockResolvedValueOnce([failedBan()]);
    enforce.mockRejectedValueOnce(new Error("still down"));

    const result = await retryModerationEnforcement();

    const written = update.mock.calls[0][0].data.sideEffects;
    expect(written.stream).toBe("failed");
    expect(written.streamAttempts).toBe(2);
    expect(written.errors).toHaveLength(2);
    expect(result.stillFailing).toBe(1);
  });

  it("gives up terminally once the attempt budget is spent", async () => {
    findMany.mockResolvedValueOnce([
      failedBan({
        sideEffects: { stream: "failed", streamAttempts: 6 },
      }),
    ]);

    const result = await retryModerationEnforcement({ maxAttempts: 6 });

    expect(enforce).not.toHaveBeenCalled();
    // A different value, so a capped row drops out of the selector by
    // construction rather than by a negated JSON filter.
    expect(update.mock.calls[0][0].data.sideEffects.stream).toBe("gave_up");
    expect(result.gaveUp).toBe(1);
  });

  it("gives up on a row too old for a retry to mean anything", async () => {
    findMany.mockResolvedValueOnce([
      failedBan({ createdAt: new Date(Date.now() - 100 * 3_600_000) }),
    ]);

    const result = await retryModerationEnforcement({ giveUpAfterHours: 72 });

    expect(result.gaveUp).toBe(1);
    expect(enforce).not.toHaveBeenCalled();
  });

  it("re-drives the message delete for a CONTENT_REMOVED action", async () => {
    findMany.mockResolvedValueOnce([
      failedBan({
        actionType: "CONTENT_REMOVED",
        report: {
          id: "r2",
          type: "MESSAGE",
          targetUserId: "u1",
          reviewId: null,
          streamMessageId: "msg-1",
          streamChannelCid: "messaging:chan-1",
        },
      }),
    ]);

    const result = await retryModerationEnforcement();

    expect(enforce).toHaveBeenCalledWith(
      "CONTENT_REMOVED",
      expect.objectContaining({
        streamMessageId: "msg-1",
        // The cid travels with the id — the delete needs both, and asserting
        // only the id passed while the sweep forwarded neither.
        streamChannelCid: "messaging:chan-1",
      }),
      expect.any(Date),
    );
    // The ban state is irrelevant to a message delete, so it is not consulted.
    expect(findUser).not.toHaveBeenCalled();
    expect(result.recovered).toBe(1);
  });

  it("drains the erasure revocation outbox and marks a landed row SENT", async () => {
    findMany.mockResolvedValue([]);
    outboxFindMany.mockResolvedValueOnce([
      {
        id: "retry-1",
        kind: "ERASURE_REVOKE",
        erasureRequestId: "er-1",
        planType: "CLASS",
        planId: "cp-9",
        attempts: 1,
        nextRetryAt: new Date(1_000),
        erasureRequest: { userId: "u-erased" },
      },
    ]);

    const result = await retryModerationEnforcement();

    expect(driveCollaboratorRevocation).toHaveBeenCalledWith(
      { planType: "class", planId: "cp-9" },
      "u-erased",
      Number.POSITIVE_INFINITY,
    );
    expect(outboxUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "retry-1",
        status: DRAINABLE_WHERE,
        attempts: 1,
        nextRetryAt: new Date(1_000),
      },
      data: { status: "SENT", attempts: 2, completedAt: expect.any(Date) },
    });
    expect(erasureRequestUpdateMany).toHaveBeenCalledWith(completes("er-1"));
    expect(result.erasureRevocationsRecovered).toBe(1);
    expect(result.success).toBe(true);
  });

  it("re-drives a queued cancellation revocation by kind, capped by attempts", async () => {
    const { redriveAccessRevocation } =
      (await import("../../lib/stream/access-revocation")) as unknown as {
        redriveAccessRevocation: Mock;
      };
    findMany.mockResolvedValue([]);
    outboxFindMany.mockResolvedValueOnce([
      {
        id: "retry-dm",
        kind: "DM_REMOVE",
        erasureRequestId: null,
        erasureRequest: null,
        userId: "client-1",
        planType: null,
        planId: "dm-client-1-host-1",
        attempts: 0,
        nextRetryAt: null,
        createdAt: new Date(),
      },
    ]);

    const result = await retryModerationEnforcement();

    expect(outboxFindMany.mock.calls[0][0].where.AND[0]).toEqual({
      OR: [
        { attempts: { lt: 6 } },
        {
          kind: {
            in: [
              "SEAT_ACCESS_REVOKE",
              "REFUND_ACCESS_REVOKE",
              "ERASURE_REVOKE",
              "CONDUCT_CALL_BLOCK",
              "COLLAB_REVOKE",
              "RECORDING_STOP",
              "RECORDING_START_CHECK",
              "CLASS_VOICE_CHECK",
            ],
          },
        },
      ],
    });
    expect(redriveAccessRevocation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "DM_REMOVE", userId: "client-1" }),
      {
        deadlineMs: expect.any(Number),
        failures: expect.objectContaining({ add: expect.any(Function) }),
      },
    );
    expect(outboxUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "retry-dm",
        status: DRAINABLE_WHERE,
        attempts: 0,
        nextRetryAt: null,
      },
      data: { status: "SENT", attempts: 1, completedAt: expect.any(Date) },
    });
    expect(result.accessRevocationsRecovered).toBe(1);
    expect(erasureRequestUpdateMany).not.toHaveBeenCalled();
  });

  it("stops starting revocation rows once the run deadline passes, and bounds the row in flight by it", async () => {
    const { redriveAccessRevocation } =
      (await import("../../lib/stream/access-revocation")) as unknown as {
        redriveAccessRevocation: Mock;
      };
    let now = 5_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    findMany.mockResolvedValue([]);
    const seatRow = (id: string) => ({
      id,
      kind: "SEAT_ACCESS_REVOKE",
      erasureRequestId: null,
      erasureRequest: null,
      userId: "attendee-1",
      planType: null,
      planId: "appt-1",
      attempts: 0,
      nextRetryAt: new Date(4_000_000),
      createdAt: new Date(),
    });
    outboxFindMany.mockResolvedValueOnce([
      seatRow("retry-a"),
      seatRow("retry-b"),
    ]);
    redriveAccessRevocation.mockImplementationOnce(async () => {
      now += 17_000;
      return "time budget spent before call removal";
    });

    try {
      await retryModerationEnforcement();
    } finally {
      clock.mockRestore();
    }

    expect(redriveAccessRevocation).toHaveBeenCalledTimes(1);
    expect(redriveAccessRevocation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "SEAT_ACCESS_REVOKE" }),
      {
        deadlineMs: 5_000_000 + 16_000,
        failures: expect.objectContaining({ add: expect.any(Function) }),
      },
    );
    expect(outboxUpdateMany).toHaveBeenCalledTimes(1);
    expect(outboxUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "retry-a",
          status: DRAINABLE_WHERE,
          attempts: 0,
          nextRetryAt: new Date(4_000_000),
        },
      }),
    );
  });

  it("does not start a seat or refund row with less than its minimum slice left", async () => {
    const { redriveAccessRevocation } =
      (await import("../../lib/stream/access-revocation")) as unknown as {
        redriveAccessRevocation: Mock;
      };
    let now = 5_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    findMany.mockResolvedValue([]);
    const row = (id: string, kind: string) => ({
      id,
      kind,
      erasureRequestId: null,
      erasureRequest: null,
      userId: "payer-1",
      planType: null,
      planId: "refund-1",
      attempts: 0,
      nextRetryAt: null,
      createdAt: new Date(),
    });
    outboxFindMany.mockResolvedValueOnce([
      row("retry-a", "SEAT_ACCESS_REVOKE"),
      row("retry-b", "REFUND_ACCESS_REVOKE"),
    ]);
    // The first row leaves 4 s of the 16 s run budget: too little for another seat drive.
    redriveAccessRevocation.mockImplementationOnce(async () => {
      now += 12_000;
      return null;
    });

    try {
      await retryModerationEnforcement();
    } finally {
      clock.mockRestore();
    }

    expect(redriveAccessRevocation).toHaveBeenCalledTimes(1);
    expect(outboxUpdateMany).toHaveBeenCalledTimes(1);
    expect(outboxUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "retry-a" }),
      }),
    );
  });

  it("leaves a row a writer re-armed during the attempt owed, without spending an attempt", async () => {
    findMany.mockResolvedValue([]);
    outboxFindMany.mockResolvedValueOnce([
      {
        id: "retry-seat",
        kind: "SEAT_ACCESS_REVOKE",
        erasureRequestId: null,
        erasureRequest: null,
        userId: "attendee-1",
        planType: null,
        planId: "appt-1",
        attempts: 2,
        nextRetryAt: new Date(1_000),
        createdAt: new Date(),
      },
    ]);
    // The re-arm replaced the generation, so the outcome write matches nothing.
    outboxUpdateMany.mockResolvedValueOnce({ count: 0 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await retryModerationEnforcement();
    warn.mockRestore();

    expect(outboxFindMany.mock.calls[0][0].select).toMatchObject({
      nextRetryAt: true,
    });
    expect(outboxUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "retry-seat",
        status: DRAINABLE_WHERE,
        attempts: 2,
        nextRetryAt: new Date(1_000),
      },
      data: { status: "SENT", attempts: 3, completedAt: expect.any(Date) },
    });
    expect(result).toMatchObject({
      accessRevocationsRecovered: 0,
      stillFailing: 0,
      gaveUp: 0,
    });
  });

  it("drains VendorErasureOutbox rows and finalizes IN_PROGRESS ErasureRequest when all outbox legs succeed", async () => {
    findMany.mockResolvedValue([]);
    vendorOutboxFindMany.mockResolvedValueOnce([
      {
        id: "vr-1",
        erasureRequestId: "er-vendor-1",
        vendor: "RAZORPAY",
        vendorRef: "u-erased",
        payload: { customerId: null, payoutAccounts: [] },
        attempts: 1,
        erasureRequest: { userId: "u-erased" },
      },
    ]);

    const result = await retryModerationEnforcement();

    expect(vendorOutboxUpdate).toHaveBeenCalledWith({
      where: {
        ...stepKey("RAZORPAY", "er-vendor-1"),
        status: "RETRY",
        attempts: 1,
      },
      data: {
        status: "SENT",
        attempts: 2,
        nextRetryAt: null,
        lastError: null,
        completedAt: expect.any(Date),
      },
    });
    expect(erasureRequestUpdateMany).toHaveBeenCalledWith(
      completes("er-vendor-1"),
    );
    expect(result.erasureRevocationsRecovered).toBe(1);
    expect(result.success).toBe(true);
  });

  it("tells staff once that a recording has not stopped, at the first missed try, and keeps trying", async () => {
    findMany.mockResolvedValue([]);
    for (const attempts of [0, 1, 5]) {
      (redriveAccessRevocation as Mock).mockResolvedValueOnce(
        "Stream has not confirmed that the recording stopped",
      );
      outboxFindMany.mockResolvedValueOnce([
        {
          id: "stop-1",
          kind: "RECORDING_STOP",
          erasureRequestId: null,
          userId: "learner-1",
          planType: null,
          planId: "meeting-1",
          attempts,
          nextRetryAt: new Date(),
          createdAt: new Date(),
        },
      ]);
      const result = await retryModerationEnforcement();
      expect(result).toMatchObject({ stillFailing: 1, gaveUp: 0 });
      expect(outboxUpdateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "RETRY",
            attempts: attempts + 1,
          }),
        }),
      );
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    }
  });

  it("dead-letters a capped vendor erasure row on its sixth failed attempt", async () => {
    findMany.mockResolvedValue([]);
    vendorOutboxFindMany.mockResolvedValueOnce([
      {
        id: "vr-novu",
        erasureRequestId: "er-1",
        vendor: "NOVU",
        vendorRef: "u-erased",
        payload: null,
        attempts: 5,
        erasureRequest: { userId: "u-erased" },
      },
    ]);

    vendorOutboxFindUnique.mockResolvedValue({ status: "RETRY", attempts: 5 });

    const result = await retryModerationEnforcement();

    expect(vendorOutboxUpdate).toHaveBeenCalledWith({
      where: { ...stepKey("NOVU"), status: "RETRY", attempts: 5 },
      data: {
        status: "DEAD_LETTER",
        attempts: 6,
        lastError: "novu down",
        nextRetryAt: null,
      },
    });
    expect(result.gaveUp).toBe(1);
  });

  it("recomputes a failed vendor attempt from the count another attempt left, so the cap still dead-letters it", async () => {
    findMany.mockResolvedValue([]);
    vendorOutboxFindMany.mockResolvedValueOnce([
      {
        id: "vr-novu",
        erasureRequestId: "er-1",
        vendor: "NOVU",
        vendorRef: "u-erased",
        payload: null,
        attempts: 4,
        erasureRequest: { userId: "u-erased" },
      },
    ]);
    // Another attempt failed first: the write over count 4 matches nothing.
    vendorOutboxFindUnique
      .mockResolvedValueOnce({ status: "RETRY", attempts: 4 })
      .mockResolvedValueOnce({ status: "RETRY", attempts: 5 });
    vendorOutboxUpdate
      .mockResolvedValueOnce({ count: 1 }) // the sweep's claim
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const result = await retryModerationEnforcement();

    expect(vendorOutboxUpdate).toHaveBeenLastCalledWith({
      where: { ...stepKey("NOVU"), status: "RETRY", attempts: 5 },
      data: expect.objectContaining({ status: "DEAD_LETTER", attempts: 6 }),
    });
    expect(result).toMatchObject({ gaveUp: 1, stillFailing: 0 });
  });

  it("holds a waiting STORAGE step until its time without an attempt, a failure or a recovery", async () => {
    findMany.mockResolvedValue([]);
    const until = new Date(Date.now() + 60_000);
    mockRedriveStoredFiles.mockResolvedValueOnce({
      kind: "held",
      until,
      reason: "waiting for uploads",
    });
    vendorOutboxFindUnique.mockResolvedValue({ status: "RETRY", attempts: 2 });
    vendorOutboxFindMany.mockResolvedValueOnce([
      {
        id: "vr-storage",
        erasureRequestId: "er-1",
        vendor: "STORAGE",
        vendorRef: "u-erased",
        payload: null,
        attempts: 2,
        erasureRequest: { userId: "u-erased" },
      },
    ]);

    const result = await retryModerationEnforcement();

    expect(vendorOutboxUpdate).toHaveBeenCalledWith({
      where: { ...stepKey("STORAGE"), status: "RETRY", attempts: 2 },
      data: {
        status: "PENDING",
        attempts: 2,
        nextRetryAt: until,
        lastError: "waiting for uploads",
      },
    });
    expect(result).toMatchObject({
      success: true,
      gaveUp: 0,
      stillFailing: 0,
      erasureRevocationsRecovered: 0,
    });
    expect(erasureRequestUpdateMany).not.toHaveBeenCalled();
  });

  it("keeps an erasure request open while one of its vendor rows is dead-lettered", async () => {
    findMany.mockResolvedValue([]);
    const rows = [
      {
        id: "vr-razorpay",
        erasureRequestId: "er-1",
        vendor: "RAZORPAY",
        vendorRef: "u-erased",
        payload: { customerId: null, payoutAccounts: [] },
        attempts: 1,
        status: "PENDING",
        erasureRequest: { userId: "u-erased" },
      },
      {
        id: "vr-novu",
        erasureRequestId: "er-1",
        vendor: "NOVU",
        vendorRef: "u-erased",
        payload: null,
        attempts: 6,
        status: "DEAD_LETTER",
        erasureRequest: { userId: "u-erased" },
      },
    ];
    vendorOutboxFindMany.mockResolvedValueOnce([rows[0]]);
    vendorOutboxFindUnique.mockResolvedValue(rows[0]);
    vendorOutboxUpdate.mockImplementation(
      async (args: {
        where: { vendor: string };
        data: { status?: string };
      }) => {
        // The sweep's claim moves only the due time.
        if (!args.data.status) return { count: 1 };
        const row = rows.find((r) => r.vendor === args.where.vendor);
        if (row) row.status = args.data.status;
        return { count: row ? 1 : 0 };
      },
    );
    const completed: string[] = [];
    erasureRequestUpdateMany.mockImplementation(
      async (args: {
        where: {
          id: string;
          vendorErasureRetries: { none: { status: StatusFilter } };
        };
      }) => {
        const owed = rows.some(
          (r) =>
            r.erasureRequestId === args.where.id &&
            matchesStatus(
              r.status,
              args.where.vendorErasureRetries.none.status,
            ),
        );
        if (!owed) completed.push(args.where.id);
        return { count: owed ? 0 : 1 };
      },
    );

    await retryModerationEnforcement();

    expect(completed).toEqual([]);
    expect(rows.map((r) => r.status)).toEqual(["SENT", "DEAD_LETTER"]);
  });

  it("re-runs the stored-file deletion for a STORAGE step and settles it SENT", async () => {
    findMany.mockResolvedValue([]);
    vendorOutboxFindMany.mockResolvedValueOnce([
      {
        id: "vr-storage",
        erasureRequestId: "er-1",
        vendor: "STORAGE",
        vendorRef: "u-erased",
        payload: null,
        attempts: 2,
        erasureRequest: { userId: "u-erased" },
      },
    ]);

    vendorOutboxFindUnique.mockResolvedValue({ status: "RETRY", attempts: 2 });

    await retryModerationEnforcement();

    expect(mockRedriveStoredFiles).toHaveBeenCalledWith(prisma, "u-erased");
    expect(vendorOutboxUpdate).toHaveBeenCalledWith({
      where: { ...stepKey("STORAGE"), status: "RETRY", attempts: 2 },
      data: expect.objectContaining({ status: "SENT", attempts: 3 }),
    });
  });

  it("caps only the kinds whose give-up leaves no one with lost access", async () => {
    await retryModerationEnforcement();

    expect(outboxFindMany.mock.calls[0][0].where).toMatchObject({
      status: { in: ["PENDING", "RETRY", "IN_FLIGHT"] },
    });
    expect(outboxFindMany.mock.calls[0][0].where.attempts).toBeUndefined();
    // The vendor leg keeps its cap.
    expect(vendorOutboxFindMany.mock.calls[0][0].where).toMatchObject({
      attempts: { lt: 6 },
    });
  });

  it("keeps a Stream erasure row past the cap on a daily retry and reports the crossing once", async () => {
    findMany.mockResolvedValue([]);
    const row = {
      id: "retry-1",
      kind: "ERASURE_REVOKE",
      userId: null,
      erasureRequestId: "er-1",
      planType: "CLASS",
      planId: "cp-9",
      attempts: 5,
      erasureRequest: { userId: "u-erased" },
    };
    let due = true;
    outboxFindMany.mockImplementation(async () => (due ? [{ ...row }] : []));
    outboxUpdateMany.mockImplementation(
      async ({ data }: { data: { attempts: number } }) => {
        row.attempts = data.attempts;
        due = false;
        return { count: 1 };
      },
    );
    // Another leg is still owed, so the erasure request stays open.
    outboxCount.mockResolvedValue(1);
    driveCollaboratorRevocationMock.mockRejectedValue(new Error("stream down"));

    const before = Date.now();
    const first = await retryModerationEnforcement();

    const firstWrite = outboxUpdateMany.mock.calls[0][0] as {
      data: { status: string; attempts: number; nextRetryAt: Date };
    };
    expect(firstWrite.data).toMatchObject({ status: "RETRY", attempts: 6 });
    expect(firstWrite.data.nextRetryAt.getTime()).toBeGreaterThanOrEqual(
      before + 24 * 60 * 60_000,
    );
    expect(first.gaveUp).toBe(0);
    expect(first.stillFailing).toBe(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    // The next daily attempt still fails: retried again, not reported again.
    due = true;
    const second = await retryModerationEnforcement();

    expect(outboxUpdateMany).toHaveBeenCalledTimes(2);
    expect(outboxUpdateMany.mock.calls[1][0]).toMatchObject({
      data: { status: "RETRY", attempts: 7 },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(second.gaveUp).toBe(0);
    expect(erasureRequestUpdateMany).not.toHaveBeenCalled();
  });

  it("still gives up on a capped kind at the cap", async () => {
    const { redriveAccessRevocation } =
      (await import("../../lib/stream/access-revocation")) as unknown as {
        redriveAccessRevocation: Mock;
      };
    findMany.mockResolvedValue([]);
    outboxFindMany.mockResolvedValueOnce([
      {
        id: "retry-dm",
        kind: "DM_REMOVE",
        erasureRequestId: null,
        erasureRequest: null,
        userId: "client-1",
        planType: null,
        planId: "dm-client-1-host-1",
        attempts: 5,
        nextRetryAt: new Date(1_000),
        createdAt: new Date(),
      },
    ]);
    redriveAccessRevocation.mockResolvedValueOnce("DM removal failed");

    const result = await retryModerationEnforcement();

    expect(outboxUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "retry-dm",
        status: DRAINABLE_WHERE,
        attempts: 5,
        nextRetryAt: new Date(1_000),
      },
      data: {
        status: "DEAD_LETTER",
        attempts: 6,
        lastError: "DM removal failed",
        nextRetryAt: null,
      },
    });
    expect(result.gaveUp).toBe(1);
  });

  it("re-drives a seat row capped before this change once it is due", async () => {
    const { redriveAccessRevocation } =
      (await import("../../lib/stream/access-revocation")) as unknown as {
        redriveAccessRevocation: Mock;
      };
    findMany.mockResolvedValue([]);
    outboxFindMany.mockResolvedValueOnce([
      {
        id: "retry-old",
        kind: "SEAT_ACCESS_REVOKE",
        erasureRequestId: null,
        erasureRequest: null,
        userId: "attendee-1",
        planType: null,
        planId: "appt-1",
        attempts: 6,
        nextRetryAt: null,
        createdAt: new Date(),
      },
    ]);

    const result = await retryModerationEnforcement();

    expect(redriveAccessRevocation).toHaveBeenCalledTimes(1);
    expect(outboxUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "retry-old",
        status: DRAINABLE_WHERE,
        attempts: 6,
        nextRetryAt: null,
      },
      data: { status: "SENT", attempts: 7, completedAt: expect.any(Date) },
    });
    expect(result.accessRevocationsRecovered).toBe(1);
  });

  describe("without Stream's keys", () => {
    it("leaves every owed Stream row due, spends no attempt and reports through the daily finding", async () => {
      const { redriveAccessRevocation } =
        (await import("../../lib/stream/access-revocation")) as unknown as {
          redriveAccessRevocation: Mock;
        };
      mockStreamConfigured = false;
      findMany.mockResolvedValue([]);
      outboxCount.mockResolvedValue(3);
      vendorOutboxCount.mockResolvedValueOnce(1);
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      const result = await retryModerationEnforcement();
      warn.mockRestore();

      expect(outboxFindMany).not.toHaveBeenCalled();
      expect(redriveAccessRevocation).not.toHaveBeenCalled();
      expect(outboxUpdateMany).not.toHaveBeenCalled();
      expect(vendorOutboxUpdate).not.toHaveBeenCalled();
      expect(result.streamUnconfigured).toBe(4);
      // Counted, not fetched, so a page of STREAM rows cannot starve the other vendors.
      expect(vendorOutboxCount).toHaveBeenCalledWith({
        where: expect.objectContaining({ vendor: "STREAM" }),
      });
      expect(vendorOutboxFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ vendor: { not: "STREAM" } }),
        }),
      );
      expect(result.success).toBe(false);
      expect(result.errors).toEqual([
        "Stream not configured: 4 owed Stream revocations or erasures left pending",
      ]);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      // Deduped across instances for a day, not per warm instance.
      expect(mockReportStandingFinding).toHaveBeenCalledWith(
        expect.objectContaining({
          key: "drain-vendor-revocations:stream-unconfigured",
          ids: ["stream-keys"],
        }),
        expect.any(Function),
      );
    });

    it("drains the same rows once the keys are back", async () => {
      const { redriveAccessRevocation } =
        (await import("../../lib/stream/access-revocation")) as unknown as {
          redriveAccessRevocation: Mock;
        };
      findMany.mockResolvedValue([]);
      const seat = {
        id: "retry-seat",
        kind: "SEAT_ACCESS_REVOKE",
        erasureRequestId: null,
        erasureRequest: null,
        userId: "attendee-1",
        planType: null,
        planId: "appt-1",
        attempts: 0,
        nextRetryAt: new Date(1_000),
        createdAt: new Date(),
      };
      outboxFindMany.mockResolvedValueOnce([seat]);
      outboxCount.mockResolvedValue(1);
      mockStreamConfigured = false;
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      await retryModerationEnforcement();
      warn.mockRestore();
      expect(redriveAccessRevocation).not.toHaveBeenCalled();

      mockStreamConfigured = true;
      const result = await retryModerationEnforcement();

      expect(redriveAccessRevocation).toHaveBeenCalledTimes(1);
      expect(outboxUpdateMany).toHaveBeenCalledWith({
        where: {
          id: "retry-seat",
          status: DRAINABLE_WHERE,
          attempts: 0,
          nextRetryAt: new Date(1_000),
        },
        data: {
          status: "SENT",
          attempts: 1,
          completedAt: expect.any(Date),
        },
      });
      expect(result.streamUnconfigured).toBe(0);
      expect(result.accessRevocationsRecovered).toBe(1);
    });
  });

  it("keeps the erasure request open while a leg is still outstanding", async () => {
    findMany.mockResolvedValue([]);
    outboxFindMany.mockResolvedValue([
      {
        id: "retry-ok",
        kind: "ERASURE_REVOKE",
        userId: null,
        erasureRequestId: "er-1",
        planType: "CLASS",
        planId: "cp-1",
        attempts: 1,
        erasureRequest: { userId: "u-erased" },
      },
    ]);

    await retryModerationEnforcement();

    // The completion write carries no attempts filter, so a capped leg is
    // still outstanding and blocks the request.
    expect(erasureRequestUpdateMany).toHaveBeenCalledWith(completes("er-1"));
  });
});

it.each([
  ["finds", { id: "er-1" }, true],
  ["finds no", null, false],
])(
  "the idle probe %s work when only a completion is left",
  async (_, settled, work) => {
    const none = { findFirst: async () => null };
    const db = {
      moderationAction: none,
      streamRevocationOutbox: none,
      vendorErasureOutbox: none,
      erasureRequest: { findFirst: async () => settled },
      emailOutbox: none,
    };

    await expect(
      hasModerationRetryWork(db as never, new Date(), () => false),
    ).resolves.toBe(work);
  },
);

describe("a vendor erasure pass that outlasts the run", () => {
  const storageStep = (id: string) => ({
    id,
    erasureRequestId: `er-${id}`,
    vendor: "STORAGE",
    vendorRef: `u-${id}`,
    payload: null,
    status: "RETRY",
    attempts: 1,
    nextRetryAt: new Date("2026-01-01T00:00:00Z"),
    erasureRequest: { userId: `u-${id}` },
  });
  const claimOf = (id: string) => ({
    where: {
      id,
      status: "RETRY",
      attempts: 1,
      nextRetryAt: new Date("2026-01-01T00:00:00Z"),
    },
    data: { nextRetryAt: expect.any(Date) },
  });

  beforeEach(() => {
    findMany.mockResolvedValue([]);
    vendorOutboxFindMany.mockResolvedValueOnce([
      storageStep("large"),
      storageStep("next"),
    ]);
  });
  afterEach(() => vi.restoreAllMocks());

  it("has already moved its step behind the others when the pass starts", async () => {
    let claimedUntil: Date | undefined;
    mockRedriveStoredFiles.mockImplementationOnce(async () => {
      expect(vendorOutboxUpdate.mock.calls).toEqual([[claimOf("large")]]);
      claimedUntil = vendorOutboxUpdate.mock.calls[0][0].data.nextRetryAt;
      return { kind: "sent" };
    });

    await retryModerationEnforcement();

    // Past the next half-hourly run, so that run starts with another step.
    expect(claimedUntil?.getTime()).toBeGreaterThan(Date.now() + 31 * 60_000);
    expect(vendorOutboxFindMany.mock.calls[0][0].orderBy).toEqual([
      { nextRetryAt: { sort: "asc", nulls: "first" } },
      { createdAt: "asc" },
      { vendor: "asc" },
    ]);
  });

  it("leaves the next step due, unclaimed, once the run's start budget is spent", async () => {
    const started = Date.now();
    mockRedriveStoredFiles.mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(started + 60_000);
      return { kind: "sent" };
    });

    await retryModerationEnforcement();

    expect(mockRedriveStoredFiles).toHaveBeenCalledTimes(1);
    expect(vendorOutboxUpdate).not.toHaveBeenCalledWith(claimOf("next"));
  });

  it.each([["an action row"], ["the Stream drain"]])(
    "starts its oldest step even when %s uses up the start budget",
    async (slow) => {
      const started = Date.now();
      const useUpTheBudget = async () => {
        vi.spyOn(Date, "now").mockReturnValue(started + 60_000);
        return null;
      };
      if (slow === "an action row") {
        findMany.mockResolvedValueOnce([failedBan()]);
        enforce.mockImplementationOnce(useUpTheBudget);
      } else {
        outboxFindMany.mockResolvedValueOnce([
          {
            id: "revoke-1",
            kind: "COLLAB_REVOKE",
            erasureRequestId: null,
            userId: "u9",
            planType: "WEBINAR",
            planId: "wp-9",
            attempts: 0,
            nextRetryAt: null,
            createdAt: new Date(),
            erasureRequest: null,
          },
        ]);
        redrive.mockImplementationOnce(useUpTheBudget);
      }

      await retryModerationEnforcement();

      expect(Date.now()).toBe(started + 60_000);
      expect(mockRedriveStoredFiles.mock.calls.map(([, id]) => id)).toEqual([
        "u-large",
      ]);
      expect(vendorOutboxUpdate).not.toHaveBeenCalledWith(claimOf("next"));
    },
  );

  const dueRevocation = {
    id: "revoke-1",
    kind: "SEAT_ACCESS_REVOKE",
    erasureRequestId: null,
    userId: "u9",
    planType: "WEBINAR",
    planId: "wp-9",
    attempts: 0,
    nextRetryAt: null,
    createdAt: new Date(),
    erasureRequest: null,
  };

  it("does not hold up a due revocation, which goes first", async () => {
    const started = Date.now();
    mockRedriveStoredFiles.mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(started + 17_000);
      return { kind: "sent" };
    });
    outboxFindMany.mockResolvedValueOnce([dueRevocation]);

    await retryModerationEnforcement();

    expect(Date.now()).toBe(started + 17_000);
    expect(redrive).toHaveBeenCalledTimes(1);
  });

  it("gets its turn once the Stream queue has had its slice, and the queue the rest of the run", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const order: string[] = [];
    const row = (id: string) => ({
      ...dueRevocation,
      id,
      userId: id,
      kind: "DM_REMOVE",
    });
    outboxFindMany
      .mockResolvedValueOnce([row("a"), row("b")])
      .mockResolvedValueOnce([row("b")]);
    redrive.mockImplementation(async ({ userId }: { userId: string }) => {
      order.push(userId);
      now += 7_500;
      return null;
    });
    mockRedriveStoredFiles.mockImplementation(async (_db, userId) => {
      order.push(userId);
      return { kind: "sent" };
    });

    try {
      await retryModerationEnforcement();
    } finally {
      redrive.mockReset().mockResolvedValue(null);
    }

    expect(order).toEqual(["a", "u-large", "b", "u-next"]);
  });

  it.each([["the Stream drain"], ["the vendor read"], ["an action row"]])(
    "a failure of %s is reported once and stops neither the other drains nor the completions",
    async (failing) => {
      const down = new Error("timeout exceeded when trying to connect");
      if (failing === "the Stream drain") {
        outboxFindMany.mockRejectedValueOnce(down).mockRejectedValueOnce(down);
      } else {
        outboxFindMany.mockResolvedValueOnce([dueRevocation]);
      }
      if (failing === "the vendor read") {
        vendorOutboxFindMany.mockReset().mockRejectedValueOnce(down);
      }
      if (failing === "an action row") {
        findMany.mockResolvedValueOnce([
          failedBan({
            sideEffects: {
              stream: "ok",
              collaboratorRevocation: "failed",
              collaborationsRemoved: [],
            },
          }),
        ]);
        update.mockRejectedValueOnce(down);
      }
      (prisma.erasureRequest.findMany as Mock).mockResolvedValueOnce([
        { id: "er-settled" },
      ]);

      const result = await retryModerationEnforcement();

      expect(redrive).toHaveBeenCalledTimes(
        failing === "the Stream drain" ? 0 : 1,
      );
      expect(mockRedriveStoredFiles).toHaveBeenCalledTimes(
        failing === "the vendor read" ? 0 : 2,
      );
      expect(erasureRequestUpdateMany).toHaveBeenCalledWith(
        completes("er-settled"),
      );
      expect(result.success).toBe(false);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    },
  );

  it("skips a step another attempt claimed first", async () => {
    vendorOutboxUpdate.mockResolvedValueOnce({ count: 0 });

    await retryModerationEnforcement();

    expect(mockRedriveStoredFiles.mock.calls.map(([, id]) => id)).toEqual([
      "u-next",
    ]);
  });
});
