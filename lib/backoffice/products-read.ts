import {
  DigitalProductAssetStatus,
  DigitalProductCategory,
  DigitalProductPurchaseStatus,
  DigitalProductStatus,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

import { DIGITAL_PRODUCT_MAX_FILES } from "@/lib/digital-products/constants";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { OPEN_PRODUCT_REPORT_WHERE } from "./queue-predicates";
import type { PersonLike } from "./person";

export const PRODUCTS_PAGE_SIZE = 50;
/** The detail view's file-version and report lists each show at most this many rows, newest first. */
export const PRODUCT_DETAIL_LIMIT = 100;

const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
const optionalEnum = <T extends Record<string, string>>(values: T) =>
  z.preprocess(first, z.nativeEnum(values).optional().catch(undefined));
const flag = z
  .preprocess(first, z.literal("1").optional().catch(undefined))
  .transform((v) => v === "1");

/** `?status`, `?category`, `?reported=1`, `?takenDown=1` and `?reviewReported=1`; an unknown value is no filter. */
export const productFiltersSchema = z.object({
  status: optionalEnum(DigitalProductStatus),
  category: optionalEnum(DigitalProductCategory),
  reported: flag,
  takenDown: flag,
  reviewReported: flag,
});
export type ProductFilters = z.infer<typeof productFiltersSchema>;

/** A product id from the URL; anything else is not a product. */
export const productIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export function productsWhere(
  filters: ProductFilters,
): Prisma.DigitalProductWhereInput {
  const and: Prisma.DigitalProductWhereInput[] = [];
  if (filters.status) and.push({ status: filters.status });
  if (filters.category) and.push({ category: filters.category });
  if (filters.reported) {
    and.push({ reports: { some: OPEN_PRODUCT_REPORT_WHERE } });
  }
  if (filters.takenDown) and.push({ takenDownAt: { not: null } });
  if (filters.reviewReported) {
    and.push({
      reviews: { some: { reportedAt: { not: null }, reportResolvedAt: null } },
    });
  }
  return and.length > 0 ? { AND: and } : {};
}

const PERSON = { id: true, name: true, email: true } as const;

// The current file set is the VERIFIED versions; no object key is read.
const CURRENT_FILES = {
  where: { status: DigitalProductAssetStatus.VERIFIED },
  select: { sizeBytes: true, durationSeconds: true },
  take: DIGITAL_PRODUCT_MAX_FILES,
} as const;

const SUMMARY_SELECT = {
  id: true,
  title: true,
  category: true,
  pricePaise: true,
  status: true,
  takenDownAt: true,
  expertProfile: { select: { user: { select: PERSON } } },
  organization: { select: { name: true } },
  assets: CURRENT_FILES,
  _count: {
    select: {
      purchases: {
        where: { status: DigitalProductPurchaseStatus.SUCCEEDED },
      },
      reports: { where: OPEN_PRODUCT_REPORT_WHERE },
    },
  },
} satisfies Prisma.DigitalProductSelect;

/** A summary row as the client returns it: money and sizes already numbers. */
interface SummaryRow {
  id: string;
  title: string;
  category: DigitalProductCategory;
  pricePaise: number;
  status: DigitalProductStatus;
  takenDownAt: Date | null;
  expertProfile: { user: PersonLike } | null;
  organization: { name: string } | null;
  assets: { sizeBytes: number; durationSeconds: number | null }[];
  _count: { purchases: number; reports: number };
}

/** One product as the back-office list shows it. */
export interface BackofficeProduct {
  id: string;
  title: string;
  /** The owning consultant's user; null for an organisation's product. */
  owner: PersonLike | null;
  organizationName: string | null;
  category: DigitalProductCategory;
  pricePaise: number;
  status: DigitalProductStatus;
  takenDownAt: Date | null;
  fileCount: number;
  totalBytes: number;
  /** Total running time of a video product's files; null for any other category. */
  videoSeconds: number | null;
  purchases: number;
  openReports: number;
}

function summaryOf(row: SummaryRow): BackofficeProduct {
  return {
    id: row.id,
    title: row.title,
    owner: row.expertProfile?.user ?? null,
    organizationName: row.organization?.name ?? null,
    category: row.category,
    pricePaise: row.pricePaise,
    status: row.status,
    takenDownAt: row.takenDownAt,
    fileCount: row.assets.length,
    totalBytes: row.assets.reduce((sum, a) => sum + a.sizeBytes, 0),
    videoSeconds:
      row.category === DigitalProductCategory.VIDEO
        ? row.assets.reduce((sum, a) => sum + (a.durationSeconds ?? 0), 0)
        : null,
    purchases: row._count.purchases,
    openReports: row._count.reports,
  };
}

/** One page of products, the most recently changed first. */
export async function readProducts(
  { filters, page }: { filters: ProductFilters; page: number },
  db: Pick<PrismaLike, "digitalProduct"> = prisma,
): Promise<{ rows: BackofficeProduct[]; total: number; page: number }> {
  const where = productsWhere(filters);
  const [total, found] = await Promise.all([
    db.digitalProduct.count({ where }),
    db.digitalProduct.findMany({
      where,
      select: SUMMARY_SELECT,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PRODUCTS_PAGE_SIZE,
      take: PRODUCTS_PAGE_SIZE,
      relationLoadStrategy: "join",
    }),
  ]);
  return { rows: found.map(summaryOf), total, page };
}

const FILE_SELECT = {
  id: true,
  originalName: true,
  mimeType: true,
  sizeBytes: true,
  durationSeconds: true,
  version: true,
  status: true,
  rejectReason: true,
  createdAt: true,
} satisfies Prisma.DigitalProductAssetSelect;

const REPORT_SELECT = {
  id: true,
  reason: true,
  createdAt: true,
  resolvedAt: true,
  reporter: { select: PERSON },
} satisfies Prisma.DigitalProductReportSelect;

// Staff see the whole review, its report and removal reasons included.
const REVIEW_SELECT = {
  id: true,
  rating: true,
  body: true,
  revisionNo: true,
  createdAt: true,
  replyBody: true,
  repliedAt: true,
  replyRemovedAt: true,
  reportReason: true,
  reportedAt: true,
  reportResolvedAt: true,
  removedAt: true,
  removalReason: true,
  buyer: { select: PERSON },
} satisfies Prisma.DigitalProductReviewSelect;

export type BackofficeProductReview = Prisma.DigitalProductReviewGetPayload<{
  select: typeof REVIEW_SELECT;
}>;

export interface BackofficeProductFile {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  version: number;
  status: DigitalProductAssetStatus;
  rejectReason: string | null;
  createdAt: Date;
}

export interface BackofficeProductReport {
  id: string;
  reason: string;
  createdAt: Date;
  resolvedAt: Date | null;
  reporter: PersonLike;
}

export interface BackofficeProductDetail extends BackofficeProduct {
  takedownReason: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  /** File versions by position, the newest version first, at most {@link PRODUCT_DETAIL_LIMIT} rows. */
  files: BackofficeProductFile[];
  /** Open and resolved reports, newest first, at most {@link PRODUCT_DETAIL_LIMIT}. */
  reports: BackofficeProductReport[];
  /**
   * Every review with an open report, oldest report first (at most {@link PRODUCT_DETAIL_LIMIT}),
   * then the newest other reviews, removed ones included (at most {@link PRODUCT_DETAIL_LIMIT}).
   */
  reviews: BackofficeProductReview[];
}

/**
 * One product with its files and reports, or null when no such product exists.
 * The totals come from their own read of the current files, which a long, capped version history cannot crowd out.
 */
export async function readProductDetail(
  id: string,
  db: Pick<
    PrismaLike,
    "digitalProduct" | "digitalProductAsset" | "digitalProductReview"
  > = prisma,
): Promise<BackofficeProductDetail | null> {
  const [row, current, reported] = await Promise.all([
    db.digitalProduct.findUnique({
      where: { id },
      select: {
        ...SUMMARY_SELECT,
        takedownReason: true,
        publishedAt: true,
        createdAt: true,
        assets: {
          select: FILE_SELECT,
          orderBy: [{ order: "asc" }, { version: "desc" }, { id: "asc" }],
          take: PRODUCT_DETAIL_LIMIT,
        },
        reports: {
          select: REPORT_SELECT,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: PRODUCT_DETAIL_LIMIT,
        },
        reviews: {
          select: REVIEW_SELECT,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: PRODUCT_DETAIL_LIMIT,
        },
      },
      relationLoadStrategy: "join",
    }),
    db.digitalProductAsset.findMany({
      where: { productId: id, ...CURRENT_FILES.where },
      select: CURRENT_FILES.select,
      take: CURRENT_FILES.take,
    }),
    // An open report stays actionable however many newer reviews there are.
    db.digitalProductReview.findMany({
      where: {
        productId: id,
        reportedAt: { not: null },
        reportResolvedAt: null,
      },
      select: REVIEW_SELECT,
      orderBy: [{ reportedAt: "asc" }, { id: "asc" }],
      take: PRODUCT_DETAIL_LIMIT,
    }),
  ]);
  if (!row) return null;
  const reportedIds = new Set(reported.map((review) => review.id));
  const { assets, reports, reviews, takedownReason, publishedAt, createdAt } =
    row;
  return {
    ...summaryOf({ ...row, assets: current }),
    takedownReason,
    publishedAt,
    createdAt,
    files: assets,
    reports,
    reviews: [
      ...reported,
      ...reviews.filter((review) => !reportedIds.has(review.id)),
    ],
  };
}
