import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import type { z } from "zod";
import type {
  DigitalProductCategory,
  DigitalProductStatus,
} from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { lockDigitalProductRow } from "@/lib/digital-products/product-lock";
import { requireApiAuth, requireOrgAccess } from "@/lib/auth-helpers";
import {
  abortR2MultipartUpload,
  createR2MultipartUpload,
  createR2PresignedPutUrl,
  R2_CREATE_ONLY_HEADER,
} from "@/lib/storage/r2-client";
import {
  insertProductAssetUploadTx,
  uploadView,
} from "@/lib/storage/multipart-upload";
import type { UploadSessionView } from "@/lib/storage/multipart-contract";
import {
  DIGITAL_PRODUCT_MAX_FILES,
  DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES,
  DIGITAL_PRODUCT_UPLOAD_URL_TTL_SECONDS,
  categoryFileRule,
  digitalProductAssetKey,
  digitalProductCaps,
  mimeFitsCategory,
  type DigitalProductMimeType,
} from "@/lib/digital-products/constants";
import { digitalProductsBucket } from "@/lib/digital-products/storage";
import { newId } from "@/lib/ids/new-id";

export interface OwnedProduct {
  id: string;
  /** Exactly one of these is set: the consultant or the organisation that owns it. */
  consultantProfileId: string | null;
  organizationId: string | null;
  organization: { slug: string } | null;
  slug: string;
  status: DigitalProductStatus;
  category: DigitalProductCategory;
  takenDownAt: Date | null;
}

export function jsonError(
  status: number,
  code: string,
  error: string,
  extra?: Record<string, unknown>,
) {
  return NextResponse.json({ error, code, ...extra }, { status });
}

/** Parse a JSON body through `schema`; a malformed body is a 400, never a throw. */
export async function parseBody<S extends z.ZodTypeAny>(
  request: Request,
  schema: S,
): Promise<
  { ok: true; data: z.infer<S> } | { ok: false; error: NextResponse }
