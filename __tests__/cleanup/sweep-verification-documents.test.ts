/**
 * @vitest-environment node
 */

// The verification sweep's document arms: unlinked uploads after 7 days and a
// decided verification's documents after 180 days, each row first under the
// arm's own filter, then its object, which no other row names; at most one
// Sentry event a run.
import { beforeEach, describe, expect, it, vi } from "vitest";
const events: string[] = vi.hoisted(() => []);
const deleteAsset = vi.hoisted(() =>
  vi.fn(async (bucket: string, path: string) => {
    events.push(`storage:${bucket}:${path}`);
    return true;
  }),
);
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(function () {
    return {
      storage: {
        from: () => {
          throw new Error("Supabase reached in a test");
        },
      },
    };
  }),
}));
vi.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  adminStorage: () => {
    throw new Error("Storage reached in a test");
  },
  deleteAsset: (bucket: string, path: string) => deleteAsset(bucket, path),
  removeObjects: vi.fn(async () => {
    throw new Error("removeObjects reached in a test");
  }),
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, run: () => unknown) => run(),
}));
vi.mock("../../lib/email", () => ({
  attemptOnboardingEmail: vi.fn(),
  stageVerificationDecidedEmail: vi.fn(),
}));
vi.mock("../../lib/novu", () => ({
  attemptTrigger: vi.fn(),
  notifyVerificationStatusChanged: vi.fn(),
}));
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));

type Where = Record<string, unknown>;
const pages: Record<
  "unlinked" | "decided",
  { id: string; storagePath: string }[]
> = vi.hoisted(() => ({ unlinked: [], decided: [] }));
const findMany = vi.hoisted(() =>
  vi.fn(async (args: { where: Where }) => {
    const isDecided = JSON.stringify(args.where).includes('"verification":');
    return isDecided ? pages.decided.splice(0) : pages.unlinked.splice(0);
  }),
);
// Rows a submit or carry-over linked after the arm read them: the guarded delete misses.
const moved = vi.hoisted(() => new Set<string>());
const deleteMany = vi.hoisted(() =>
  vi.fn(async (args: { where: { AND: Where[] } }) => {
    const id = (args.where.AND[1] as { id: string }).id;
    if (moved.has(id)) return { count: 0 };
    events.push(`row:${id}`);
    return { count: 1 };
  }),
);
const count = vi.hoisted(() => vi.fn(async () => 0));
const blog: Record<"files" | "declined", object[]> = vi.hoisted(() => ({
  files: [],
  declined: [],
}));
const deleteBlogRow = vi.hoisted(() =>
  vi.fn(async (_table: string, args: { where: { AND: Where[] } }) => {
    events.push(`row:${(args.where.AND[1] as { id: string }).id}`);
    return { count: 1 };
  }),
);
const verificationFindMany = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    profileVerificationDocument: {
      findMany: (args: { where: Where }) => findMany(args),
      deleteMany: (args: { where: { AND: Where[] } }) => deleteMany(args),
      count: () => count(),
    },
    expertProfileVerification: {
      findMany: () => verificationFindMany(),
    },
    blogSubmissionFile: {
      findMany: async () => blog.files.splice(0),
      deleteMany: (args: { where: { AND: Where[] } }) =>
        deleteBlogRow("file", args),
    },
    blogSubmission: {
      findMany: async () => blog.declined.splice(0),
      deleteMany: (args: { where: { AND: Where[] } }) =>
        deleteBlogRow("submission", args),
    },
  },
}));

import {
  DECIDED_DOCUMENT_RETENTION_DAYS,
  decidedDocumentWhere,
  declinedBlogSubmissionWhere,
  sweepVerification,
  unlinkedBlogFileWhere,
  unlinkedUploadWhere,
} from "@/scripts/cleanup/sweep-verification";

const NOW = new Date("2026-11-29T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  pages.unlinked = [];
  pages.decided = [];
  moved.clear();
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

  it("deletes the object right after its row, with no lookup of other rows: each commit's key is its own", async () => {
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];

    const result = await sweepVerification(NOW);

    expect(result.decidedDeleted).toBe(1);
    expect(events).toEqual([
      "row:d1",
      "storage:documents:verification/b/d1.pdf",
    ]);
    expect(count).not.toHaveBeenCalled();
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

  it("still sends the collected failures when a later arm's read throws", async () => {
    pages.unlinked = [{ id: "u1", storagePath: "verification/a/u1.pdf" }];
    deleteAsset.mockResolvedValueOnce(false);
    findMany
      .mockImplementationOnce(async () => pages.unlinked.splice(0))
      .mockRejectedValueOnce(new Error("decided read failed"));

    await expect(sweepVerification(NOW)).rejects.toThrow("decided read failed");

    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError.mock.calls[0][1]).toMatchObject({
      op: "sweepVerification.deleteDocuments",
      extra: { count: 1 },
    });
  });

  it("stops starting documents at half the run's start budget and still runs the reminders and closures", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    // Each storage call takes nine seconds: the first row spends the documents' eight.
    deleteAsset.mockImplementation(async (bucket: string, path: string) => {
      events.push(`storage:${bucket}:${path}`);
      clock += 9_000;
      return true;
    });
    pages.unlinked = [
      { id: "u1", storagePath: "verification/a/u1.pdf" },
      { id: "u2", storagePath: "verification/a/u2.pdf" },
    ];
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];

    const result = await sweepVerification(NOW).finally(() =>
      now.mockRestore(),
    );

    expect(result).toMatchObject({ unlinkedDeleted: 1, decidedDeleted: 0 });
    expect(events).toEqual([
      "row:u1",
      "storage:documents:verification/a/u1.pdf",
    ]);
    // The reminder read and the closure read.
    expect(verificationFindMany).toHaveBeenCalledTimes(2);
  });

  it("deletes an unsubmitted blog file, and a declined submission with every file it had", async () => {
    blog.files = [{ id: "f1", storagePath: "articles/a/f1.md" }];
    blog.declined = [
      {
        id: "s1",
        files: [
          { storagePath: "articles/b/1.docx" },
          { storagePath: "articles/b/2.png" },
        ],
      },
    ];

    const result = await sweepVerification(NOW);

    expect(result).toMatchObject({ blogDeleted: 2, success: true });
    expect(events).toEqual([
      "row:f1",
      "storage:blog-submissions:articles/a/f1.md",
      "row:s1",
      "storage:blog-submissions:articles/b/1.docx",
      "storage:blog-submissions:articles/b/2.png",
    ]);
    expect(deleteBlogRow).toHaveBeenCalledWith("file", {
      where: { AND: [unlinkedBlogFileWhere(NOW), { id: "f1" }] },
    });
    expect(deleteBlogRow).toHaveBeenCalledWith("submission", {
      where: { AND: [declinedBlogSubmissionWhere(NOW), { id: "s1" }] },
    });
  });

  it("sends no Sentry event for a clean run", async () => {
    pages.decided = [{ id: "d1", storagePath: "verification/b/d1.pdf" }];

    await sweepVerification(NOW);

    expect(reportSentryError).not.toHaveBeenCalled();
  });
});
