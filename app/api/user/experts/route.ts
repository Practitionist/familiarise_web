import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { withServerTiming } from "@/lib/observability/server-timing";
import { Prisma } from "@prisma/client";
import {
  expertCardInclude,
  toExpertCard,
  orderByForSort,
  getDefaultExpertsPage,
} from "@/lib/data/explore-experts";
import { apiError } from "@/lib/errors";
import { isTransientDbError, reportTransient } from "@/lib/data/fail-open";
import { personScoreAtLeast } from "@/lib/reviews-display";
import { oneOnOnePlanDiscoverableWhere } from "@/lib/api/plans/visibility";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

// #1560 — Netlify's durable cache keys on the query string only for the
// parameters `Netlify-Vary` names; without it every filter served page 1.
const LIST_CACHE_HEADERS = {
  "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
  "Netlify-Vary":
    "query=page|limit|sort|domain|subdomain|tags|experience|minPrice|maxPrice|minRating|companies|language|affiliationType|orgSlug|search",
};

const VALID_AFFILIATIONS = new Set(["independent", "agency"]);

// orgSlug is the only new filter taking an arbitrary caller string straight
// into `slug:` and the Netlify-Vary cache key — unbounded values mean free
// cache pollution on a public endpoint. Constrain to the slug shape (invalid
// coerces to null, matching every other filter on this route, never a 400).
const ORG_SLUG = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/);

