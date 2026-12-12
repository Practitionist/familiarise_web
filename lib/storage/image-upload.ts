import "server-only";

import prisma, { type Tx } from "@/lib/prisma";
import {
  isUnerasedUser,
  lockUnerasedUserTx,
} from "@/lib/compliance/erasure/live-owner";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  purgeDigitalProductSurfaces,
  purgeExpertSurfaces,
  purgePlanSurfaces,
  purgeProgramSurfaces,
} from "@/lib/data/public-cache";
import { reportSentryMessage } from "@/lib/observability/report";
import {
  deleteAsset,
  generateStorageFileName,
} from "@/lib/supabase-storage-core";
import { declaredMimeMatchesBytes } from "./sniff-mime";
import {
  discardStaged,
  isKeyOfGrant,
  settlePublishedWrite,
  signStagedUpload,
  withStagedClaim,
  type PublishedCopy,
} from "./upload-staging";
import { profileFolder } from "./profile-folders";
import { publicObjectUrl, storagePathFromPublicUrl } from "./public-object-url";
import {
  coverFolder,
  IMAGE_TARGET_POLICY,
  normalizeImageMime,
  type ImageBucket,
  type ImageTargetPolicy,
  type ImageUploadErrorCode,
  type PlanImageType,
} from "./image-upload-policy";

/**
 * Presigned image upload and its commit. The browser PUTs bytes to the private
 * staging bucket under a fresh key; the commit checks a private claim copy's
 * bytes and size, copies the claim to a public key no earlier commit used, then swaps the
 * column by compare-and-swap and deletes the staged and previous objects only
 * after a won write. A retired public key therefore never becomes current again.
 */

/** An authorised image subject; every storage path is derived from it. */
export type ImageOwner =
  | { target: "AVATAR" | "DISPLAY_IMAGE"; userId: string }
  | { target: "CONSULTANT_COVER"; expertProfileId: string; userId: string }
  | {
      target: "PLAN_COVER";
      planType: PlanImageType;
      planId: string;
      /** Who is changing it; a commit is refused once they are erased. */
      userId: string;
    }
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
      return profileFolder("avatars", owner.userId);
    case "DISPLAY_IMAGE":
      return profileFolder("display", owner.userId);
    case "CONSULTANT_COVER":
      return profileFolder("covers", owner.expertProfileId);
    case "PLAN_COVER":
      return coverFolder(owner.planType, owner.planId);
    case "ORG_LOGO":
      return `logos/${owner.orgId}`;
    case "ORG_BANNER":
      return `banners/${owner.orgId}`;
  }
}

function bucketOf(owner: ImageOwner): ImageBucket {
  return IMAGE_TARGET_POLICY[owner.target].bucket;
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
      const profile = await prisma.expertProfile.findUnique({
        where: { id: owner.expertProfileId },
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
      return (await prisma.mentorshipPlan.findUnique(args))?.imageUrl ?? null;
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

/** "won" wrote `next`; "lost" found another value; "erased" found the owning user erased. */
type SwapOutcome = "won" | "lost" | "erased";

/**
 * A user-owned swap under the owner's row lock, so a commit never lands on an erased user.
 * A swap of the user's own row takes the write lock, so two swaps queue instead of deadlocking.
 */
async function swapForLiveUser(
  userId: string,
  lock: "share" | "write",
  swap: (tx: Tx) => Promise<{ count: number }>,
): Promise<SwapOutcome> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockUnerasedUserTx(tx, userId, lock))) return "erased";
    return (await swap(tx)).count === 1 ? "won" : "lost";
  });
}

