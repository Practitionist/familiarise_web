import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { readJsonBody } from "@/lib/api/parse";
import {
  oneOnOnePlanListCacheHeaders,
  oneOnOnePlanListWhere,
} from "./visibility";

/**
 * The query of a 1:1 plan list (consultation or mentorship): bounded paging
 * (an uncapped `take` lets one request scan the whole table; no caller asks
 * for more than the default 10) and the visibility filter. The public list
 * never surfaces ORG_ONLY plans nor drafts, except to the owner's planner
 * (the only `consultantId` caller); a failed session read degrades to the
 * public list, never a 500.
 */
export async function readOneOnOnePlanList(searchParams: URLSearchParams) {
  const consultantId = searchParams.get("consultantId");
  const page = Math.max(
    1,
    Number.parseInt(searchParams.get("page") || "1") || 1,
  );
  const limit = Math.min(
    50,
    Math.max(1, Number.parseInt(searchParams.get("limit") || "10") || 10),
  );
  const viewer = consultantId
    ? await getSession().catch((error: unknown) => {
        Sentry.captureException(error, { tags: { subsystem: "plans" } });
        return null;
      })
    : null;
  return {
    consultantId,
    page,
    limit,
    skip: (page - 1) * limit,
    where: oneOnOnePlanListWhere(consultantId, viewer?.user?.expertProfileId),
  };
}

/** The 200 of a 1:1 plan list: the page, its totals, and the CDN cache headers of the public marketplace list. */
export function oneOnOnePlanListResponse(
  data: unknown[],
  list: { consultantId: string | null; page: number; limit: number },
  total: number,
) {
  return NextResponse.json(
    {
      data,
      meta: {
        total,
        page: list.page,
        limit: list.limit,
        totalPages: Math.ceil(total / list.limit),
      },
    },
    {
      status: 200,
      headers: oneOnOnePlanListCacheHeaders(list.consultantId),
    },
  );
}

/**
 * Opens a 1:1 plan create: the caller is signed in, the body is JSON and names
 * an expert profile the caller owns. On refusal `response` is the 401/400/403
 * the route returns as is; on success `planData` is the body without the
 * profile id.
 */
export async function openOneOnOnePlanCreate(request: NextRequest) {
  const session = await getSession();
  if (!session?.user?.id) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      ),
    };
  }

  const read = await readJsonBody(request);
  if (read.error) return { ok: false as const, response: read.error };
  const { expertProfileId: consultantProfileId, ...planData } = read.body;

  if (!consultantProfileId) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { error: "Consultant profile ID is required" },
        { status: 400 },
      ),
    };
  }

  // The user must own the profile the plan is created for.
  const owned = await prisma.expertProfile.findFirst({
    where: { id: consultantProfileId, userId: session.user.id },
  });
  if (!owned) {
    return {
      ok: false as const,
      response: NextResponse.json(
        {
          error:
            "You do not have permission to create plans for this consultant profile",
        },
        { status: 403 },
      ),
    };
  }
  return { ok: true as const, expertProfileId: consultantProfileId, planData };
}
