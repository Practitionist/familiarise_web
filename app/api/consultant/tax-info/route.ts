/**
 * Consultant Tax Info API
 * Manage PAN, GSTIN, and other tax-related info for consultants
 */

import { reportSentryError } from "@/lib/observability/report";
import { NextRequest, NextResponse } from "next/server";
import prisma, { type Tx } from "@/lib/prisma";
import { lockExpertPayoutDefault } from "@/lib/payments/payouts/payout-account-change";
import { returnAccountsToAwaitingPan } from "@/lib/payments/payouts/payout-account-name-check";
import { normalisePanHolderName } from "@/lib/payments/payouts/holder-name-match";
import { getSession } from "@/lib/auth-server";
import { requireOwnConsultantProfile } from "@/lib/api/consultant-profile";
import { z } from "zod";
import { encryptPAN } from "@/lib/payments/tax/pan-crypto";
import { isValidUdyamNumber } from "@/lib/compliance/msme";
import { readJsonBody } from "@/lib/api/parse";
import { requireFreshSession } from "@/lib/auth/step-up";
import {
  consultantTaxInfoSchema,
  type ConsultantTaxInfoInput,
} from "@/schemas/payouts";

/**
 * GET /api/consultant/tax-info
 * Get the authenticated consultant's tax info
 */
// S3776 — PAN encryption extracted so PUT stays under the complexity budget.
function buildPanFields(
  panNumber: string | undefined,
): { panEncrypted: Uint8Array<ArrayBuffer>; panLast4: string } | undefined {
  if (!panNumber) return undefined;
  const { encrypted, last4 } = encryptPAN(panNumber);
  return { panEncrypted: encrypted, panLast4: last4 };
}

/**
 * A new PAN or a different name on it is unverified until an operator checks it again, and
 * until then no payout account passes its name check.
 */
async function saveTaxInfo(
  tx: Tx,
  consultantProfileId: string,
  validated: ConsultantTaxInfoInput,
) {
  await lockExpertPayoutDefault(tx, consultantProfileId);
  const before = await tx.expertTaxInfo.findUnique({
    where: { expertProfileId: consultantProfileId },
    select: { panHolderName: true },
  });
  // The schema normalises the stated name and the stored one is read the same way, so spacing alone changes nothing.
  const nameChanged =
    validated.panHolderName !== undefined &&
    validated.panHolderName !==
      normalisePanHolderName(before?.panHolderName ?? "");
  const resetsPan = validated.panNumber !== undefined || nameChanged;
  const isIndianResident = (validated.country || "IN") === "IN";
  const panFields = buildPanFields(validated.panNumber);
  const taxInfo = await tx.expertTaxInfo.upsert({
    where: { expertProfileId: consultantProfileId },
    create: {
      expertProfileId: consultantProfileId,
      panEncrypted: panFields?.panEncrypted ?? null,
      panLast4: panFields?.panLast4 ?? null,
      panHolderName: validated.panHolderName ?? null,
      gstin: validated.gstin,
      country: validated.country || "IN",
      isIndianResident,
      ...(validated.taxEntityType !== undefined && {
        taxEntityType: validated.taxEntityType,
      }),
    },
    update: {
      ...(panFields && {
        panEncrypted: panFields.panEncrypted,
        panLast4: panFields.panLast4,
      }),
      ...(nameChanged && { panHolderName: validated.panHolderName }),
      ...(resetsPan && { isPanVerified: false }),
      ...(validated.gstin !== undefined && {
        gstin: validated.gstin,
        isGstinVerified: false,
      }),
      ...(validated.country !== undefined && {
        country: validated.country,
        isIndianResident,
      }),
      ...(validated.taxEntityType !== undefined && {
        taxEntityType: validated.taxEntityType,
      }),
    },
  });
  if (resetsPan) await returnAccountsToAwaitingPan(tx, consultantProfileId);
  return taxInfo;
}

type MsmeDeclaration = {
  msmeStatus?: "NONE" | "MICRO" | "SMALL" | "MEDIUM";
  udyamNumber?: string | null;
  msmeWrittenAgreement?: boolean;
};

// S3776 — MSME profile write extracted from the PUT handler.
async function applyMsmeDeclaration(
  consultantProfileId: string,
  validated: MsmeDeclaration,
): Promise<void> {
  const msmeProfileUpdate = {
    ...(validated.msmeStatus !== undefined && {
      msmeStatus: validated.msmeStatus,
    }),
    ...(validated.udyamNumber !== undefined && {
      udyamNumber: validated.udyamNumber,
    }),
    ...(validated.msmeWrittenAgreement !== undefined && {
      writtenAgreementWithFamiliarise: validated.msmeWrittenAgreement,
    }),
  };
  if (Object.keys(msmeProfileUpdate).length === 0) return;
  await prisma.expertProfile.update({
    where: { id: consultantProfileId },
    data: msmeProfileUpdate,
  });
}

