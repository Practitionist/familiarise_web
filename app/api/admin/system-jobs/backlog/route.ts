/**
 * GET /api/admin/system-jobs/backlog[?queue=<key>&page=<n>]
 *
 * System health's Backlog tab: every watched queue's stuck items, oldest
 * first, one page each. `queue` and `page` name the one queue not on its first
 * page. Read-only.
 */

import { NextResponse, type NextRequest } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { pageNumberSchema } from "@/lib/backoffice/list-paging";
import {
  BACKLOG_PAGE_SIZE,
  isAttentionQueueKey,
  readNeedsAttention,
} from "@/lib/backoffice/needs-attention";
import type { SystemBacklogBody } from "@/schemas/backoffice/system-backlog";

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("systemJobs.manage");
  if (auth.error) return auth.error;

  const params = req.nextUrl.searchParams;
  const queue = params.get("queue") ?? "";
  // An unknown queue reads as no queue paged, like a bad page reads as page 1.
  const pages = isAttentionQueueKey(queue)
    ? { [queue]: pageNumberSchema.parse(params.get("page") ?? undefined) }
    : {};

  const body: SystemBacklogBody = {
    queues: await readNeedsAttention(new Date(), pages),
    pageSize: BACKLOG_PAGE_SIZE,
  };
  return NextResponse.json(body, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