/** Writes `next` only while the column still holds `previous`. */
async function swapColumn(
  owner: ImageOwner,
  previous: string | null,
  next: string | null,
  storagePath: string | null,
): Promise<SwapOutcome> {
  const outcome = (won: boolean): SwapOutcome => (won ? "won" : "lost");
  switch (owner.target) {
    case "AVATAR":
      return swapForLiveUser(owner.userId, "write", (tx) =>
        tx.user.updateMany({
          where: { id: owner.userId, image: previous, erasedAt: null },
          data: { image: next },
        }),
      );
    case "DISPLAY_IMAGE":
      return swapForLiveUser(owner.userId, "write", (tx) =>
        tx.user.updateMany({
          where: {
            id: owner.userId,
            profileDisplayImage: previous,
            erasedAt: null,
          },
          data: { profileDisplayImage: next },
        }),
      );
    case "CONSULTANT_COVER": {
      // The owner predicate rides in the same statement as the swap.
      const swapped = await swapForLiveUser(owner.userId, "share", (tx) =>
        tx.expertProfile.updateMany({
          where: {
            id: owner.expertProfileId,
            userId: owner.userId,
            coverImagePath: previous,
            user: { erasedAt: null },
          },
          data: { coverImagePath: next },
        }),
      );
      if (swapped === "won") purgeExpertSurfaces(owner.expertProfileId);
      return swapped;
    }
    case "PLAN_COVER": {
      const swapped = await swapForLiveUser(owner.userId, "share", (tx) =>
        swapPlanCover(tx, owner.planType, owner.planId, previous, next),
      );
      if (swapped === "won") {
        await purgeCoverSurfaces(owner.planType, owner.planId);
      }
      return swapped;
    }
    case "ORG_LOGO":
    case "ORG_BANNER":
      return outcome(await swapOrgBranding(owner, previous, next, storagePath));
  }
}

function swapPlanCover(
  tx: Tx,
  planType: PlanImageType,
  planId: string,
  previous: string | null,
  next: string | null,
): Promise<{ count: number }> {
  const args = {
    where: { id: planId, imageUrl: previous },
    data: { imageUrl: next },
  };
  switch (planType) {
    case "class-plans":
      return tx.classPlan.updateMany(args);
    case "webinar-plans":
      return tx.webinarPlan.updateMany(args);
    case "consultation-plans":
      return tx.consultationPlan.updateMany(args);
    case "subscription-plans":
      return tx.mentorshipPlan.updateMany(args);
    case "digital-products":
      return tx.digitalProduct.updateMany({
        where: { id: planId, coverImagePath: previous },
        data: { coverImagePath: next },
      });
  }
}

