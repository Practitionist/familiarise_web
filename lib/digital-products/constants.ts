import type { DigitalProductCategory } from "@prisma/client";
import { goLibraryHref } from "@/lib/dashboard/go";

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const DIGITAL_PRODUCT_MAX_FILES = 20;
/** Sections per product; a product holds at most 20 files, so never more headings than files. */
export const DIGITAL_PRODUCT_MAX_SECTIONS = 20;

interface DigitalProductCaps {
  /** One file; the column's CHECK `digital_product_asset_size_cap` allows up to 2 GiB. */
  fileBytes: number;
  totalBytes: number;
  files: number;
  /** "250 MB", for messages. */
  fileLabel: string;
  totalLabel: string;
}

const FILE_CAPS: DigitalProductCaps = {
  fileBytes: 250 * MB,
  totalBytes: GB,
  files: DIGITAL_PRODUCT_MAX_FILES,
  fileLabel: "250 MB",
  totalLabel: "1 GB",
};
const VIDEO_CAPS: DigitalProductCaps = {
  fileBytes: 2 * GB,
  totalBytes: 10 * GB,
  files: DIGITAL_PRODUCT_MAX_FILES,
  fileLabel: "2 GB",
  totalLabel: "10 GB",
};

/** The largest file any product takes: a video's 2 GiB, the multipart ceiling. */
export const DIGITAL_PRODUCT_MAX_UPLOAD_BYTES = VIDEO_CAPS.fileBytes;

/** A VIDEO product holds up to 20 files, 2 GiB each and 10 GiB in all; every other category 250 MB and 1 GB. */
export function digitalProductCaps(
  category: DigitalProductCategory,
): DigitalProductCaps {
  return category === "VIDEO" ? VIDEO_CAPS : FILE_CAPS;
}

/** The per-file cap a file of this type is checked against on commit; only MP4 is a video. */
export function maxFileBytesFor(mimeType: string): number {
  return (mimeType === "video/mp4" ? VIDEO_CAPS : FILE_CAPS).fileBytes;
}

/** Files above this go up in resumable parts; smaller ones in one create-only PUT. */
export const DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES = 100 * MB;
/** Razorpay's ₹1 order floor; CHECK `digital_product_price_free_or_min_paid` enforces free or at least this. */
export const DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE = 100;
/** A struck-through earlier price is the lowest of this many days before a reduction, which the publication must span. */
export const PRIOR_PRICE_LOOKBACK_DAYS = 30;
/** Days a struck-through earlier price stays shown after the reduction. */
export const STRUCK_PRICE_SHOWN_DAYS = 30;
/** Newest price rows a public reader loads; a history cut short before the window shows no struck price. */
export const PRICE_HISTORY_READ_LIMIT = 50;

/** Lifetime of the presigned PUT a creator uploads one file with. */
export const DIGITAL_PRODUCT_UPLOAD_URL_TTL_SECONDS = 15 * 60;
/** Lifetime of the presigned GET a buyer downloads one file with. */
export const DIGITAL_PRODUCT_DOWNLOAD_URL_TTL_SECONDS = 300;

export const ZIP_LIMITS = {
  maxEntries: 1000,
  maxTotalUncompressedBytes: 500 * 1024 * 1024,
  maxEntryRatio: 100,
  /** Entries smaller than this cannot hold a bomb, so the ratio rule skips them. */
  ratioFloorBytes: 1024 * 1024,
  /** The EOCD sits in the last 22 bytes plus a comment of at most 64 KiB. */
  eocdSearchBytes: 22 + 0xffff,
  /** 1,000 entries with generous names and extras fit well inside this. */
  maxCentralDirectoryBytes: 4 * 1024 * 1024,
  /** Bit-3 entries are read (stored scanned, DEFLATE inflated); their compressed total is capped here. */
  maxDeepScanCompressedBytes: 64 * 1024 * 1024,
  /** A document's part lists are read whole. Each link in a workbook adds about 180 bytes, so this holds some 45,000. */
  maxPartListBytes: 8 * 1024 * 1024,
} as const;

