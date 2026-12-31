/**
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockDeleteMany = vi.hoisted(() => vi.fn());
const mockReport = vi.hoisted(() => vi.fn());
const mockRemoveSubscriber = vi.hoisted(() => vi.fn());
const mockTx = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  user: { findFirst: vi.fn(), deleteMany: vi.fn() },
  invitation: { findFirst: vi.fn() },
  consentArtifact: { findFirst: vi.fn(), updateMany: vi.fn() },
  erasureRequest: { create: vi.fn() },
  verification: { deleteMany: vi.fn() },
}));
const mockStamp = vi.hoisted(() => vi.fn());
const mockScrubMail = vi.hoisted(() => vi.fn());
const mockMarketing = vi.hoisted(() => vi.fn(() => false));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      deleteMany: (...args: unknown[]) => mockDeleteMany(...args),
    },
    $queryRaw: async () => [],
    $transaction: (run: (tx: unknown) => unknown) => run(mockTx),
  },
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_name: string, _opts: unknown, fn: () => Promise<unknown>) =>
    fn(),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  removeSubscriber: (...args: unknown[]) => mockRemoveSubscriber(...args),
}));
vi.mock("../../lib/auth/session-access-log", () => ({
  detachSessionAccessLogs: vi.fn(),
  endSessions: async () => ({ count: 1, ended: { sessions: ["s1"] } }),
  stampSessionEnds: (...args: unknown[]) => mockStamp(...args),
}));
vi.mock("../../lib/compliance/dpdp", () => ({
  checkConsent: async () => mockMarketing(),
  withdrawConsent: async () => ({ withdrawnCount: 0 }),
}));
vi.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: (...args: unknown[]) => mockScrubMail(...args),
}));
vi.mock("../../lib/compliance/erasure/scrub-user", () => ({
  derivePseudonym: (id: string) => `pseudonym:${id}`,
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...args: unknown[]) => mockReport(...args),
}));

vi.mock("../../lib/auth/dormant-accounts", () => ({
  announceDormantAccounts: async () => ({ announced: 0, failures: [] }),
  eraseDueDormantAccount: async () => ({ erased: 0, failure: null }),
}));

import { purgeUnverifiedUsers } from "../../lib/auth/purge-unverified-users";
import {
  unfinishedUserPurgeWhere,
  unverifiedUserPurgeWhere,
} from "../../lib/auth/unfinished-account-rules";

const NOW = new Date("2026-10-09T03:00:00Z");

afterEach(() => vi.clearAllMocks());

describe("unverifiedUserPurgeWhere", () => {
  const where = unverifiedUserPurgeWhere(NOW);

  it("selects never-verified consumers older than 7 days", () => {
    expect(where).toMatchObject({
      emailVerified: false,
      role: "USER",
      erasedAt: null,
      createdAt: { lt: new Date("2026-10-02T03:00:00Z") },
    });
  });

  it("spares anyone with another sign-in method, a profile or any activity", () => {
    expect(where).toMatchObject({
      accounts: { every: { providerId: "credential" } },
      expertProfile: { is: null },
      learnerProfile: { is: null },
      staffProfile: { is: null },
      adminProfile: { is: null },
      orgWorkspaceProfile: { is: null },
      payments: { none: {} },
      consumerInvoices: { none: {} },
      appointmentParticipations: { none: {} },
      referralCredits: { none: {} },
      referral: { is: null },
      orgMemberships: { none: {} },
      eventWaitlists: { none: { status: { in: ["WAITING", "NOTIFIED"] } } },
      erasureRequests: { none: { status: { not: "WITHDRAWN" } } },
      NOT: { referralCode: { is: { referrals: { some: {} } } } },
      dpdpGrievances: { none: {} },
      supportCasesSubmitted: { none: {} },
      reportsSubmitted: { none: {} },
      reportsReceived: { none: {} },
    });
  });
});

describe("unfinishedUserPurgeWhere", () => {
  const { emailVerified, onboardingCompleted, createdAt, ...rest } =
    unfinishedUserPurgeWhere(NOW);

  it("selects verified accounts that did not finish onboarding in 30 days", () => {
    expect({ emailVerified, onboardingCompleted, createdAt }).toEqual({
      emailVerified: true,
      onboardingCompleted: false,
      createdAt: { lt: new Date("2026-09-09T03:00:00Z") },
    });
  });

  it("takes any sign-in method and spares the same activity as an unverified one", () => {
    const {
      accounts,
      emailVerified: _verified,
      createdAt: _created,
      ...sparedUnverified
    } = unverifiedUserPurgeWhere(NOW);
    expect(accounts).toBeDefined();
    expect(rest).toEqual({
      ...sparedUnverified,
      // One its owner chose to keep is left alone for 12 months more.
      erasureRequests: {
        none: {
          OR: [
            { status: { not: "WITHDRAWN" } },
            {
              retryAfter: null,
              status: { in: ["WITHDRAWN", "REJECTED"] },
              completedAt: { gte: new Date("2025-10-09T03:00:00Z") },
            },
          ],
        },
      },
    });
  });
});

describe("a verified account that never finished onboarding", () => {
  const run = () => purgeUnverifiedUsers({ now: NOW });

  beforeEach(() => {
    mockFindMany.mockResolvedValue([{ id: "u1", emailVerified: true }]);
    mockRemoveSubscriber.mockResolvedValue(undefined);
    mockTx.user.findFirst.mockResolvedValue({ email: "asha@example.com" });
    mockTx.invitation.findFirst.mockResolvedValue(null);
    mockTx.consentArtifact.findFirst.mockResolvedValue({ id: "c1" });
    mockTx.user.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("is deleted under the predicate, its files are staged with it, and its consent record outlives it", async () => {
    await expect(run()).resolves.toMatchObject({ success: true, purged: 1 });

    expect(mockTx.user.deleteMany.mock.calls[0][0].where).toEqual({
      ...unfinishedUserPurgeWhere(NOW),
      id: "u1",
    });
    expect(mockTx.consentArtifact.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", subjectPseudonymousId: null },
      data: { subjectPseudonymousId: "pseudonym:u1" },
    });
    expect(mockStamp).toHaveBeenCalledWith([{ sessions: ["s1"] }], {
      forgetUser: true,
    });
    expect(mockTx.erasureRequest.create.mock.calls[0][0].data).toMatchObject({
      status: "IN_PROGRESS",
      vendorErasureRetries: { create: { vendor: "STORAGE", vendorRef: "u1" } },
    });
  });

  it.each([
    [false, true],
    [true, false],
  ])(
    "with account marketing consent %s, keeps a newsletter of its own: %s",
    async (tookMarketing, keepNewsletter) => {
      mockMarketing.mockReturnValueOnce(tookMarketing);
      await run();
      expect(mockScrubMail).toHaveBeenCalledWith(mockTx, {
        userId: "u1",
        email: "asha@example.com",
        keepNewsletter,
      });
    },
  );

  it("is spared while an invitation waits for its address", async () => {
    mockTx.invitation.findFirst.mockResolvedValue({ id: "i1" });

    await expect(run()).resolves.toMatchObject({ success: true, purged: 0 });

    expect(mockTx.user.deleteMany).not.toHaveBeenCalled();
    expect(mockRemoveSubscriber).not.toHaveBeenCalled();
  });

  it("is spared when it finished onboarding or booked mid-run", async () => {
    mockTx.user.findFirst.mockResolvedValue(null);

    await expect(run()).resolves.toMatchObject({ success: true, purged: 0 });

    expect(mockTx.user.deleteMany).not.toHaveBeenCalled();
  });
});

describe("purgeUnverifiedUsers", () => {
  it("re-applies the predicate in each delete and reports failures once", async () => {
    mockFindMany.mockResolvedValue([{ id: "u1" }, { id: "u2" }, { id: "u3" }]);
    mockRemoveSubscriber.mockResolvedValue(undefined);
    mockDeleteMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 }) // verified mid-run
      .mockRejectedValueOnce(new Error("fk"));

    const result = await purgeUnverifiedUsers({ limit: 3, now: NOW });

    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 3 }),
    );
    for (const [i, id] of ["u1", "u2", "u3"].entries()) {
      expect(mockDeleteMany.mock.calls[i][0].where).toMatchObject({
        ...unverifiedUserPurgeWhere(NOW),
        id,
      });
    }
    expect(result).toEqual({
      success: false,
      scanned: 3,
      purged: 1,
      failed: 1,
      dormantAnnounced: 0,
      dormantErased: 0,
    });
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockRemoveSubscriber.mock.calls).toEqual([["u1"]]);
  });

  it("deletes the Novu subscriber of each purged user and reports its failures in the one run report", async () => {
    mockFindMany.mockResolvedValue([{ id: "u1" }, { id: "u2" }]);
    mockDeleteMany.mockResolvedValue({ count: 1 });
    mockRemoveSubscriber
      .mockRejectedValueOnce(new Error("novu down"))
      .mockResolvedValueOnce(undefined);

    const result = await purgeUnverifiedUsers({ now: NOW });

    expect(mockRemoveSubscriber.mock.calls).toEqual([["u1"], ["u2"]]);
    expect(result).toEqual({
      success: true,
      scanned: 2,
      purged: 2,
      failed: 0,
      dormantAnnounced: 0,
      dormantErased: 0,
    });
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][1].extra).toMatchObject({
      failed: 0,
      subscriberDeleteFailed: 1,
      subscriberUserIds: ["u1"],
    });
  });
});
