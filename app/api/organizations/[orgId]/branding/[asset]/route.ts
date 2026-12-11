/**
 * DELETE /api/organizations/[orgId]/branding/[asset]
 *
 * `[asset]` is `"logo"` or `"banner"`. Removes the stored object, then clears
 * the column with an `OrgAuditLog` row. `settings.manage` (OWNER, MAINTAINER),
 * the same grant as the image upload routes and the Branding tab.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import * as z from "zod";
import prisma from "@/lib/prisma";
import { removeImage } from "@/lib/storage/image-upload";
import {
  imageUploadError,
  requireOrgImageAccess,
} from "@/lib/storage/image-upload-access";

const AssetSchema = z.enum(["logo", "banner"]);

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ orgId: string; asset: string }> },
) {
  const { orgId, asset: rawAsset } = await params;
  const asset = AssetSchema.safeParse(rawAsset);
  if (!asset.success) {
    return NextResponse.json(
      { error: "Invalid asset — must be 'logo' or 'banner'" },
      { status: 400 },
    );
  }

  const access = await requireOrgImageAccess(orgId, {
    permission: "settings.manage",
  });
  if (!access.ok) return access.response;

  const target = asset.data === "logo" ? "ORG_LOGO" : "ORG_BANNER";
  try {
    const removed = await removeImage({
      target,
      orgId,
      memberId: access.memberId,
    });
    if (!removed.ok) return imageUploadError(removed.code, target);

    const profile = await prisma.orgBrandingProfile.findUnique({
      where: { organizationId: orgId },
      select: { logo: true, bannerImage: true },
    });
    return NextResponse.json({
      organization: {
        id: orgId,
        logo: profile?.logo ?? null,
        bannerImage: profile?.bannerImage ?? null,
      },
      ...(removed.removed ? {} : { message: `No ${asset.data} to delete` }),
    });
  } catch (err) {
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    return NextResponse.json(
      { error: "Failed to update organization branding" },
      { status: 500 },
    );
  }
}
