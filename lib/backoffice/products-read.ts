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
import { searchId } from "@/schemas/common/id";
import {
  OPEN_PRODUCT_REPORT_WHERE,
  REPORTED_PRODUCT_WHERE,
} from "./queue-predicates";
import type { PersonLike } from "./person";
import { DEFAULT_PRODUCT_VIEW, PRODUCT_VIEWS } from "./product-list-schema";

export const PRODUCTS_PAGE_SIZE = 50;
/** The detail view's file-version and report lists each show at most this many rows, newest first. */
export const PRODUCT_DETAIL_LIMIT = 100;

const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
const optionalEnum = <T extends Record<string, string>>(values: T) =>
  z.preprocess(first, z.nativeEnum(values).optional().catch(undefined));

/**
 * `?q`, `?view`, `?status` and `?category`. An unknown status or category is no
 * filter; a missing or unknown view is the queue of products with an open report.
 */
export const productFiltersSchema = z.object({
  q: z.preprocess(
    first,
    z
      .string()
      .trim()
      .max(200)
      .optional()
      .catch(undefined)
      .transform((q) => q || undefined),
  ),
  view: z.preprocess(first, z.enum(PRODUCT_VIEWS).catch(DEFAULT_PRODUCT_VIEW)),
  status: optionalEnum(DigitalProductStatus),
  category: optionalEnum(DigitalProductCategory),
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
  if (filters.view === "reported") {
    and.push(REPORTED_PRODUCT_WHERE);
  }
  if (filters.view === "takenDown") and.push({ takenDownAt: { not: null } });
  if (filters.view === "reviewReported") {
    and.push({
      reviews: { some: { reportedAt: { not: null }, reportResolvedAt: null } },
    });
  }
  if (filters.q) {
    // An id matches exactly and only when the text is id-shaped; names match anywhere.
    const id = searchId(filters.q);
    const contains = { contains: filters.q, mode: "insensitive" } as const;
    and.push({
      OR: [
        ...(id ? [{ id }] : []),
        { title: contains },
        { expertProfile: { user: { name: contains } } },
        { organization: { name: contains } },
      ],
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

/** A list row: the reported view also says when its longest-waiting open report was filed. */
export interface BackofficeProductRow extends BackofficeProduct {
  oldestOpenReportAt: Date | null;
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

type ProductsDb = Pick<PrismaLike, "digitalProduct" | "digitalProductReport">;
interface ProductsPage {
  rows: BackofficeProductRow[];
  total: number;
  page: number;
}

/** The reported queue: the product whose open report has waited longest comes first. */
async function readReportedProducts(
  where: Prisma.DigitalProductWhereInput,
  page: number,
  db: ProductsDb,
): Promise<ProductsPage> {
  const [total, waiting] = await Promise.all([
    db.digitalProduct.count({ where }),
    db.digitalProductReport.groupBy({
      by: ["productId"],
      where: { ...OPEN_PRODUCT_REPORT_WHERE, product: where },
      _min: { createdAt: true },
      orderBy: [{ _min: { createdAt: "asc" } }, { productId: "asc" }],
      skip: (page - 1) * PRODUCTS_PAGE_SIZE,
      take: PRODUCTS_PAGE_SIZE,
    }),
  ]);
  if (waiting.length === 0) return { rows: [], total, page };
  const found = await db.digitalProduct.findMany({
    where: { id: { in: waiting.map((group) => group.productId) } },
    select: SUMMARY_SELECT,
    relationLoadStrategy: "join",
  });
  const byId = new Map(found.map((row) => [row.id, row]));
  const rows = waiting.flatMap((group) => {
    const row = byId.get(group.productId);
    return row
      ? [{ ...summaryOf(row), oldestOpenReportAt: group._min.createdAt }]
      : [];
  });
  return { rows, total, page };
}

/**
 * One page of products. The reported view is ordered by its oldest open
 * report; every other view shows the most recently changed first.
 */
export async function readProducts(
  { filters, page }: { filters: ProductFilters; page: number },
  db: ProductsDb = prisma,
): Promise<ProductsPage> {
  const where = productsWhere(filters);
  if (filters.view === "reported") {
    return readReportedProducts(where, page, db);
  }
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
  return {
    rows: found.map((row) => ({ ...summaryOf(row), oldestOpenReportAt: null })),
    total,
    page,
  };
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
  /** Whether a video file may be downloaded as well as played. */
  allowVideoDownload: boolean;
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
        allowVideoDownload: true,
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
  const {
    assets,
    reports,
    reviews,
    takedownReason,
    allowVideoDownload,
    publishedAt,
    createdAt,
  } = row;
  return {
    ...summaryOf({ ...row, assets: current }),
    takedownReason,
    allowVideoDownload,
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
