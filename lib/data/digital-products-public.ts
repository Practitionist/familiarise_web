import "server-only";

import { cache } from "react";
import { unstable_cache } from "next/cache";
import type { DigitalProductCategory, Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { digitalProductDiscoverableWhere } from "@/lib/api/plans/visibility";
import { sellerOpensProductWhere } from "@/lib/digital-products/seller";
import {
  PRICE_HISTORY_READ_LIMIT,
  PUBLIC_PRODUCTS_TAG,
} from "@/lib/digital-products/constants";
import { lineageDisplayNames } from "@/lib/digital-products/lineage";
import type { ProductSectionHeading } from "@/lib/digital-products/sections";
import {
  struckPriceAt,
  struckPriceOffer,
  type RecordedPrice,
  type StruckPriceOffer,
} from "@/lib/digital-products/sale-price";
import { readProductRatings } from "@/lib/data/digital-product-reviews";
import type { ProductRating } from "@/lib/digital-products/review-display";
import {
  PRODUCTS_PER_PAGE,
  type ProductsQuery,
} from "@/lib/explore/products-query";

/**
 * Public digital product reads for the product page and the expert profile.
 * Listing metadata and file names only: storage keys never leave the server.
 */

export interface PublicProductCard {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  category: DigitalProductCategory;
  pricePaise: number;
  coverImagePath: string | null;
  fileCount: number;
  /** The recorded earlier price shown struck through after a reduction (`struckPricePaise`). */
  struckPricePaise: number | null;
  /** The star average and count of its live reviews; null before the first. */
  rating: ProductRating | null;
  /** When the struck price stops showing (ISO), so a cached page or an open tab drops it; null with no struck price. */
  struckUntil: string | null;
}

export interface PublicProductFile {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  /** A video's length; null for any other file. */
  durationSeconds: number | null;
  /** The section it is listed under; null for none. */
  sectionId: string | null;
}

/** Who sells a product: its expert, or the organisation that owns it. */
export interface ProductSeller {
  kind: "expert" | "organization";
  consultantProfileId: string | null;
  organizationId: string | null;
  name: string | null;
  image: string | null;
  headline: string | null;
  /** The seller's public page; null for an organisation without one. */
  href: string | null;
}

export interface PublicProduct extends Omit<PublicProductCard, "rating"> {
  description: string;
  publishedAt: Date | null;
  creator: ProductSeller;
  files: PublicProductFile[];
  /** Every section in order; the page shows only those holding a file. */
  sections: ProductSectionHeading[];
}

const SELLER_SELECT = {
  consultantProfile: {
    select: {
      id: true,
      headline: true,
      user: { select: { name: true, image: true } },
    },
  },
  organization: {
    select: {
      id: true,
      slug: true,
      name: true,
      isPublic: true,
      status: true,
      deletedAt: true,
      brandingProfile: { select: { logo: true } },
    },
  },
} as const satisfies Prisma.DigitalProductSelect;

type SellerRow = Prisma.DigitalProductGetPayload<{
  select: typeof SELLER_SELECT;
}>;

/** The seller a buyer sees; null for a row with no owner. */
function sellerOf({ consultantProfile, organization }: SellerRow) {
  if (consultantProfile) {
    return {
      kind: "expert",
      consultantProfileId: consultantProfile.id,
      organizationId: null,
      name: consultantProfile.user.name,
      image: consultantProfile.user.image,
      headline: consultantProfile.headline,
      href: `/explore/experts/${consultantProfile.id}`,
    } satisfies ProductSeller;
  }
  if (!organization) return null;
  // The organisation page lists only public, ACTIVE, undeleted organisations.
  const listed =
    organization.isPublic &&
    organization.status === "ACTIVE" &&
    organization.deletedAt === null;
  return {
    kind: "organization",
    consultantProfileId: null,
    organizationId: organization.id,
    name: organization.name,
    image: organization.brandingProfile?.logo ?? null,
    headline: null,
    href: listed
      ? `/explore/enterprise/organisations/${organization.slug}`
      : null,
  } satisfies ProductSeller;
}

const VERIFIED = { status: "VERIFIED" } as const;

/** The newest recorded prices, which the struck-through earlier price is read from. */
const PRICE_HISTORY_SELECT = {
  priceChanges: {
    orderBy: [{ effectiveFrom: "desc" }, { id: "desc" }],
    take: PRICE_HISTORY_READ_LIMIT,
    select: { pricePaise: true, effectiveFrom: true },
  },
} as const satisfies Prisma.DigitalProductSelect;

function struckOfferOf(row: {
  pricePaise: number;
  publishedAt: Date | null;
  priceChanges: RecordedPrice[];
}): StruckPriceOffer | null {
  return struckPriceOffer({
    publishedAt: row.publishedAt,
    currentPricePaise: row.pricePaise,
    changes: [...row.priceChanges].reverse(),
  });
}

/** The struck price as of `now`, with the deadline the browser applies after that. */
function struckFields(
  offer: StruckPriceOffer | null,
  now = new Date(),
): Pick<PublicProductCard, "struckPricePaise" | "struckUntil"> {
  const struckPricePaise = struckPriceAt(offer, now);
  return {
    struckPricePaise,
    struckUntil:
      offer && struckPricePaise !== null
        ? new Date(offer.shownUntilMs).toISOString()
        : null,
  };
}

const CARD_SELECT = {
  id: true,
  slug: true,
  title: true,
  subtitle: true,
  category: true,
  pricePaise: true,
  coverImagePath: true,
  _count: { select: { assets: { where: VERIFIED } } },
  publishedAt: true,
  ...PRICE_HISTORY_SELECT,
} as const satisfies Prisma.DigitalProductSelect;

async function readProductCards(
  where: Prisma.DigitalProductWhereInput,
): Promise<PublicProductCard[]> {
  const rows = await prisma.digitalProduct.findMany({
    relationLoadStrategy: "join",
    where: { ...where, ...digitalProductDiscoverableWhere() },
    orderBy: { publishedAt: "desc" },
    take: 24,
    select: CARD_SELECT,
  });
  const ratings = await readProductRatings(rows.map((row) => row.id));
  return rows.map(({ _count, publishedAt, priceChanges, ...row }) => ({
    ...row,
    fileCount: _count.assets,
    ...struckFields(struckOfferOf({ ...row, publishedAt, priceChanges })),
    rating: ratings.get(row.id) ?? null,
  }));
}

/** The expert's products on sale, newest first; never an organisation's. */
export const getConsultantDigitalProducts = cache(
  (consultantProfileId: string): Promise<PublicProductCard[]> =>
    readProductCards({ consultantProfileId }),
);

/** The organisation's own products on sale, newest first. */
export const getOrganizationDigitalProducts = cache(
  (organizationId: string): Promise<PublicProductCard[]> =>
    readProductCards({ organizationId, consultantProfileId: null }),
);

export interface PublicProductListItem extends PublicProductCard {
  creator: Pick<ProductSeller, "kind" | "name" | "href">;
}

/** The marketplace listing: products on sale, newest first. Purged by `purgeDigitalProductSurfaces`. */
export interface PublicProductsPage {
  items: PublicProductListItem[];
  total: number;
  page: number;
  perPage: number;
}

/** A listing page as cached: each card carries its struck-price offer, judged against the clock on read. */
interface StoredProductsPage extends Omit<PublicProductsPage, "items"> {
  items: (Omit<PublicProductListItem, "struckPricePaise" | "struckUntil"> & {
    struckOffer: StruckPriceOffer | null;
  })[];
}

function productOrder(
  sort: ProductsQuery["sort"],
): Prisma.DigitalProductOrderByWithRelationInput[] {
  if (sort === "price-asc") return [{ pricePaise: "asc" }, { id: "asc" }];
  if (sort === "price-desc") return [{ pricePaise: "desc" }, { id: "asc" }];
  return [{ publishedAt: "desc" }, { id: "asc" }];
}

/** Most purchased ranks only the newest 5,000 matches; its total is capped to agree. */
const POPULAR_RANK_CAP = 5_000;

/**
 * Product ids for one page, most completed purchases first (newest first on a
 * tie). Prisma cannot order by a filtered relation count, so the matching ids
 * are counted in one grouped read and paged here.
 */
async function popularPageIds(
  where: Prisma.DigitalProductWhereInput,
  query: ProductsQuery,
): Promise<string[]> {
  const candidates = await prisma.digitalProduct.findMany({
    where,
    select: { id: true, publishedAt: true },
    orderBy: [{ publishedAt: "desc" }, { id: "asc" }],
    take: POPULAR_RANK_CAP,
  });
  const sold = await prisma.digitalProductPurchase.groupBy({
    by: ["productId"],
    where: {
      status: "SUCCEEDED",
      productId: { in: candidates.map((c) => c.id) },
    },
    _count: { _all: true },
  });
  const soldById = new Map(sold.map((s) => [s.productId, s._count._all]));
  return candidates
    .map((c, index) => ({ id: c.id, index, sold: soldById.get(c.id) ?? 0 }))
    .sort((a, b) => b.sold - a.sold || a.index - b.index)
    .slice((query.page - 1) * PRODUCTS_PER_PAGE, query.page * PRODUCTS_PER_PAGE)
    .map((c) => c.id);
}

async function fetchPublicProductsPage(
  query: ProductsQuery,
  domainId?: string,
): Promise<StoredProductsPage> {
  // A topic is its expert's field, so an organisation's product lists only without one.
  const seller: Prisma.DigitalProductWhereInput = domainId
    ? { consultantProfile: { deletedAt: null, domainId } }
    : {
        OR: [
          { consultantProfile: { deletedAt: null } },
          { consultantProfileId: null },
        ],
      };
  const search: Prisma.DigitalProductWhereInput[] = query.q
    ? [
        {
          OR: [
            { title: { contains: query.q, mode: "insensitive" } },
            { subtitle: { contains: query.q, mode: "insensitive" } },
            {
              consultantProfile: {
                user: { name: { contains: query.q, mode: "insensitive" } },
              },
            },
            {
              organization: {
                name: { contains: query.q, mode: "insensitive" },
              },
            },
          ],
        },
      ]
    : [];
  const discoverable = digitalProductDiscoverableWhere();
  const where: Prisma.DigitalProductWhereInput = {
    ...discoverable,
    AND: [...[discoverable.AND ?? []].flat(), seller, ...search],
    ...(query.category ? { category: query.category } : {}),
    ...(query.price === "free" ? { pricePaise: 0 } : {}),
    ...(query.price === "paid" ? { pricePaise: { gt: 0 } } : {}),
  };
  const popularIds =
    query.sort === "popular" ? await popularPageIds(where, query) : null;
  const [fetched, matching] = await Promise.all([
    prisma.digitalProduct.findMany({
      relationLoadStrategy: "join",
      // The ranked ids still pass the visibility filter: a product can leave sale between the reads.
      where: popularIds ? { ...where, id: { in: popularIds } } : where,
      orderBy: productOrder(query.sort),
      ...(popularIds
        ? {}
        : {
            take: PRODUCTS_PER_PAGE,
            skip: (query.page - 1) * PRODUCTS_PER_PAGE,
          }),
      select: { ...CARD_SELECT, ...SELLER_SELECT },
    }),
    prisma.digitalProduct.count({ where }),
  ]);
  const rows = popularIds
    ? popularIds.flatMap((id) => fetched.filter((row) => row.id === id))
    : fetched;
  const ratings = await readProductRatings(rows.map((row) => row.id));
  return {
    items: rows.flatMap(
      ({
        _count,
        consultantProfile,
        organization,
        publishedAt,
        priceChanges,
        ...row
      }) => {
        const seller = sellerOf({ consultantProfile, organization });
        return seller
          ? {
              ...row,
              fileCount: _count.assets,
              struckOffer: struckOfferOf({
                ...row,
                publishedAt,
                priceChanges,
              }),
              rating: ratings.get(row.id) ?? null,
              creator: {
                kind: seller.kind,
                name: seller.name,
                href: seller.href,
              },
            }
          : [];
      },
    ),
    total: popularIds ? Math.min(matching, POPULAR_RANK_CAP) : matching,
    page: query.page,
    perPage: PRODUCTS_PER_PAGE,
  };
}

const cachedProductsPage = unstable_cache(
  fetchPublicProductsPage,
  ["public-digital-products-page"],
  { revalidate: 300, tags: [PUBLIC_PRODUCTS_TAG] },
);

/**
 * `domainId` narrows to the products of experts in one field (a product's topic
 * is its creator's field for now). Free-text searches are not cached: every
 * distinct term would be its own entry.
 */
export async function listPublicDigitalProducts(
  query: ProductsQuery,
  domainId?: string,
): Promise<PublicProductsPage> {
  const stored = await (query.q
    ? fetchPublicProductsPage(query, domainId)
    : cachedProductsPage(query, domainId));
  const now = new Date();
  return {
    ...stored,
    items: stored.items.map(({ struckOffer, ...item }) => ({
      ...item,
      ...struckFields(struckOffer, now),
    })),
  };
}

export interface ProductTopic {
  id: string;
  name: string;
  count: number;
}

/** Fields that have at least one product on sale, with how many, most products first. */
export const listProductTopics = unstable_cache(
  async (): Promise<ProductTopic[]> => {
    // One row per selling expert with a database count, so no product is left out.
    const experts = await prisma.consultantProfile.findMany({
      relationLoadStrategy: "join",
      where: {
        deletedAt: null,
        digitalProducts: { some: digitalProductDiscoverableWhere() },
      },
      select: {
        domain: { select: { id: true, name: true } },
        _count: {
          select: {
            digitalProducts: { where: digitalProductDiscoverableWhere() },
          },
        },
      },
    });
    const byId = new Map<string, ProductTopic>();
    for (const { domain, _count } of experts) {
      const topic = byId.get(domain.id) ?? { ...domain, count: 0 };
      topic.count += _count.digitalProducts;
      byId.set(domain.id, topic);
    }
    return [...byId.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    );
  },
  ["public-digital-product-topics"],
  { revalidate: 300, tags: [PUBLIC_PRODUCTS_TAG] },
);

const PRODUCT_PAGE_SELECT = {
  id: true,
  slug: true,
  title: true,
  subtitle: true,
  description: true,
  category: true,
  pricePaise: true,
  coverImagePath: true,
  publishedAt: true,
  ...SELLER_SELECT,
  assets: {
    where: VERIFIED,
    orderBy: [{ order: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      lineageId: true,
      version: true,
      originalName: true,
      mimeType: true,
      sizeBytes: true,
      durationSeconds: true,
      sectionId: true,
    },
  },
  sections: {
    orderBy: [{ order: "asc" }, { createdAt: "asc" }],
    select: { id: true, title: true },
  },
  ...PRICE_HISTORY_SELECT,
} as const satisfies Prisma.DigitalProductSelect;

function findProductPage(where: Prisma.DigitalProductWhereInput) {
  return prisma.digitalProduct.findFirst({
    relationLoadStrategy: "join",
    where,
    select: PRODUCT_PAGE_SELECT,
  });
}

/**
 * File names keep each lineage's first stem, so a replacement changes at most the extension.
 * A row with no owner has no seller to show, so it does not load.
 */
async function toPublicProduct(
  row: NonNullable<Awaited<ReturnType<typeof findProductPage>>>,
): Promise<PublicProduct | null> {
  const { consultantProfile, organization, assets, priceChanges, ...product } =
    row;
  const creator = sellerOf({ consultantProfile, organization });
  if (!creator) return null;
  const nameOf = await lineageDisplayNames(prisma, assets);
  return {
    ...product,
    fileCount: assets.length,
    ...struckFields(struckOfferOf({ ...product, priceChanges })),
    files: assets.map((a) => ({
      id: a.id,
      originalName: nameOf(a),
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      durationSeconds: a.durationSeconds,
      sectionId: a.sectionId,
    })),
    creator,
  };
}

/** One product on sale by slug, with its creator and verified file list. */
export const getPublicDigitalProductBySlug = cache(
  async (slug: string): Promise<PublicProduct | null> => {
    const row = await findProductPage({
      slug,
      ...digitalProductDiscoverableWhere(),
    });
    return row ? toPublicProduct(row) : null;
  },
);

/**
 * A product no longer on sale, for a buyer who holds it: archived products
 * stay downloadable to their buyers. A taken-down product never loads.
 */
export const getEntitledDigitalProductBySlug = cache(
  async (slug: string, buyerId: string): Promise<PublicProduct | null> => {
    const row = await findProductPage({
      slug,
      status: { in: ["PUBLISHED", "ARCHIVED"] },
      takenDownAt: null,
      purchases: { some: { buyerId, status: "SUCCEEDED" } },
    });
    return row ? toPublicProduct(row) : null;
  },
);

/** A product off sale, for its own seller: where a new-review bell on an archived product lands. */
export const getManagedDigitalProductBySlug = cache(
  async (slug: string, viewerId: string): Promise<PublicProduct | null> => {
    const row = await findProductPage({
      slug,
      ...sellerOpensProductWhere(viewerId),
    });
    return row ? toPublicProduct(row) : null;
  },
);

/** The product page's product for this viewer: on sale, one they hold off sale, or their own off sale. */
export const getDigitalProductForViewer = cache(
  async (
    slug: string,
    viewerId: string | null,
  ): Promise<PublicProduct | null> =>
    (await getPublicDigitalProductBySlug(slug)) ??
    (viewerId
      ? ((await getEntitledDigitalProductBySlug(slug, viewerId)) ??
        (await getManagedDigitalProductBySlug(slug, viewerId)))
      : null),
);
