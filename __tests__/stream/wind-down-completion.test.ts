/** @jest-environment node */

const mockOrganizations = jest.fn();
const mockMemberships = jest.fn();
const mockAudit = jest.fn();
const mockRecordings = jest.fn();
const mockClaimRecording = jest.fn();
const mockActiveTransfer = jest.fn();
const mockOpenChats = jest.fn();
const mockRevokeMember = jest.fn();
const mockReportSentryError = jest.fn();
const mockDeleteRecordingObject = jest.fn();

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    organization: {
      findMany: (...args: unknown[]) => mockOrganizations(...args),
    },
    orgMembership: {
      findMany: (...args: unknown[]) => mockMemberships(...args),
    },
    orgAuditLog: { create: (...args: unknown[]) => mockAudit(...args) },
    chatChannel: { count: (...args: unknown[]) => mockOpenChats(...args) },
    meeting: { findMany: jest.fn().mockResolvedValue([]) },
    webinarPlan: { findMany: jest.fn().mockResolvedValue([]) },
    classPlan: { findMany: jest.fn().mockResolvedValue([]) },
    recording: {
      findMany: (...args: unknown[]) => mockRecordings(...args),
      findFirst: (...args: unknown[]) => mockActiveTransfer(...args),
      updateManyAndReturn: (...args: unknown[]) => mockClaimRecording(...args),
    },
  },
}));
jest.mock("../../lib/redis", () => ({
  createCircuitBreaker: () => ({ run: (run: () => Promise<unknown>) => run() }),
}));
jest.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => true,
  withStreamCircuitBreaker: jest.requireActual<
    typeof import("../../lib/stream-client")
  >("../../lib/stream-client").withStreamCircuitBreaker,
}));
jest.mock("../../lib/stream/channel-administration", () => ({
  queryOrgTaggedChannels: jest.requireActual<
    typeof import("../../lib/stream/channel-administration")
  >("../../lib/stream/channel-administration").queryOrgTaggedChannels,
  endActiveStreamVideoCalls: jest.fn().mockResolvedValue({
    callsEnded: 0,
    errors: [],
  }),
}));
jest.mock("../../lib/stream/org-access-revocation", () => ({
  revokeMemberStreamAccess: (...args: unknown[]) => mockRevokeMember(...args),
  STREAM_REVOCATION_RETRY_WINDOW_HOURS: 72,
  ORG_STREAM_SURFACE_LIMIT: 5000,
}));
jest.mock("../../lib/stream/batch", () => ({
  ...jest.requireActual<typeof import("../../lib/stream/batch")>(
    "../../lib/stream/batch",
  ),
  pause: jest.fn().mockResolvedValue(undefined),
}));
const mockLease = { controller: new AbortController() };
jest.mock("../../lib/cron/with-cron-lock", () => ({
  readJobCheckpoint: jest.fn().mockResolvedValue(null),
  withCronLock: (
    _job: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: mockLease.controller.signal }),
}));
jest.mock("../../lib/stream/recording-storage", () => ({
  deleteRecordingObject: (...args: unknown[]) =>
    mockDeleteRecordingObject(...args),
}));
jest.mock("../../lib/stream/recording-retention", () => ({
  purgeExpiredRecordingAssets: (
    row: { storagePath: string | null },
    reporter: unknown,
  ) => mockDeleteRecordingObject(row.storagePath, reporter),
}));
jest.mock("../../lib/supabase-storage-core", () => ({
  removeObjects: jest.fn().mockResolvedValue(true),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReportSentryError(...args),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

import { readJobCheckpoint } from "../../lib/cron/with-cron-lock";
import { endActiveStreamVideoCalls } from "../../lib/stream/channel-administration";
import prisma from "../../lib/prisma";
import { windDownDeactivatedOrgs } from "../../jobs/stream/wind-down-deactivated-orgs";

const oldDate = new Date("2025-01-01T00:00:00Z");
const org = {
  id: "org-a",
  deletedAt: oldDate,
  updatedAt: oldDate,
  streamRecordingRetentionDays: 30,
  auditLogs: [],
};

function selectFreshOrgs(rows = [org]) {
  mockOrganizations.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLease.controller = new AbortController();
  jest.mocked(readJobCheckpoint).mockResolvedValue(null);
  mockOrganizations.mockResolvedValue([]);
  mockMemberships.mockResolvedValue([]);
  jest.mocked(prisma.meeting.findMany).mockResolvedValue([]);
  jest
    .mocked(endActiveStreamVideoCalls)
    .mockResolvedValue({ callsEnded: 0, errors: [] });
  mockAudit.mockResolvedValue({});
  mockRecordings.mockResolvedValue([]);
  mockActiveTransfer.mockResolvedValue(null);
  mockClaimRecording.mockImplementation(async ({ where }) => [
    {
      id: where.id,
      storagePath: where.storagePath,
      streamCallId: null,
      streamRecordingId: null,
    },
  ]);
  mockDeleteRecordingObject.mockResolvedValue({ success: true });
  mockOpenChats.mockResolvedValue(0);
  mockRevokeMember.mockResolvedValue({ complete: true, failures: [] });
});

it("withholds the wound-down marker until every organisation chat reads read-only or deleted", async () => {
  selectFreshOrgs();
  mockOpenChats.mockResolvedValueOnce(2);
  const first = await windDownDeactivatedOrgs();
  expect(first.success).toBe(false);
  expect(first.errors).toEqual([
    expect.stringContaining("chats not yet read-only"),
  ]);
  expect(mockAudit).not.toHaveBeenCalled();
  expect(mockOpenChats).toHaveBeenCalledWith({
    where: {
      organizationId: org.id,
      purgedAt: null,
      OR: [{ frozenAt: null }, { dirtyAt: { not: null } }],
    },
  });

  selectFreshOrgs();
  const second = await windDownDeactivatedOrgs();
  expect(second.success).toBe(true);
  expect(mockAudit).toHaveBeenCalledWith({
    data: expect.objectContaining({ action: "STREAM_ORG_WOUND_DOWN" }),
  });
});

it("retains normal completion markers after a complete empty scan", async () => {
  selectFreshOrgs();
  const result = await windDownDeactivatedOrgs();
  expect(result.errors).toEqual([]);
  expect(result.success).toBe(true);
  expect(mockAudit).toHaveBeenCalledTimes(2);
});

it("does not repeat a completed wind-down or mark a failed retention purge complete", async () => {
  mockOrganizations.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      ...org,
      auditLogs: [{ action: "STREAM_ORG_WOUND_DOWN", createdAt: oldDate }],
    },
  ]);
  mockRecordings.mockResolvedValueOnce([
    {
      id: "recording-a",
      storagePath: "object-a",
    },
  ]);
  mockDeleteRecordingObject.mockResolvedValueOnce({
    success: false,
    error: "storage unavailable",
  });
  const result = await windDownDeactivatedOrgs();
  expect(result.success).toBe(false);
  expect(mockOpenChats).not.toHaveBeenCalled();
  expect(mockAudit).not.toHaveBeenCalled();
});

