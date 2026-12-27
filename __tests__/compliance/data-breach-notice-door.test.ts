/**
 * @vitest-environment node
 */

/**
 * A breach carries three duties: the Board's first notice, the Board's detailed
 * report and the notice to the affected people. Each is recorded once through
 * an audited PATCH, conditional on that step still being empty, and recording
 * the first notice never stands in for the detailed report.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));

const mockBreach = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn(),
}));
const mockOpsLog = vi.hoisted(() => ({
  create: vi.fn(async function () {
    return { id: "ops-row" };
  }),
}));
vi.mock("../../lib/prisma", () => {
  const tx = {
    get dataBreach() {
      return mockBreach;
    },
    get opsActionLog() {
      return mockOpsLog;
    },
  };
  return {
    __esModule: true,
    default: {
      $transaction: (run: (t: unknown) => Promise<unknown>) => run(tx),
    },
  };
});

import { PATCH } from "../../app/api/admin/data-breaches/[breachId]/route";

const patch = (body: Record<string, unknown>) =>
  PATCH(
    new NextRequest("http://test/api/admin/data-breaches/b-1", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ breachId: "b-1" }) },
  );

const DETECTED = new Date("2026-12-01T08:00:40.000Z");
const NOTIFIED = "2026-12-02T10:30:00.000Z";
const reason = "Filed on the Board's portal";

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: new Date("2026-12-03T00:00:00.000Z") });
  mockBreach.findUnique.mockResolvedValue({ detectedAt: DETECTED });
  mockBreach.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Exactly one audit row, under this action. */
const expectAudit = (action: string) => {
  expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
  expect(mockOpsLog.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ action }) }),
  );
};

it("records the Board's first notice on its own column and leaves the detailed report open", async () => {
  const res = await patch({
    step: "board-notice",
    notifiedAt: NOTIFIED,
    reason,
  });
  expect(res.status).toBe(200);
  expect(mockBreach.updateMany).toHaveBeenCalledWith({
    where: { id: "b-1", boardInitialNoticeAt: null },
    data: { boardInitialNoticeAt: new Date(NOTIFIED) },
  });
  // The 72-hour alert reads `reportedAt`: the first notice must not set it.
  const [{ data }] = mockBreach.updateMany.mock.calls[0];
  expect(data).not.toHaveProperty("reportedAt");
  expectAudit("data-breach.record-board-notice");
});

it("keeps the acknowledgement number the Board gave at first notice, only while the row has none and no report", async () => {
  await patch({
    step: "board-notice",
    notifiedAt: NOTIFIED,
    dpbReference: "DPB/2026/0042",
    reason,
  });
  expect(mockBreach.updateMany).toHaveBeenNthCalledWith(1, {
    where: { id: "b-1", boardInitialNoticeAt: null },
    data: { boardInitialNoticeAt: new Date(NOTIFIED) },
  });
  expect(mockBreach.updateMany).toHaveBeenNthCalledWith(2, {
    where: { id: "b-1", dpbReference: null, reportedAt: null },
    data: { dpbReference: "DPB/2026/0042" },
  });
});

it("never replaces the detailed report's reference when the first notice is recorded after it", async () => {
  // The first notice is still empty; the report and its reference are in.
  mockBreach.updateMany
    .mockResolvedValueOnce({ count: 1 })
    .mockResolvedValueOnce({ count: 0 });
  const res = await patch({
    step: "board-notice",
    notifiedAt: NOTIFIED,
    dpbReference: "DPB/OTHER",
    reason,
  });
  expect(res.status).toBe(200);
  expect(await res.json()).not.toHaveProperty("dpbReference");
  // The only write that names the reference is conditional on there being
  // none and no report, so the row's own reference stands.
  const referenceWrites = mockBreach.updateMany.mock.calls
    .map(([args]) => args)
    .filter((args) => "dpbReference" in args.data);
  expect(referenceWrites).toEqual([
    {
      where: { id: "b-1", dpbReference: null, reportedAt: null },
      data: { dpbReference: "DPB/OTHER" },
    },
  ]);
});

it("records the Board's detailed report only while that step is empty, with one audit row", async () => {
  const res = await patch({
    step: "board-report",
    notifiedAt: NOTIFIED,
    dpbReference: "DPB/2026/0042",
    reason,
  });
  expect(res.status).toBe(200);
  expect(mockBreach.updateMany).toHaveBeenCalledWith({
    where: { id: "b-1", reportedAt: null },
    data: { reportedAt: new Date(NOTIFIED), dpbReference: "DPB/2026/0042" },
  });
  expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
  expect(mockOpsLog.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        action: "data-breach.record-board-report",
        targetKind: "DataBreach",
        targetId: "b-1",
        reason,
      }),
    }),
  );
});

it("records the notice to affected people with its channel and note", async () => {
  const res = await patch({
    step: "people",
    notifiedAt: NOTIFIED,
    channel: "EMAIL",
    note: "Told to reset their password",
    reason,
  });
  expect(res.status).toBe(200);
  expect(mockBreach.updateMany).toHaveBeenCalledWith({
    where: { id: "b-1", principalsNotifiedAt: null },
    data: {
      principalsNotifiedAt: new Date(NOTIFIED),
      principalNotificationChannel: "EMAIL",
      principalNotificationNote: "Told to reset their password",
    },
  });
  expectAudit("data-breach.record-people-notice");
});

it.each(["board-notice", "board-report", "people"])(
  "refuses %s when it is already recorded and writes no audit row",
  async (step) => {
    mockBreach.updateMany.mockResolvedValue({ count: 0 });
    const res = await patch({
      step,
      notifiedAt: NOTIFIED,
      dpbReference: "DPB/2026/0042",
      channel: "EMAIL",
      reason,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "STEP_RECORDED" });
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "a detailed report without the Board's reference",
    { step: "board-report", notifiedAt: NOTIFIED },
    "REFERENCE_REQUIRED",
  ],
  [
    "a notice to people without a channel",
    { step: "people", notifiedAt: NOTIFIED },
    "CHANNEL_REQUIRED",
  ],
  [
    "a time before the team became aware",
    { step: "board-notice", notifiedAt: "2026-12-01T08:00:39.000Z" },
    "NOTICE_BEFORE_AWARENESS",
  ],
  [
    "a time in the future",
    { step: "board-notice", notifiedAt: "2026-12-04T00:00:00.000Z" },
    "NOTICE_IN_FUTURE",
  ],
])("refuses %s before any write", async (_name, body, code) => {
  const res = await patch({ ...body, reason });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code });
  expect(mockBreach.updateMany).not.toHaveBeenCalled();
  expect(mockOpsLog.create).not.toHaveBeenCalled();
});

it("compares to the second: a notice in the second the team became aware is not before it", async () => {
  mockBreach.findUnique.mockResolvedValue({
    detectedAt: new Date("2026-12-01T08:00:40.700Z"),
  });
  const res = await patch({
    step: "board-notice",
    notifiedAt: "2026-12-01T08:00:40.000Z",
    reason,
  });
  expect(res.status).toBe(200);
});

it("answers 404 for a breach that does not exist", async () => {
  mockBreach.findUnique.mockResolvedValue(null);
  const res = await patch({
    step: "board-notice",
    notifiedAt: NOTIFIED,
    reason,
  });
  expect(res.status).toBe(404);
  expect(mockBreach.updateMany).not.toHaveBeenCalled();
});

it("requires a reason", async () => {
  const res = await patch({ step: "board-notice", notifiedAt: NOTIFIED });
  expect(res.status).toBe(400);
  expect(mockBreach.findUnique).not.toHaveBeenCalled();
});
