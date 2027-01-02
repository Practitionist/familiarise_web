import { z } from "zod";
import {
  contentFingerprintSchema,
  uploadSessionSchema,
} from "@/lib/storage/multipart-contract";
import {
  DIGITAL_PRODUCT_MAX_FILES,
  DIGITAL_PRODUCT_MAX_SECTIONS,
  DIGITAL_PRODUCT_MAX_UPLOAD_BYTES,
  DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES,
  DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE,
  SELECTABLE_DIGITAL_PRODUCT_CATEGORIES,
  isDigitalProductMime,
  type DigitalProductMimeType,
} from "@/lib/digital-products/constants";

/** ₹5,00,000 ceiling on a single file sale. */
const MAX_PRICE_PAISE = 50_000_000;

/** The one wording of the price rule, for the editor and the API alike. */
export const DIGITAL_PRODUCT_PRICE_RULE = "Free (₹0), or at least ₹1";

/** The cover is written only by the image commit route, so it always names a plan-images object. */
const productFields = {
  title: z.string().trim().min(3).max(120),
  subtitle: z.string().trim().max(200).nullable().optional(),
  description: z.string().trim().min(10).max(10_000),
  category: z.enum(SELECTABLE_DIGITAL_PRODUCT_CATEGORIES),
  pricePaise: z
    .number()
    .int()
    .min(0)
    .max(MAX_PRICE_PAISE)
    .refine((p) => p === 0 || p >= DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE, {
      message: DIGITAL_PRODUCT_PRICE_RULE,
    }),
};

export const createDigitalProductSchema = z.object(productFields).strict();

export const updateDigitalProductSchema = z
  .object({
    ...productFields,
    previewAssetId: z.string().min(1).nullable(),
    /** A VIDEO product's buyers may download its files as well as play them. */
    allowVideoDownload: z.boolean(),
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "Nothing to update",
  });

const mimeTypeSchema = z.custom<DigitalProductMimeType>(
  (value) => typeof value === "string" && isDigitalProductMime(value),
  { message: "Unsupported file type" },
);

export const assetUploadRequestSchema = z
  .object({
    // Postgres text cannot hold NUL; any other character is a valid file name.
    fileName: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((name) => !name.includes("\u0000")),
    mimeType: mimeTypeSchema,
    // The category's own per-file cap is checked under the product row lock.
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(DIGITAL_PRODUCT_MAX_UPLOAD_BYTES),
    contentFingerprint: contentFingerprintSchema.optional(),
  })
  .strict()
  .refine(
    (b) =>
      b.sizeBytes <= DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES ||
      b.contentFingerprint !== undefined,
    {
      message: "A multipart file names its content fingerprint",
      path: ["contentFingerprint"],
    },
  );

/** What upload-url and replace answer: a single create-only PUT, or a multipart session for a file over 100 MB. */
export const assetUploadResponseSchema = z.object({
  data: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("single"),
      assetId: z.string(),
      uploadUrl: z.string().url(),
      headers: z.record(z.string(), z.string()),
    }),
    z.object({
      kind: z.literal("multipart"),
      assetId: z.string(),
      session: uploadSessionSchema,
    }),
  ]),
});
export type AssetUploadResponse = z.infer<typeof assetUploadResponseSchema>;

/** What the commit route answers for an upload it has judged or found settled. */
export const assetCommitResponseSchema = z.object({
  data: z.object({
    status: z.enum(["PENDING", "VERIFIED", "REJECTED", "SUPERSEDED"]),
    reason: z.string().nullable(),
  }),
});

/** The play route's answer: an inline presigned GET and when it stops working. */
export const assetPlaybackSchema = z.object({
  url: z.string().url(),
  expiresAt: z.string().datetime(),
});
export type AssetPlayback = z.infer<typeof assetPlaybackSchema>;

/** A paid purchase carries the buyer's acknowledgement that first access ends the refund window. */
export const purchaseDigitalProductSchema = z
  .object({
    refundWindowAcknowledged: z.literal(true),
    /** The total on the Buy button, in paise; a higher price is refused. A page opened before this was sent names none. */
    shownTotalPaise: z.number().int().nonnegative().optional(),
  })
  .strict();
export type PurchaseDigitalProductBody = z.infer<
  typeof purchaseDigitalProductSchema
>;

export const reorderAssetsSchema = z
  .object({
    assetIds: z
      .array(z.string().min(1))
      .min(1)
      .max(DIGITAL_PRODUCT_MAX_FILES)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "Duplicate asset ids",
      }),
  })
  .strict();

/** A section's title, for creating and renaming it. */
export const productSectionTitleSchema = z
  .object({ title: z.string().trim().min(1).max(120) })
  .strict();
export type ProductSectionTitleBody = z.infer<typeof productSectionTitleSchema>;

export const reorderProductSectionsSchema = z
  .object({
    sectionIds: z
      .array(z.string().min(1))
      .min(1)
      .max(DIGITAL_PRODUCT_MAX_SECTIONS)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "Duplicate section ids",
      }),
  })
  .strict();
export type ReorderProductSectionsBody = z.infer<
  typeof reorderProductSectionsSchema
>;

/** Puts a file in a section of its product, or in none. */
export const moveAssetSectionSchema = z
  .object({ sectionId: z.string().min(1).nullable() })
  .strict();
export type MoveAssetSectionBody = z.infer<typeof moveAssetSectionSchema>;

export const reportDigitalProductSchema = z
  .object({ reason: z.string().trim().min(10).max(2000) })
  .strict();
