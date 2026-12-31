/**
 * @vitest-environment node
 */

// A ban is permanent and a revoked verification removes what a collaborator
// needs, so each ends the account's invitations and team places as REMOVED in
// the action's own transaction. A suspension has an end date and ends none.

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockStageNotices = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {};
  }),
);
const mockSendOwed = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
vi.mock("@/lib/collaborators/notifications", () => ({
  stageCollaboratorNotifications: (...args: unknown[]) =>
    mockStageNotices(...args),
  sendOwedCohostEmails: (...args: unknown[]) => mockSendOwed(...args),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    moderationAction: {
      update: vi.fn(async function () {
        return {};
      }),
    },
    $executeRaw: vi.fn(),
  },
}));
vi.mock("../../lib/stream-client", () => ({
  __esModule: true,
  getStreamChatClient: vi.fn(function () {
    return {
      revokeUserToken: vi.fn(async () => undefined),
      deactivateUser: vi.fn(async () => undefined),
    };
  }),
  withStreamCircuitBreaker: vi.fn(async (op: () => Promise<unknown>) => op()),
  isExpectedStreamError: vi.fn(() => false),
}));
vi.mock("../../lib/novu", () => ({
  notifyModerationWarning: vi.fn(async function () {
    return { success: true };
  }),
  notifyAccountSuspended: vi.fn(async function () {
    return { success: true };
  }),
  notifyAccountBanned: vi.fn(async function () {
    return { success: true };
  }),
  notifyVerificationStatusChanged: vi.fn(async function () {
    return { success: true };
  }),
}));
// The email twins beside the bells; the prisma mock has no `user`.
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { REQUEST: 5_000 },
  sendAccountSuspendedEmail: vi.fn(async function () {
    return {
      sent: 1,
      skipped: 0,
      failed: 0,
    };
  }),
  sendAccountBannedEmail: vi.fn(async function () {
    return {
      sent: 1,
      skipped: 0,
      failed: 0,
    };
  }),
}));
vi.mock("../../lib/moderation/cancel-user-engagements", () => ({
  __esModule: true,
  cancelFutureEngagementsForUser: vi.fn(async function () {
    return {
      engagementsCancelled: 0,
      attendeeRemovals: 0,
      refundsIssued: 0,
      refundedPaise: 0,
      failures: [],
      refundedInFullOnUnreadableLedger: [],
      remaining: [],
    };
  }),
}));
const mockPersist = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => new Date()),
);
const mockRevoke = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
vi.mock("../../lib/stream/access-revocation", () => ({
  persistCollaboratorRevocationInTx: (...args: unknown[]) =>
    mockPersist(...args),
  revokeCollaboratorAccess: (...args: unknown[]) => mockRevoke(...args),
}));

// The rejected expert's unpaid sales end after commit, through their own module.
vi.mock("../../lib/booking/unverified-expert-notices", () => ({
  endUnverifiedExpertSales: vi.fn(async function () {
    return {
      payLinksClosed: 0,
      requestsDeclined: 0,
      trialHoldsReleased: 0,
      seatsReleased: 0,
      salesKept: 0,
      skipped: false,
      ordersLive: 0,
      ordersUnchecked: 0,
      complete: true,
      bells: [],
      emails: [],
    };
  }),
}));

import prisma from "@/lib/prisma";
import { endUnverifiedExpertSales } from "@/lib/booking/unverified-expert-notices";
import {
  applyBestEffortEffects,
  applyTransactionalEffects,
} from "@/lib/moderation/side-effects";

type Row = {
  id: string;
  expertProfileId: string;
  webinarPlanId: string | null;
  classPlanId: string | null;
  status: string;
  acceptedAt: Date | null;
  endedByUserId: string | null;
};
type Where = { id?: string; status: { in: string[] } };

let rows: Row[] = [];
const live = (where: Where) =>
  rows.filter(
    (r) =>
      where.status.in.includes(r.status) &&
      (where.id === undefined || r.id === where.id),
  );

