/**
 * @vitest-environment node
 */

/**
 * The broadcast audience: filters compose on the confirmed list, only a live
 * MARKETING_COMMS consent is mailable, a preview only counts, and a warm-up or
 * full send records one campaign with a row per recipient and mails no one in
 * the request; the email job sends it. A warm-up takes the most recently
 * confirmed N, and a later step of the same message adds only the rest.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockArtifacts = vi.hoisted(() => vi.fn());
const mockBatchSend = vi.hoisted(() => vi.fn());
const mockDeliver = vi.hoisted(() => vi.fn());
const mockFindSuppressed = vi.hoisted(() => vi.fn());
const mockHeld = vi.hoisted(() => vi.fn());
const mockCampaignUpsert = vi.hoisted(() => vi.fn());
const mockCampaignReopen = vi.hoisted(() => vi.fn());
const mockRecipients = vi.hoisted(() => vi.fn());
const mockAlreadyQueued = vi.hoisted(() => vi.fn());
const mockOpsLog = vi.hoisted(() =>
  vi.fn(async function (_args: { data: Record<string, unknown> }) {
    return { id: "ops_1" };
  }),
);

vi.mock("@/lib/prisma", () => {
  const db = {
    newsletterMailingListMember: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
    consentArtifact: {
      findMany: (...args: unknown[]) => mockArtifacts(...args),
    },
    campaign: {
      upsert: (...args: unknown[]) => mockCampaignUpsert(...args),
      updateMany: (...args: unknown[]) => mockCampaignReopen(...args),
    },
    campaignRecipient: {
      createMany: (...args: unknown[]) => mockRecipients(...args),
      count: (...args: unknown[]) => mockAlreadyQueued(...args),
    },
    user: {
      findUnique: async () => ({ email: "Admin@Familiarise.test" }),
    },
    opsActionLog: {
      create: (args: { data: Record<string, unknown> }) => mockOpsLog(args),
    },
  };
  return {
    __esModule: true,
    default: { ...db, $transaction: (fn: (tx: unknown) => unknown) => fn(db) },
  };
});
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin_1", role: "ADMIN", email: "Admin@Familiarise.test" },
    },
  }),
}));
vi.mock("@/lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("@/lib/email", () => ({
  SENDERS: { newsletter: "Familiarise <news@familiarise.test>" },
  getResendClient: () => ({
    batch: {
      send: async (emails: unknown[]) => {
        mockBatchSend(emails);
        return { data: { data: emails }, error: null };
      },
    },
  }),
}));
vi.mock("@/lib/email/deliver", () => ({
  deliver: (...args: unknown[]) => mockDeliver(...args),
}));
vi.mock("@/lib/email/suppression", async () => ({
  ...(await vi.importActual<typeof import("@/lib/email/suppression")>(
    "@/lib/email/suppression",
  )),
  findSuppressed: (...args: unknown[]) => mockFindSuppressed(...args),
}));
vi.mock("@/lib/email/delivery-guard", () => ({
  heldRecipientDomain: (...args: unknown[]) => mockHeld(...args),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/admin/newsletter/broadcast/route";
import { settledSendable } from "@/lib/newsletter/broadcast-audience";
import { audienceWhere } from "@/lib/newsletter/service";
import { broadcastSendBody } from "@/lib/backoffice/people-door-bodies";

const message = {
  subject: "Launch",
  htmlBody: "<p>Hello</p>",
  reason: "Launch announcement for the beta list",
};

function post(body: unknown) {
  return POST(
    new NextRequest("http://localhost/api/admin/newsletter/broadcast", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
}

/** Even rows are accounts, odd rows guests with a pseudonymous consent subject. */
function members(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    email: `s${i}@example.com`,
    userId: i % 2 === 0 ? `u${i}` : null,
    consentSubjectId: i % 2 === 0 ? null : `subj${i}`,
  }));
}

/** Every queried account and subject holds a live artifact, except those listed. */
function liveConsent(except: string[] = []) {
  mockArtifacts.mockImplementation(
    async (args: {
      where: {
        OR: [
          { userId: { in: string[] } },
          { subjectPseudonymousId: { in: string[] } },
        ];
      };
    }) =>
      [
        ...args.where.OR[0].userId.in.map((userId) => ({
          userId,
          subjectPseudonymousId: null,
        })),
        ...args.where.OR[1].subjectPseudonymousId.in.map((id) => ({
          userId: null,
          subjectPseudonymousId: id,
        })),
      ].filter(
        (a) => !except.includes(a.userId ?? a.subjectPseudonymousId ?? ""),
      ),
  );
}

