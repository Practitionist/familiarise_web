/**
 * @vitest-environment node
 */

/**
 * The `documents` and `support-attachments` arms of `reconcile-document-storage`:
 * a file its row records as deleted, or in an erased person's folder, goes after
 * 7 days; any other unnamed file is deleted only from a bucket the orphan rule
 * does not refuse.
 */

import { beforeEach, expect, it, vi } from "vitest";
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";

const OLD = "2020-01-01T00:00:00Z";
const YOUNG = new Date().toISOString();
const files: Record<string, Array<[string, string]>> = vi.hoisted(() => ({}));
const mockRemove = vi.hoisted(() =>
  vi.fn(async function (_bucket: string, paths: string[]) {
    return {
      data: paths.map((name) => ({ name })),
      error: null,
    };
  }),
);
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    storage: {
      from: (bucket: string) => ({
        list: async () => ({
          data: (files[bucket] ?? []).map(([name, created_at]) => ({
            name,
            metadata: {},
            created_at,
          })),
          error: null,
        }),
        remove: (paths: string[]) => mockRemove(bucket, paths),
      }),
    },
  }),
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
  LONG_JOB_TTL_MS: 1,
}));
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReport(...a),
}));
vi.mock("../../lib/supabase-storage-core", () => ({
  removeObjects: async () => true,
}));

/** Paths a row still wants, and paths whose only row records them as deleted. */
const mockLive = vi.hoisted(() => new Set<string>());
const mockDead = vi.hoisted(() => new Set<string>());
const mockErased = vi.hoisted(() => new Set<string>());
type Where = {
  storagePath?: { in: string[] };
  completedAt?: null;
  deletedAt?: unknown;
  OR?: unknown;
};
/** The rows of one table: the live set for the reference read, both for a lookup by path. */
const mockRows = vi.hoisted(() => async ({ where }: { where?: Where } = {}) => {
  const asked = where?.storagePath?.in;
  if (!asked) return [...mockLive].map((storagePath) => ({ storagePath }));
  // The pending-upload claim reads; no file here is a pending upload.
  if (where?.completedAt === null) return [];
  const rows =
    where?.deletedAt === null ? mockLive : [...mockLive, ...mockDead];
  return asked
    .filter((path) => new Set(rows).has(path))
    .map((storagePath) => ({ storagePath }));
});
vi.mock("../../lib/prisma", () => {
  const none = { findMany: async () => [] };
  return {
    __esModule: true,
    default: {
      appointmentDocument: {
        findMany: (a: { where?: Where }) =>
          a.where?.deletedAt === null ? Promise.resolve([]) : mockRows(a),
        updateMany: vi.fn(),
      },
      supportCaseAttachment: {
        findMany: (a: { where?: Where }) => mockRows(a),
        updateMany: vi.fn(),
      },
      user: {
        findMany: async (a: {
          where?: { id?: { in: string[] }; erasedAt?: unknown };
        }) =>
          a.where?.erasedAt
            ? (a.where.id?.in ?? [])
                .filter((id) => mockErased.has(id))
                .map((id) => ({ id }))
            : [],
      },
      planMaterial: none,
      profileVerificationDocument: none,
      blogSubmissionFile: none,
      certification: none,
      expertProfile: none,
      classPlan: none,
      webinarPlan: none,
      consultationPlan: none,
      mentorshipPlan: none,
      digitalProduct: none,
      orgBrandingProfile: none,
    },
  };
});

import { reconcileDocumentStorage } from "../../scripts/cleanup/reconcile-document-storage";

const seed = (bucket: string, paths: string[], createdAt = OLD) => {
  files[bucket] = [
    ...(files[bucket] ?? []),
    ...paths.map((path): [string, string] => [path, createdAt]),
  ];
};
const removed = (bucket: string) =>
  mockRemove.mock.calls.filter(([b]) => b === bucket).flatMap(([, p]) => p);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  for (const key of Object.keys(files)) delete files[key];
  mockLive.clear();
  mockDead.clear();
  mockErased.clear();
});

it("deletes nothing from a bucket where no row names any file, fails the run and reports once", async () => {
  seed("documents", ["plans/a.pdf", "plans/b.pdf"]);
  seed("support-attachments", ["support-cases/c/1", "support-cases/c/2"]);

  const result = await reconcileDocumentStorage();

  expect(mockRemove).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    success: false,
    orphanedFilesFound: 4,
    orphanedFilesDeleted: 0,
    privateBucketsRefused: [
      "documents: no row names any of the 2 old files",
      "support-attachments: no row names any of the 2 old files",
    ],
  });
  expect(mockReport).toHaveBeenCalledTimes(1);
});

it("deletes a minority of unnamed files", async () => {
  seed("documents", ["plans/a.pdf", "plans/b.pdf", "plans/x.pdf"]);
  mockLive.add("plans/a.pdf").add("plans/b.pdf");

  const result = await reconcileDocumentStorage();

  expect(removed("documents")).toEqual(["plans/x.pdf"]);
  expect(result).toMatchObject({
    success: true,
    orphanedFilesDeleted: 1,
    privateBucketsRefused: [],
  });
  expect(mockReport).not.toHaveBeenCalled();
});

it("judges the half over files old enough to be deleted", async () => {
  seed("documents", ["plans/a.pdf", "plans/x.pdf", "plans/y.pdf"]);
  seed("documents", ["plans/n1.pdf", "plans/n2.pdf", "plans/n3.pdf"], YOUNG);
  for (const name of ["a", "n1", "n2", "n3"]) mockLive.add(`plans/${name}.pdf`);

  const result = await reconcileDocumentStorage();

  expect(mockRemove).not.toHaveBeenCalled();
  expect(result.privateBucketsRefused).toEqual([
    "documents: 2 of the 3 old files would be deleted",
  ]);
});

it("deletes what a row records as deleted, and an erased person's files, from a refused bucket", async () => {
  const userId = "0190a000-0000-7000-8000-000000000005";
  seed("documents", [
    "appointments/a/dead.pdf",
    `certifications/${userId}/c.pdf`,
    `verification/${userId}/v.pdf`,
    "plans/x.pdf",
    "plans/y.pdf",
  ]);
  seed("support-attachments", ["support-cases/c/dead"]);
  seed("blog-submissions", [
    `articles/${userId}/a.md`,
    "articles/0190a000-0000-7000-8000-000000000006/b.md",
  ]);
  mockDead.add("appointments/a/dead.pdf").add("support-cases/c/dead");
  mockErased.add(userId);

  const result = await reconcileDocumentStorage();

  expect(removed("documents")).toEqual([
    "appointments/a/dead.pdf",
    `certifications/${userId}/c.pdf`,
    `verification/${userId}/v.pdf`,
  ]);
  expect(removed("support-attachments")).toEqual(["support-cases/c/dead"]);
  expect(removed("blog-submissions")).toEqual([`articles/${userId}/a.md`]);
  expect(result.privateBucketsRefused).toEqual([
    "documents: 2 of the 2 old files would be deleted",
    "blog-submissions: 1 of the 1 old files would be deleted",
  ]);
});
