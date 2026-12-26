/**
 * GET /api/admin/newsletter — newsletter mailing-list member list for the backoffice.
 *
 * `?format=csv` returns the same filtered set as a download.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import {
  NewsletterMailingListMemberSource,
  NewsletterMailingListMemberStatus,
} from "@prisma/client";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { pageNumberSchema, pageSizeSchema } from "@/lib/backoffice/list-paging";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import { opsActorOf, recordOpsAction } from "@/lib/backoffice/ops-action-log";
import prisma from "@/lib/prisma";
import {
  exportMailingListMembersCsv,
  listMailingListMembers,
} from "@/lib/newsletter/service";

const querySchema = z.object({
  status: z.nativeEnum(NewsletterMailingListMemberStatus).optional(),
  source: z.nativeEnum(NewsletterMailingListMemberSource).optional(),
  search: z.string().trim().max(200).optional(),
  page: pageNumberSchema,
  perPage: pageSizeSchema(50),
  format: z.enum(["json", "csv"]).optional(),
});

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const auth = await requireBackofficeSurface("newsletter.manage");
    if (auth.error) return auth.error;

    const { searchParams } = new URL(request.url);
    const parsed = querySchema.safeParse(
      Object.fromEntries(searchParams.entries()),
    );
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid query", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { format, ...filters } = parsed.data;

    if (format === "csv") {
      const refused = refuseListExport(auth.session);
      if (refused) return refused;
      const csv = await exportMailingListMembersCsv(filters);
      // A bulk export of mailing-list addresses leaves one audit row, or no file.
      // The search text may be an email, so the row keeps only whether one was applied.
      const actor = opsActorOf(auth.session);
      await recordOpsAction(prisma, {
        actorUserId: actor.userId,
        actorRole: actor.role,
        surface: "newsletter.manage",
        action: "newsletter.export",
        targetKind: "NewsletterMailingListMemberList",
        targetId: "csv",
        reason: "Subscriber CSV export",
        after: {
          status: filters.status ?? null,
          source: filters.source ?? null,
          searchApplied: Boolean(filters.search),
        },
      });
      return new Response(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="newsletter.csv"',
        },
      });
    }

    return NextResponse.json(await listMailingListMembers(filters));
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "newsletter" } },
    );
    console.error("[admin/newsletter]", error);
    return NextResponse.json(
      { error: "Failed to load the mailing list" },
      { status: 500 },
    );
  }
}
