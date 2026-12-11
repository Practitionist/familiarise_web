/**
 * Staff review of the recordings-bucket pages the `expire-recordings` sweep
 * refused to clear: re-list each refused page, show its old unnamed objects,
 * and delete the ones staff select after re-checking each at delete time.
 */

import * as z from "zod";

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { readJobCheckpoint } from "@/lib/cron/with-cron-lock";
import { reportSentryMessage } from "@/lib/observability/report";
import {
  deleteR2Object,
  isR2Configured,
  listR2Keys,
} from "@/lib/storage/r2-client";
import { mapBounded } from "@/lib/stream/batch";
import {
  namedRecordingKeys,
  ORPHAN_MIN_AGE_MS,
  ORPHAN_PAGE_KEYS,
  RECORDINGS_PREFIX,
  retentionProgressSchema,
} from "@/lib/stream/recording-retention";

/** Listing is `recordings.read`; deleting is irreversible, so it is admin's, like the sweep that owns these files. */
export const ORPHAN_DELETE_SURFACE: BackofficeSurface = "systemJobs.manage";

/** Pages re-listed per request: one R2 list and three row reads each, run together. */
export const REVIEW_PAGES_PER_REQUEST = 3;
/** Each R2 call of a staff request; the host cuts the request off near 26 s. */
const R2_CALL_TIMEOUT_MS = 8_000;
/** No delete starts this long after the request began; the rest are skipped, not lost. */
const DELETE_BUDGET_MS = 18_000;
const DELETE_CONCURRENCY = 10;

export interface ReviewedOrphan {
  key: string;
  lastModified: string;
  ageMs: number;
}

export type RefusedPageReview =
  | { cursor: string; listed: number; named: number; orphans: ReviewedOrphan[] }
  | { cursor: string; error: string };

export type RefusedPagesReview =
  | { state: "unconfigured" }
  | {
      state: "ready";
      total: number;
      offset: number;
      /** Pages a request re-lists; the next request starts at `offset + limit`. */
      limit: number;
      pages: RefusedPageReview[];
    };

export const reviewListQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).default(0),
});

/** The delete body: one refused page's cursor and at most one page's worth of its keys. */
export const reviewedOrphanDeleteShape = {
  cursor: z.string().max(1024),
  keys: z.array(z.string().min(1).max(1024)).min(1).max(ORPHAN_PAGE_KEYS),
};

/** `ALREADY_GONE`: R2 answered the delete with not-found, so this request deleted nothing for that key. */
export type OrphanSkipReason =
  | "OUTSIDE_PREFIX"
  | "NOT_LISTED"
  | "TOO_YOUNG"
  | "NAMED"
  | "OUT_OF_TIME"
  | "ALREADY_GONE";

export interface ReviewedDeleteResult {
  deleted: string[];
  skipped: Array<{ key: string; reason: OrphanSkipReason }>;
  failed: Array<{ key: string; error: string }>;
}

/** The refused pages' start cursors in the sweep's checkpoint, oldest first ("" is the first page). */
export async function refusedOrphanCursors(): Promise<string[]> {
  const saved = await readJobCheckpoint("expire-recordings");
  if (!saved) return [];
  return retentionProgressSchema.parse(JSON.parse(saved)).refusedOrphanPages;
}

/** The page the sweep listed from `cursor`, with the same prefix and size. */
function listOrphanPage(cursor: string, timeoutMs: number) {
  return listR2Keys({
    prefix: RECORDINGS_PREFIX,
    maxKeys: ORPHAN_PAGE_KEYS,
    signal: AbortSignal.timeout(timeoutMs),
    ...(cursor ? { startAfter: cursor } : {}),
  });
}

/** The sweep's deletion test: listed more than the minimum age ago and named by no row. */
function isOldEnough(lastModified: Date | null, now: Date): boolean {
  return (
    lastModified !== null &&
    now.getTime() - lastModified.getTime() > ORPHAN_MIN_AGE_MS
  );
}

async function reviewPage(
  cursor: string,
  now: Date,
): Promise<RefusedPageReview> {
  let page: Awaited<ReturnType<typeof listR2Keys>>;
  try {
    page = await listOrphanPage(cursor, R2_CALL_TIMEOUT_MS);
  } catch {
    return { cursor, error: "The bucket listing did not answer." };
  }
  const named = await namedRecordingKeys(page.objects.map((o) => o.key));
  const orphans = page.objects.flatMap((o) =>
    o.lastModified && isOldEnough(o.lastModified, now) && !named.has(o.key)
      ? [
          {
            key: o.key,
            lastModified: o.lastModified.toISOString(),
            ageMs: now.getTime() - o.lastModified.getTime(),
          },
        ]
      : [],
  );
  return { cursor, listed: page.objects.length, named: named.size, orphans };
}