it("keeps completion decisions isolated per organization while the fleet result remains unsuccessful", async () => {
  selectFreshOrgs([org, { ...org, id: "org-b" }]);
  mockOpenChats.mockResolvedValueOnce(1);
  const result = await windDownDeactivatedOrgs();
  expect(result.success).toBe(false);
  expect(mockAudit).toHaveBeenCalledTimes(2);
  expect(mockAudit).toHaveBeenNthCalledWith(1, {
    data: expect.objectContaining({
      organizationId: "org-b",
      action: "STREAM_ORG_WOUND_DOWN",
    }),
  });
  expect(mockAudit).toHaveBeenNthCalledWith(2, {
    data: expect.objectContaining({
      organizationId: "org-b",
      action: "STREAM_ORG_RETENTION_COMPLETE",
    }),
  });
});

it("aggregates unexpected removed-member failures once per invocation", async () => {
  mockMemberships
    .mockResolvedValueOnce(
      Array.from({ length: 3 }, (_, i) => ({
        userId: `user-${i}`,
        organizationId: org.id,
      })),
    )
    .mockResolvedValueOnce([]);
  mockRevokeMember.mockRejectedValue(new Error("revocation unavailable"));
  const result = await windDownDeactivatedOrgs();
  expect(result.success).toBe(false);
  expect(result.errors).toHaveLength(3);
  expect(mockReportSentryError).toHaveBeenCalledTimes(1);
  expect(mockReportSentryError).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({
      op: "wind-down-deactivated-orgs",
      extra: expect.objectContaining({ count: 3 }),
    }),
  );
  mockMemberships
    .mockResolvedValueOnce([{ userId: "retry-user", organizationId: org.id }])
    .mockResolvedValueOnce([]);
  await windDownDeactivatedOrgs();
  expect(mockReportSentryError).toHaveBeenCalledTimes(2);
  expect(mockReportSentryError).toHaveBeenLastCalledWith(
    expect.any(Error),
    expect.objectContaining({ extra: expect.objectContaining({ count: 1 }) }),
  );
});

