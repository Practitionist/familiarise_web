import { NextResponse } from "next/server";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { publicCacheHeaders } from "@/lib/api/cdn-cache";
import { getSession } from "@/lib/auth-server";
import { requireApiAuth } from "@/lib/auth-helpers";
import {
  hidesTeamMembers,
  planTeamForViewer,
} from "@/lib/api/plans/public-team";
import type { PlanRef } from "@/lib/collaborators/team";
import { resolveCollaborationViewer } from "@/lib/collaborators/viewer";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";

type PlanGate = NonNullable<Parameters<typeof canViewPlanDetail>[0]>;

// No stale window: a plan a reject hides is no longer shared after a minute.
const PUBLIC_CACHE = publicCacheHeaders({ sMaxAge: 60 });

/** Anything that depends on who is asking: never stored by a shared cache. */
const PRIVATE_NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * GET answer for a webinar or class plan by id, behind the same visibility gate
 * the detail pages apply. A plan anyone may see keeps the shared CDN cache; one
 * only this viewer may see (an owner's draft, an org-only plan) is never cached,
 * because the cache key ignores the session, and neither is a plan whose team
 * holds a member only the plan's own people see. A hidden plan answers exactly
 * like a missing one, and neither 404 is cacheable: the answer depends on the
 * viewer, and a host's default must not decide it.
 */
export async function planDetailResponse<
  T extends PlanGate & {
    collaborators: Parameters<typeof planTeamForViewer>[0];
  },
>(
  plan: T | null,
  ref: PlanRef,
  notFoundMessage: string,
): Promise<NextResponse> {
  const notFound = () =>
    NextResponse.json(
      { error: notFoundMessage },
      { status: 404, headers: PRIVATE_NO_STORE },
    );
  if (!plan) return notFound();

  const publiclyViewable = await canViewPlanDetail(plan, null);
  const shared = publiclyViewable && !hidesTeamMembers(plan.collaborators);
  const session = shared
    ? null
    : await getSession().catch((error) => {
        reportSentryError(error, { subsystem: "plans", expected: true });
        return null;
      });
  if (!publiclyViewable && !(await canViewPlanDetail(plan, session))) {
    return notFound();
  }
  const collaborators = await planTeamForViewer(
    plan.collaborators,
    ref,
    session,
  );

  return NextResponse.json(
    { data: { ...withSettlementCurrency(plan), collaborators } },
    {
      status: 200,
      headers: shared ? PUBLIC_CACHE : PRIVATE_NO_STORE,
    },
  );
}

/**
 * The editor read of a webinar or class plan: never stored by any cache, and
 * only for the plan's manager or an accepted collaborator. Anyone else gets
 * the same 404 as a missing plan, and the plan is not loaded for them.
 */
export async function planEditorResponse<T>(
  ref: PlanRef,
  load: () => Promise<T | null>,
  notFoundMessage: string,
): Promise<NextResponse> {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const { viewer } = await resolveCollaborationViewer(
    prisma,
    ref,
    auth.session.user.id,
  );
  const onThePlan =
    viewer.kind === "manager" ||
    viewer.kind === "presenter" ||
    viewer.kind === "crew";
  const plan = onThePlan ? await load() : null;
  if (!plan) {
    return NextResponse.json(
      { error: notFoundMessage },
      { status: 404, headers: PRIVATE_NO_STORE },
    );
  }
  return NextResponse.json(
    { data: plan },
    { status: 200, headers: PRIVATE_NO_STORE },
  );
}
