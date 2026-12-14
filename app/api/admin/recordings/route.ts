/**
 * GET /api/admin/recordings?tab=needs-attention|all&q=…&page=…
 *
 * The Recordings list: recordings and upload sessions as one table, metadata
 * only. Every tenant with a row on the page has the read written to its audit
 * log before the page is answered; a read that cannot be audited is not served.
 */
import { NextResponse, type NextRequest } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  readRecordingList,
  recordingListQuerySchema,
} from "@/lib/backoffice/recordings-read";
import { reportSentryError } from "@/lib/observability/report";
import { auditOperatorRecordingAccess } from "@/lib/stream/recording-operator-access";

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("recordings.read");
  if (auth.error) return auth.error;
  const query = recordingListQuerySchema.parse(
    Object.fromEntries(req.nextUrl.searchParams),
  );
  try {
    const { list, organizationIds } = await readRecordingList(query);
    await auditOperatorRecordingAccess({
      actorUserId: auth.session.user.id,
      actorRole: String(auth.session.user.role),
      surface: "backoffice.recordings",
      played: false,
      organizationIds,
    });
    return NextResponse.json(list, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "stream",
      op: "backoffice.recordings.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to load recordings", code: "FAILED" },
      { status: 500 },
    );
  }
}
