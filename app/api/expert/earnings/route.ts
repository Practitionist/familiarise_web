/**
 * Expert Earnings API
 * View earnings summary and history
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { EarningStatus } from "@prisma/client";
import { getSession } from "@/lib/auth-server";
import { buildExpertEarningsPayload } from "@/lib/data/expert-earnings-analytics";
import { resolveOrgScope, scopeToWhereOrgId } from "@/lib/api/scope/parse";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { readPayoutRequirements } from "@/lib/data/expert-payout-setup";
import {
  withAmountCurrency,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";

/**
 * GET /api/expert/earnings
 * Get expert's earnings summary and history
 */
export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Get expert profile
    const expertProfile = await prisma.expertProfile.findUnique({
      where: { userId: session.user.id },
    });

    if (!expertProfile) {
      return NextResponse.json(
        { error: "Expert profile not found" },
        { status: 404 },
      );
    }

    // Parse query parameters
    const { searchParams } = new URL(req.url);
    const querySchema = z.object({
      status: z.nativeEnum(EarningStatus).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(20),
      offset: z.coerce.number().int().min(0).default(0),
    });
    const parsedQuery = querySchema.safeParse({
      status: searchParams.get("status") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
      offset: searchParams.get("offset") ?? undefined,
    });
    if (!parsedQuery.success) {
      return NextResponse.json(
        { error: "Invalid query parameters" },
        { status: 400 },
      );
    }
    const { status, limit, offset } = parsedQuery.data;
    // Additive: ?includeMonthly=1 appends trailing-6-month buckets for the
    // analytics page. Absent param = response unchanged.
    const includeMonthly = searchParams.get("includeMonthly") === "1";

    // #org-appts (#1024) — personal Earnings view splits by org-ness.
    // OrgMembership lookup is only needed to authorize a specific `orgId`
    // scope value; "mine"/"personal"/"all" never touch the membership
    // table.
    const rawOrgScope = searchParams.get("orgScope")?.trim();
    const needsMemberships =
      !!rawOrgScope && !["mine", "personal", "all"].includes(rawOrgScope);
    const callerMemberships = needsMemberships
      ? await prisma.orgMembership.findMany({
          where: { userId: session.user.id, status: "ACTIVE" },
          select: {
            organizationId: true,
            status: true,
            role: true,
            organization: { select: { status: true } },
          },
        })
      : [];
    const scopeResolution = resolveOrgScope({
      raw: rawOrgScope,
      memberships: callerMemberships,
      userRole: session.user.role,
      userId: session.user.id,
      // Self-scoped expert endpoint — `?orgScope=all` just means
      // "everything I earned, personal + every org I belong to".
      allowAllForOwner: true,
    });
    if (!scopeResolution.ok) {
      return NextResponse.json(
        { error: scopeResolution.message, code: scopeResolution.code },
        { status: scopeResolution.status },
      );
    }
    const organizationId = scopeToWhereOrgId(
      scopeResolution.scope,
    )?.organizationId;

    const payload = await buildExpertEarningsPayload(expertProfile.id, {
      status: status || undefined,
      limit,
      offset,
      includeMonthly,
      organizationId,
      known: { payoutsPausedAt: expertProfile.payoutsPausedAt },
    });

    // #1675 PR-Y2 — the setup steps the Earnings banner links to, from the
    // same derivation the Get-paid page renders; a plain read after the payload.
    const payoutRequirements = await readPayoutRequirements(expertProfile.id);

    // #776 §B honesty flag, ported from the org payouts page. With
    // ENABLE_LIVE_PAYOUTS off, a BATCHED earning is reserved at the platform,
    // not in flight to a bank — and the earnings page's own tooltip said "cash
    // is on its way to your bank". The client needs the flag to tell the truth,
    // and it is server-only, so it rides the payload.
    return NextResponse.json(
      withAmountCurrency({
        ...payload,
        eligibility: withSettlementCurrency(payload.eligibility),
        payoutRequirements,
        livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
      }),
      // Money truth is never cached (#1675); PR #1755 swaps this for the
      // shared constant.
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "expert" } },
    );
    console.error("Error fetching earnings:", error);
    return NextResponse.json(
      { error: "Failed to fetch earnings" },
      { status: 500 },
    );
  }
}
