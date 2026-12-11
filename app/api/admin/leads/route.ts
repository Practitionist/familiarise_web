/**
 * GET /api/admin/leads
 *
 * One page of the enterprise sales pipeline, newest first, gated on
 * `leads.manage`: an optional status and a search over organisation, contact
 * name and email, with how many leads each status holds under that search.
 */

import { NextResponse, type NextRequest } from "next/server";
import { LeadStatus, type Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { reportSentryError } from "@/lib/observability/report";

const statusFilter = z.nativeEnum(LeadStatus).nullable();

const contains = (value: string) => ({
  contains: value,
  mode: "insensitive" as const,
});

const noLeads = (): Record<LeadStatus, number> => ({
  NEW: 0,
  CONTACTED: 0,
  QUALIFIED: 0,
  CLOSED_WON: 0,
  CLOSED_LOST: 0,
});

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const auth = await requireBackofficeSurface("leads.manage");
    if (auth.error) return auth.error;

    const { searchParams } = new URL(request.url);
    const rawStatus = searchParams.get("status");
    const parsedStatus = statusFilter.safeParse(rawStatus || null);
    if (!parsedStatus.success) {
      return NextResponse.json(
        { error: `Unknown lead status "${rawStatus}"` },
        { status: 400 },
      );
    }
    const status = parsedStatus.data;
    const search = searchParams.get("search")?.trim() ?? "";
    const { page, limit, skip } = readPageParams(searchParams, 25);

    // Everything but the status: the tab counts read this.
    const shared: Prisma.LeadWhereInput = search
      ? {
          OR: [
            { companyName: contains(search) },
            { contactName: contains(search) },
            { contactEmail: contains(search) },
          ],
        }
      : {};

    const [leads, groups] = await Promise.all([
      prisma.lead.findMany({
        where: status ? { ...shared, status } : shared,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: limit,
        select: {
          id: true,
          sourceCategory: true,
          companyName: true,
          contactName: true,
          contactEmail: true,
          phone: true,
          subject: true,
          message: true,
          status: true,
          createdAt: true,
        },
      }),
      prisma.lead.groupBy({
        by: ["status"],
        where: shared,
        _count: { _all: true },
      }),
    ]);

    const counts = noLeads();
    let all = 0;
    for (const group of groups) {
      counts[group.status] = group._count._all;
      all += group._count._all;
    }
    const total = status ? counts[status] : all;

    return NextResponse.json({
      leads,
      counts,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "admin",
      op: "admin.leads.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to load leads" },
      { status: 500 },
    );
  }
}
