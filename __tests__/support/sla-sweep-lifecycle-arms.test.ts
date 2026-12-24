/** @vitest-environment node */
import { beforeEach, expect, it, vi } from "vitest";
const mockCascade = vi.hoisted(() => vi.fn());
const mockPurge = vi.hoisted(() => vi.fn());
const mockChatSweep = vi.hoisted(() => vi.fn());
const mockConductRemovals = vi.hoisted(() => vi.fn());
const mockFlush = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
const mockReportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: vi.fn(
    async (_job: string, _opts: unknown, fn: () => Promise<unknown>) => fn(),
  ),
}));
vi.mock("../../lib/support/problem-cascade", () => ({
  HELD_OPEN_SCAN_FACTOR: 2,
  cascadeResolvedProblems: (...args: unknown[]) => mockCascade(...args),
}));
vi.mock("../../lib/support/evidence-retention", () => ({
  purgeExpiredSupportEvidence: (...args: unknown[]) => mockPurge(...args),
}));
vi.mock("../../lib/support/chat-sweep", () => ({
  sweepSupportChatAccess: (...args: unknown[]) => mockChatSweep(...args),
}));
vi.mock("../../lib/support/conduct-removal-case", () => ({
  hasConductRemovalLapse: async () => false,
  sweepConductRemovalDeadlines: (...args: unknown[]) =>
    mockConductRemovals(...args),
}));
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: vi.fn(async () => null),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...args: unknown[]) => mockFlush(...args),
}));
vi.mock("../../lib/email", () => ({
  deliver: vi.fn(async function () {
    return { success: true };
  }),
  DEFAULT_FROM_ADDRESS: "support@example.test",
  EMAIL_BUDGET_MS: { JOB: 1000 },
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReportSentryError(...args),
  reportSentryMessage: vi.fn(),
}));
vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: vi.fn(async () => true),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    supportCase: {
      findMany: vi.fn(async () => []),
      fields: { resolvedAt: "resolvedAt" },
    },
    dispute: { findMany: vi.fn(async () => []) },
    user: { findMany: vi.fn(async () => []) },
    notificationOutbox: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
    },
    emailOutbox: { findFirst: vi.fn(async () => null) },
    moderationReport: { findMany: vi.fn(async () => []) },
    supportCaseEvidenceRequest: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(),
  };
  return {
    __esModule: true,
    default: db,
    ALLOCATION_TX_MAX_WAIT_MS: 1000,
    ALLOCATION_TX_TIMEOUT_MS: 1000,
  };
});

import prisma from "../../lib/prisma";
import { runSupportSlaSweep } from "../../lib/support/sla-sweep";

const now = new Date("2026-10-22T00:00:00Z");
const bell = { transactionId: "case-status:a" };
const email = { staged: { id: "e1" }, message: { to: "c@example.test" } };
const chatBell = { transactionId: "chat-reviewed:g1:case" };

beforeEach(() => {
  vi.clearAllMocks();
  mockCascade.mockResolvedValue({
    cascaded: 1,
    heldOpen: [],
    bells: [bell],
    emails: [email],
  });
  mockPurge.mockResolvedValue({ casesPurged: 2, filesDeleted: 3 });
  mockConductRemovals.mockResolvedValue({ lapsed: 1 });
  mockChatSweep.mockImplementation(
    async ({ stagedBells }: { stagedBells: unknown[] }) => {
      stagedBells.push(chatBell);
      return { ended: 2, joined: 1, left: 1, boundaries: 3, notices: 1 };
    },
  );
});

