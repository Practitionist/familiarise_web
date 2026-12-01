/**
 * GET  /api/admin/recordings/refused-orphan-pages — the refused recordings-bucket pages' unnamed old objects.
 * POST /api/admin/recordings/refused-orphan-pages — admin deletes the selected ones after a re-check; one OpsActionLog row, REQUESTED before the first delete and settled after.
 */
import { NextResponse, type NextRequest } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  deleteReviewedOrphans,
  listRefusedOrphanPages,
  ORPHAN_DELETE_SURFACE,
  reviewedOrphanDeleteShape,
  reviewListQuerySchema,
} from "@/lib/backoffice/refused-orphan-pages";
import { RECORDINGS_PREFIX } from "@/lib/stream/recording-retention";

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("recordings.read");
  if (auth.error) return auth.error;
  const query = reviewListQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams),
  );
  if (!query.success) {
    return NextResponse.json(
      { error: "Invalid offset", code: "INVALID_QUERY" },
      { status: 400 },
    );
  }
  return NextResponse.json(await listRefusedOrphanPages(query.data), {
    headers: { "Cache-Control": "no-store" },
  });
}

export const POST = withOpsAction(
  ORPHAN_DELETE_SURFACE,
  "recordingOrphans.delete",
  reviewedOrphanDeleteShape,
  {
    mode: "gateway",
    target: ({ body }) => ({
      kind: "RecordingsBucketPage",
      id: body.cursor || RECORDINGS_PREFIX,
    }),
    run: async ({ body }, recordIntent) => {
      const result = await deleteReviewedOrphans(body, recordIntent);
      // At most one page of keys, so the audit row names every one.
      const outcome = {
        deleted: result.deleted.length,
        skipped: result.skipped.length,
        failed: result.failed.length,
        deletedKeys: result.deleted,
        skippedKeys: result.skipped,
        failedKeys: result.failed,
      };
      return {
        target: {
          kind: "RecordingsBucketPage",
          id: body.cursor || RECORDINGS_PREFIX,
        },
        after: outcome,
        // Storage error text stays in the audit row and the one Sentry warning.
        response: { ...outcome, failedKeys: result.failed.map((f) => f.key) },
      };
    },
  },
);
