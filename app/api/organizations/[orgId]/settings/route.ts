/**
 * Organization settings — GET / PATCH alias of /api/organizations/[orgId].
 *
 * Kept as a separate route so the dashboard "settings" page has a stable URL
 * that doesn't tangle with the resource itself. The implementation is a thin
 * pass-through to the same Prisma logic.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  try {
    // #1527 P0-3 — the full org row, credit limit and tax identity. Read by
    // the General (settings.manage) and Billing contacts (billing.manage)
    // tabs only, so the same two grants gate it; it used to floor at LEARNER.
    const access = await requireOrgAccess(orgId, {
      readOnly: true,
      permission: ["settings.manage", "billing.manage"],
    });
    if (access.error) return access.error;

    // `profile` is the Organization row plus the public profile fields.
    // BillingAccount is included so the settings page can show the
    // funding source without a second round-trip. taxInfo (#777 §B)
    // hydrates the Tax & compliance section — non-secret fields only;
    // panEncrypted never leaves the server.
    const [organization, billingAccount, taxInfo, msmeInfo] = await Promise.all(
      [
        prisma.organization.findUnique({
          where: { id: orgId },
          select: {
            id: true,
            name: true,
            slug: true,
            brandingProfile: {
              select: {
                logo: true,
                description: true,
                industry: true,
                website: true,
                directoryType: true,
                sizeBucket: true,
              },
            },
          },
        }),
        prisma.billingAccount.findFirst({
          where: { ownerOrgId: orgId },
          select: {
            fundingSource: true,
            creditLimitPaise: true,
          },
        }),
        prisma.organizationTaxInfo.findUnique({
          where: { organizationId: orgId },
          select: {
            gstin: true,
            gstStateCode: true,
            gstRegStatus: true,
            panLast4: true,
            registeredAddressLine1: true,
            registeredAddressLine2: true,
            registeredCity: true,
            registeredRegion: true,
            registeredPostalCode: true,
            registeredCountryCode: true,
          },
        }),
        // #1230 wave-4 — MSME declaration hydrates the settings card; the
        // payout-deadline engine reads the same satellite.
        prisma.organizationMsmeInfo.findUnique({
          where: { organizationId: orgId },
          select: {
            msmeStatus: true,
            msmeWrittenAgreementOnFile: true,
          },
        }),
      ],
    );

    return NextResponse.json({
      organization: organization
        ? {
            id: organization.id,
            name: organization.name,
            slug: organization.slug,
            logo: organization.brandingProfile?.logo ?? null,
          }
        : null,
      profile: {
        ...access.org,
        // The form saves back what it shows, so a field left out here is erased.
        description: organization?.brandingProfile?.description ?? null,
        industry: organization?.brandingProfile?.industry ?? null,
        website: organization?.brandingProfile?.website ?? null,
        directoryType: organization?.brandingProfile?.directoryType ?? null,
        sizeBucket: organization?.brandingProfile?.sizeBucket ?? null,
        billingAccount:
          billingAccount && withSettlementCurrency(billingAccount),
        taxInfo,
        msmeInfo,
      },
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "org_settings_fetch_failed",
        route: "GET /api/organizations/[orgId]/settings",
        orgId,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      }),
    );
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "organizations" } },
    );
    return NextResponse.json(
      { error: "Failed to fetch settings" },
      { status: 500 },
    );
  }
}

// PATCH delegates to the resource route by re-exporting its handler.
export { PATCH } from "../route";
