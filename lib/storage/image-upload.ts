import "server-only";

import { z } from "zod";

import prisma from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  purgeDigitalProductSurfaces,
  purgeExpertSurfaces,
} from "@/lib/data/public-cache";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import { readStoredObjectHead } from "@/lib/documents/storage-verify";
import {
  deleteAsset,
  ensureBucketExists,
  generateStorageFileName,
  supabaseAdmin,
} from "@/lib/supabase-storage-core";
import { UPLOAD_STAGING_BUCKET } from "./bucket-policies";
import { declaredMimeMatchesBytes } from "./sniff-mime";
import { publicObjectUrl, storagePathFromPublicUrl } from "./public-object-url";
import {
  IMAGE_TARGET_POLICY,
  normalizeImageMime,
  type ImageBucket,
  type ImageTargetPolicy,
  type ImageUploadErrorCode,
  type PlanImageType,
} from "./image-upload-policy";

/**
 * Presigned image upload and its commit. The browser PUTs bytes to the private
 * staging bucket under a fresh key; the commit checks the staged bytes and
 * size, copies them to the target's public bucket, then swaps the column by
 * compare-and-swap and deletes the staged and previous objects only after a won write.
 */

/** An authorised image subject; every storage path is derived from it. */
export type ImageOwner =
  | { target: "AVATAR" | "DISPLAY_IMAGE"; userId: string }
  | { target: "CONSULTANT_COVER"; consultantProfileId: string; userId: string }
  | { target: "PLAN_COVER"; planType: PlanImageType; planId: string }
  | { target: "ORG_LOGO" | "ORG_BANNER"; orgId: string; memberId: string };

type ImageResult<T> = { ok: true } & T;
type ImageRefusal = { ok: false; code: ImageUploadErrorCode };

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The one folder a subject's objects live in; never taken from the client. */
function imageFolder(owner: ImageOwner): string {
  switch (owner.target) {
    case "AVATAR":
      return `avatars/${owner.userId}`;
    case "DISPLAY_IMAGE":
      return `display/${owner.userId}`;
    case "CONSULTANT_COVER":
      return `covers/${owner.consultantProfileId}`;
    case "PLAN_COVER":
      return `${owner.planType}/${owner.planId}`;
    case "ORG_LOGO":
      return `logos/${owner.orgId}`;
    case "ORG_BANNER":
      return `banners/${owner.orgId}`;
  }
}

function bucketOf(owner: ImageOwner): ImageBucket {
  return IMAGE_TARGET_POLICY[owner.target].bucket;
}

/** The staged copy of a destination object: `<bucket>/<path>` in the staging bucket. */
function stagingKey(bucket: ImageBucket, path: string): string {
  return `${bucket}/${path}`;
}

function supabaseUrl(): string {
  return process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
}

/** The public URL the column stores for an object of this bucket. */
export function publicImageUrl(bucket: ImageBucket, path: string): string {
  return publicObjectUrl(supabaseUrl(), bucket, path);
}

/** The object a stored column value names inside this subject's folder; null otherwise. */
function ownedPathOf(owner: ImageOwner, stored: string | null): string | null {
  if (!stored) return null;
  const path = storagePathFromPublicUrl(supabaseUrl(), bucketOf(owner), stored);
  return path?.startsWith(`${imageFolder(owner)}/`) ? path : null;
}