interface AllowedMime {
  extension: string;
  categories: readonly DigitalProductCategory[];
  /** A ZIP container whose central directory is inspected on commit. */
  zipContainer?: "archive" | "document";
}

export const DIGITAL_PRODUCT_CATEGORY_LABEL: Record<
  DigitalProductCategory,
  string
> = {
  DOCUMENT: "Document",
  TEMPLATE: "Template",
  ARCHIVE: "ZIP bundle",
  IMAGE: "Images",
  AUDIO: "Audio",
  VIDEO: "Video",
};

/** The categories a creator can choose and a listing can be filtered by. */
export const SELECTABLE_DIGITAL_PRODUCT_CATEGORIES = [
  "DOCUMENT",
  "TEMPLATE",
  "ARCHIVE",
  "IMAGE",
  "AUDIO",
  "VIDEO",
] as const satisfies readonly DigitalProductCategory[];

const TEXT_CATEGORIES = ["DOCUMENT", "TEMPLATE"] as const;

/** Every MIME a product file may carry. SVG (executable markup) is excluded; MP4 video fits only VIDEO, which takes nothing else. */
export const DIGITAL_PRODUCT_MIME_TYPES = {
  "application/pdf": { extension: "pdf", categories: TEXT_CATEGORIES },
  "application/epub+zip": {
    extension: "epub",
    categories: TEXT_CATEGORIES,
    zipContainer: "document",
  },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
    extension: "docx",
    categories: TEXT_CATEGORIES,
    zipContainer: "document",
  },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {
    extension: "xlsx",
    categories: TEXT_CATEGORIES,
    zipContainer: "document",
  },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": {
    extension: "pptx",
    categories: TEXT_CATEGORIES,
    zipContainer: "document",
  },
  "text/plain": { extension: "txt", categories: TEXT_CATEGORIES },
  "text/csv": { extension: "csv", categories: TEXT_CATEGORIES },
  "text/markdown": { extension: "md", categories: TEXT_CATEGORIES },
  "application/zip": {
    extension: "zip",
    categories: ["ARCHIVE", "TEMPLATE"],
    zipContainer: "archive",
  },
  "image/png": { extension: "png", categories: ["IMAGE", "TEMPLATE"] },
  "image/jpeg": { extension: "jpg", categories: ["IMAGE", "TEMPLATE"] },
  "image/webp": { extension: "webp", categories: ["IMAGE", "TEMPLATE"] },
  "audio/mpeg": { extension: "mp3", categories: ["AUDIO"] },
  "audio/mp4": { extension: "m4a", categories: ["AUDIO"] },
  "audio/wav": { extension: "wav", categories: ["AUDIO"] },
  "video/mp4": { extension: "mp4", categories: ["VIDEO"] },
} as const satisfies Record<string, AllowedMime>;

/** The one playable type: an H.264/AAC MP4, checked by the MP4 probe on commit. */
const DIGITAL_PRODUCT_VIDEO_MIME = "video/mp4";

export function isDigitalProductVideo(mimeType: string): boolean {
  return mimeType === DIGITAL_PRODUCT_VIDEO_MIME;
}

