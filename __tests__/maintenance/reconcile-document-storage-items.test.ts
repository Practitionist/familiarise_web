/**
 * @vitest-environment node
 */

/** The `reconcile-document-storage` run row counts every object the run handled, in every arm. */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockCleanupRoute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cron/cleanup-route", async () => ({
  ...(await vi.importActual<typeof import("@/lib/cron/cleanup-route")>(
    "@/lib/cron/cleanup-route",
  )),
  cleanupRoute: (opts: unknown) => mockCleanupRoute(opts),
}));

import { CLEANUP_JOB_BUILDERS } from "@/lib/cron/cleanup-registry";
import type { RunItemCounts } from "@/lib/cron/run-outcome";
import type {
  DocumentReconciliationResult,
  ImageBucketSweepResult,
} from "@/scripts/cleanup/reconcile-document-storage";

function itemsOf(result: DocumentReconciliationResult): RunItemCounts {
  CLEANUP_JOB_BUILDERS["reconcile-document-storage"].build();
  const opts: { items: (r: DocumentReconciliationResult) => RunItemCounts } =
    mockCleanupRoute.mock.calls[0][0];
  return opts.items(result);
}

const bucket = (
  over: Partial<ImageBucketSweepResult>,
): ImageBucketSweepResult => ({
  bucket: "profile-images",
  listed: 0,
  referenced: 0,
  unparseableReferences: 0,
  deleted: 0,
  erasedOwnerDeleted: 0,
  refused: null,
  ...over,
});

const run = (
  over: Partial<DocumentReconciliationResult>,
): DocumentReconciliationResult => ({
  success: true,
  orphanedFilesFound: 0,
  orphanedFilesDeleted: 0,
  missingFilesFound: 0,
  missingFilesMarked: 0,
  privateBucketsRefused: [],
  imageBuckets: [],
  uploadStaging: { listed: 0, deleted: 0, refused: null },
  errors: [],
  timestamp: "2026-11-30T00:00:00.000Z",
  ...over,
});

beforeEach(() => mockCleanupRoute.mockClear());

describe("reconcile-document-storage item counts", () => {
  it("counts the image and staging deletions of a run that found nothing in the private buckets", () => {
    expect(
      itemsOf(
        run({
          imageBuckets: [
            bucket({ deleted: 2, erasedOwnerDeleted: 1 }),
            bucket({ bucket: "profile-media", deleted: 1 }),
          ],
          uploadStaging: { listed: 9, deleted: 3, refused: null },
        }),
      ),
    ).toEqual({ processed: 6 });
  });

  it("still counts the private buckets' orphaned and missing files", () => {
    expect(
      itemsOf(
        run({
          orphanedFilesFound: 4,
          orphanedFilesDeleted: 2,
          missingFilesFound: 1,
        }),
      ),
    ).toEqual({ processed: 5 });
  });
});