/** The declared type of a key this module minted; null for any other key. */
function declaredMimeOf(owner: ImageOwner, path: string): string | null {
  const folder = imageFolder(owner).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${folder}/${UUID}\\.(jpg|png|webp)$`).exec(path);
  return match ? (EXT_TO_MIME[match[1]] ?? null) : null;
}

// ---------------------------------------------------------------------------
// Column writers: one per target, each a compare-and-swap on the prior value.
// ---------------------------------------------------------------------------

async function readColumn(owner: ImageOwner): Promise<string | null> {
  switch (owner.target) {
    case "AVATAR":
    case "DISPLAY_IMAGE": {
      const user = await prisma.user.findUnique({
        where: { id: owner.userId },
        select: { image: true, profileDisplayImage: true },
      });
      return (
        (owner.target === "AVATAR" ? user?.image : user?.profileDisplayImage) ??
        null
      );
    }
    case "CONSULTANT_COVER": {
      const profile = await prisma.consultantProfile.findUnique({
        where: { id: owner.consultantProfileId },
        select: { coverImagePath: true },
      });
      return profile?.coverImagePath ?? null;
    }
    case "PLAN_COVER":
      return readPlanCover(owner.planType, owner.planId);
    case "ORG_LOGO":
    case "ORG_BANNER": {
      const profile = await prisma.orgBrandingProfile.findUnique({
        where: { organizationId: owner.orgId },
        select: { logo: true, bannerImage: true },
      });
      return (
        (owner.target === "ORG_LOGO" ? profile?.logo : profile?.bannerImage) ??
        null
      );
    }
  }
}

async function readPlanCover(
  planType: PlanImageType,
  planId: string,
): Promise<string | null> {
  const args = { where: { id: planId }, select: { imageUrl: true } } as const;
  switch (planType) {
    case "class-plans":
      return (await prisma.classPlan.findUnique(args))?.imageUrl ?? null;
    case "webinar-plans":
      return (await prisma.webinarPlan.findUnique(args))?.imageUrl ?? null;
    case "consultation-plans":
      return (await prisma.consultationPlan.findUnique(args))?.imageUrl ?? null;
    case "subscription-plans":
      return (await prisma.subscriptionPlan.findUnique(args))?.imageUrl ?? null;
    case "digital-products":
      return (
        (
          await prisma.digitalProduct.findUnique({
            where: { id: planId },
            select: { coverImagePath: true },
          })
        )?.coverImagePath ?? null
      );
  }
}

/** Writes `next` only while the column still holds `previous`; false when another write won. */
async function swapColumn(
  owner: ImageOwner,
  previous: string | null,
  next: string | null,
  storagePath: string | null,
): Promise<boolean> {
  switch (owner.target) {
    case "AVATAR": {
      const { count } = await prisma.user.updateMany({
        where: { id: owner.userId, image: previous },
        data: { image: next },
      });
      return count === 1;
    }
    case "DISPLAY_IMAGE": {
      const { count } = await prisma.user.updateMany({
        where: { id: owner.userId, profileDisplayImage: previous },
        data: { profileDisplayImage: next },
      });
      return count === 1;
    }
    case "CONSULTANT_COVER": {
      // The owner predicate rides in the same statement as the swap.
      const { count } = await prisma.consultantProfile.updateMany({
        where: {
          id: owner.consultantProfileId,
          userId: owner.userId,
          coverImagePath: previous,
        },
        data: { coverImagePath: next },
      });
      if (count !== 1) return false;
      purgeExpertSurfaces(owner.consultantProfileId);
      return true;
    }
    case "PLAN_COVER":
      return swapPlanCover(owner.planType, owner.planId, previous, next);
    case "ORG_LOGO":
    case "ORG_BANNER":
      return swapOrgBranding(owner, previous, next, storagePath);
  }
}

async function swapPlanCover(
  planType: PlanImageType,
  planId: string,
  previous: string | null,
  next: string | null,
): Promise<boolean> {
  const args = {
    where: { id: planId, imageUrl: previous },
    data: { imageUrl: next },
  };
  switch (planType) {
    case "class-plans":
      return (await prisma.classPlan.updateMany(args)).count === 1;
    case "webinar-plans":
      return (await prisma.webinarPlan.updateMany(args)).count === 1;
    case "consultation-plans":
      return (await prisma.consultationPlan.updateMany(args)).count === 1;
    case "subscription-plans":
      return (await prisma.subscriptionPlan.updateMany(args)).count === 1;
    case "digital-products": {
      const { count } = await prisma.digitalProduct.updateMany({
        where: { id: planId, coverImagePath: previous },
        data: { coverImagePath: next },
      });
      if (count !== 1) return false;
      const product = await prisma.digitalProduct.findUnique({
        where: { id: planId },
        select: {
          consultantProfileId: true,
          slug: true,
          status: true,
          takenDownAt: true,
        },
      });
      if (product?.status === "PUBLISHED" && !product.takenDownAt) {
        purgeDigitalProductSurfaces(product);
      }
      return true;
    }
  }
}

/** The branding row is created on first write; the swap and its audit row commit together. */
async function swapOrgBranding(
  owner: Extract<ImageOwner, { target: "ORG_LOGO" | "ORG_BANNER" }>,
  previous: string | null,
  next: string | null,
  storagePath: string | null,
): Promise<boolean> {
  const asset = owner.target === "ORG_LOGO" ? "logo" : "banner";
  const column = owner.target === "ORG_LOGO" ? "logo" : "bannerImage";
  await prisma.orgBrandingProfile.upsert({
    where: { organizationId: owner.orgId },
    create: { organizationId: owner.orgId },
    update: {},
    select: { organizationId: true },
  });
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.orgBrandingProfile.updateMany({
      where: { organizationId: owner.orgId, [column]: previous },
      data: { [column]: next },
    });
    if (count !== 1) return false;
    await tx.orgAuditLog.create({
      data: {
        organizationId: owner.orgId,
        actorMembershipId: owner.memberId,
        category: "SETTINGS",
        action: AUDIT_ACTIONS.SETTINGS.SETTINGS_CHANGED,
        description: `Organization ${asset} ${next ? "updated" : "removed"}`,
        details: next
          ? { asset, storagePath, fileUrl: next }
          : { asset, removed: true },
      },
    });
    return true;
  });
}

// ---------------------------------------------------------------------------
// The three operations the routes expose.
// ---------------------------------------------------------------------------

/** Mints a single-use signed upload URL into staging; `path` is the key the object is published at. */
export async function createImageUpload(
  owner: ImageOwner,
  file: { mimeType: string; sizeBytes: number },
): Promise<
  | ImageResult<{
      path: string;
      signedUrl: string;
      token: string;
      mimeType: string;
    }>
  | ImageRefusal
> {
  const policy: ImageTargetPolicy = IMAGE_TARGET_POLICY[owner.target];
  if (!policy.mimeTypes.includes(file.mimeType)) {
    return { ok: false, code: "IMAGE_TYPE_UNSUPPORTED" };
  }
  if (file.sizeBytes > policy.maxBytes) {
    return { ok: false, code: "IMAGE_TOO_LARGE" };
  }
  if (
    !supabaseAdmin ||
    !(await ensureBucketExists(UPLOAD_STAGING_BUCKET)) ||
    !(await ensureBucketExists(policy.bucket))
  ) {
    return { ok: false, code: "STORAGE_UNAVAILABLE" };
  }
  const mimeType = normalizeImageMime(file.mimeType);
  const path = `${imageFolder(owner)}/${generateStorageFileName(mimeType)}`;
  const { data, error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .createSignedUploadUrl(stagingKey(policy.bucket, path), { upsert: false });
  if (error || !data?.signedUrl) {
    reportSentryError(error ?? new Error("No signed upload URL"), {
      subsystem: "storage",
      op: "createImageUpload",
    });
    return { ok: false, code: "STORAGE_UNAVAILABLE" };
  }
  return {
    ok: true,
    path,
    signedUrl: data.signedUrl,
    token: data.token,
    mimeType,
  };
}

async function discard(bucket: string, path: string): Promise<void> {
  await deleteAsset(bucket, path).catch(() => false);
}

// Storage answers 409 ResourceAlreadyExists when a copy's destination key is taken.
const destinationExistsSchema = z.union([
  z.object({ status: z.literal(409) }),
  z.object({ statusCode: z.literal("409") }),
  z.object({ code: z.literal("ResourceAlreadyExists") }),
]);

/** Copies a checked staged object to its public key; a key an earlier attempt already copied counts. */
async function publishStaged(
  bucket: ImageBucket,
  path: string,
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  const { error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .copy(stagingKey(bucket, path), path, { destinationBucket: bucket });
  if (!error || destinationExistsSchema.safeParse(error).success) return true;
  reportSentryError(error, {
    subsystem: "storage",
    op: "commitImageUpload.copy",
  });
  return false;
}

/** A previous object that could not be removed stays for the orphan sweep; reported once. */
async function removePrevious(owner: ImageOwner, path: string): Promise<void> {
  if (await deleteAsset(bucketOf(owner), path)) return;
  reportSentryMessage("Previous image object was not removed", {
    subsystem: "storage",
    op: "commitImageUpload",
    level: "warning",
    tags: { target: owner.target },
    extra: { bucket: bucketOf(owner), path },
  });
}

/**
 * Commits a staged object: it must be a key this module minted in the
 * subject's folder, its first bytes must match its type and its size the cap.
 * A refused staged object is deleted; a published one is never deleted here.
 */
export async function commitImageUpload(
  owner: ImageOwner,
  path: string,
): Promise<ImageResult<{ url: string }> | ImageRefusal> {
  const bucket = bucketOf(owner);
  const policy = IMAGE_TARGET_POLICY[owner.target];
  const declared = declaredMimeOf(owner, path);
  if (!declared) return { ok: false, code: "IMAGE_PATH_INVALID" };

  const url = publicImageUrl(bucket, path);
  const previous = await readColumn(owner);
  if (previous === url) return { ok: false, code: "IMAGE_ALREADY_COMMITTED" };

  const staged = stagingKey(bucket, path);
  const stored = await readStoredObjectHead(UPLOAD_STAGING_BUCKET, staged);
  if (!stored.ok) {
    // A missing object proves nothing is there to delete; a timeout keeps it for a retry.
    return {
      ok: false,
      code:
        stored.code === "STORAGE_MISSING"
          ? "IMAGE_NOT_UPLOADED"
          : "STORAGE_UNAVAILABLE",
    };
  }
  if (stored.size <= 0 || stored.size > policy.maxBytes) {
    await discard(UPLOAD_STAGING_BUCKET, staged);
    return { ok: false, code: "IMAGE_TOO_LARGE" };
  }
  if (!declaredMimeMatchesBytes(declared, stored.head)) {
    await discard(UPLOAD_STAGING_BUCKET, staged);
    return { ok: false, code: "IMAGE_CONTENT_MISMATCH" };
  }
  // A failed copy keeps the staged object so a retry can publish it.
  if (!(await publishStaged(bucket, path))) {
    return { ok: false, code: "STORAGE_UNAVAILABLE" };
  }

  if (!(await swapColumn(owner, previous, url, path))) {
    // A loser deletes nothing: a retry of this key may have just won. The sweeps own both copies.
    return {
      ok: false,
      code:
        (await readColumn(owner)) === url
          ? "IMAGE_ALREADY_COMMITTED"
          : "IMAGE_CHANGED",
    };
  }

  await discard(UPLOAD_STAGING_BUCKET, staged);
  const previousPath = ownedPathOf(owner, previous);
  if (previousPath) await removePrevious(owner, previousPath);
  return { ok: true, url };
}

/**
 * Deletes the object the column names, then clears the column by
 * compare-and-swap. A failed object delete keeps the column so it can be retried.
 */
export async function removeImage(
  owner: ImageOwner,
): Promise<ImageResult<{ removed: boolean }> | ImageRefusal> {
  const current = await readColumn(owner);
  if (!current) return { ok: true, removed: false };
  const path = ownedPathOf(owner, current);
  if (path && !(await deleteAsset(bucketOf(owner), path))) {
    return { ok: false, code: "STORAGE_UNAVAILABLE" };
  }
  if (!(await swapColumn(owner, current, null, null))) {
    return { ok: false, code: "IMAGE_CHANGED" };
  }
  return { ok: true, removed: true };
}
