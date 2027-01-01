/**
 * GET /api/admin/erasure-requests[?open=1|0][&status=<status>]
 *
 * The admin list of erasure requests, open ones first and longest waiting
 * first. `open=1` is the set the Compliance badge counts and `open=0` the
 * decided requests; `status` narrows to one status and wins over `open`.
 * Gated on `compliance.manage` (admin).
 */

import { NextResponse, type NextRequest } from "next/server";
import { ErasureStatus, type Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { openFilterSchema, readPageParams } from "@/lib/backoffice/list-paging";
import {
  describeOwedSteps,
  OWED_STEPS_INCLUDE,
} from "@/lib/compliance/erasure/request-completion";
import { readOpeningWarnings } from "@/lib/compliance/erasure/opening-warning";
import { staffRequestsShown } from "@/lib/compliance/erasure/second-check";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";

const statusFilterSchema = z.nativeEnum(ErasureStatus).nullable();

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("compliance.manage");
  if (auth.error) return auth.error;

  const searchParams = new URL(req.url).searchParams;
  const open = openFilterSchema.safeParse(searchParams.get("open"));
  const status = statusFilterSchema.safeParse(searchParams.get("status"));
  if (!open.success || !status.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", code: "INVALID_QUERY" },
      { status: 400 },
    );
  }
  const { page, limit, skip } = readPageParams(searchParams);
  let where: Prisma.ErasureRequestWhereInput | undefined;
  if (status.data) where = { status: status.data };
  else if (open.data === "1") where = OPEN_ERASURE_WHERE;
  else if (open.data === "0") where = { NOT: OPEN_ERASURE_WHERE };
  const [requests, total] = await Promise.all([
    prisma.erasureRequest.findMany({
      relationLoadStrategy: "join",
      where,
      orderBy: [{ status: "asc" }, { requestedAt: "asc" }, { id: "asc" }],
      skip,
      take: limit,
      // The pre-scrub address waits for the completion notice; nobody reads it.
      omit: { noticeEmail: true },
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
  const warnings = await readOpeningWarnings(
    prisma,
    requests.flatMap(({ id, processAfter }) => (processAfter ? id : [])),
  );
  const staffOpened = await staffRequestsShown(
    prisma,
    requests.map(({ id }) => id),
    auth.session.user.id,
  );
  const data = requests.map(
    ({
      vendorErasureRetries,
      streamRevocationRetries,
      _count,
      openedByCleanUp,
      ...request
    }) => ({
      ...request,
      // Who opened a request that has to wait.
      openedFor: request.processAfter
        ? openedByCleanUp
          ? "unused"
          : "locked-out"
        : null,
      // Whether the mail that tells the account's owner arrived; null when nobody else opened it.
      warning: warnings.get(request.id) ?? null,
      // When it may start and who still has to agree; null unless staff opened it and it waits.
      staffOpened: staffOpened.get(request.id) ?? null,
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
