/** @vitest-environment node */

import { beforeEach, describe, expect, it, vi } from "vitest";
interface ReportRow {
  id: string;
  reportedById: string;
  targetUserId: string;
  type: string;
  reviewId: string | null;
  streamMessageId: string | null;
  contentText: string | null;
  status: string;
}
interface ReportWhere {
  reportedById: string;
  targetUserId: string;
  type: string;
  reviewId: string | null;
  streamMessageId: string | null;
  status: { in: string[] };
}
const rows: ReportRow[] = vi.hoisted(() => []);
const mockGetMessage = vi.hoisted(() => vi.fn());
const mockQueryChannels = vi.hoisted(() => vi.fn());
const mockCreate = vi.hoisted(() => vi.fn());
const mockReview = vi.hoisted(() => vi.fn());
const mockMembership = vi.hoisted(() => vi.fn());
const mockSession = vi.hoisted(() => vi.fn());
const mockFindFirst = vi.hoisted(() =>
  vi.fn(
    async ({ where }: { where: ReportWhere }) =>
      rows.find(
        (row) =>
          row.reportedById === where.reportedById &&
          row.targetUserId === where.targetUserId &&
          row.type === where.type &&
          row.reviewId === where.reviewId &&
          row.streamMessageId === where.streamMessageId &&
          where.status.in.includes(row.status),
      ) ?? null,
  ),
);

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/stream-client", () => ({
  getStreamChatClient: () => ({
    getMessage: mockGetMessage,
    queryChannels: mockQueryChannels,
  }),
  withStreamCircuitBreaker: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { warn: vi.fn() },
}));
vi.mock("../../lib/auth-server", () => ({ getSession: () => mockSession() }));
vi.mock("../../lib/rate-limit", () => ({
  spamLimiter: {},
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    moderationReport: {
      findFirst: (arg: Parameters<typeof mockFindFirst>[0]) =>
        mockFindFirst(arg),
      create: (...args: unknown[]) => mockCreate(...args),
    },
    user: {
      findUnique: vi.fn(async function () {
        return { id: "target" };
      }),
    },
    expertReview: {
      findFirst: (...args: unknown[]) => mockReview(...args),
    },
    orgMembership: {
      findFirst: (...args: unknown[]) => mockMembership(...args),
    },
  },
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/report/route";

const post = (overrides: Record<string, unknown> = {}) =>
  POST(
    new NextRequest("https://test/api/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "MESSAGE",
        reason: "Harassment",
        targetUserId: "target",
        streamMessageId: "message",
        ...overrides,
      }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
  mockSession.mockResolvedValue({ user: { id: "reporter" } });
  mockGetMessage.mockImplementation(async function (id: string) {
    return {
      message: {
        id,
        cid: "messaging:canonical",
        text: "canonical text",
        user: { id: "target" },
      },
    };
  });
  mockQueryChannels.mockResolvedValue([{ data: {} }]);
  mockReview.mockResolvedValue({
    reviewDescription: "Review snapshot",
    expertProfile: { userId: "reporter" },
    learnerProfile: { userId: "target" },
    appointment: { organizationId: null },
  });
  mockMembership.mockResolvedValue(null);
  mockCreate.mockImplementation(async ({ data }) => {
    const row = { ...data, id: `report-${rows.length + 1}`, status: "PENDING" };
    rows.push(row);
    return row;
  });
});

it("gives each reporter a distinct receipt without changing anyone else's evidence", async () => {
  const first = await (
    await post({ description: "first reporter's statement" })
  ).json();
  mockSession.mockResolvedValue({ user: { id: "second-reporter" } });
  const second = await (
    await post({ description: "second reporter's statement" })
  ).json();
  expect(first.reportId).not.toBe(second.reportId);
  expect(first.reportReference).not.toBe(second.reportReference);
  expect(rows).toHaveLength(2);
  expect(mockCreate.mock.calls.map(([args]) => args.data.description)).toEqual([
    "first reporter's statement",
    "second reporter's statement",
  ]);
});

it("keeps different messages by one author separate", async () => {
  await post();
  expect((await post({ streamMessageId: "other-message" })).status).toBe(201);
  expect(rows).toHaveLength(2);
});

it.each(["PENDING", "UNDER_REVIEW", "ESCALATED"])(
  "returns the reporter's existing reference for a duplicate %s report",
  async (status) => {
    const original = await (await post()).json();
    rows[0].status = status;
    const duplicate = await post();
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({
      reportId: original.reportId,
      reportReference: original.reportReference,
    });
    expect(rows).toHaveLength(1);
  },
);

it("allows a new report after the previous one is resolved", async () => {
  await post();
  rows[0].status = "DISMISSED";
  expect((await post()).status).toBe(201);
});

it("uses canonical message text and channel and proves reporter membership before storing them", async () => {
  expect(
    (
      await post({
        contentText: "forged text",
        streamChannelCid: "messaging:forged",
      })
    ).status,
  ).toBe(201);
  expect(mockQueryChannels).toHaveBeenCalledWith(
    { cid: { $eq: "messaging:canonical" }, members: { $in: ["reporter"] } },
    {},
    { limit: 1, state: false, watch: false },
  );
  expect(rows[0]).toMatchObject({
    streamMessageId: "message",
    streamChannelCid: "messaging:canonical",
    contentText: "canonical text",
  });
});

it("rejects a known message in a channel the reporter cannot access", async () => {
  mockQueryChannels.mockResolvedValue([]);
  expect((await post()).status).toBe(403);
  expect(mockCreate).not.toHaveBeenCalled();
});

it("rejects an author mismatch without persisting forged evidence", async () => {
  mockGetMessage.mockResolvedValue({
    message: {
      id: "message",
      cid: "messaging:canonical",
      user: { id: "other-person" },
    },
  });
  expect((await post()).status).toBe(403);
  expect(mockCreate).not.toHaveBeenCalled();
});

it("asks the reporter to retry when Stream verification fails", async () => {
  mockGetMessage.mockRejectedValue(new Error("unavailable"));
  expect((await post()).status).toBe(503);
  expect(mockCreate).not.toHaveBeenCalled();
});

it("requires a canonical message identity", async () => {
  expect((await post({ streamMessageId: undefined })).status).toBe(400);
  expect(mockCreate).not.toHaveBeenCalled();
});

const ORG_ID = "0192f3a0-7b1c-7d2e-8a4b-5c6d7e8f9a0b";

it("derives organization from the verified channel and refuses a forged organization", async () => {
  mockQueryChannels.mockResolvedValue([{ data: { organization_id: ORG_ID } }]);
  expect((await post({ organizationId: "forged-org" })).status).toBe(403);
  expect(mockCreate).not.toHaveBeenCalled();
  expect((await post()).status).toBe(201);
  expect(mockCreate.mock.calls[0][0].data.organizationId).toBe(ORG_ID);
});

it.each([
  [
    "an organisation member in an organisation channel",
    { organization_id: ORG_ID },
    ORG_ID,
  ],
  [
    "a co-host in an event channel on an organisation plan",
    { organization_id: ORG_ID, event: true },
    ORG_ID,
  ],
  ["a personal channel", {}, null],
  ["a malformed organisation value", { organization_id: "not-a-uuid" }, null],
  ["a non-string organisation value", { organization_id: 42 }, null],
  [
    "the retired nested custom field",
    { custom: { organization_id: ORG_ID } },
    null,
  ],
])(
  "stores the channel's organisation for %s",
  async (_name, data, expected) => {
    mockQueryChannels.mockResolvedValue([{ data }]);
    expect((await post()).status).toBe(201);
    expect(mockCreate.mock.calls[0][0].data.organizationId).toBe(expected);
  },
);

it("saves the report without an organisation the channel names but the database no longer has", async () => {
  mockQueryChannels.mockResolvedValue([{ data: { organization_id: ORG_ID } }]);
  mockCreate.mockRejectedValueOnce(
    Object.assign(new Error("Foreign key constraint violated"), {
      code: "P2003",
    }),
  );
  expect((await post({ organizationId: ORG_ID })).status).toBe(201);
  expect(mockCreate).toHaveBeenCalledTimes(2);
  expect(rows).toEqual([
    expect.objectContaining({
      organizationId: null,
      streamMessageId: "message",
    }),
  ]);
});

it("rejects caller-only organization attribution on profile reports", async () => {
  expect(
    (await post({ type: "PROFILE", organizationId: "forged-org" })).status,
  ).toBe(403);
  expect(mockMembership).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
});

it("uses a review's own author and organization without exposing an anonymous author's identity", async () => {
  const response = await post({
    type: "REVIEW",
    reason: "SPAM_OR_FAKE",
    reviewId: "review",
    targetUserId: "guessed-author",
  });
  expect(response.status).toBe(201);
  expect(rows[0]).toMatchObject({
    targetUserId: "target",
    reviewId: "review",
    streamMessageId: null,
    contentText: "Review snapshot",
  });
  expect(await response.json()).not.toHaveProperty("targetUserId");
});

it("refuses missing or removed reviews", async () => {
  mockReview.mockResolvedValue(null);
  expect(
    (
      await post({
        type: "REVIEW",
        reason: "SPAM_OR_FAKE",
        reviewId: "removed",
      })
    ).status,
  ).toBe(404);
  expect(mockReview.mock.calls[0][0].where).toEqual({
    id: "removed",
    deletedAt: null,
  });
});

it("does not bind unrelated review or message identities to profile reports", async () => {
  expect((await post({ type: "PROFILE", reviewId: "review" })).status).toBe(
    201,
  );
  expect(rows[0]).toMatchObject({ reviewId: null, streamMessageId: null });
  expect(mockGetMessage).not.toHaveBeenCalled();
});

it("handles a concurrent duplicate enforced by the database without a server error", async () => {
  mockCreate.mockRejectedValueOnce({ code: "P2002" });
  expect((await post()).status).toBe(409);
});

describe("any signed-in person may report a review they did not write", () => {
  const reportReview = () =>
    post({ type: "REVIEW", reason: "OFF_TOPIC", reviewId: "review" });

  beforeEach(() => {
    mockSession.mockResolvedValue({ user: { id: "stranger" } });
    mockReview.mockResolvedValue({
      reviewDescription: "Review snapshot",
      expertProfile: { userId: "expert" },
      learnerProfile: { userId: "target" },
      appointment: { organizationId: "org-1" },
    });
  });

  it("files a stranger's report once and refuses their second while it is open", async () => {
    expect((await reportReview()).status).toBe(201);
    expect(rows[0]).toMatchObject({
      reportedById: "stranger",
      targetUserId: "target",
      reviewId: "review",
      organizationId: "org-1",
    });
    expect((await reportReview()).status).toBe(409);
    expect(rows).toHaveLength(1);
  });

  it("answers an anonymous review's report the same whether its booking is funded or personal and whatever organisation the caller names, and stores the booking's own", async () => {
    const answers = [];
    for (const bookingOrg of ["org-1", null]) {
      // The route's own select; an anonymous review differs only in fields it never reads.
      mockReview.mockResolvedValue({
        reviewDescription: "Review snapshot",
        learnerProfile: { userId: "target" },
        appointment: { organizationId: bookingOrg },
      });
      for (const callerOrg of ["org-1", "another-org", undefined]) {
        mockSession.mockResolvedValue({
          user: { id: `stranger-${bookingOrg}-${callerOrg}` },
        });
        const res = await post({
          type: "REVIEW",
          reason: "OFF_TOPIC",
          reviewId: "review",
          organizationId: callerOrg,
        });
        const body = await res.json();
        answers.push({
          status: res.status,
          body: { ...body, reportId: 1, reportReference: 1 },
        });
      }
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0].status).toBe(201);
    expect(
      rows.map((r) => (r as { organizationId?: string }).organizationId),
    ).toEqual(["org-1", "org-1", "org-1", null, null, null]);
  });

  it("refuses the review's own author", async () => {
    mockSession.mockResolvedValue({ user: { id: "target" } });
    expect((await reportReview()).status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
