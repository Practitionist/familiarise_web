/**
 * @vitest-environment node
 */

/**
 * The staff feedback routes: the list shows three states over the five stored
 * statuses, and one batch route marks up to 25 feedback as seen, each through
 * the single-feedback write and each with its own outcome.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockFindMany = vi.hoisted(() => vi.fn());
const mockGroupBy = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockUpdateMany = vi.hoisted(() => vi.fn());
const mockFindUniqueOrThrow = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => {
  const platformFeedback = {
    findMany: (...a: unknown[]) => mockFindMany(...a),
    groupBy: (...a: unknown[]) => mockGroupBy(...a),
    findUnique: (...a: unknown[]) => mockFindUnique(...a),
    updateMany: (...a: unknown[]) => mockUpdateMany(...a),
    findUniqueOrThrow: (...a: unknown[]) => mockFindUniqueOrThrow(...a),
  };
  const opsActionLog = { create: async () => ({ id: "log-1" }) };
  return {
    __esModule: true,
    default: {
      platformFeedback,
      $transaction: (run: (tx: unknown) => unknown) =>
        run({ platformFeedback, opsActionLog }),
    },
  };
});
const mockRequireSurface = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: (...a: unknown[]) => mockRequireSurface(...a),
}));
const mockStageBell = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: (...a: unknown[]) => mockStageBell(...a),
}));
vi.mock("../../lib/email/senders/people", () => ({
  stageFeedbackUpdateEmail: vi.fn(async () => []),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => mockReport(...a),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { POST as batchPost } from "../../app/api/staff/feedbacks/batch/route";
import { GET as listGet } from "../../app/api/staff/feedbacks/route";
import {
  FEEDBACK_STATE_STATUSES,
  feedbackStateOf,
} from "../../lib/backoffice/feedback-states";
import { feedbackPageSchema } from "../../lib/backoffice/people-list-schemas";
import { FEEDBACK_BATCH_MAX } from "../../schemas/backoffice/feedback";

const uuid = (n: number) =>
  `0191a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;
const A = uuid(1);
const B = uuid(2);
const C = uuid(3);

const list = (query = "") =>
  listGet(new NextRequest(`http://test/api/staff/feedbacks${query}`));
const batch = (body: unknown) =>
  batchPost(
    new NextRequest("http://test/api/staff/feedbacks/batch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

const group = (status: string, category: string, count: number) => ({
  status,
  category,
  _count: { _all: count },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireSurface.mockResolvedValue({
    session: { user: { id: "staff-1", role: "STAFF" } },
  });
  mockFindMany.mockResolvedValue([]);
  mockGroupBy.mockResolvedValue([]);
  mockStageBell.mockResolvedValue({ id: "bell-1" });
});

describe("the three display states", () => {
  it("cover the five stored statuses exactly once", () => {
    expect(FEEDBACK_STATE_STATUSES).toEqual({
      new: ["PENDING"],
      seen: ["ACKNOWLEDGED", "IN_PROGRESS"],
      done: ["RESOLVED", "CLOSED"],
    });
    expect(
      ["PENDING", "ACKNOWLEDGED", "IN_PROGRESS", "RESOLVED", "CLOSED"].map(
        (status) => feedbackStateOf(status as never),
      ),
    ).toEqual(["new", "seen", "seen", "done", "done"]);
  });
});

describe("GET /api/staff/feedbacks", () => {
  it("lists one state's statuses and counts all three states in the same answer", async () => {
    mockGroupBy.mockResolvedValue([
      group("PENDING", "BUG_REPORT", 4),
      group("ACKNOWLEDGED", "BUG_REPORT", 2),
      group("IN_PROGRESS", "UI_UX", 3),
      group("RESOLVED", "GENERAL", 5),
      group("CLOSED", "BUG_REPORT", 1),
    ]);
    const res = await list("?state=seen");
    expect(res.status).toBe(200);
    expect(mockRequireSurface).toHaveBeenCalledWith("feedback.manage");
    const [args] = mockFindMany.mock.calls[0];
    expect(args.where).toEqual({
      status: { in: ["ACKNOWLEDGED", "IN_PROGRESS"] },
    });
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "asc" }]);
    const body = feedbackPageSchema.parse(await res.json());
    expect(body.counts).toEqual({ new: 4, seen: 5, done: 6 });
    expect(body.categories).toEqual(["BUG_REPORT", "GENERAL", "UI_UX"]);
    expect(body.pagination.total).toBe(5);
    // One read for the rows and one for every count: no statement per tab.
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    expect(mockGroupBy).toHaveBeenCalledTimes(1);
  });

  it("filters by category and rating, sorts by date, and counts the tabs under the same filters", async () => {
    mockGroupBy.mockResolvedValue([
      group("PENDING", "BUG_REPORT", 4),
      group("PENDING", "GENERAL", 7),
      group("RESOLVED", "GENERAL", 5),
    ]);
    const res = await list(
      "?state=new&category=GENERAL&rating=2&order=asc&search=sync",
    );
    const [args] = mockFindMany.mock.calls[0];
    expect(args.where).toMatchObject({
      status: { in: ["PENDING"] },
      category: "GENERAL",
      rating: 2,
    });
    expect(args.where.OR).toHaveLength(4);
    expect(args.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    // The counts read every category, so the filter can offer them all.
    const [counted] = mockGroupBy.mock.calls[0];
    expect(counted.by).toEqual(["status", "category"]);
    expect(counted.where).not.toHaveProperty("category");
    expect(counted.where).not.toHaveProperty("status");
    expect(counted.where).toMatchObject({ rating: 2 });
    const body = feedbackPageSchema.parse(await res.json());
    expect(body.counts).toEqual({ new: 7, seen: 0, done: 5 });
    expect(body.categories).toEqual(["BUG_REPORT", "GENERAL"]);
  });

  it.each(["?state=PENDING", "?rating=9", "?order=sideways"])(
    "refuses %s with 400",
    async (query) => {
      expect((await list(query)).status).toBe(400);
      expect(mockFindMany).not.toHaveBeenCalled();
    },
  );
});

describe("POST /api/staff/feedbacks/batch", () => {
  /** The rows the batch reads up front, then each single write's own read. */
  function rowsAre(rows: { id: string; title: string; status: string }[]) {
    mockFindMany.mockResolvedValue(rows);
    mockFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => {
        const row = rows.find((r) => r.id === where.id);
        return row ? { ...row, userId: `author-${row.id}` } : null;
      },
    );
    mockFindUniqueOrThrow.mockImplementation(async function ({
      where,
    }: {
      where: { id: string };
    }) {
      return { id: where.id };
    });
  }

  it("gates on feedback.manage", async () => {
    const denied = new Response(null, { status: 403 });
    mockRequireSurface.mockResolvedValue({ error: denied });
    expect(await batch({ ids: [A], status: "ACKNOWLEDGED" })).toBe(denied);
    expect(mockRequireSurface).toHaveBeenCalledWith("feedback.manage");
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it.each([
    ["no ids", { ids: [], status: "ACKNOWLEDGED" }],
    [
      "more than 25 ids",
      {
        ids: Array.from({ length: FEEDBACK_BATCH_MAX + 1 }, (_, i) => uuid(i)),
        status: "ACKNOWLEDGED",
      },
    ],
    ["free text for an id", { ids: ["not-an-id"], status: "ACKNOWLEDGED" }],
    ["another status", { ids: [A], status: "RESOLVED" }],
    ["no body", null],
  ])("refuses %s with 400 and writes nothing", async (_name, body) => {
    expect((await batch(body)).status).toBe(400);
    expect(mockFindMany).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("accepts a full page of 25", async () => {
    const ids = Array.from({ length: FEEDBACK_BATCH_MAX }, (_, i) => uuid(i));
    rowsAre(ids.map((id) => ({ id, title: "T", status: "PENDING" })));
    mockUpdateMany.mockResolvedValue({ count: 1 });
    const res = await batch({ ids, status: "ACKNOWLEDGED" });
    expect(res.status).toBe(200);
    expect(mockUpdateMany).toHaveBeenCalledTimes(FEEDBACK_BATCH_MAX);
  });

  it("writes each feedback on its own, and one that fails does not stop the ones after it", async () => {
    rowsAre([
      { id: A, title: "Calendar sync", status: "PENDING" },
      { id: B, title: "Dark mode", status: "PENDING" },
      { id: C, title: "Invoices", status: "PENDING" },
    ]);
    mockUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce({ count: 1 });
    const res = await batch({ ids: [A, B, C], status: "ACKNOWLEDGED" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await res.json()).results).toEqual([
      { id: A, title: "Calendar sync", ok: true },
      {
        id: B,
        title: "Dark mode",
        ok: false,
        error: "Something went wrong on this feedback. Try it on its own.",
      },
      { id: C, title: "Invoices", ok: true },
    ]);
    // Each write names its own row and the status it read; the author's bell is staged with it.
    expect(mockUpdateMany.mock.calls.map(([args]) => args)).toEqual(
      [A, B, C].map((id) => ({
        where: { id, status: "PENDING" },
        data: { status: "ACKNOWLEDGED" },
      })),
    );
    expect(mockStageBell).toHaveBeenCalledTimes(2);
    // One report for the run, however many rows failed.
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it("leaves alone feedback that is gone, already seen, or changed by someone else", async () => {
    rowsAre([
      { id: A, title: "Calendar sync", status: "RESOLVED" },
      { id: B, title: "Dark mode", status: "PENDING" },
    ]);
    // Another operator moved B between the read and the write.
    mockUpdateMany.mockResolvedValue({ count: 0 });
    const res = await batch({ ids: [A, B, C, A], status: "ACKNOWLEDGED" });
    expect((await res.json()).results).toEqual([
      {
        id: A,
        title: "Calendar sync",
        ok: false,
        error: "Already seen or done.",
      },
      {
        id: B,
        title: "Dark mode",
        ok: false,
        error: "Someone else changed this feedback. Reload and try again.",
      },
      {
        id: C,
        title: null,
        ok: false,
        error: "This feedback no longer exists.",
      },
    ]);
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockStageBell).not.toHaveBeenCalled();
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("does not move feedback back to seen when another operator finished it after the batch read it", async () => {
    mockFindMany.mockResolvedValue([
      { id: A, title: "Calendar sync", status: "PENDING" },
    ]);
    // The row's own write reads it again: by then it is done.
    mockFindUnique.mockResolvedValue({
      id: A,
      title: "Calendar sync",
      status: "RESOLVED",
      userId: "author-a",
    });
    mockFindUniqueOrThrow.mockResolvedValue({ id: A });
    mockUpdateMany.mockResolvedValue({ count: 1 });
    const res = await batch({ ids: [A], status: "ACKNOWLEDGED" });
    expect((await res.json()).results).toEqual([
      {
        id: A,
        title: "Calendar sync",
        ok: false,
        error: "Someone else changed this feedback. Reload and try again.",
      },
    ]);
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockStageBell).not.toHaveBeenCalled();
  });
});
