/**
 * GET  /api/admin/data-breaches — the Compliance page's list. `?open=1` is the
 *      nav badge's predicate, oldest first (nearest its deadline); `?open=0` is
 *      the closed breaches, newest first.
 * POST /api/admin/data-breaches — records a breach with the time the team
 *      became aware of it, and who reported it in the audit log. The 72-hour clock for the Board's detailed report
 *      runs from that time, and the databreach-deadline-alerts job picks up a
 *      breach whose report is not yet recorded.
 *
 * Each of a breach's three duties is recorded by PATCH on `[breachId]`.
 */

import { NextResponse, type NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { openFilterSchema, readPageParams } from "@/lib/backoffice/list-paging";
import { opsActorOf, recordOpsAction } from "@/lib/backoffice/ops-action-log";
import { OPEN_BREACH_WHERE } from "@/lib/backoffice/queue-predicates";
import { reportSentryError } from "@/lib/observability/report";
import { readJsonBody } from "@/lib/api/parse";
import {
  BREACH_CLOCK_SKEW_MS,
  breachIntakeSchema,
} from "@/schemas/backoffice/data-breach";

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("compliance.manage");
  if (auth.error) return auth.error;
  const searchParams = new URL(req.url).searchParams;
  const open = openFilterSchema.safeParse(searchParams.get("open"));
  if (!open.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", code: "INVALID_QUERY" },
      { status: 400 },
    );
  }
  const { page, limit, skip } = readPageParams(searchParams);
  let where: Prisma.DataBreachWhereInput | undefined;
  if (open.data === "1") where = OPEN_BREACH_WHERE;
  else if (open.data === "0") where = { NOT: OPEN_BREACH_WHERE };
  const total = await prisma.dataBreach.count({ where });
  const breaches = await prisma.dataBreach.findMany({
    where,
    orderBy: [
      { detectedAt: open.data === "1" ? "asc" : "desc" },
      { id: "asc" },
    ],
    skip,
    take: limit,
    select: {
      id: true,
      detectedAt: true,
      boardInitialNoticeAt: true,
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
    const parsed = breachIntakeSchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid body", detail: parsed.error.flatten() },
        { status: 400 },
      );
    }
    const detectedAt = new Date(parsed.data.detectedAt);
    if (detectedAt.getTime() > Date.now() + BREACH_CLOCK_SKEW_MS) {
      return NextResponse.json(
        {
          error: "The time the team became aware cannot be in the future.",
          code: "AWARENESS_IN_FUTURE",
        },
        { status: 400 },
      );
    }

    // The breach and who reported it commit together. The audit row counts the affected people and never names them.
    const actor = opsActorOf(auth.session);
    const breach = await prisma.$transaction(async (tx) => {
      const created = await tx.dataBreach.create({
        data: {
          detectedAt,
          affectedUserIds: parsed.data.affectedUserIds,
          rootCause: parsed.data.rootCause,
        },
      });
      await recordOpsAction(tx, {
        actorUserId: actor.userId,
        actorRole: actor.role,
        surface: "compliance.manage",
        action: "data-breach.report",
        targetKind: "DataBreach",
        targetId: created.id,
        reason: "Breach reported; the root cause is on its record",
        after: {
          detectedAt: created.detectedAt.toISOString(),
          affectedCount: parsed.data.affectedUserIds.length,
        },
      });
      return created;
    });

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
