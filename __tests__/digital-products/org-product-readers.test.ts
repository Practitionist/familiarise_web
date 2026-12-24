/**
 * @vitest-environment node
 */

/**
 * Buyers see the organisation as the seller of its own product: on the product
 * page (with its logo), the marketplace card, the library and the receipt; the
 * receipt sweep handles it instead of retrying forever; the cache purge
 * refreshes the organisation's page, and the product is listed on that page and
 * never on an expert's. A row with no owner at all is still never served.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
  revalidatePath: (...a: unknown[]) => mockRevalidatePath(...a),
  revalidateTag: vi.fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiSession: async () => ({
    session: { user: { id: "u_learner", expertProfileId: null } },
  }),
  requireApiAuth: async () => ({
    session: { user: { id: "u_learner", expertProfileId: null } },
  }),
  requireOrgAccess: async () => ({
    error: new Response(null, { status: 403 }),
  }),
}));
const prepareEmail = vi.hoisted(() => vi.fn());
const stageEmail = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../lib/email/senders/money", () => ({
  MONEY_EMAIL_TYPES: {},
  prepareDigitalProductPurchaseEmail: (args: object) => prepareEmail(args),
  stageDigitalProductPurchaseEmail: (...a: unknown[]) =>
    stageEmail(...(a as [])),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/storage/r2-client", () => ({}));
vi.mock("../../lib/digital-products/buyer-files", () => ({
  readBuyerFiles: async () => new Map(),
}));

const mockRevalidatePath = vi.hoisted(() => vi.fn());
const ORGANIZATION = {
  id: "org_1",
  slug: "acme",
  name: "Acme Learning",
  isPublic: true,
  status: "ACTIVE",
  deletedAt: null,
  brandingProfile: { logo: "https://cdn/acme.png" },
};
let mockProduct: Record<string, unknown>;
function orgProduct() {
  return {
    id: "dp_org",
    slug: "org-guide",
    title: "Org guide",
    subtitle: null,
    description: "d",
    category: "DOCUMENT",
    pricePaise: 50_000,
    coverImagePath: null,
    publishedAt: new Date("2026-11-01T00:00:00Z"),
    status: "PUBLISHED",
    visibility: "PUBLIC",
    takenDownAt: null,
    expertProfileId: null,
    organizationId: "org_1",
    expertProfile: null,
    organization: ORGANIZATION,
    assets: [],
    reviews: [],
    _count: { assets: 1 },
    priceChanges: [],
  };
}
const findMany = vi.hoisted(() => vi.fn(async () => [mockProduct]));
const purchaseUpdate = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
vi.mock("../../lib/prisma", () => {
  const db = {
    digitalProduct: {
      findUnique: async () => mockProduct,
      findFirst: async () => mockProduct,
      findMany: (...a: unknown[]) => findMany(...(a as [])),
      count: async () => 1,
    },
    digitalProductAsset: { findMany: async () => [] },
    digitalProductReview: { groupBy: async () => [] },
    digitalProductPurchase: {
      findMany: async () => [
        {
          id: "dpp_1",
          productId: "dp_org",
          buyerId: "u_learner",
          createdAt: new Date(),
          amountPaise: 50_000,
          product: mockProduct,
        },
      ],
      groupBy: async () => [],
      updateMany: (...a: unknown[]) => purchaseUpdate(...(a as [])),
    },
    user: {
      findUnique: async () => ({
        learnerProfileId: "ce_1",
        expertProfileId: null,
      }),
    },
  };
  return {
    __esModule: true,
    default: {
      ...db,
      $transaction: (cb: (tx: typeof db) => unknown) => cb(db),
    },
  };
});

import {
  getConsultantDigitalProducts,
  getOrganizationDigitalProducts,
  getPublicDigitalProductBySlug,
  listPublicDigitalProducts,
} from "../../lib/data/digital-products-public";
import { parseProductsQuery } from "../../lib/explore/products-query";
import { readDigitalProductLibrary } from "../../lib/data/digital-product-library";
import {
  prepareDigitalProductReceipt,
  stageOwedDigitalProductReceipts,
} from "../../lib/digital-products/purchase-email";
import { purgeDigitalProductSurfaces } from "../../lib/data/public-cache";
import { GET } from "../../app/api/digital-products/[productId]/route";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ENABLE_HOST_ORGS = "true";
  mockProduct = orgProduct();
  prepareEmail.mockImplementation(async function (args: object) {
    return {
      ...args,
      prepared: { failed: 0 },
    };
  });
});

it("names the organisation, with its logo and page, on the product page and the card", async () => {
  await expect(
    getPublicDigitalProductBySlug("org-guide"),
  ).resolves.toMatchObject({
    creator: {
      kind: "organization",
      organizationId: "org_1",
      expertProfileId: null,
      name: "Acme Learning",
      image: "https://cdn/acme.png",
      href: "/explore/enterprise/organisations/acme",
    },
  });
  const page = await listPublicDigitalProducts(parseProductsQuery({}));
  expect(page.items[0].creator).toEqual({
    kind: "organization",
    name: "Acme Learning",
    href: "/explore/enterprise/organisations/acme",
  });
});

it("links no page for an organisation that is not listed publicly", async () => {
  mockProduct = {
    ...orgProduct(),
    organization: { ...ORGANIZATION, isPublic: false },
  };
  await expect(
    getPublicDigitalProductBySlug("org-guide"),
  ).resolves.toMatchObject({
    creator: { name: "Acme Learning", href: null },
  });
});

it("lists it on the organisation's page and never on an expert's", async () => {
  await getOrganizationDigitalProducts("org_1");
  expect(findMany).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        organizationId: "org_1",
        expertProfileId: null,
      }),
    }),
  );
  await getConsultantDigitalProducts("cp_1");
  expect(findMany).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ expertProfileId: "cp_1" }),
    }),
  );
});

it("names the organisation in the library and on the receipt", async () => {
  const [item] = await readDigitalProductLibrary("u_learner");
  expect(item.creatorName).toBe("Acme Learning");
  await prepareDigitalProductReceipt({
    purchaseId: "dpp_1",
    buyerId: "u_learner",
    productId: "dp_org",
    amountPaise: 50_000,
  });
  expect(prepareEmail).toHaveBeenCalledWith(
    expect.objectContaining({ creatorName: "Acme Learning" }),
  );
});

it("lets the receipt sweep stage an organisation's receipt instead of retrying it", async () => {
  const result = await stageOwedDigitalProductReceipts(10, new Date());
  expect(result).toMatchObject({ checked: 1, handled: 1, failedIds: [] });
  expect(stageEmail).toHaveBeenCalledTimes(1);
});

it("never gives a viewer who manages nothing the owner view", async () => {
  const res = await GET(new Request("http://x/api/digital-products/dp_org"), {
    params: Promise.resolve({ productId: "dp_org" }),
  });
  const body = await res.json();
  expect(body.data).toBeDefined();
  expect(body.data.buyerCount).toBeUndefined();
});

it("purges the product page and the organisation's page", () => {
  purgeDigitalProductSurfaces({
    expertProfileId: null,
    slug: "org-guide",
    organization: { slug: "acme" },
  });
  expect(mockRevalidatePath.mock.calls.map((c) => c[0])).toEqual([
    "/explore/enterprise/organisations/acme",
    "/explore/products/org-guide",
    "/explore/products",
  ]);
});

it("still serves no row with neither owner", async () => {
  mockProduct = { ...orgProduct(), organizationId: null, organization: null };
  await expect(getPublicDigitalProductBySlug("org-guide")).resolves.toBeNull();
  await expect(
    prepareDigitalProductReceipt({
      purchaseId: "dpp_1",
      buyerId: "u_learner",
      productId: "dp_org",
      amountPaise: 50_000,
    }),
  ).resolves.toBeNull();
});