/** A price bound in paise: only a safe non-negative integer counts; anything else is no bound. */
const PRICE_PAISE_PARAM = z.coerce.number().int().nonnegative().safe();
function pricePaiseParam(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = PRICE_PAISE_PARAM.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export async function GET(request: NextRequest) {
  return withServerTiming(() => listExperts(request));
}

async function listExperts(request: NextRequest) {
  // Hoisted out of the try so the fail-open branch can echo them back in `meta`.
  const searchParams = request.nextUrl.searchParams;
  const page = Math.max(1, parseInt(searchParams.get("page") || "1") || 1);
  const limit = Math.min(
    Math.max(1, parseInt(searchParams.get("limit") || "10") || 10),
    100,
  );
  const sort = searchParams.get("sort") || "recommended";

  try {
    const domain = searchParams.get("domain");
    const subdomain = searchParams.get("subdomain");
    // Repeated params (?tags=a&tags=b), matching the client writers, so a literal
    // comma in a tag/company name can't split one value into two filter terms.
    // filter(Boolean) drops an empty ?tags= (mirrors companies) so it reads as
    // "no filter" rather than name IN [""] → zero results.
    const tags = searchParams.getAll("tags").filter(Boolean);
    const experience = parseInt(searchParams.get("experience") || "0");
    const search = searchParams.get("search");
    const language = searchParams.get("language");
    const companies = searchParams.getAll("companies").filter(Boolean);
    const rawAffiliation = searchParams.get("affiliationType");
    const affiliationType = VALID_AFFILIATIONS.has(rawAffiliation ?? "")
      ? rawAffiliation
      : null;
    const orgSlug =
      ORG_SLUG.safeParse(searchParams.get("orgSlug") ?? "").data ?? null;

    const rawMinPrice = searchParams.get("minPrice");
    const rawMaxPrice = searchParams.get("maxPrice");
    const rawMinRating = searchParams.get("minRating");
    const minPrice = pricePaiseParam(rawMinPrice);
    const maxPrice = pricePaiseParam(rawMaxPrice);
    const minRating = rawMinRating ? parseFloat(rawMinRating) : undefined;

    // The unfiltered first page is the explore landing's default view — serve it
    // from the Next data cache (getDefaultExpertsPage) so it doesn't open a
    // cross-region pooled connection on every load. Anything filtered/searched or
    // beyond page 1 falls through to a live query. (#945, #932)
    const isDefaultView =
      page === 1 &&
      !domain &&
      !subdomain &&
      tags.length === 0 &&
      experience <= 0 &&
      minPrice === undefined &&
      maxPrice === undefined &&
      minRating === undefined &&
      companies.length === 0 &&
      !language &&
      !affiliationType &&
      !orgSlug &&
      !search;

    if (isDefaultView) {
      const result = await getDefaultExpertsPage(sort, limit);
      return NextResponse.json(withAmountCurrency(result), {
        headers: LIST_CACHE_HEADERS,
      });
    }

    // Build where clause using an explicit conditions array
    const conditions: Prisma.ExpertProfileWhereInput[] = [];

    // Public listing: verified only, unconditionally. An `includeUnverified`
    // switch used to skip this with no auth and no caller; staff have their own routes.
    conditions.push({ verificationStatus: "VERIFIED" });
    // #781 §B — soft-deleted profiles leave public surfaces
    conditions.push({ deletedAt: null });

    // Accept either a domain id (what FilterPanel sends, from metadata) or a
    // domain NAME. Every human-authored link — the nav category chips, the
    // footer expertise band, the use-case pages — spells the domain out
    // (`?domain=Technology`), which silently matched nothing while this only
    // compared against the cuid.
    if (domain) {
      conditions.push({
        OR: [
          { domainId: domain },
          { domain: { name: { equals: domain, mode: "insensitive" } } },
        ],
      });
    }
    if (subdomain) {
      conditions.push({
        OR: [
          { subDomains: { some: { id: subdomain } } },
          {
            subDomains: {
              some: { name: { equals: subdomain, mode: "insensitive" } },
            },
          },
        ],
      });
    }
    if (tags.length > 0) {
      conditions.push({ tags: { some: { name: { in: tags } } } });
    }
    if (experience > 0) {
      conditions.push({ experience: { gte: experience } });
    }
    // Both bounds must hold on the same buyer-visible plan, and either rail
    // (1:1 session or mentorship) qualifies the expert.
    const priceRange: { gte?: number; lte?: number } = {};
    if (minPrice !== undefined) priceRange.gte = minPrice;
    if (maxPrice !== undefined) priceRange.lte = maxPrice;
    if (priceRange.gte !== undefined || priceRange.lte !== undefined) {
      const planInRange = {
        some: { pricePaise: priceRange, ...oneOnOnePlanDiscoverableWhere() },
      };
      conditions.push({
        OR: [
          { consultationPlans: planInRange },
          { mentorshipPlans: planInRange },
        ],
      });
    }
    if (minRating !== undefined && !isNaN(minRating)) {
      // The score the card shows, so a filter never surfaces an expert under a number the card hides.
      conditions.push(personScoreAtLeast(minRating));
    }
    if (companies.length > 0) {
      conditions.push({
        user: { workExperiences: { some: { company: { in: companies } } } },
      });
    }
    if (language) {
      conditions.push({ languages: { has: language } });
    }
    // Affiliation type: independent (isIndependent=true) or agency (false).
    if (affiliationType === "independent") {
      conditions.push({ isIndependent: true });
    } else if (affiliationType === "agency") {
      conditions.push({ isIndependent: false });
    }
    // Single-org drill-down. Mirrors orgMembershipInclude's public-org
    // constraints so a filter can never surface experts via a private/suspended
    // org whose badge link would 404 on /explore/enterprise/organisations/{slug}.
    if (orgSlug) {
      conditions.push({
        orgMemberships: {
          some: {
            persona: "EXPERT",
            status: "ACTIVE",
            organization: {
              slug: orgSlug,
              canHost: true,
              status: "ACTIVE",
              isPublic: true,
              deletedAt: null,
            },
          },
        },
      });
    }
    if (search) {
      conditions.push({
        OR: [
          { user: { name: { contains: search, mode: "insensitive" } } },
          // No email match here — this is a public endpoint and email
          // substring search is a PII enumeration key.
          { description: { contains: search, mode: "insensitive" } },
          { headline: { contains: search, mode: "insensitive" } },
          { domain: { name: { contains: search, mode: "insensitive" } } },
          {
            subDomains: {
              some: { name: { contains: search, mode: "insensitive" } },
            },
          },
          {
            tags: { some: { name: { contains: search, mode: "insensitive" } } },
          },
        ],
      });
    }

    const where: Prisma.ExpertProfileWhereInput =
      conditions.length > 0 ? { AND: conditions } : {};

    const [experts, total] = await Promise.all([
      prisma.expertProfile.findMany({
        relationLoadStrategy: "join",
        where,
        orderBy: orderByForSort(sort),
        skip: (page - 1) * limit,
        take: limit,
        include: expertCardInclude,
      }),
      prisma.expertProfile.count({ where }),
    ]);

    // toExpertCard is an explicit allowlist — NEVER spread the row: it carries
    // statutory PII (PAN, bank/SWIFT, TDS, residency, MSME) that must not leak on
    // this public endpoint. (#945)
    return NextResponse.json(
      {
        data: withAmountCurrency(experts.map(toExpertCard)),
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      {
        headers: LIST_CACHE_HEADERS,
      },
    );
  } catch (error) {
    // Cross-region pooler cold-connect timeouts (#932, FAMILIARISE_WEB-9) are a
    // known, tracked transient — degrade this public list to empty rather than a
    // 500 + captured error. Real defects still capture + surface. Mirrors the
    // announcements route (#931) and lib/data/fail-open.
    if (isTransientDbError(error)) {
      reportTransient("experts list read", error, {
        subsystem: "experts",
      });
      // `no-store`: the degraded EMPTY result must NEVER be cached. With a shared
      // s-maxage, a single transient timeout would pin "No experts found" at the
      // CDN/browser for minutes after the DB recovers (the explore page renders
      // this list). The success path keeps its own cache header; only this
      // fail-open branch opts out so the next request retries immediately. (#945)
      return NextResponse.json(
        { data: [], meta: { total: 0, page, limit, totalPages: 0 } },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    return apiError({
      tag: "[Experts.GET]",
      error,
      subsystem: "experts",
    });
  }
}