export async function GET() {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const expertProfile = await prisma.expertProfile.findUnique({
      where: { userId: session.user.id },
      include: { taxInfo: true },
    });

    if (!expertProfile) {
      return NextResponse.json(
        { error: "Consultant profile not found" },
        { status: 404 },
      );
    }

    const taxInfo = expertProfile.taxInfo;
    return NextResponse.json({
      hasTaxInfo: !!taxInfo,
      panMasked: taxInfo?.panLast4 ? `XXXXXX${taxInfo.panLast4}` : null,
      panHolderName: taxInfo?.panHolderName ?? null,
      isPanVerified: taxInfo?.isPanVerified ?? false,
      gstin: taxInfo?.gstin ?? null,
      isGstinVerified: taxInfo?.isGstinVerified ?? false,
      country: taxInfo?.country ?? "IN",
      isIndianResident: taxInfo?.isIndianResident ?? true,
      taxEntityType: taxInfo?.taxEntityType ?? null,
      msmeStatus: expertProfile.msmeStatus,
      udyamNumber: expertProfile.udyamNumber,
      msmeWrittenAgreement: expertProfile.writtenAgreementWithFamiliarise,
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "consultant",
      op: "GET /api/consultant/tax-info",
    });
    console.error("Tax info GET error:", error);
    return NextResponse.json(
      { error: "Failed to fetch tax info" },
      { status: 500 },
    );
  }
}

/**
 * PUT /api/consultant/tax-info
 * Create or update the authenticated consultant's tax info
 */
export async function PUT(req: NextRequest) {
  try {
    const {
      profileId: consultantProfileId,
      session,
      error: authError,
    } = await requireOwnConsultantProfile();
    if (authError) return authError;
    // The name on the PAN gates payouts, so changing it needs a recent sign-in.
    const stale = requireFreshSession(session);
    if (stale) return stale;

    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;
    const validated = consultantTaxInfoSchema.parse(body);

    // Udyam format gate — reject malformed numbers rather than storing junk
    // that the MSME deadline engine would treat as registered (§37(2)(g)
    // disallowance turns on this classification being real).
    if (
      validated.udyamNumber !== undefined &&
      validated.udyamNumber !== null &&
      !isValidUdyamNumber(validated.udyamNumber)
    ) {
      return NextResponse.json(
        { error: "Udyam number must match UDYAM-XX-00-0000000" },
        { status: 400 },
      );
    }

    if (validated.panNumber !== undefined && !validated.panHolderName) {
      return NextResponse.json(
        {
          error: "Enter your name exactly as it is on your PAN.",
          code: "PAN_HOLDER_NAME_REQUIRED",
        },
        { status: 400 },
      );
    }

    const taxInfo = await prisma.$transaction((tx) =>
      saveTaxInfo(tx, consultantProfileId, validated),
    );

    // MSME declaration rides the same PUT (#1230): these live on the
    // ConsultantProfile row itself, not the TaxInfo satellite.
    await applyMsmeDeclaration(consultantProfileId, validated);

    // Echo the PERSISTED declaration, not the request body (CR #1234): a
    // taxEntityType-only PUT previously answered null for MSME fields that
    // were in fact set, and the agreement flag was never returned.
    const profileAfter = await prisma.expertProfile.findUnique({
      where: { id: consultantProfileId },
      select: {
        msmeStatus: true,
        udyamNumber: true,
        writtenAgreementWithFamiliarise: true,
      },
    });

    return NextResponse.json({
      message: "Tax info updated",
      panMasked: taxInfo.panLast4 ? `XXXXXX${taxInfo.panLast4}` : null,
      panHolderName: taxInfo.panHolderName,
      isPanVerified: taxInfo.isPanVerified,
      gstin: taxInfo.gstin,
      isGstinVerified: taxInfo.isGstinVerified,
      country: taxInfo.country,
      taxEntityType: taxInfo.taxEntityType ?? null,
      msmeStatus: profileAfter?.msmeStatus ?? null,
      udyamNumber: profileAfter?.udyamNumber ?? null,
      msmeWrittenAgreement:
        profileAfter?.writtenAgreementWithFamiliarise ?? false,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message ?? "Invalid input" },
        { status: 400 },
      );
    }
    // #1675 PR-Y2 — the same rail every other route reports through; the
    // raw captureException here never produced an issue on the preview.
    reportSentryError(error, {
      subsystem: "consultant",
      op: "PUT /api/consultant/tax-info",
    });
    console.error("Tax info PUT error:", error);
    return NextResponse.json(
      { error: "Failed to update tax info" },
      { status: 500 },
    );
  }
}