> {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return {
      ok: false,
      error: NextResponse.json(
        {
          error: "Invalid request",
          code: "INVALID_INPUT",
          issues: parsed.error.issues,
        },
        { status: 400 },
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

const OWNED_PRODUCT_SELECT = {
  id: true,
  consultantProfileId: true,
  organizationId: true,
  organization: { select: { slug: true } },
  slug: true,
  status: true,
  category: true,
  takenDownAt: true,
} as const;

/** The organisation catalog's gates: writes as its write routes, reads as its list. */
const ORG_PRODUCT_GATES = {
  write: { permission: "catalog.manage", canHost: true, requireActive: true },
  read: { permission: "catalog.manage", canHost: true, readOnly: true },
} as const;

/**
 * Whether the signed-in user manages the organisation's products: an ACTIVE
 * member with `catalog.manage` through `requireOrgAccess`. A platform operator
 * is not admitted here; operators keep their own doors.
 */
export async function managesOrgProducts(
  organizationId: string,
  mode: "read" | "write",
): Promise<boolean> {
  const access = await requireOrgAccess(
    organizationId,
    ORG_PRODUCT_GATES[mode],
  );
  return !access.error && access.session.user.role !== "ADMIN";
}

/** Whether the signed-in user manages the product, for its read-only owner views (owner GET, download, play). */
export async function viewerManagesProduct(
  viewer: { consultantProfileId?: string | null },
  product: {
    consultantProfileId: string | null;
    organizationId: string | null;
  },
): Promise<boolean> {
  if (product.consultantProfileId) {
    return viewer.consultantProfileId === product.consultantProfileId;
  }
  return product.organizationId
    ? managesOrgProducts(product.organizationId, "read")
    : false;
}

const ORG_SUSPENDED_PRODUCT_WRITE =
  "This organization is suspended, so its products cannot be changed. Contact support to restore access.";

/**
 * The product, when the signed-in user manages it: its consultant, or a
 * catalog manager of its ACTIVE organisation (checked on every request). A
 * catalog manager of a suspended organisation gets 409; anyone else gets 404.
 */
export async function requireProductManager(
  productId: string,
): Promise<
  | { ok: true; product: OwnedProduct; userId: string }
  | { ok: false; error: NextResponse }
> {
  const auth = await requireApiAuth();
  if (auth.error) return { ok: false, error: auth.error };
  const userId = auth.session.user.id;
  const consultantProfileId = auth.session.user.consultantProfileId;
  const own = consultantProfileId
    ? await prisma.digitalProduct.findFirst({
        where: { id: productId, consultantProfileId },
        select: OWNED_PRODUCT_SELECT,
      })
    : null;
  if (own) return { ok: true, product: own, userId };
  const orgProduct = await prisma.digitalProduct.findFirst({
    where: {
      id: productId,
      consultantProfileId: null,
      organizationId: { not: null },
    },
    select: OWNED_PRODUCT_SELECT,
  });
  if (orgProduct?.organizationId) {
    if (await managesOrgProducts(orgProduct.organizationId, "write")) {
      return { ok: true, product: orgProduct, userId };
    }
    // Only a catalog manager (the read gate) learns that the organisation is suspended.
    const reader = await requireOrgAccess(
      orgProduct.organizationId,
      ORG_PRODUCT_GATES.read,
    );
    if (
      !reader.error &&
      reader.session.user.role !== "ADMIN" &&
      reader.org.status === "SUSPENDED"
    ) {
      return {
        ok: false,
        error: jsonError(409, "ORG_NOT_ACTIVE", ORG_SUSPENDED_PRODUCT_WRITE),
      };
    }
  }
  return {
    ok: false,
    error: jsonError(404, "NOT_FOUND", "Product not found"),
  };
}

/** A URL slug from the title plus a random suffix, so two titles never collide. */
export function productSlug(title: string): string {
  const base = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const suffix = randomBytes(4).toString("hex");
  return base ? `${base}-${suffix}` : suffix;
}

export type UploadRefusal =
  | "CATEGORY_MISMATCH"
  | "TAKEN_DOWN"
  | "TOO_MANY_FILES"
  | "FILE_TOO_LARGE"
  | "PRODUCT_TOO_LARGE"
  | "NOT_FOUND"
  | "STORAGE_UNAVAILABLE";

export interface UploadRefusalResult {
  ok: false;
  refusal: UploadRefusal;
  category?: DigitalProductCategory;
  /** Live (PENDING or VERIFIED) files, on TOO_MANY_FILES. */
  current?: number;
}

const UPLOAD_REFUSAL_MESSAGES: Record<UploadRefusal, string> = {
  CATEGORY_MISMATCH: "This file type does not fit the product's category",
  TAKEN_DOWN: "This product was taken down",
  TOO_MANY_FILES: `A product holds at most ${DIGITAL_PRODUCT_MAX_FILES} files`,
  FILE_TOO_LARGE: "This file is larger than the product's category allows",
  PRODUCT_TOO_LARGE: "The product's files would pass its total size limit",
  NOT_FOUND: "Product or verified file not found",
  STORAGE_UNAVAILABLE: "File storage is unavailable; try again shortly",
};

/** The 404/409/503 an upload or replace refusal answers with, its numbers included. */
export function uploadRefusalResponse(result: UploadRefusalResult) {
  const { refusal, category, current } = result;
  if (refusal === "CATEGORY_MISMATCH" && category) {
    return jsonError(409, refusal, categoryFileRule(category), { category });
  }
  if (refusal === "FILE_TOO_LARGE" && category) {
    const caps = digitalProductCaps(category);
    return jsonError(
      409,
      refusal,
      `A file in this product can be at most ${caps.fileLabel}`,
      { limit: caps.fileBytes },
    );
  }
  if (refusal === "PRODUCT_TOO_LARGE" && category) {
    const caps = digitalProductCaps(category);
    return jsonError(
      409,
      refusal,
      `A product holds at most ${caps.totalLabel} of files`,
      { limit: caps.totalBytes },
    );
  }
  if (refusal === "STORAGE_UNAVAILABLE") {
    return jsonError(503, refusal, UPLOAD_REFUSAL_MESSAGES[refusal]);
  }
  if (refusal === "TOO_MANY_FILES") {
    return jsonError(409, refusal, UPLOAD_REFUSAL_MESSAGES[refusal], {
      limit: DIGITAL_PRODUCT_MAX_FILES,
      current,
    });
  }
  return jsonError(
    refusal === "NOT_FOUND" ? 404 : 409,
    refusal,
    UPLOAD_REFUSAL_MESSAGES[refusal],
  );
}

/** Whether one more file fits the category's file, count and byte caps; `replacing` frees its own slot. */
async function checkUploadFits(
  tx: Tx,
  params: {
    productId: string;
    category: DigitalProductCategory;
    sizeBytes: number;
    replacing?: { id: string };
  },
): Promise<Omit<UploadRefusalResult, "ok"> | null> {
  const { productId, category, sizeBytes, replacing } = params;
  const caps = digitalProductCaps(category);
  if (sizeBytes > caps.fileBytes) {
    return { refusal: "FILE_TOO_LARGE", category };
  }
  const live = await tx.digitalProductAsset.findMany({
    where: { productId, status: { in: ["PENDING", "VERIFIED"] } },
    select: { id: true, sizeBytes: true },
  });
  const others = live.filter((a) => a.id !== replacing?.id);
  if (!replacing && others.length >= caps.files) {
    return { refusal: "TOO_MANY_FILES", current: live.length };
  }
  const total = others.reduce((sum, a) => sum + a.sizeBytes, 0);
  return total + sizeBytes > caps.totalBytes
    ? { refusal: "PRODUCT_TOO_LARGE", category }
    : null;
}

type ReservedUpload =
  | {
      kind: "single";
      assetId: string;
      uploadUrl: string;
      headers: Record<string, string>;
    }
  | { kind: "multipart"; assetId: string; session: UploadSessionView };

/** The lineage a new upload joins: its own id for a new file, the replaced file's otherwise (a lineage never changes). */
async function lineageFor(
  productId: string,
  assetId: string,
  replacesAssetId: string | undefined,
): Promise<string | null> {
  if (!replacesAssetId) return assetId;
  const replaced = await prisma.digitalProductAsset.findFirst({
    where: { id: replacesAssetId, productId },
    select: { lineageId: true },
  });
  return replaced?.lineageId ?? null;
}

/**
 * Check the category, takedown and caps and reserve a PENDING asset under the
 * product row lock. A file of 100 MB or less gets a create-only PUT to its
 * fresh key; a larger one gets a multipart session, inserted in the same
 * transaction, whose R2 upload is created before it (and aborted if the
 * reservation is refused). A replacement joins the replaced file's lineage at
 * the next version of every upload that lineage ever had.
 */
export async function reservePendingAsset(params: {
  product: OwnedProduct;
  uploadedById: string;
  fileName: string;
  mimeType: DigitalProductMimeType;
  sizeBytes: number;
  /** Required above the multipart threshold: the session signs parts only for this file. */
  contentFingerprint?: string;
  replacesAssetId?: string;
}): Promise<{ ok: true; upload: ReservedUpload } | UploadRefusalResult> {
  const { product, mimeType, sizeBytes, replacesAssetId } = params;
  const multipart = sizeBytes > DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES;
  const contentFingerprint = params.contentFingerprint ?? null;
  if (multipart && contentFingerprint === null) {
    throw new Error("A multipart product file needs its content fingerprint");
  }
  const assetId = newId();
  const lineageId = await lineageFor(product.id, assetId, replacesAssetId);
  if (!lineageId) return { ok: false, refusal: "NOT_FOUND" };
  const storageKey = digitalProductAssetKey({
    productId: product.id,
    lineageId,
    assetId,
    mimeType,
  });
  const bucket = digitalProductsBucket();
  let r2UploadId: string | null = null;
  if (multipart) {
    try {
      r2UploadId = await createR2MultipartUpload({
        key: storageKey,
        contentType: mimeType,
        bucket,
      });
    } catch {
      return { ok: false, refusal: "STORAGE_UNAVAILABLE" };
    }
  }
  const now = new Date();

  let reserved:
    { session: UploadSessionView | null } | Omit<UploadRefusalResult, "ok">;
  try {
    reserved = await prisma.$transaction(
      async (
        tx,
      ): Promise<
        { session: UploadSessionView | null } | Omit<UploadRefusalResult, "ok">
      > => {
        await lockDigitalProductRow(tx, product.id);
        // Re-read under the lock: a draft's category change serialises on the same row.
        const locked = await tx.digitalProduct.findUnique({
          where: { id: product.id },
          select: { category: true, takenDownAt: true },
        });
        if (!locked) return { refusal: "NOT_FOUND" };
        if (locked.takenDownAt) return { refusal: "TAKEN_DOWN" };
        if (!mimeFitsCategory(mimeType, locked.category)) {
          return { refusal: "CATEGORY_MISMATCH", category: locked.category };
        }
        const current = replacesAssetId
          ? await tx.digitalProductAsset.findFirst({
              where: {
                id: replacesAssetId,
                productId: product.id,
                lineageId,
                status: "VERIFIED",
              },
              select: {
                id: true,
                lineageId: true,
                order: true,
                sectionId: true,
              },
            })
          : null;
        if (replacesAssetId && !current) return { refusal: "NOT_FOUND" };
        const refusal = await checkUploadFits(tx, {
          productId: product.id,
          category: locked.category,
          sizeBytes,
          ...(current ? { replacing: current } : {}),
        });
        if (refusal) return refusal;

        let version = 1;
        let order: number;
        // A replacement keeps the replaced file's place: its order and its section.
        const sectionId = current?.sectionId ?? null;
        if (current) {
          const lineage = await tx.digitalProductAsset.aggregate({
            where: { lineageId: current.lineageId },
            _max: { version: true },
          });
          version = (lineage._max.version ?? 0) + 1;
          order = current.order;
        } else {
          const last = await tx.digitalProductAsset.findFirst({
            where: { productId: product.id },
            orderBy: { order: "desc" },
            select: { order: true },
          });
          order = (last?.order ?? -1) + 1;
        }
        await tx.digitalProductAsset.create({
          data: {
            id: assetId,
            productId: product.id,
            lineageId,
            storageKey,
            originalName: params.fileName,
            mimeType,
            sizeBytes,
            order,
            sectionId,
            version,
            status: "PENDING",
          },
        });
        if (!r2UploadId || contentFingerprint === null) {
          return { session: null };
        }
        const session = await insertProductAssetUploadTx(tx, {
          productAssetId: assetId,
          uploadedById: params.uploadedById,
          originalName: params.fileName,
          sizeBytes,
          contentFingerprint,
          storageKey,
          r2UploadId,
          now,
        });
        return { session: uploadView(session, []) };
      },
    );
  } catch (error) {
    if (r2UploadId)
      await abortR2MultipartUpload({
        key: storageKey,
        uploadId: r2UploadId,
        bucket,
      });
    throw error;
  }
  if ("refusal" in reserved) {
    // R2's lifecycle rule is the backstop if this abort fails.
    if (r2UploadId) {
      await abortR2MultipartUpload({
        key: storageKey,
        uploadId: r2UploadId,
        bucket,
      });
    }
    return { ok: false, ...reserved };
  }
  if (reserved.session) {
    return {
      ok: true,
      upload: { kind: "multipart", assetId, session: reserved.session },
    };
  }

  // The browser must send exactly these; content-length follows from the body.
  const headers = { "Content-Type": mimeType, ...R2_CREATE_ONLY_HEADER };
  const uploadUrl = createR2PresignedPutUrl({
    key: storageKey,
    bucket,
    contentType: mimeType,
    contentLength: sizeBytes,
    expiresInSeconds: DIGITAL_PRODUCT_UPLOAD_URL_TTL_SECONDS,
    createOnly: true,
  });
  return { ok: true, upload: { kind: "single", assetId, uploadUrl, headers } };
}