it("runs the cascade and purge arms with their own small bounds and reports their counts", async () => {
  const result = await runSupportSlaSweep({ now, limit: 20 });

  expect(mockCascade).toHaveBeenCalledWith(
    expect.objectContaining({ limit: 10, now }),
  );
  expect(mockPurge).toHaveBeenCalledWith(
    expect.objectContaining({ limit: 5, now }),
  );
  expect(mockChatSweep).toHaveBeenCalledWith(
    expect.objectContaining({ limit: 10, now }),
  );
  expect(mockConductRemovals).toHaveBeenCalledWith(
    expect.objectContaining({ limit: 5, now }),
  );
  expect(result).toMatchObject({
    conductRemovalsLapsed: 1,
    success: true,
    incidentsCascaded: 1,
    evidenceCasesPurged: 2,
    evidenceFilesDeleted: 3,
    chatAccessEnded: 2,
    chatInterventionsJoined: 1,
    chatInterventionsLeft: 1,
    chatBoundariesSynced: 3,
    chatReviewNotices: 1,
  });
  expect(mockFlush).toHaveBeenCalledWith(
    {
      bells: [bell, chatBell],
      emails: [{ rows: [email], emailType: "SUPPORT_TICKET_UPDATE" }],
    },
    "support.sla-sweep",
  );
  expect(mockReportSentryError).not.toHaveBeenCalled();
});

it("never asks an arm for more than the run's limit", async () => {
  await runSupportSlaSweep({ now, limit: 2 });
  expect(mockCascade.mock.calls[0][0].limit).toBe(2);
  expect(mockPurge.mock.calls[0][0].limit).toBe(2);
  expect(mockChatSweep.mock.calls[0][0].limit).toBe(2);
});

it("folds arm failures into the run's errors and reports to Sentry once", async () => {
  mockCascade.mockImplementation(async ({ errors }: { errors: string[] }) => {
    errors.push("problem-cascade incident a: boom");
    errors.push("problem-cascade incident b: boom");
    return { cascaded: 0, heldOpen: [], bells: [], emails: [] };
  });
  mockPurge.mockImplementation(async ({ errors }: { errors: string[] }) => {
    errors.push("evidence-purge case c: 1 file(s) not confirmed deleted");
    return { casesPurged: 0, filesDeleted: 0 };
  });
  mockChatSweep.mockImplementation(async ({ errors }: { errors: string[] }) => {
    errors.push("chat-access leave g1: stream 500");
    return { ended: 0, joined: 0, left: 0, notices: 0 };
  });

  const result = await runSupportSlaSweep({ now, limit: 20 });

  expect(result.success).toBe(false);
  expect(result.errors).toHaveLength(4);
  expect(mockReportSentryError).toHaveBeenCalledTimes(1);
});

it("pages by id past matched rows that fire nothing to reach a real breach", async () => {
  const db = vi.mocked(prisma, { deep: true });
  const HOUR = 3_600_000;
  const row = (id: string, pausedSeconds: number) => ({
    id,
    referenceNumber: id,
    title: "t",
    status: "IN_PROGRESS",
    assignedToId: null,
    ackDueAt: null,
    acknowledgedAt: now,
    resolutionDueAt: new Date(now.getTime() - HOUR),
    statutoryDueAt: null,
    resolvedAt: null,
    reopenedAt: null,
    awaitingUserSinceAt: null,
    pausedSeconds,
    ownershipScope: "PERSONAL",
    organization: null,
  });
  // Raw deadline passed, but banked pause moves the effective deadline two days out.
  const silentPage = Array.from({ length: 200 }, (_, i) =>
    row(`a${String(i).padStart(3, "0")}`, 172_800),
  );
  db.supportCase.findMany
    .mockResolvedValueOnce(silentPage as never)
    .mockResolvedValueOnce([row("c", 0)] as never);
  db.user.findMany.mockResolvedValueOnce([
    { id: "op", email: "op@example.test", name: null, role: "STAFF" },
  ] as never);
  db.$transaction.mockImplementation(((fn: (tx: typeof db) => unknown) =>
    fn(db)) as never);

  const result = await runSupportSlaSweep({ now, limit: 2 });

  expect(db.supportCase.findMany.mock.calls[1][0]).toMatchObject({
    where: { AND: [expect.any(Object), { id: { gt: "a199" } }] },
    orderBy: { id: "asc" },
  });
  expect(result).toMatchObject({ scanned: 201, slaNoticesStaged: 1 });
});