/**
 * Re-lists up to {@link REVIEW_PAGES_PER_REQUEST} refused pages, newest refusal
 * first from `offset`, and returns each page's objects the sweep would delete.
 */
export async function listRefusedOrphanPages(
  { offset }: { offset: number },
  now = new Date(),
): Promise<RefusedPagesReview> {
  if (!isR2Configured()) return { state: "unconfigured" };
  const cursors = [...(await refusedOrphanCursors())].reverse();
  const pages = await Promise.all(
    cursors
      .slice(offset, offset + REVIEW_PAGES_PER_REQUEST)
      .map((cursor) => reviewPage(cursor, now)),
  );
  return {
    state: "ready",
    total: cursors.length,
    offset,
    limit: REVIEW_PAGES_PER_REQUEST,
    pages,
  };
}

/**
 * Callers hold {@link ORPHAN_DELETE_SURFACE}. Deletes the selected keys of one refused page that still pass, at delete
 * time, every test the sweep applies: under `recordings/`, on the page's
 * listing now, older than the minimum age and named by no row. The passing keys
 * go to `recordIntent` before the first delete, and a failed record deletes nothing.
 */
export async function deleteReviewedOrphans(
  { cursor, keys }: { cursor: string; keys: string[] },
  recordIntent: (detail: { requestedKeys: string[] }) => Promise<void>,
  now = new Date(),
): Promise<ReviewedDeleteResult> {
  const deadline = Date.now() + DELETE_BUDGET_MS;
  if (!isR2Configured()) {
    throw new OpsRefusal(
      "STORAGE_NOT_CONFIGURED",
      "Recording storage is not configured here, so nothing can be deleted.",
      503,
    );
  }
  if (!(await refusedOrphanCursors()).includes(cursor)) {
    throw new OpsRefusal(
      "PAGE_NOT_REFUSED",
      "The sweep no longer refuses this page. Reload the list.",
    );
  }
  const result: ReviewedDeleteResult = { deleted: [], skipped: [], failed: [] };
  const skip = (key: string, reason: OrphanSkipReason) => {
    result.skipped.push({ key, reason });
  };

  const unique = [...new Set(keys)];
  const inPrefix = unique.filter((key) => {
    if (key.startsWith(RECORDINGS_PREFIX)) return true;
    skip(key, "OUTSIDE_PREFIX");
    return false;
  });
  let page: Awaited<ReturnType<typeof listR2Keys>>;
  try {
    page = await listOrphanPage(cursor, R2_CALL_TIMEOUT_MS);
  } catch {
    throw new OpsRefusal(
      "LISTING_FAILED",
      "The bucket listing did not answer, so nothing was deleted. Try again.",
      502,
    );
  }
  const listed = new Map(page.objects.map((o) => [o.key, o.lastModified]));
  const onPage = inPrefix.filter((key) => {
    if (listed.has(key)) return true;
    skip(key, "NOT_LISTED");
    return false;
  });
  const oldEnough = onPage.filter((key) => {
    if (isOldEnough(listed.get(key) ?? null, now)) return true;
    skip(key, "TOO_YOUNG");
    return false;
  });
  const named =
    oldEnough.length > 0
      ? await namedRecordingKeys(oldEnough)
      : new Set<string>();
  const unowned = oldEnough.filter((key) => {
    if (!named.has(key)) return true;
    skip(key, "NAMED");
    return false;
  });
  if (unowned.length > 0) await recordIntent({ requestedKeys: unowned });

  const outcomes = await mapBounded(
    unowned,
    async (
      key,
    ): Promise<{
      success: boolean;
      notFound?: boolean;
      error?: string;
    } | null> => {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      return deleteR2Object({
        key,
        signal: AbortSignal.timeout(Math.min(R2_CALL_TIMEOUT_MS, left)),
      }).catch((error: unknown) => ({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    },
    DELETE_CONCURRENCY,
  );
  unowned.forEach((key, i) => {
    const res = outcomes[i];
    if (!res) skip(key, "OUT_OF_TIME");
    else if (res.success && res.notFound) skip(key, "ALREADY_GONE");
    else if (res.success) result.deleted.push(key);
    else result.failed.push({ key, error: res.error ?? "delete failed" });
  });

  if (result.failed.length > 0) {
    // One event for the action, never one per key.
    reportSentryMessage(
      `staff orphan delete left ${result.failed.length} recordings-bucket object(s)`,
      {
        subsystem: "stream",
        op: "recording-orphans.delete",
        level: "warning",
        extra: { failed: result.failed.slice(0, 20) },
      },
    );
  }
  return result;
}