it("claims EXPIRED before vendor deletion and never admits an active copy", async () => {
  selectFreshOrgs();
  mockRecordings.mockResolvedValueOnce([
    {
      id: "r",
      status: "READY",
      storagePath: "old-key",
    },
  ]);
  const order: string[] = [];
  mockClaimRecording.mockImplementationOnce(async () => {
    order.push("claim");
    return [
      {
        id: "r",
        storagePath: "old-key",
        streamCallId: null,
        streamRecordingId: null,
      },
    ];
  });
  mockDeleteRecordingObject.mockImplementationOnce(async () => {
    order.push("delete");
    return { success: true };
  });
  expect((await windDownDeactivatedOrgs()).recordingsPurged).toBe(1);
  expect(order).toEqual(["claim", "delete"]);
  expect(mockClaimRecording.mock.calls[0][0]).toMatchObject({
    where: {
      id: "r",
      storagePath: "old-key",
      status: { in: ["READY", "AVAILABLE", "EXPIRED"] },
    },
    data: { status: "EXPIRED" },
  });
});

it("performs no vendor deletion after a lost expiry claim and withholds retention completion", async () => {
  selectFreshOrgs();
  mockRecordings.mockResolvedValueOnce([
    {
      id: "r",
      status: "READY",
      storagePath: "old-key",
    },
  ]);
  mockClaimRecording.mockResolvedValueOnce([]);
  expect((await windDownDeactivatedOrgs()).success).toBe(false);
  expect(mockDeleteRecordingObject).not.toHaveBeenCalled();
  expect(
    mockAudit.mock.calls.some(
      ([arg]) => arg.data.action === "STREAM_ORG_RETENTION_COMPLETE",
    ),
  ).toBe(false);
});

it("does not certify retention while a recording transfer remains active", async () => {
  selectFreshOrgs();
  mockActiveTransfer.mockResolvedValueOnce({ id: "copy-in-flight" });
  expect((await windDownDeactivatedOrgs()).success).toBe(false);
  expect(
    mockAudit.mock.calls.some(
      ([arg]) => arg.data.action === "STREAM_ORG_RETENTION_COMPLETE",
    ),
  ).toBe(false);
});

