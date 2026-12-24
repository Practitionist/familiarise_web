/**
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockDeleteMany = vi.hoisted(() => vi.fn());
const mockReport = vi.hoisted(() => vi.fn());
const mockRemoveSubscriber = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      deleteMany: (...args: unknown[]) => mockDeleteMany(...args),
    },
  },
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_name: string, _opts: unknown, fn: () => Promise<unknown>) =>
    fn(),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  removeSubscriber: (...args: unknown[]) => mockRemoveSubscriber(...args),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...args: unknown[]) => mockReport(...args),
}));

import {
  purgeUnverifiedUsers,
  unverifiedUserPurgeWhere,
} from "../../lib/auth/purge-unverified-users";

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
      erasureRequests: { none: {} },
      dpdpGrievances: { none: {} },
      supportCasesSubmitted: { none: {} },
      reportsSubmitted: { none: {} },
      reportsReceived: { none: {} },
    });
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
    });
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][1].extra).toMatchObject({
      failed: 0,
      subscriberDeleteFailed: 1,
      subscriberUserIds: ["u1"],
    });
  });
});
