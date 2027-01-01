/**
 * @vitest-environment node
 */

/**
 * A breach is logged with the time the team became aware of it, which may be
 * well before it is logged: that time, not the logging time, starts the
 * 72-hour clock and bounds the notices. The breach and erasure lists answer
 * the nav badge's open work, or the decided history, on request.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  create: vi.fn(),
  count: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
}));
const mockErasure = vi.hoisted(() => ({ count: vi.fn(), findMany: vi.fn() }));
const mockOpsLog = vi.hoisted(() => ({
  create: vi.fn(async function () {
    return { id: "ops-row" };
  }),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    get dataBreach() {
      return mockBreach;
    },
    get erasureRequest() {
      return mockErasure;
    },
    get opsActionLog() {
      return mockOpsLog;
    },
    $transaction: (run: (t: unknown) => Promise<unknown>) => run(db),
  };
  return { __esModule: true, default: db };
});

import {
  GET as listBreaches,
  POST as reportBreach,
} from "../../app/api/admin/data-breaches/route";
import { PATCH as recordStep } from "../../app/api/admin/data-breaches/[breachId]/route";
import { GET as listErasures } from "../../app/api/admin/erasure-requests/route";
import {
  OPEN_BREACH_WHERE,
  OPEN_ERASURE_WHERE,
} from "../../lib/backoffice/queue-predicates";

const NOW = new Date("2026-12-03T06:00:00.000Z");
const AWARE = "2026-12-01T03:15:30.000Z";

const post = (body: Record<string, unknown>) =>
  reportBreach(
    new NextRequest("http://test/api/admin/data-breaches", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
const get = (path: string) => new NextRequest(`http://test${path}`);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW });
  mockBreach.create.mockImplementation(async function ({ data }) {
    return {
      id: "b-1",
      ...data,
    };
  });
  mockBreach.count.mockResolvedValue(0);
  mockBreach.findMany.mockResolvedValue([]);
  mockBreach.updateMany.mockResolvedValue({ count: 1 });
  mockErasure.count.mockResolvedValue(0);
  mockErasure.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("logging a breach", () => {
  it("starts the clock at the time the team became aware, not the time it is logged", async () => {
    const res = await post({
      affectedUserIds: ["0193b2c4-5d6e-7f80-9a1b-000000000001"],
      rootCause: "Misdirected export",
      detectedAt: AWARE,
    });
    expect(res.status).toBe(201);
    expect(mockBreach.create).toHaveBeenCalledWith({
      data: {
        detectedAt: new Date(AWARE),
        affectedUserIds: ["0193b2c4-5d6e-7f80-9a1b-000000000001"],
        rootCause: "Misdirected export",
      },
    });
  });

  it("then accepts a notice that was sent before the breach was logged", async () => {
    await post({
      affectedUserIds: ["0193b2c4-5d6e-7f80-9a1b-000000000001"],
      rootCause: "Misdirected export",
      detectedAt: AWARE,
    });
    const logged = mockBreach.create.mock.calls[0][0].data;
    mockBreach.findUnique.mockResolvedValue({ detectedAt: logged.detectedAt });
    // A day after awareness, a day before the breach was logged.
    const res = await recordStep(
      new NextRequest("http://test/api/admin/data-breaches/b-1", {
        method: "PATCH",
        body: JSON.stringify({
          step: "board-notice",
          notifiedAt: "2026-12-02T04:00:00.000Z",
          reason: "Phoned in before the record was opened",
        }),
      }),
      { params: Promise.resolve({ breachId: "b-1" }) },
    );
    expect(res.status).toBe(200);
  });

  it("refuses a breach with no awareness time, or one in the future", async () => {
    const missing = await post({
      affectedUserIds: ["0193b2c4-5d6e-7f80-9a1b-000000000001"],
      rootCause: "x",
    });
    expect(missing.status).toBe(400);
    const future = await post({
      affectedUserIds: ["0193b2c4-5d6e-7f80-9a1b-000000000001"],
      rootCause: "x",
      detectedAt: "2026-12-04T00:00:00.000Z",
    });
    expect(future.status).toBe(400);
    expect(await future.json()).toMatchObject({ code: "AWARENESS_IN_FUTURE" });
    expect(mockBreach.create).not.toHaveBeenCalled();
  });
});

describe("the breach list", () => {
  it("answers the badge's open breaches, the one nearest its deadline first", async () => {
    await listBreaches(get("/api/admin/data-breaches?open=1"));
    expect(mockBreach.count).toHaveBeenCalledWith({ where: OPEN_BREACH_WHERE });
    expect(mockBreach.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: OPEN_BREACH_WHERE,
        orderBy: [{ detectedAt: "asc" }, { id: "asc" }],
      }),
    );
  });

  it("answers the closed breaches as history, newest first", async () => {
    await listBreaches(get("/api/admin/data-breaches?open=0"));
    expect(mockBreach.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { NOT: OPEN_BREACH_WHERE },
        orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
      }),
    );
  });

  it("sends the Board's first notice beside the detailed report", async () => {
    mockBreach.findMany.mockResolvedValue([
      {
        id: "b-1",
        detectedAt: new Date(AWARE),
        boardInitialNoticeAt: new Date("2026-12-01T05:00:00.000Z"),
        reportedAt: null,
        rootCause: "Misdirected export",
        dpbReference: null,
        principalsNotifiedAt: null,
        principalNotificationChannel: null,
        affectedUserIds: [
          "0193b2c4-5d6e-7f80-9a1b-000000000001",
          "0193b2c4-5d6e-7f80-9a1b-000000000002",
        ],
      },
    ]);
    const body = await (
      await listBreaches(get("/api/admin/data-breaches?open=1"))
    ).json();
    expect(body.data[0]).toMatchObject({
      boardInitialNoticeAt: "2026-12-01T05:00:00.000Z",
      reportedAt: null,
      affectedCount: 2,
    });
    expect(body.data[0]).not.toHaveProperty("affectedUserIds");
    // Read from the row, not only passed through from it.
    expect(mockBreach.findMany.mock.calls[0][0].select).toMatchObject({
      boardInitialNoticeAt: true,
      reportedAt: true,
    });
  });
});

describe("an unknown open selector", () => {
  it.each([
    [
      "breaches",
      () => listBreaches(get("/api/admin/data-breaches?open=closed")),
    ],
    [
      "erasure requests",
      () => listErasures(get("/api/admin/erasure-requests?open=closed")),
    ],
  ])("is refused for %s, not read as every row", async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(400);
    expect(mockBreach.findMany).not.toHaveBeenCalled();
    expect(mockErasure.findMany).not.toHaveBeenCalled();
  });
});

describe("the erasure list", () => {
  it("answers the badge's open requests, or the decided ones as history", async () => {
    await listErasures(get("/api/admin/erasure-requests?open=1"));
    expect(mockErasure.count).toHaveBeenLastCalledWith({
      where: OPEN_ERASURE_WHERE,
    });
    await listErasures(get("/api/admin/erasure-requests?open=0"));
    expect(mockErasure.count).toHaveBeenLastCalledWith({
      where: { NOT: OPEN_ERASURE_WHERE },
    });
  });

  it("says why an open request is still open, and sends no raw outbox rows", async () => {
    mockErasure.findMany.mockResolvedValue([]);
    mockErasure.findMany.mockResolvedValueOnce([
      {
        id: "er-1",
        status: "IN_PROGRESS",
        vendorErasureRetries: [
          { vendor: "NOVU", status: "DEAD_LETTER", lastError: "novu down" },
          {
            vendor: "STORAGE",
            status: "PENDING",
            lastError: "Stored files deleted; checked again later",
          },
        ],
        streamRevocationRetries: [{ kind: "ERASURE_REVOKE", status: "RETRY" }],
        _count: { vendorErasureRetries: 0 },
      },
    ]);

    const res = await listErasures(get("/api/admin/erasure-requests?open=1"));

    expect((await res.json()).data).toEqual([
      {
        id: "er-1",
        status: "IN_PROGRESS",
        openedFor: null,
        warning: null,
        staffOpened: null,
        selfService: false,
        owedSteps: [
          "NOVU (DEAD_LETTER)",
          "STORAGE (PENDING): Stored files deleted; checked again later",
          "Stream revocation ERASURE_REVOKE (RETRY)",
        ],
      },
    ]);
  });
});
