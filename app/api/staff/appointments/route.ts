/**
 * Every appointment for the back office, filtered and paged. A thin shell over
 * `getStaffAppointments`, which the page's server prefetch shares.
 */

import { NextRequest, NextResponse } from "next/server";
import * as z from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { getStaffAppointments } from "@/lib/data/staff-appointments";
import type { Scope } from "@/lib/api/scope/parse";
import { reportSentryError } from "@/lib/observability/report";

/** A positive whole number, else `fallback`; never above `max`. */
const positiveInt = (fallback: number, max: number) =>
  z.coerce
    .number()
    .int()
    .positive()
    .catch(fallback)
    .transform((n) => Math.min(n, max));

/** Paging is clamped: a page holds at most 100 rows, as the decision queue does. */
const PagingSchema = z.object({
  page: positiveInt(1, 10_000),
  limit: positiveInt(20, 100),
});

/** A date bound must parse; an unparseable one is a 400, not a database error. */
const dateBound = z
  .string()
  .refine((s) => !Number.isNaN(new Date(s).getTime()))
  .optional();
const DateRangeSchema = z.object({ dateFrom: dateBound, dateTo: dateBound });

/**
 * `?orgId=` drills into one tenant; its absence is the platform-wide view.
 * The `appointments.manage` gate is what earns `all`.
 */
function staffScope(orgId: string | null): Scope {
  return orgId ? { kind: "org", orgId } : { kind: "all" };
}

export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("appointments.manage");
    if (auth.error) return auth.error;

    const { searchParams } = new URL(req.url);
    const dates = DateRangeSchema.safeParse({
      dateFrom: searchParams.get("dateFrom") || undefined,
      dateTo: searchParams.get("dateTo") || undefined,
    });
    if (!dates.success) {
      return NextResponse.json(
        { error: "Invalid query parameters", code: "INVALID_QUERY" },
        { status: 400 },
      );
    }
    const result = await getStaffAppointments({
      type: searchParams.get("type"),
      status: searchParams.get("status"),
      search: searchParams.get("search"),
      dateFrom: dates.data.dateFrom ?? null,
      dateTo: dates.data.dateTo ?? null,
      scope: staffScope(searchParams.get("orgId")),
      ...PagingSchema.parse({
        page: searchParams.get("page") ?? undefined,
        limit: searchParams.get("limit") ?? undefined,
      }),
    });

    return NextResponse.json(result);
  } catch (error) {
    reportSentryError(error, {
      subsystem: "staff",
      op: "staff.appointments.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to fetch appointments" },
      { status: 500 },
    );
  }
}
