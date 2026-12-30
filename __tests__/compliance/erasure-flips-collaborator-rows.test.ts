/**
 * @vitest-environment node
 */

// An erased expert leaves every team: the scrub ends their invitations and
// team places as REMOVED inside its transaction and takes Stream access back
// per plan after it, through the erasure's own outbox.

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "../fixtures/erasure-side-legs-free";
import "../fixtures/erasure-outbound-free";

// Digital product erasure has its own suite; these scrubs own no products.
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
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
const mockLogDb = vi.hoisted(() => ({
  $queryRaw: vi.fn(async () => [{ ready: true }]),
  $executeRaw: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockLogDb;
  },
}));
const mockPersistRevocation = vi.hoisted(() => vi.fn());
vi.mock("../../lib/stream/access-revocation", () => ({
  persistCollaboratorRevocationInTx: (...args: unknown[]) =>
    mockPersistRevocation(...args),
  revokeCollaboratorAccess: vi.fn(),
  revokeAccountSeatRooms: vi.fn(async () => undefined),
}));
vi.mock("../../lib/stream/collaborator-access", () => ({
  driveCollaboratorRevocation: vi.fn(async () => null),
}));
vi.mock(
  "../../lib/stream-client",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/erasure-stream-client-stub")
    >("../fixtures/erasure-stream-client-stub"),
);

import { driveCollaboratorRevocation } from "@/lib/stream/collaborator-access";
import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../fixtures/support-erasure-models";
import {
  endedCollaboratorModel,
  erasureClient,
  lockReads,
  quietBookingModels,
} from "../fixtures/erasure-scrub-models";

const tx = {
  ...supportScrubModels(),
  ...quietBookingModels(),
  user: {
    update: vi.fn(async function () {
      return {};
    }),
    findUnique: vi.fn(async function () {
      return { expertProfileId: "cp-1" };
    }),
  },
  // The scrub re-reads the user's bookings on its own transaction: none hosted, none held.
  expertProfile: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    findUnique: vi.fn(async function () {
      return { userId: "u1" };
    }),
    findFirst: vi.fn(async () => null),
  },
  collaborator: endedCollaboratorModel(),
  session: {
    findMany: vi.fn(async () => []),
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  sessionAccessLog: {
    updateMany: vi.fn(async function () {
      return { count: 2 };
    }),
  },
  $queryRaw: lockReads(),
  account: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  verification: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  passkey: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  referral: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  // The outbox: the request being processed and the rows the scrub writes
  // for it inside the transaction.
  erasureRequest: {
    updateManyAndReturn: vi.fn(async () => [{ id: "er-1" }]),
  },
  streamRevocationOutbox: {
    createMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
};
const db = erasureClient(tx, {
  updateMany: vi.fn(async function () {
    return { count: 1 };
  }),
});

beforeEach(() => vi.clearAllMocks());

describe("DPDP erasure flips collaborator rows", () => {
  it("ends the user's PENDING and ACCEPTED rows as REMOVED in the transaction and revokes each plan after it", async () => {
    const result = await scrubUser(db as never, "u1");

    expect(result.scrubbed).toBe(true);
    expect(tx.collaborator.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          expertProfile: { userId: "u1" },
          status: { in: ["PENDING", "ACCEPTED"] },
        },
      }),
    );
    // The platform ended it, so no person is named.
    expect(tx.collaborator.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: "c-1", status: { in: ["PENDING", "ACCEPTED"] } },
      data: { status: "REMOVED", endedByUserId: null },
    });
    // The erasure's own outbox row records the access to take back.
    expect(mockPersistRevocation).not.toHaveBeenCalled();
    expect(driveCollaboratorRevocation).toHaveBeenCalledWith(
      { planType: "webinar", planId: "wp-1" },
      "u1",
      Number.POSITIVE_INFINITY,
    );
  });

  it("stages the seat holders' emails of an erased co-presenter once the scrub has committed", async () => {
    const owed = { collaboratorId: "c-1", userIds: ["u-l1"] };
    mockStageNotices.mockResolvedValueOnce({ learnerEmails: owed });
    const committed = vi.fn();
    db.$transaction.mockImplementationOnce(async (fn) => {
      const result = await fn(tx);
      committed();
      return result;
    });
    await scrubUser(db as never, "u1");
    expect(mockSendOwed.mock.calls).toEqual([[[owed], "scrubUser"]]);
    expect(mockSendOwed.mock.invocationCallOrder[0]).toBeGreaterThan(
      committed.mock.invocationCallOrder[0],
    );
  });

  it("unlinks the CERT-In access log in the transaction and keeps its rows for the prune", async () => {
    await scrubUser(db as never, "u1");

    expect(tx.sessionAccessLog.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: { userId: null },
    });
  });

  it("nulls the referred user's referral request signals and leaves the payer hashes", async () => {
    await scrubUser(db as never, "u1");

    expect(tx.referral.updateMany).toHaveBeenCalledWith({
      where: { referredUserId: "u1" },
      data: { ipHash: null, userAgent: null },
    });
  });

  it("stamps the access log after commit, and a throwing stamp leaves the erasure done", async () => {
    tx.session.findMany.mockResolvedValueOnce([
      {
        id: "s1",
        userId: "u1",
        ipAddress: "203.0.113.7",
        userAgent: "Firefox",
        createdAt: new Date("2026-11-01T00:00:00Z"),
        expiresAt: new Date("2099-01-01T00:00:00Z"),
      },
    ] as never);
    tx.session.deleteMany.mockResolvedValueOnce({ count: 1 });
    mockLogDb.$executeRaw.mockRejectedValueOnce(new Error("log table locked"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(scrubUser(db as never, "u1")).resolves.toMatchObject({
      scrubbed: true,
    });
    expect(tx.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
    });
    // Both notify-me tables: the account is scrubbed, so no cascade fires.
    for (const table of [tx.appointmentWaitlist, tx.windowBackupInterest]) {
      expect(table.deleteMany).toHaveBeenCalledWith({
        where: { userId: "u1" },
      });
    }
    expect(mockLogDb.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mockLogDb.$executeRaw.mock.invocationCallOrder[0]).toBeGreaterThan(
      db.$transaction.mock.invocationCallOrder[0],
    );
    // The stamp drops the user link, as the in-transaction detach did.
    const { values, sql } = (
      mockLogDb.$executeRaw.mock.calls[0] as unknown as [
        unknown,
        { values: unknown[]; sql: string },
      ]
    )[1];
    expect(values).toContain("s1");
    expect(values).not.toContain("u1");
    expect(sql).not.toContain("users");
  });

  it("writes the outbox row inside the transaction and settles it after the attempt", async () => {
    // The revocation fails this time: the row was already durable before the
    // attempt, and is left FAILED with its first retry slot for the sweep.
    (driveCollaboratorRevocation as Mock).mockResolvedValueOnce(
      "1 of 2 event channels not left",
    );

    await scrubUser(db as never, "u1");

    expect(tx.streamRevocationOutbox.createMany).toHaveBeenCalledWith({
      data: [{ erasureRequestId: "er-1", planType: "WEBINAR", planId: "wp-1" }],
      skipDuplicates: true,
    });
    expect(db.streamRevocationOutbox.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          erasureRequestId: "er-1",
          planType: "WEBINAR",
          planId: "wp-1",
          status: { not: "SENT" },
        },
        data: expect.objectContaining({
          status: "RETRY",
          attempts: 1,
          nextRetryAt: expect.any(Date),
        }),
      }),
    );
  });
});