/** Member ids each createMany call queued, in order. */
const queued = () =>
  mockRecipients.mock.calls.flatMap(
    ([args]: [{ data: Array<{ memberId: string }> }]) =>
      args.data.map((row) => row.memberId),
  );

const nothingMailed = () => {
  expect(mockBatchSend).not.toHaveBeenCalled();
  expect(mockDeliver).not.toHaveBeenCalled();
};

describe("newsletter broadcast audience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    liveConsent();
    mockFindSuppressed.mockResolvedValue(
      new Map([["s1@example.com", "COMPLAINT"]]),
    );
    mockHeld.mockImplementation((email: string) =>
      email === "s2@example.com" ? "example.com" : null,
    );
    mockCampaignUpsert.mockImplementation(async function (args: {
      create: { audience: unknown };
    }) {
      return {
        id: "camp_1",
        audience: args.create.audience,
      };
    });
    mockCampaignReopen.mockResolvedValue({ count: 0 });
    mockRecipients.mockImplementation(async function (args: {
      data: unknown[];
    }) {
      return {
        count: args.data.length,
      };
    });
    mockDeliver.mockResolvedValue({ success: true, staged: true });
    mockAlreadyQueued.mockResolvedValue(0);
  });

  it("composes sources, tags and role on the confirmed list", () => {
    expect(
      audienceWhere({
        sources: ["USE_CASE_PAGE"],
        tags: ["beta"],
        role: "EXPERT",
      }),
    ).toEqual({
      status: "SUBSCRIBED",
      source: { in: ["USE_CASE_PAGE"] },
      tags: { hasSome: ["beta"] },
      user: { is: { expertProfile: { isNot: null } } },
    });
    expect(audienceWhere({ role: "NO_ACCOUNT" })).toEqual({
      status: "SUBSCRIBED",
      userId: null,
    });
    expect(audienceWhere({ role: "LEARNER" })).toMatchObject({
      user: { is: { expertProfile: { is: null } } },
    });
  });

  it("previews the count after suppression and the pre-launch hold, recording nothing", async () => {
    mockFindMany.mockResolvedValue(members(5));

    const res = await post({ mode: "preview", audience: { tags: ["beta"] } });

    expect(await res.json()).toMatchObject({
      matching: 5,
      sendable: 3,
      skippedSuppressed: 1,
      skippedHeld: 1,
    });
    expect(mockCampaignUpsert).not.toHaveBeenCalled();
    nothingMailed();
  });

  it("excludes and counts members without a live MARKETING_COMMS artifact", async () => {
    mockFindMany.mockResolvedValue(members(6));
    liveConsent(["u4", "subj5"]);

    const res = await post({ mode: "preview" });

    expect(await res.json()).toMatchObject({
      matching: 6,
      skippedNoConsent: 2,
      sendable: 2,
    });
    expect(mockArtifacts.mock.calls[0][0].where).toMatchObject({
      purposeCodes: { hasSome: expect.arrayContaining(["MARKETING_COMMS"]) },
      withdrawnAt: null,
    });
  });

  it("sends a test only to the calling admin and records no campaign", async () => {
    mockFindMany.mockResolvedValue(members(5));

    const res = await post({ mode: "test", ...message });

    expect(res.status).toBe(200);
    expect(mockFindMany).not.toHaveBeenCalled();
    expect(mockCampaignUpsert).not.toHaveBeenCalled();
    expect(mockDeliver).toHaveBeenCalledTimes(1);
    expect(mockDeliver.mock.calls[0][0]).toMatchObject({
      to: "admin@familiarise.test",
    });
  });

  it("records a warm-up of the most recently confirmed sendable members and mails no one", async () => {
    mockFindMany.mockResolvedValue(members(6));

    const res = await post({ mode: "warmup", limit: 2, ...message });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      campaignId: "camp_1",
      queued: 2,
    });
    const read = mockFindMany.mock.calls[0][0];
    expect(read.orderBy[0]).toEqual({
      confirmedAt: { sort: "desc", nulls: "last" },
    });
    expect(read.where.campaignRecipients).toEqual({
      none: { campaignId: "camp_1" },
    });
    expect(queued()).toEqual(["m0", "m3"]);
    nothingMailed();
  });

  it("joins a full send to the warm-up's campaign and adds only who it has not queued", async () => {
    mockFindMany.mockResolvedValue(members(6));

    await post({ mode: "warmup", limit: 2, ...message });
    await post({ mode: "all", ...message });

    const [warmup, all] = mockCampaignUpsert.mock.calls.map(
      ([args]) => args.where.contentKey,
    );
    expect(all).toBe(warmup);
    for (const [args] of mockFindMany.mock.calls) {
      expect(args.where.campaignRecipients).toEqual({
        none: { campaignId: "camp_1" },
      });
    }
    for (const [args] of mockRecipients.mock.calls) {
      expect(args.skipDuplicates).toBe(true);
      expect(args.data[0]).toMatchObject({ campaignId: "camp_1" });
    }
    expect(mockCampaignReopen).toHaveBeenCalledWith({
      where: { id: "camp_1", status: "FINISHED" },
      data: { status: "SENDING", finishedAt: null },
    });
    nothingMailed();
  });

  it("answers a repeated warm-up with the campaign's count and records nobody more", async () => {
    mockAlreadyQueued.mockResolvedValue(2);
    mockFindMany.mockResolvedValue(members(6));

    const res = await post({ mode: "warmup", limit: 2, ...message });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      campaignId: "camp_1",
      queued: 0,
      alreadyQueued: 2,
    });
    expect(mockFindMany).not.toHaveBeenCalled();
    expect(mockRecipients).not.toHaveBeenCalled();
    nothingMailed();
  });

  it("reads a tag given twice as the same audience", async () => {
    mockCampaignUpsert.mockResolvedValue({
      id: "camp_1",
      audience: { tags: ["launch"] },
    });
    mockFindMany.mockResolvedValue(members(5));

    const res = await post({
      mode: "all",
      ...message,
      audience: { tags: ["launch", "launch"] },
    });

    expect(res.status).toBe(200);
  });

  it("queues an audience of any size in the request", async () => {
    mockFindSuppressed.mockResolvedValue(new Map());
    mockHeld.mockReturnValue(null);
    mockFindMany.mockResolvedValue(members(2_001));

    const res = await post({ mode: "all", ...message });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ queued: 2_001 });
    expect(queued()).toHaveLength(2_001);
    nothingMailed();
  });

  it("refuses the same message to a different audience", async () => {
    mockCampaignUpsert.mockResolvedValue({
      id: "camp_1",
      audience: { tags: ["beta"] },
    });
    mockFindMany.mockResolvedValue(members(5));

    const res = await post({
      mode: "all",
      ...message,
      audience: { tags: ["india"] },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "CAMPAIGN_AUDIENCE_CHANGED",
    });
    expect(mockRecipients).not.toHaveBeenCalled();
  });

  it("refuses a send without a reason before reading the audience", async () => {
    const { reason: _reason, ...noReason } = message;
    const res = await post({ mode: "all", ...noReason });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_BODY" });
    expect(mockFindMany).not.toHaveBeenCalled();
    expect(mockOpsLog).not.toHaveBeenCalled();
  });

  it("audits a send with the admin, the reason and what was queued; a preview writes no row", async () => {
    mockFindMany.mockResolvedValue(members(5));

    await post({ mode: "preview" });
    expect(mockOpsLog).not.toHaveBeenCalled();

    const res = await post({ mode: "all", ...message });
    expect(res.status).toBe(200);
    expect(mockOpsLog).toHaveBeenCalledTimes(1);
    expect(mockOpsLog.mock.calls[0]?.[0].data).toMatchObject({
      actorUserId: "admin_1",
      actorRole: "ADMIN",
      surface: "newsletter.send",
      action: "newsletter.broadcast",
      targetKind: "Campaign",
      targetId: "camp_1",
      reason: message.reason,
      before: { matching: 5, sendable: 3 },
      after: { mode: "all", queued: 3, subject: "Launch" },
    });
  });

  it.each(["test", "warmup", "all"] as const)(
    "accepts the %s body the newsletter screen builds",
    async (mode) => {
      mockFindMany.mockResolvedValue(members(5));
      const res = await post(
        broadcastSendBody({
          mode,
          subject: message.subject,
          htmlBody: message.htmlBody,
          reason: message.reason,
          audience: { tags: ["beta"] },
          warmupLimit: 2,
        }),
      );
      expect(res.status).toBe(200);
    },
  );

  it("refuses a send that would queue no one, writing no campaign", async () => {
    mockFindMany.mockResolvedValue([]);

    const res = await post({ mode: "all", ...message });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "NO_RECIPIENTS" });
    expect(mockRecipients).not.toHaveBeenCalled();
  });
});

describe("settledSendable", () => {
  const settled = {
    data: { sendable: 7 },
    isPlaceholderData: false,
    isFetching: false,
    isError: false,
  };

  it("quotes only a settled, successful preview of the current filters", () => {
    expect(settledSendable(settled)).toBe(7);
    expect(settledSendable({ ...settled, isPlaceholderData: true })).toBeNull();
    expect(settledSendable({ ...settled, isFetching: true })).toBeNull();
    expect(settledSendable({ ...settled, isError: true })).toBeNull();
    expect(settledSendable({ ...settled, data: undefined })).toBeNull();
  });
});