const tx = {
  user: {
    update: vi.fn(async function () {
      return {};
    }),
    findUnique: vi.fn(async function () {
      return { expertProfileId: "cp-1" };
    }),
    findMany: vi.fn(async () => []),
  },
  $queryRaw: vi.fn(async () => [
    { ready: false, email: "ravi@example.test" },
  ]),
  verification: { deleteMany: vi.fn() },
  session: {
    findMany: vi.fn(async () => []),
    deleteMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  expertEarnings: {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  expertProfile: {
    findUnique: vi.fn(async function () {
      return { userId: "u1" };
    }),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    updateManyAndReturn: vi.fn(async () => [{ id: "cp-1" }]),
  },
  // The expert has no unpaid sale open, so the reject ends none.
  consultation: { findMany: vi.fn(async () => []) },
  mentorship: { findMany: vi.fn(async () => []) },
  trial: { findMany: vi.fn(async () => []) },
  chatChannelDirtyMark: { createMany: vi.fn() },
  collaborator: {
    findMany: vi.fn(async ({ where }: { where: Where }) =>
      live(where).map(({ id }) => ({ id })),
    ),
    updateManyAndReturn: vi.fn(
      async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const hit = live(where);
        hit.forEach((r) => Object.assign(r, data));
        return hit;
      },
    ),
  },
};

const input = (
  actionType: "USER_BANNED" | "USER_SUSPENDED" | "PROFILE_UNVERIFIED",
) => ({
  actionType,
  report: {
    id: "r1",
    type: "PROFILE" as const,
    targetUserId: "u1",
    reviewId: null,
  },
  staffUserId: "admin-1",
});

beforeEach(() => {
  rows = [
    {
      id: "c-team",
      expertProfileId: "cp-1",
      webinarPlanId: "wp-1",
      classPlanId: null,
      status: "ACCEPTED",
      acceptedAt: new Date("2027-01-01T00:00:00Z"),
      endedByUserId: null,
    },
    {
      id: "c-invited",
      expertProfileId: "cp-1",
      webinarPlanId: null,
      classPlanId: "cp-9",
      status: "PENDING",
      acceptedAt: null,
      endedByUserId: null,
    },
  ];
});

describe("collaborations when an account loses its standing", () => {
  it.each(["USER_BANNED", "PROFILE_UNVERIFIED"] as const)(
    "%s ends the team place and the invitation as REMOVED by the staff member, then takes the team's access back",
    async (actionType) => {
      const transactional = await applyTransactionalEffects(
        tx as never,
        input(actionType),
      );

      expect(tx.collaborator.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            expertProfile: { userId: "u1" },
            status: { in: ["PENDING", "ACCEPTED"] },
          },
        }),
      );
      expect(rows.map((r) => [r.status, r.endedByUserId])).toEqual([
        ["REMOVED", "admin-1"],
        ["REMOVED", "admin-1"],
      ]);
      // Only the plan whose team they were on holds access to take back.
      expect(mockPersist).toHaveBeenCalledTimes(1);
      expect(mockPersist).toHaveBeenCalledWith(
        tx,
        { planType: "webinar", planId: "wp-1" },
        "u1",
      );
      expect(transactional.collaborationsRemoved).toEqual([
        { planType: "webinar", planId: "wp-1" },
      ]);

      const summary = await applyBestEffortEffects(
        input(actionType),
        transactional,
      );

      expect(mockRevoke.mock.calls).toEqual([
        [{ planType: "webinar", planId: "wp-1" }, "u1"],
      ]);
      expect(summary.collaboratorRevocation).toBe("ok");
      expect(summary.errors).toBeUndefined();
    },
  );

  it("phase 2 stages the seat holders' emails of a banned co-presenter and keeps them out of the summary", async () => {
    const owed = { collaboratorId: "c-1", userIds: ["u-l1"] };
    mockStageNotices.mockResolvedValueOnce({ learnerEmails: owed });
    const transactional = await applyTransactionalEffects(
      tx as never,
      input("USER_BANNED"),
    );
    expect(mockSendOwed).not.toHaveBeenCalled();

    const summary = await applyBestEffortEffects(
      input("USER_BANNED"),
      transactional,
    );
    expect(mockSendOwed.mock.calls).toEqual([
      [[owed], "moderation.collaborationsRemoved"],
    ]);
    expect(summary).not.toHaveProperty("owedCohostEmails");
  });

  it("a failed Stream revocation leaves it queued and still ends the rejected expert's sales", async () => {
    const transactional = await applyTransactionalEffects(
      tx as never,
      input("PROFILE_UNVERIFIED"),
    );
    mockRevoke.mockRejectedValueOnce(new Error("Stream down"));

    const summary = await applyBestEffortEffects(
      input("PROFILE_UNVERIFIED"),
      transactional,
    );

    expect(summary.collaboratorRevocation).toBe("failed");
    expect(endUnverifiedExpertSales).toHaveBeenCalledTimes(1);
    expect(summary.unpaidSales).toBe("ok");
  });

  it("an ending that runs out of time stays queued for the retry sweep", async () => {
    const transactional = await applyTransactionalEffects(
      tx as never,
      input("PROFILE_UNVERIFIED"),
    );
    (endUnverifiedExpertSales as Mock).mockResolvedValueOnce({
      payLinksClosed: 1,
      requestsDeclined: 0,
      trialHoldsReleased: 0,
      seatsReleased: 0,
      salesKept: 1,
      ordersLive: 0,
      ordersUnchecked: 0,
      complete: false,
      skipped: false,
      bells: [],
      emails: [],
    });

    const summary = await applyBestEffortEffects(
      input("PROFILE_UNVERIFIED"),
      transactional,
    );

    expect(summary).toMatchObject({ payLinksClosed: 1, unpaidSales: "failed" });
  });

  it("a time-limited suspension ends no collaboration", async () => {
    const transactional = await applyTransactionalEffects(
      tx as never,
      input("USER_SUSPENDED"),
    );

    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          banned: true,
          banExpires: expect.any(Date),
        }),
      }),
    );
    expect(tx.collaborator.findMany).not.toHaveBeenCalled();
    expect(tx.collaborator.updateManyAndReturn).not.toHaveBeenCalled();
    expect(rows.map((r) => r.status)).toEqual(["ACCEPTED", "PENDING"]);
    expect(transactional.collaborationsRemoved).toBeUndefined();

    await applyBestEffortEffects(input("USER_SUSPENDED"), transactional);
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("still bans and ends sessions while the access-log table is missing", async () => {
    const transactional = await applyTransactionalEffects(
      tx as never,
      input("USER_BANNED"),
    );

    expect(tx.user.update).toHaveBeenCalled();
    expect(tx.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
    });
    expect(transactional.sessionsRevoked).toBe(1);
    const summary = await applyBestEffortEffects(
      input("USER_BANNED"),
      transactional,
    );
    expect(summary).not.toHaveProperty("stagedSessionEnds");
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});
