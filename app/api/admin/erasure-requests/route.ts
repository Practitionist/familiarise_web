/**
 * GET /api/admin/erasure-requests
 *
 * Admin review queue. Surfaces PENDING + IN_PROGRESS requests first
 * (the ones that have an SLA clock), then COMPLETED / REJECTED for
 * historical context. `?open=1` narrows to the open ones — the Compliance
 * nav badge's predicate (#1527). Gated on `compliance.manage` (admin).
 */

import { NextResponse, type NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { openFilterSchema, readPageParams } from "@/lib/backoffice/list-paging";
import {
  describeOwedSteps,
  OWED_STEPS_INCLUDE,
} from "@/lib/compliance/erasure/request-completion";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("compliance.manage");
  if (auth.error) return auth.error;

  const searchParams = new URL(req.url).searchParams;
  // `open=1` is the nav badge's predicate; `open=0` is the decided requests.
  const open = openFilterSchema.safeParse(searchParams.get("open"));
  if (!open.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", code: "INVALID_QUERY" },
      { status: 400 },
    );
  }
  const { page, limit, skip } = readPageParams(searchParams);
  let where: Prisma.ErasureRequestWhereInput | undefined;
  if (open.data === "1") where = OPEN_ERASURE_WHERE;
  else if (open.data === "0") where = { NOT: OPEN_ERASURE_WHERE };
  const [requests, total] = await Promise.all([
    prisma.erasureRequest.findMany({
      relationLoadStrategy: "join",
      where,
      orderBy: [{ status: "asc" }, { requestedAt: "asc" }, { id: "asc" }],
      skip,
      take: limit,
      include: {
        user: { select: { id: true, name: true, email: true, erasedAt: true } },
        _count: {
          select: { vendorErasureRetries: { where: { vendor: "ACCOUNT" } } },
        },
        ...OWED_STEPS_INCLUDE,
      },
    }),
    prisma.erasureRequest.count({ where }),
  ]);
  const data = requests.map(
    ({
      vendorErasureRetries,
      streamRevocationRetries,
      _count,
      ...request
    }) => ({
      ...request,
      // Only a deletion the account holder made stages the removal of the account row.
      selfService: _count.vendorErasureRetries > 0,
      // Why an open request is still open.
      owedSteps: describeOwedSteps(
        vendorErasureRetries,
        streamRevocationRetries,
      ),
    }),
  );
  return NextResponse.json({ data, total, page, pageSize: limit });
}
