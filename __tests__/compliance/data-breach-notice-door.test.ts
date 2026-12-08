/**
 * @jest-environment node
 */

/**
 * A breach's two notification steps (the Board's and the affected people's)
 * are each recorded once through an audited PATCH: the write is conditional on
 * the step still being empty, and a second attempt is refused with no audit row.
 */

import { NextRequest } from "next/server";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/api/after-safe", () => ({ scheduleAfter: jest.fn() }));
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));

const mockBreach = {
  findUnique: jest.fn(),
  updateMany: jest.fn(),
};
const mockOpsLog = { create: jest.fn(async () => ({ id: "ops-row" })) };
jest.mock("../../lib/prisma", () => {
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

const DETECTED = new Date("2026-12-01T08:00:00.000Z");
const NOTIFIED = "2026-12-02T10:30:00.000Z";
const reason = "Filed on the Board's portal";

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: new Date("2026-12-03T00:00:00.000Z") });
  mockBreach.findUnique.mockResolvedValue({ detectedAt: DETECTED });
  mockBreach.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  jest.useRealTimers();
});

it("records the Board notice only while that step is empty, with one audit row", async () => {
  const res = await patch({
    step: "board",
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
        action: "data-breach.record-board-notice",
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
  expect(mockOpsLog.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        action: "data-breach.record-people-notice",
      }),
    }),
  );
});

it("refuses a step that is already recorded and writes no audit row", async () => {
  mockBreach.updateMany.mockResolvedValue({ count: 0 });
  const res = await patch({
    step: "board",
    notifiedAt: NOTIFIED,
    dpbReference: "DPB/2026/0042",
    reason,
  });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "STEP_RECORDED" });
  expect(mockOpsLog.create).not.toHaveBeenCalled();
});

it.each([
  [
    "a Board notice without a reference",
    { step: "board", notifiedAt: NOTIFIED },
    "REFERENCE_REQUIRED",
  ],
  [
    "a notice to people without a channel",
    { step: "people", notifiedAt: NOTIFIED },
    "CHANNEL_REQUIRED",
  ],
  [
    "a notice dated before the breach was detected",
    {
      step: "board",
      notifiedAt: "2026-11-30T00:00:00.000Z",
      dpbReference: "DPB/1",
    },
    "NOTICE_BEFORE_DETECTION",
  ],
  [
    "a notice dated in the future",
    {
      step: "board",
      notifiedAt: "2026-12-04T00:00:00.000Z",
      dpbReference: "DPB/1",
    },
    "NOTICE_IN_FUTURE",
  ],
])("refuses %s before any write", async (_name, body, code) => {
  const res = await patch({ ...body, reason });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code });
  expect(mockBreach.updateMany).not.toHaveBeenCalled();
  expect(mockOpsLog.create).not.toHaveBeenCalled();
});

it("answers 404 for a breach that does not exist", async () => {
  mockBreach.findUnique.mockResolvedValue(null);
  const res = await patch({
    step: "board",
    notifiedAt: NOTIFIED,
    dpbReference: "DPB/1",
    reason,
  });
  expect(res.status).toBe(404);
  expect(mockBreach.updateMany).not.toHaveBeenCalled();
});

it("requires a reason", async () => {
  const res = await patch({
    step: "board",
    notifiedAt: NOTIFIED,
    dpbReference: "DPB/1",
  });
  expect(res.status).toBe(400);
  expect(mockBreach.findUnique).not.toHaveBeenCalled();
});
