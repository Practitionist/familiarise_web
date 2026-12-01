/**
 * @jest-environment node
 */

/**
 * A product row with no consultant owner is never served as if it had one:
 * it is not for sale, the public reads and the library leave it out, the
 * receipt is not built (and nothing throws), the owner view is not handed to a
 * viewer with no consultant profile, nobody may manage its cover (no null owner
 * compares equal), and the cache purge skips the expert page.
 */
jest.mock("server-only", () => ({}));
jest.mock("react", () => ({
  ...jest.requireActual("react"),
  cache: <T>(fn: T) => fn,
}));
jest.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
  revalidatePath: (...a: unknown[]) => mockRevalidatePath(...a),
  revalidateTag: jest.fn(),
}));
jest.mock("../../lib/auth-helpers", () => ({
  requireApiSession: async () => ({
    session: { user: { id: "u_learner", consultantProfileId: null } },
  }),
}));
const prepareEmail = jest.fn();
jest.mock("../../lib/email/senders/money", () => ({
  MONEY_EMAIL_TYPES: {},
  prepareDigitalProductPurchaseEmail: (args: object) => prepareEmail(args),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/storage/r2-client", () => ({}));
jest.mock("../../lib/auth-server", () => ({ getSession: async () => null }));
jest.mock("../../lib/rate-limit", () => ({ applyRateLimit: async () => null }));

const mockRevalidatePath = jest.fn();
const ownerless = {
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
  takedownReason: null,
  previewAssetId: null,
  allowVideoDownload: false,
  archivedAt: null,
  consultantProfileId: null,
  organizationId: "org_1",
  consultantProfile: null,
  assets: [],
  _count: { assets: 1 },
};
const ownerAssets = jest.fn(async () => []);
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findUnique: async () => ownerless,
      findFirst: async () => ownerless,
      findMany: async () => [ownerless],
      count: async () => 1,
    },
    digitalProductAsset: {
      findMany: (...a: unknown[]) => ownerAssets(...(a as [])),
    },
    digitalProductPurchase: {
      findMany: async () => [
        {
          id: "dpp_1",
          productId: "dp_org",
          createdAt: new Date(),
          amountPaise: 50_000,
          product: ownerless,
        },
      ],
      groupBy: async () => [],
    },
    user: {
      findUnique: async () => ({
        consulteeProfileId: "ce_1",
        consultantProfileId: null,
      }),
    },
  },
}));
jest.mock("../../lib/digital-products/buyer-files", () => ({
  readBuyerFiles: async () => new Map(),
}));

import { checkProductForSale } from "../../lib/digital-products/sale";
import {
  getPublicDigitalProductBySlug,
  listPublicDigitalProducts,
} from "../../lib/data/digital-products-public";
import { parseProductsQuery } from "../../lib/explore/products-query";
import { readDigitalProductLibrary } from "../../lib/data/digital-product-library";
import { prepareDigitalProductReceipt } from "../../lib/digital-products/purchase-email";
import { purgeDigitalProductSurfaces } from "../../lib/data/public-cache";
import { GET } from "../../app/api/digital-products/[productId]/route";
import { canManagePlanImage } from "../../lib/storage/image-upload-access";

beforeEach(() => jest.clearAllMocks());

it("is not for sale", async () => {
  await expect(
    checkProductForSale("dp_org", { id: "u_learner" }),
  ).resolves.toEqual({ ok: false, code: "NOT_FOR_SALE" });
});

it("is left out of the public page, the listing and the library", async () => {
  await expect(getPublicDigitalProductBySlug("org-guide")).resolves.toBeNull();
  const page = await listPublicDigitalProducts(parseProductsQuery({}));
  expect(page.items).toEqual([]);
  await expect(readDigitalProductLibrary("u_learner")).resolves.toEqual([]);
});

it("builds no receipt and does not throw", async () => {
  await expect(
    prepareDigitalProductReceipt({
      purchaseId: "dpp_1",
      buyerId: "u_learner",
      productId: "dp_org",
      amountPaise: 50_000,
    }),
  ).resolves.toBeNull();
  expect(prepareEmail).not.toHaveBeenCalled();
});

it("never gives a viewer without a consultant profile the owner view", async () => {
  const res = await GET(new Request("http://x/api/digital-products/dp_org"), {
    params: Promise.resolve({ productId: "dp_org" }),
  });
  const body = await res.json();
  expect(body.data).toBeDefined();
  expect(body.data.purchaseCount).toBeUndefined();
  expect(body.data.buyerCount).toBeUndefined();
});

it("purges the product page without an expert page", () => {
  purgeDigitalProductSurfaces({ consultantProfileId: null, slug: "org-guide" });
  expect(mockRevalidatePath.mock.calls.map((c) => c[0])).toEqual([
    "/explore/products/org-guide",
    "/explore/products",
  ]);
});

it("lets nobody manage its cover, whatever the caller's id", async () => {
  await expect(
    canManagePlanImage("digital-products", "dp_org", "u_learner"),
  ).resolves.toBe(false);
  await expect(
    canManagePlanImage("digital-products", "dp_org", ""),
  ).resolves.toBe(false);
});