/** "1 h 5 min", "12 min", "45 s"; null when the length is unknown. */
export function formatRunningTime(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export type DigitalProductMimeType = keyof typeof DIGITAL_PRODUCT_MIME_TYPES;

export function isDigitalProductMime(
  mimeType: string,
): mimeType is DigitalProductMimeType {
  return Object.hasOwn(DIGITAL_PRODUCT_MIME_TYPES, mimeType);
}

export function mimePolicy(mimeType: DigitalProductMimeType): AllowedMime {
  return DIGITAL_PRODUCT_MIME_TYPES[mimeType];
}

/**
 * R2 object key, fresh for every upload and written once; the extension comes
 * from the MIME, never from the uploader's name.
 */
export function digitalProductAssetKey(params: {
  productId: string;
  lineageId: string;
  assetId: string;
  mimeType: DigitalProductMimeType;
}): string {
  const { extension } = DIGITAL_PRODUCT_MIME_TYPES[params.mimeType];
  return `products/${params.productId}/${params.lineageId}/${params.assetId}.${extension}`;
}

export const DIGITAL_PRODUCT_KEY_PREFIX = "products/";

const EXTENSION_MIME = new Map<string, DigitalProductMimeType>([
  ["jpeg", "image/jpeg"],
]);
for (const mime of Object.keys(DIGITAL_PRODUCT_MIME_TYPES)) {
  if (isDigitalProductMime(mime)) {
    EXTENSION_MIME.set(DIGITAL_PRODUCT_MIME_TYPES[mime].extension, mime);
  }
}

/**
 * The allowed MIME for a browser-picked file: its extension decides, since
 * browsers report `.md`, `.csv` and `.m4a` inconsistently or not at all.
 */
export function resolveDigitalProductMime(
  fileName: string,
  browserType: string,
): DigitalProductMimeType | null {
  const ext = fileName.includes(".")
    ? fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase()
    : "";
  const byExtension = EXTENSION_MIME.get(ext);
  if (byExtension) return byExtension;
  return isDigitalProductMime(browserType) ? browserType : null;
}

/** Whether a file of this MIME may go into a product of this category. */
export function mimeFitsCategory(
  mimeType: DigitalProductMimeType,
  category: DigitalProductCategory,
): boolean {
  return DIGITAL_PRODUCT_MIME_TYPES[mimeType].categories.some(
    (c) => c === category,
  );
}

/** The file-picker `accept` list for one category. */
export function digitalProductAcceptAttr(
  category: DigitalProductCategory,
): string {
  return Object.keys(DIGITAL_PRODUCT_MIME_TYPES)
    .filter(isDigitalProductMime)
    .filter((mime) => mimeFitsCategory(mime, category))
    .flatMap((mime) => [mime, `.${DIGITAL_PRODUCT_MIME_TYPES[mime].extension}`])
    .join(",");
}

/** The file extensions a category takes, for messages: "PDF, EPUB, DOCX". */
export function allowedExtensionsFor(
  category: DigitalProductCategory,
): string[] {
  return Object.keys(DIGITAL_PRODUCT_MIME_TYPES)
    .filter(isDigitalProductMime)
    .filter((mime) => mimeFitsCategory(mime, category))
    .map((mime) => DIGITAL_PRODUCT_MIME_TYPES[mime].extension.toUpperCase());
}

/** "The Document category takes PDF, EPUB, … files." */
export function categoryFileRule(category: DigitalProductCategory): string {
  return `The ${DIGITAL_PRODUCT_CATEGORY_LABEL[category]} category takes ${allowedExtensionsFor(category).join(", ")} files.`;
}

/** What an owner sees wherever a buyer would buy or claim their own product. */
export function ownProductNotice(free: boolean): string {
  return `This is your own product — buyers will see ${free ? "a Get for free" : "a Buy"} button here.`;
}

/** The buyer's Library › Digital products; null when they have no personal dashboard yet. */
export function digitalProductLibraryHref(user: {
  learnerProfileId?: string | null;
  expertProfileId?: string | null;
}): string | null {
  return user.learnerProfileId || user.expertProfileId
    ? goLibraryHref("purchases")
    : null;
}

/** The one review reminder goes this many days after a buyer first opened the product, at the earliest… */
export const REVIEW_REMINDER_MIN_DAYS = 5;
/** …and never later than this, so an older purchase is never reminded. */
export const REVIEW_REMINDER_MAX_DAYS = 30;

/** Next data-cache tag of the public products listing. */
export const PUBLIC_PRODUCTS_TAG = "digital-products";
