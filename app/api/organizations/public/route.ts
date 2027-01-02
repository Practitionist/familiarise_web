/**
 * GET /api/organizations/public
 *
 * The public organisation directory, no sign-in: organisations that opted in with
 * `Organization.isPublic` and have something to book. Query: search, type
 * (repeatable), book, sort, page, limit (default 8, maximum 50).
 */

import { NextRequest, NextResponse } from "next/server";

import { z } from "zod";

import { apiError } from "@/lib/errors";
import { getOrganisationsPage } from "@/lib/data/explore-organisations";
import { ORGANISATIONS_PER_PAGE } from "@/lib/explore/organisation-types";
import { orgFiltersFromSearchParams } from "@/lib/explore/organisation-filters";
import { publicCacheHeaders } from "@/lib/api/cdn-cache";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const LIST_CACHE_HEADERS = publicCacheHeaders({
  sMaxAge: 60,
  staleWhileRevalidate: 300,
  varyQuery: ["search", "type", "book", "sort", "page", "limit"],
});

const pageSchema = z.coerce.number().int().min(1).max(1000).catch(1);
const limitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(50)
  .catch(ORGANISATIONS_PER_PAGE);

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const result = await getOrganisationsPage(
      orgFiltersFromSearchParams(searchParams),
      pageSchema.parse(searchParams.get("page") ?? 1),
      limitSchema.parse(searchParams.get("limit") ?? ORGANISATIONS_PER_PAGE),
    );

    return NextResponse.json(withAmountCurrency(result), {
      headers: LIST_CACHE_HEADERS,
    });
  } catch (error) {
    return apiError({
      tag: "[Organizations.Public.GET]",
      error,
      subsystem: "organizations",
    });
  }
}