it("starts no further Stream end-call once the lease is lost while one call ends", async () => {
  selectFreshOrgs();
  const calls = [
    { id: "m-1", streamCallId: "call-1" },
    { id: "m-2", streamCallId: "call-2" },
  ];
  jest.mocked(prisma.meeting.findMany).mockResolvedValueOnce(calls as never);
  jest.mocked(endActiveStreamVideoCalls).mockImplementationOnce(async () => {
    mockLease.controller.abort();
    return { callsEnded: 1, errors: [] };
  });

  await windDownDeactivatedOrgs().catch(() => undefined);

  expect(endActiveStreamVideoCalls).toHaveBeenCalledTimes(1);
  expect(jest.mocked(endActiveStreamVideoCalls).mock.calls[0][0]).toEqual([
    calls[0],
  ]);
});

it("writes no completion marker after a lease loss between calls, so the next run ends the second call", async () => {
  const calls = [
    { id: "m-1", streamCallId: "call-1" },
    { id: "m-2", streamCallId: "call-2" },
  ];
  const ended = new Set<string>();
  const markers = new Set<string>();
  mockAudit.mockImplementation(async ({ data }) => markers.add(data.action));
  mockOrganizations.mockImplementation(async ({ where }) => {
    if (markers.has("STREAM_ORG_RETENTION_COMPLETE")) return [];
    const woundDown = markers.has("STREAM_ORG_WOUND_DOWN");
    if (woundDown !== Boolean(where.AND[1].auditLogs.some)) return [];
    return [
      {
        ...org,
        auditLogs: woundDown
          ? [{ action: "STREAM_ORG_WOUND_DOWN", createdAt: oldDate }]
          : [],
      },
    ];
  });
  jest
    .mocked(prisma.meeting.findMany)
    .mockImplementation((async () =>
      calls.filter((call) => !ended.has(call.id))) as never);
  jest.mocked(endActiveStreamVideoCalls).mockImplementation(async (batch) => {
    for (const call of batch) ended.add(call.id);
    if (ended.size === 1) mockLease.controller.abort();
    return { callsEnded: batch.length, errors: [] };
  });

  await windDownDeactivatedOrgs().catch(() => undefined);
  expect([...ended]).toEqual(["m-1"]);
  expect([...markers]).toEqual([]);
  expect(mockOpenChats).not.toHaveBeenCalled();

  mockLease.controller = new AbortController();
  await windDownDeactivatedOrgs();
  expect([...ended]).toEqual(["m-1", "m-2"]);
  expect(markers).toEqual(
    new Set(["STREAM_ORG_WOUND_DOWN", "STREAM_ORG_RETENTION_COMPLETE"]),
  );
});

it("the org channel pager starts no further page once its signal aborts", async () => {
  const { queryOrgTaggedChannels } = jest.requireActual<
    typeof import("../../lib/stream/channel-administration")
  >("../../lib/stream/channel-administration");
  const controller = new AbortController();
  const queryChannels = jest.fn(async () => {
    controller.abort();
    return Array.from({ length: 30 }, (_, i) => ({ id: `dm-${i}` }));
  });

  await expect(
    queryOrgTaggedChannels({ queryChannels } as never, org.id, undefined, {
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(queryChannels).toHaveBeenCalledTimes(1);
});

it("rotates removed-membership recovery past a persistent processed prefix", async () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({
    id: String(i).padStart(3, "0"),
    userId: `user-${i}`,
    organizationId: org.id,
    updatedAt: new Date(),
  }));
  mockMemberships.mockImplementation(async ({ where, take }) =>
    where.status === "REMOVED"
      ? rows.filter((row) => !where.id || row.id > where.id.gt).slice(0, take)
      : [],
  );
  const first = await windDownDeactivatedOrgs();
  jest.mocked(readJobCheckpoint).mockResolvedValue(first.checkpoint);
  const second = await windDownDeactivatedOrgs();
  expect(first.removedMembersDrained).toBe(10);
  expect(second.removedMembersDrained).toBe(1);
  expect(mockRevokeMember).toHaveBeenLastCalledWith(
    expect.objectContaining({
      userId: "user-10",
      revokeTokensIssuedBefore: rows[10].updatedAt,
      signal: mockLease.controller.signal,
    }),
  );
});
