/**
 * @jest-environment node
 */

// The verification sweep's document arms: unlinked uploads after 7 days and a
// decided verification's documents after 180 days, each row first under the
// arm's own filter, then its object once no row names it; at most one Sentry
// event a run.
const events: string[] = [];
const deleteAsset = jest.fn(async (bucket: string, path: string) => {
  events.push(`storage:${bucket}:${path}`);
  return true;
});
jest.mock("@supabase/supabase-js", () => ({
  createClient: jest.fn(() => ({
    storage: {
      from: () => {
        throw new Error("Supabase reached in a test");
      },
    },
  })),
}));
jest.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  adminStorage: () => {
    throw new Error("Storage reached in a test");
  },
  deleteAsset: (bucket: string, path: string) => deleteAsset(bucket, path),
  removeObjects: jest.fn(async () => {
    throw new Error("removeObjects reached in a test");
  }),
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, run: () => unknown) => run(),
}));
jest.mock("../../lib/email", () => ({
  attemptOnboardingEmail: jest.fn(),
  stageVerificationDecidedEmail: jest.fn(),
}));
jest.mock("../../lib/novu", () => ({
  attemptTrigger: jest.fn(),
  notifyVerificationStatusChanged: jest.fn(),
}));
const reportSentryError = jest.fn();
jest.mock("../../lib/observability/report", () => ({
  ...jest.requireActual("../../lib/observability/report"),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));

type Where = Record<string, unknown>;
const pages: Record<
  "unlinked" | "decided",
  { id: string; storagePath: string }[]
> = { unlinked: [], decided: [] };
const findMany = jest.fn(async (args: { where: Where }) => {
  const isDecided = JSON.stringify(args.where).includes('"verification":');
  return isDecided ? pages.decided.splice(0) : pages.unlinked.splice(0);
});
// Rows a submit or carry-over linked after the arm read them: the guarded delete misses.
const moved = new Set<string>();
// Rows other than the deleted one that name each path.
const otherRefs = new Map<string, number>();
const deleteMany = jest.fn(async (args: { where: { AND: Where[] } }) => {
  const id = (args.where.AND[1] as { id: string }).id;
  if (moved.has(id)) return { count: 0 };
  events.push(`row:${id}`);
  return { count: 1 };
});
const count = jest.fn(
  async (args: { where: { storagePath: string } }) =>
    otherRefs.get(args.where.storagePath) ?? 0,
);
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    profileVerificationDocument: {
      findMany: (args: { where: Where }) => findMany(args),
      deleteMany: (args: { where: { AND: Where[] } }) => deleteMany(args),
      count: (args: { where: { storagePath: string } }) => count(args),
    },
    consultantProfileVerification: { findMany: jest.fn(async () => []) },
  },
}));

import {
  DECIDED_DOCUMENT_RETENTION_DAYS,
  decidedDocumentWhere,
  sweepVerification,
  unlinkedUploadWhere,
} from "@/scripts/cleanup/sweep-verification";

const NOW = new Date("2026-11-29T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  jest.clearAllMocks();
  events.length = 0;
  pages.unlinked = [];
  pages.decided = [];
  moved.clear();
  otherRefs.clear();
  deleteAsset.mockImplementation(async (bucket: string, path: string) => {
    events.push(`storage:${bucket}:${path}`);
    return true;
  });
});

