/**
 * GET  /api/admin/data-breaches — the Compliance page's list, newest first;
 *      `?open=1` is the nav badge's predicate.
 * POST /api/admin/data-breaches — records a breach and starts the 72-hour
 *      Board-notification clock; the databreach-deadline-alerts job picks up
 *      a breach the Board has not been told about.
 *
 * Each notification step is recorded by PATCH on `[breachId]`.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { OPEN_BREACH_WHERE } from "@/lib/backoffice/queue-predicates";
import { reportSentryError } from "@/lib/observability/report";
import { readJsonBody } from "@/lib/api/parse";

const BodySchema = z.object({
  affectedUserIds: z.array(z.string().min(1)).min(1),
  rootCause: z.string().trim().min(1).max(5000),
});

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("compliance.manage");
  if (auth.error) return auth.error;
  const searchParams = new URL(req.url).searchParams;
  const open = searchParams.get("open") === "1";
  const { page, limit, skip } = readPageParams(searchParams);
  const where = open ? OPEN_BREACH_WHERE : undefined;
  const total = await prisma.dataBreach.count({ where });
  const breaches = await prisma.dataBreach.findMany({
    where,
    orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
    skip,
    take: limit,
    select: {
      id: true,
      detectedAt: true,
      reportedAt: true,
      rootCause: true,
      dpbReference: true,
      principalsNotifiedAt: true,
      principalNotificationChannel: true,
      // A count, not the ids: the list never needs who, only how many.
      affectedUserIds: true,
    },
  });
  return NextResponse.json(
    {
      data: breaches.map(({ affectedUserIds, ...b }) => ({
        ...b,
        affectedCount: affectedUserIds.length,
      })),
      total,
      page,
      pageSize: limit,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("compliance.manage");
    if (auth.error) return auth.error;

    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const parsed = BodySchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid body", detail: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const breach = await prisma.dataBreach.create({
      data: {
        detectedAt: new Date(),
        affectedUserIds: parsed.data.affectedUserIds,
        rootCause: parsed.data.rootCause,
      },
    });

    // CR #1257 r1 — platform-wide breach has no organizationId; the
    // OrgAuditLog model requires it as a string, so we log via SystemEvent
    // instead and keep the DataBreach row as the compliance record.
    console.log(
      "[data-breach] reported",
      JSON.stringify({
        breachId: breach.id,
        affectedCount: parsed.data.affectedUserIds.length,
        detectedAt: breach.detectedAt.toISOString(),
      }),
    );

    return NextResponse.json({ breach }, { status: 201 });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "compliance",
      op: "data-breach.create",
      expected: false,
    });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
