import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth-helpers";
import type { Scope } from "@/lib/api/scope/parse";
import { resolveCallerScope } from "@/lib/api/scope/caller-scope";
import { openConsulteeRead } from "@/lib/api/scope/consultee-access";
import {
  readConsulteeEvents,
  ConsulteeProfileNotFoundError,
} from "@/lib/data/consultee-events-read";

/**
 * Personal "all my bookings" widget endpoint. Returns the union of 5
 * booking types (consultations, subscriptions, webinars, classes,
 * trials) flattened for the consultee dashboard. Pre-existing surface
 * — keep using this for the consultee's primary appointments view.
 *
 * NOT to be confused with `/api/appointments` (#674 / B1-hybrid),
 * which is the paginated scope-aware list used by the new org
 * dashboards. See `prompts/enterprise-test-prompt.md` §10 for the
 * tradeoff matrix.
 *
 * `?orgScope=<orgId|personal|all>` — added in B1-personal-retrofit so
 * the consultee dashboard can toggle between personal-only / a
 * specific org's bookings / everything (admin-only). Default is
 * `personal` for backwards compatibility (previous callers omit the
 * param and get the same data they always have, since pre-B1 every
 * row was implicitly personal). Cross-tenant scope guard fires here
 * just like in `/api/appointments` — the caller must be a member of
 * the requested org or hold ADMIN/STAFF.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ consulteeId: string }> },
) {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  try {
    const { consulteeId } = await params;

    const access = await openConsulteeRead({
      consulteeId,
      user: session.user,
      deniedMessage: "You can only access your own events",
    });
    if (!access.ok) return access.response;
    const userId = access.userId;

    // B1-personal-retrofit: parse + authorize ?orgScope=. Default
    // `personal` keeps every existing caller working without changes.
    const url = new URL(request.url);
    const scopeResolution = await resolveCallerScope({
      rawOrgScope: url.searchParams.get("orgScope"),
      user: session.user,
      membershipUserId: userId,
    });
    if (!scopeResolution.ok) return scopeResolution.response;
    const scope: Scope = scopeResolution.scope;

    // #890 — shared read; same fn the consultee home server page calls so
    // SSR hydration matches.
    const data = await readConsulteeEvents(consulteeId, scope);

    return NextResponse.json({
      data,
      success: true,
    });
  } catch (error) {
    if (error instanceof ConsulteeProfileNotFoundError) {
      return NextResponse.json(
        { error: "Consultee profile not found" },
        { status: 404 },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "dashboard" } },
    );
    console.error("Error fetching consultee events:", error);
    return NextResponse.json(
      { error: "Failed to fetch consultee events" },
      { status: 500 },
    );
  }
}