describe("decidedDocumentWhere", () => {
  const cutoff = () => {
    const where = decidedDocumentWhere(NOW);
    const is = (where.verification as { is: Record<string, unknown> }).is;
    return is as {
      status: { in: string[] };
      reviewedAt: { lt: Date };
      updatedAt: { lt: Date };
    };
  };

  it("deletes 181 days after the decision and keeps at 179", () => {
    const { reviewedAt, updatedAt } = cutoff();
    expect(DECIDED_DOCUMENT_RETENTION_DAYS).toBe(180);
    const decidedAgo = (days: number) =>
      new Date(NOW.getTime() - days * DAY_MS);
    expect(decidedAgo(181) < reviewedAt.lt).toBe(true);
    expect(decidedAgo(179) < reviewedAt.lt).toBe(false);
    expect(updatedAt.lt).toEqual(reviewedAt.lt);
  });

  it("matches only APPROVED and REJECTED verifications, never PENDING or NEEDS_INFO", () => {
    expect(cutoff().status.in).toEqual(["APPROVED", "REJECTED"]);
  });

  it("keeps the unlinked arm at seven days", () => {
    expect(unlinkedUploadWhere(NOW)).toEqual({
      verificationId: null,
      uploadedAt: { lt: new Date(NOW.getTime() - 7 * DAY_MS) },
    });
  });
});

describe("sweepVerification's document arms", () => {
  it("deletes each row before its object, in both arms, guarding the row by the arm's own filter", async () => {
    pages.unlinked = [{ id: "u1", storagePath: "verification/a/u1.pdf" }];
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];

    const result = await sweepVerification(NOW);

    expect(result).toMatchObject({
      unlinkedDeleted: 1,
      decidedDeleted: 1,
      objectsNotDeleted: 0,
      success: true,
    });
    expect(events).toEqual([
      "row:u1",
      "storage:documents:verification/a/u1.pdf",
      "row:d1",
      "storage:documents:verification/b/d1.pdf",
    ]);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { AND: [unlinkedUploadWhere(NOW), { id: "u1" }] },
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { AND: [decidedDocumentWhere(NOW), { id: "d1" }] },
    });
  });

  it("keeps the row and the object of an upload a submit links between the read and the delete", async () => {
    pages.unlinked = [{ id: "u1", storagePath: "verification/a/u1.pdf" }];
    moved.add("u1");

    const result = await sweepVerification(NOW);

    expect(result).toMatchObject({ unlinkedDeleted: 0, success: true });
    expect(deleteAsset).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("keeps the row and the object of a decided document a carry-over moves to a new request", async () => {
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];
    moved.add("d1");

    const result = await sweepVerification(NOW);

    expect(result).toMatchObject({ decidedDeleted: 0, success: true });
    expect(deleteAsset).not.toHaveBeenCalled();
  });

  it("keeps an object another row still names after its own row is deleted", async () => {
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];
    otherRefs.set("verification/b/d1.pdf", 1);

    const result = await sweepVerification(NOW);

    expect(result.decidedDeleted).toBe(1);
    expect(events).toEqual(["row:d1"]);
    expect(deleteAsset).not.toHaveBeenCalled();
  });

  it("counts a storage delete that is not confirmed and carries on with the next document", async () => {
    pages.decided = [
      { id: "d1", storagePath: "verification/b/d1.pdf" },
      { id: "d2", storagePath: "verification/b/d2.pdf" },
    ];
    deleteAsset.mockResolvedValueOnce(false);

    const result = await sweepVerification(NOW);

    expect(result.decidedDeleted).toBe(2);
    expect(result.objectsNotDeleted).toBe(1);
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([
      "decided d1: Error: Storage did not confirm the object is gone",
    ]);
    expect(events).toEqual([
      "row:d1",
      "row:d2",
      "storage:documents:verification/b/d2.pdf",
    ]);
  });

  it("reports one Sentry event for a run with many failed deletes", async () => {
    pages.unlinked = [
      { id: "u1", storagePath: "verification/a/u1.pdf" },
      { id: "u2", storagePath: "verification/a/u2.pdf" },
    ];
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];
    deleteAsset.mockResolvedValue(false);

    const result = await sweepVerification(NOW);

    expect(result.errors).toHaveLength(3);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError.mock.calls[0][1]).toMatchObject({
      op: "sweepVerification.deleteDocuments",
      extra: { count: 3 },
    });
  });

  it("sends no Sentry event for a clean run", async () => {
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];

    await sweepVerification(NOW);

    expect(reportSentryError).not.toHaveBeenCalled();
  });
});