/** After the swap commits: clears the cached public pages that show the cover. */
async function purgeCoverSurfaces(
  planType: PlanImageType,
  planId: string,
): Promise<void> {
  switch (planType) {
    case "class-plans":
    case "webinar-plans": {
      const where = { id: planId };
      const select = { expertProfileId: true, organizationId: true };
      const owner =
        planType === "class-plans"
          ? await prisma.classPlan.findUnique({ where, select })
          : await prisma.webinarPlan.findUnique({ where, select });
      if (owner) await purgePlanSurfaces(owner);
      else purgeProgramSurfaces();
      return;
    }
    case "consultation-plans":
    case "subscription-plans":
      return;
    case "digital-products": {
      const product = await prisma.digitalProduct.findUnique({
        where: { id: planId },
        select: {
          expertProfileId: true,
          slug: true,
          status: true,
          takenDownAt: true,
          organization: { select: { slug: true } },
        },
      });
      if (product?.status === "PUBLISHED" && !product.takenDownAt) {
        purgeDigitalProductSurfaces(product);
      }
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
        actorOrgMembershipId: owner.memberId,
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

/** Mints a signed upload URL into staging; `path` is the key the object is published at. */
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
  const mimeType = normalizeImageMime(file.mimeType);
  const path = `${imageFolder(owner)}/${generateStorageFileName(mimeType)}`;
  const signed = await signStagedUpload(
    policy.bucket,
    path,
    "createImageUpload",
  );
  if (!signed) return { ok: false, code: "STORAGE_UNAVAILABLE" };
  return { ok: true, path, ...signed, mimeType };
}

/** A previous object that could not be removed stays for the orphan sweep; reported once. */
async function removePrevious(
  owner: ImageOwner,
  path: string,
  op: "commitImageUpload" | "removeImage",
): Promise<void> {
  if (await deleteAsset(bucketOf(owner), path)) return;
  reportSentryMessage("Previous image object was not removed", {
    subsystem: "storage",
    op,
    level: "warning",
    tags: { target: owner.target },
    extra: { bucket: bucketOf(owner), path },
  });
}

/**
 * Commits a staged object: it must be a key this module minted in the
 * subject's folder, and its claim's first bytes must match its type and its size the cap.
 * A refused staged object is deleted; only a losing commit deletes a public
 * copy, and only the one it made.
 */
export async function commitImageUpload(
  owner: ImageOwner,
  path: string,
): Promise<ImageResult<{ url: string }> | ImageRefusal> {
  const bucket = bucketOf(owner);
  const policy = IMAGE_TARGET_POLICY[owner.target];
  const declared = declaredMimeOf(owner, path);
  if (!declared) return { ok: false, code: "IMAGE_PATH_INVALID" };

  // Erasure purges a user's image folders; an erased owner gets no replay answer and keeps no staged object.
  if ("userId" in owner && !(await isUnerasedUser(owner.userId))) {
    await discardStaged(bucket, path);
    return { ok: false, code: "FORBIDDEN" };
  }
  const holdsGrant = (stored: string | null) =>
    isKeyOfGrant(ownedPathOf(owner, stored), path);
  const previous = await readColumn(owner);
  if (holdsGrant(previous)) {
    return { ok: false, code: "IMAGE_ALREADY_COMMITTED" };
  }

  const published = await withStagedClaim(
    bucket,
    path,
    "commitImageUpload",
    async (claim): Promise<{ copy: PublishedCopy } | ImageRefusal> => {
      const stored = await claim.readHead();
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
        await discardStaged(bucket, path);
        return { ok: false, code: "IMAGE_TOO_LARGE" };
      }
      if (!declaredMimeMatchesBytes(declared, stored.head)) {
        await discardStaged(bucket, path);
        return { ok: false, code: "IMAGE_CONTENT_MISMATCH" };
      }
      // A failed copy keeps the staged object so a retry can publish it.
      const copy = await claim.publish();
      return copy ? { copy } : { ok: false, code: "STORAGE_UNAVAILABLE" };
    },
  );
  if (!("copy" in published)) return published;
  const { copy } = published;

  const url = publicImageUrl(bucket, copy.key);
  // A lost swap deletes only this commit's public copy and keeps the staged object for a retry;
  // an erased owner wrote nothing and is refused, so its copy and staged object both go.
  const swapped = await settlePublishedWrite(
    copy,
    [],
    () => swapColumn(owner, previous, url, copy.key),
    (outcome) =>
      outcome === "won" ? "written" : outcome === "erased" ? "refused" : "lost",
  );
  if (swapped === "erased") return { ok: false, code: "FORBIDDEN" };
  if (swapped === "lost") {
    return {
      ok: false,
      code: holdsGrant(await readColumn(owner))
        ? "IMAGE_ALREADY_COMMITTED"
        : "IMAGE_CHANGED",
    };
  }

  const previousPath = ownedPathOf(owner, previous);
  if (previousPath) {
    await removePrevious(owner, previousPath, "commitImageUpload");
  }
  return { ok: true, url };
}

/**
 * Clears the column by compare-and-swap, then deletes the object it named.
 * IMAGE_CHANGED: the column moved since it was read and nothing was deleted.
 * A failed object delete is reported once and left to the orphan sweep.
 */
export async function removeImage(
  owner: ImageOwner,
): Promise<
  | ImageResult<{ removed: boolean }>
  | { ok: false; code: Extract<ImageUploadErrorCode, "IMAGE_CHANGED"> }
> {
  const current = await readColumn(owner);
  if (!current) return { ok: true, removed: false };
  if ((await swapColumn(owner, current, null, null)) !== "won") {
    return { ok: false, code: "IMAGE_CHANGED" };
  }
  const path = ownedPathOf(owner, current);
  if (path) await removePrevious(owner, path, "removeImage");
  return { ok: true, removed: true };
}
