/**
 * @vitest-environment node
 */

/**
 * A moderation reject purges the expert's public profile after the action
 * commits, so a cached page stops offering trials and requests at once.
 */

import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  isPrivileged: () => true,
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "ADMIN" } },
  }),
}));

const mockDb = vi.hoisted(() => ({
  opsActionLog: {
    create: vi.fn(async function () {
      return { id: "ops-row" };
    }),
  },
  moderationReport: {
    findUnique: vi.fn(async function () {
      return {
        id: "report-1",
        type: "PROFILE",
        reason: "OTHER",
        status: "PENDING",
        reportedById: "u-2",
        targetUserId: "u-expert",
        reviewId: null,
        streamMessageId: null,
        review: null,
      };
    }),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    findUniqueOrThrow: vi.fn(async function () {
      return {
        id: "report-1",
        status: "ACTION_TAKEN",
      };
    }),
  },
  moderationAction: {
    create: vi.fn(async function () {
      return { id: "act-1" };
    }),
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return {
      ...mockDb,
      $transaction: async (run: (tx: typeof mockDb) => Promise<unknown>) => {
        const out = await run(mockDb);
        mockCommitted.push("commit");
        return out;
      },
    };
  },
}));
const mockCommitted: string[] = vi.hoisted(() => []);
const mockPurgeExpert = vi.hoisted(() =>
  vi.fn((id: string) => {
    mockCommitted.push(`purge:${id}`);
  }),
);
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: (id: string) => mockPurgeExpert(id),
  purgeReviewSurfaces: vi.fn(),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(),
}));
vi.mock("../../lib/moderation/side-effects", () => ({
  prepareModerationNotices: async () => ({}),
  applyTransactionalEffects: async () => ({
    profilesUnverified: 1,
    unverifiedConsultantProfileId: "cp-9",
  }),
  applyBestEffortEffects: async (_input: unknown, t: unknown) => t,
  persistActionSideEffects: vi.fn(),
}));

import { POST as reportAction } from "../../app/api/staff/moderation/reports/[reportId]/action/route";

it("purges the rejected expert's public profile once the action has committed", async () => {
  const res = await reportAction(
    new NextRequest("http://test/door", {
      method: "POST",
      body: JSON.stringify({
        actionType: "PROFILE_UNVERIFIED",
        reason: "Credentials could not be confirmed",
        confirm: "CANCEL",
      }),
    }),
    { params: Promise.resolve({ reportId: "report-1" }) },
  );

  expect(res.status).toBe(200);
  expect(mockPurgeExpert).toHaveBeenCalledTimes(1);
  expect(mockCommitted).toEqual(["commit", "purge:cp-9"]);
});
