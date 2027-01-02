/**
 * @vitest-environment node
 */

/**
 * The buyer doors: overlapping purchase POSTs mint one order (the second
 * resumes it) at the amount the page quotes, a free claim stages its receipt
 * in its transaction, a second one or one with nothing deliverable is
 * refused, and a download locks the
 * live purchase in its transaction, refusing one a refund revoked first.
 * A paid purchase of an expert's product stores the fee source the order was
 * minted under: the buyer's stored relationship, else the expert's own link.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { NextRequest } from "next/server";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";
import {
  expectOrderTimeoutAnswer,
  orderTimedOut,
} from "../fixtures/order-timeout";

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  logger: { info: vi.fn(), fmt: (s: TemplateStringsArray) => s.join("") },
}));
vi.mock("../../lib/redis", () => {
  const held = new Map<string, string>();
  return {
    __esModule: true,
    __held: held,
    default: {
      set: async (key: string, value: string, opts?: { nx?: boolean }) => {
        if (opts?.nx && held.has(key)) return null;
        held.set(key, value);
        return "OK";
      },
      eval: async (_script: string, keys: string[], args: string[]) => {
        if (held.get(keys[0]) === args[0]) {
          held.delete(keys[0]);
          return 1;
        }
        return 0;
      },
    },
    withCircuitBreaker: (fn: () => unknown) => fn(),
    checkRedisHealth: async () => true,
  };
});
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: {
        user: { id: "buyer_1", expertProfileId: null, role: "USER" },
      },
    };
  }),
  isPrivileged: () => false,
}));
vi.mock("../../lib/rate-limit", () => ({
  eligibilityLimiter: undefined,
  newsletterLimiter: undefined,
  availabilityLimiter: undefined,
  availabilityGridLimiter: undefined,
  orgWalletTopUpLimiter: undefined,
  searchLimiter: undefined,
  streamApiLimiter: undefined,
  streamJoinLimiter: undefined,
  sessionMgmtLimiter: undefined,
  inviteAcceptIpLimiter: undefined,
  mobileApiIpLimiter: undefined,
  ssoDomainCheckLimiter: undefined,
  applyRateLimit: async () => null,
  checkoutLimiter: {},
  digitalProductDownloadLimiter: {},
  getClientIp: () => "203.0.113.1",
  isBypassableIp: () => false,
}));
vi.mock("../../lib/maintenance-edge", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-edge")>(
    "../../lib/maintenance-edge",
  )),
  getMaintenanceState: async () => ({
    phase: "OFF",
    reason: null,
    estimatedEnd: null,
    bypassSecret: null,
  }),
}));
const stageReceipt = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _receipt: unknown) => [
    { staged: { id: "fe_1" } },
  ]),
);
const flushReceipt = vi.hoisted(() => vi.fn());
vi.mock("../../lib/digital-products/purchase-email", () => ({
  prepareDigitalProductReceipt: async (input: { purchaseId: string }) => ({
    purchaseId: input.purchaseId,
  }),
  stageDigitalProductReceipt: (tx: unknown, receipt: unknown) =>
    stageReceipt(tx, receipt),
  flushDigitalProductReceipt: (...a: unknown[]) => flushReceipt(...a),
}));
vi.mock("../../lib/payments/core/saved-card-customer", () => ({
  savedCardCustomerId: async () => undefined,
}));
let mintCount = vi.hoisted(() => 0);
const createRazorpayOrder = await vi.hoisted(async () =>
  vi.fn(async () => {
    mintCount += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { id: `order_${mintCount}`, amount: 59_000, currency: "INR" };
  }),
);
vi.mock("../../lib/payments/core/razorpay", () => ({
  createRazorpayOrder: (...a: unknown[]) => createRazorpayOrder(...(a as [])),
  cancelRazorpayOrder: vi.fn(async () => "no_live_payment"),
}));
const presign = vi.hoisted(() =>
  vi.fn((_opts: Record<string, unknown>) => "https://r2/signed"),
);
vi.mock("../../lib/storage/r2-client", () => ({
  createR2PresignedGetUrl: (opts: Record<string, unknown>) => presign(opts),
}));

interface Row {
  id: string;
  productId: string;
  buyerId: string;
  gatewayOrderId?: string;
  amountPaise: number;
  status: string;
  refundWindowAcknowledgedAt?: Date;
  attributionSource?: string | null;
}
const rows: Row[] = vi.hoisted(() => []);
const relationshipFind = vi.hoisted(() =>
  vi.fn(
    async (
      _args: unknown,
    ): Promise<{
      source: string;
      firstPayment: { capturedAt: Date | null; createdAt: Date };
    } | null> => null,
  ),
);
const referralFind = vi.hoisted(() => vi.fn(async () => null));
const referralUpdate = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 0 };
  }),
);
const stamp = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
const downloadCreate = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
const product = vi.hoisted(() => ({
  id: "dp_1",
  expertProfileId: "cp_owner" as string | null,
  organizationId: null as string | null,
  visibility: "PUBLIC",
  status: "PUBLISHED",
  takenDownAt: null,
  pricePaise: 50_000,
}));
const lockPurchase = vi.hoisted(() => vi.fn());
const asset = (version: number, status: string) => ({
  id: `as_${version}`,
  lineageId: "lin_1",
  version,
  status,
  storageKey: `products/dp_1/lin_1/as_${version}.pdf`,
  originalName: version === 1 ? "Guide.pdf" : `Guide v${version}.pdf`,
  mimeType: "application/pdf",
  product: { expertProfileId: "cp_owner", takenDownAt: null },
});
const assetFindFirst = vi.hoisted(() => vi.fn());
const purchaseModel = vi.hoisted(() => ({
  findFirst: async ({ where }: { where: Partial<Row> }) =>
    rows.find(
      (r) =>
        r.productId === where.productId &&
        r.buyerId === where.buyerId &&
        r.status === where.status,
    ) ?? null,
  create: async ({ data }: { data: Row | Omit<Row, "id"> }) => {
    const row = { id: `dpp_${rows.length + 1}`, ...data };
    rows.push(row);
    return row;
  },
  updateMany: async ({
    where,
    data,
  }: {
    where: Partial<Row>;
    data: Partial<Row>;
  }) => {
    const hit = rows.filter(
      (r) => r.id === where.id && r.status === where.status,
    );
    hit.forEach((r) => Object.assign(r, data));
    return { count: hit.length };
  },
}));
const deliverable = vi.hoisted(() => ({ ok: true }));
const selling = vi.hoisted(() => ({ ok: true }));
const org = vi.hoisted(() => ({ status: "ACTIVE", canHost: true }));
const memberRole = vi.hoisted(() => ({ role: null as string | null }));
const tx = vi.hoisted(() => ({
  $queryRaw: (...a: unknown[]) => lockPurchase(...a),
  $executeRaw: async () => 1,
  digitalProduct: {
    findFirst: async () =>
      deliverable.ok
        ? {
            id: "dp_1",
            expertProfileId: product.expertProfileId,
            organizationId: product.organizationId,
          }
        : null,
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    // The claim's re-read under the lock.
    findUnique: async () => ({ ...product }),
  },
  // The seller swap under the product lock: no row once the organisation stops selling.
  organization: {
    updateMany: async () => ({ count: selling.ok ? 1 : 0 }),
  },
  digitalProductPurchase: { ...purchaseModel, updateMany: stamp },
  digitalProductDownload: { create: downloadCreate },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: async () => ({ country: "IN" }) },
    digitalProduct: {
      findUnique: async () => ({
        ...product,
        slug: "guide-1",
        organization: product.organizationId ? org : null,
      }),
    },
    orgMembership: {
      findUnique: async () =>
        memberRole.role ? { status: "ACTIVE", role: memberRole.role } : null,
    },
    digitalProductAsset: {
      findFirst: (...a: unknown[]) => assetFindFirst(...a),
      findMany: async () => [{ lineageId: "lin_1", originalName: "Guide.pdf" }],
    },
    get digitalProductPurchase() {
      return purchaseModel;
    },
    expertCustomerRelationship: {
      findUnique: (args: unknown) => relationshipFind(args),
    },
    referral: {
      findFirst: () => referralFind(),
      updateMany: () => referralUpdate(),
    },
    payment: { count: async () => 0 },
    $transaction: (cb: (t: typeof tx) => Promise<unknown>) => cb(tx),
  },
}));

import { requireApiAuth } from "../../lib/auth-helpers";
import { POST as purchase } from "../../app/api/digital-products/[productId]/purchase/route";
import { POST as claim } from "../../app/api/digital-products/[productId]/claim/route";
import { GET as download } from "../../app/api/digital-products/[productId]/assets/[assetId]/download/route";
import { quoteDigitalProduct } from "../../lib/payments/pricing/digital-product-price";
import { attachmentDisposition } from "../../lib/digital-products/storage";
import { expertShareHref } from "../../lib/referrals/attribution-token";
import { EXPERT_VIA_COOKIE } from "../../lib/referrals/attribution-token-shape";
import { middleware } from "../../middleware";
import { struckPricePaise } from "../../lib/digital-products/sale-price";

const params = { params: Promise.resolve({ productId: "dp_1" }) };
const req = (viaToken?: string) =>
  new NextRequest("http://localhost/x", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(viaToken ? { cookie: `fam_via=${viaToken}` } : {}),
    },
    body: JSON.stringify({ refundWindowAcknowledged: true }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
  mintCount = 0;
  deliverable.ok = true;
  selling.ok = true;
  memberRole.role = null;
  product.pricePaise = 50_000;
  product.expertProfileId = "cp_owner";
  product.organizationId = null;
  assetFindFirst.mockResolvedValue(asset(1, "VERIFIED"));
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

it("a gateway that does not answer refuses the purchase in time, keeps no row and frees the next press", async () => {
  createRazorpayOrder.mockRejectedValueOnce(orderTimedOut());

  await expectOrderTimeoutAnswer(await purchase(req(), params));
  expect(rows).toEqual([]);

  expect((await purchase(req(), params)).status).toBe(201);
});

it("mints one order at the quoted amount for overlapping purchases and refuses a second free claim", async () => {
  const quote = await quoteDigitalProduct(50_000);
  expect(quote).toEqual({
    basePaise: 50_000,
    taxPaise: 9_000,
    totalPaise: 59_000,
  });
  const [a, b] = await Promise.all([
    purchase(req(), params),
    purchase(req(), params),
  ]);
  expect(createRazorpayOrder).toHaveBeenCalledTimes(1);
  expect(createRazorpayOrder.mock.calls[0]).toEqual([
    expect.objectContaining({ amount: quote.totalPaise }),
  ]);
  expect(rows).toHaveLength(1);
  expect([a.status, b.status].sort()).toEqual([200, 201]);
  expect(createRazorpayOrder.mock.calls[0]).toEqual([
    expect.objectContaining({
      amount: 59_000,
      metadata: expect.objectContaining({
        type: "digital_product_purchase",
        originalAmountPaise: "50000",
        taxAmountPaise: "9000",
      }),
    }),
  ]);
  // A pending order minted at another price is superseded, never resumed.
  rows[0].amountPaise = 61_000;
  expect((await purchase(req(), params)).status).toBe(201);
  expect(rows.map((r) => [r.status, r.amountPaise])).toEqual([
    ["FAILED", 61_000],
    ["PENDING", 59_000],
  ]);
  // A price edit that commits before the insert refuses the stale quote and inserts nothing.
  rows.length = 0;
  tx.digitalProduct.updateMany.mockResolvedValueOnce({ count: 0 });
  const moved = await purchase(req(), params);
  expect(moved.status).toBe(409);
  expect((await moved.json()).code).toBe("PRICE_CHANGED");
  expect(rows).toHaveLength(0);

  rows.length = 0;
  product.pricePaise = 0;
  expect((await claim(req(), params)).status).toBe(201);
  expect(rows[0]).toMatchObject({ amountPaise: 0, status: "SUCCEEDED" });
  expect(rows[0].gatewayOrderId).toBeUndefined();
  const again = await claim(req(), params);
  expect(again.status).toBe(400);
  expect((await again.json()).code).toBe("ALREADY_ENTITLED");
  // The receipt is staged on the claim's own transaction, then flushed after commit.
  expect(stageReceipt).toHaveBeenCalledTimes(1);
  expect(stageReceipt).toHaveBeenCalledWith(tx, { purchaseId: rows[0].id });
  expect(flushReceipt).toHaveBeenCalledWith(
    [{ staged: { id: "fe_1" } }],
    expect.any(Number),
  );

  // Nothing deliverable under the product lock: refused, and no claim row.
  rows.length = 0;
  deliverable.ok = false;
  const empty = await claim(req(), params);
  expect(empty.status).toBe(409);
  expect((await empty.json()).code).toBe("NO_DELIVERABLE");
  expect(rows).toHaveLength(0);
});

it("records when the buyer acknowledged the refund window on a paid purchase, keeps the first on a resumed order and records none on a free claim", async () => {
  const before = Date.now();
  expect((await purchase(req(), params)).status).toBe(201);
  const acknowledgedAt = rows[0].refundWindowAcknowledgedAt;
  expect(acknowledgedAt).toBeInstanceOf(Date);
  expect(acknowledgedAt?.getTime()).toBeGreaterThanOrEqual(before);
  expect(acknowledgedAt?.getTime()).toBeLessThanOrEqual(Date.now());

  // A resumed order writes nothing, so the first acknowledgement stands.
  expect((await purchase(req(), params)).status).toBe(200);
  expect(rows).toHaveLength(1);
  expect(rows[0].refundWindowAcknowledgedAt).toBe(acknowledgedAt);

  rows.length = 0;
  product.pricePaise = 0;
  expect((await claim(req(), params)).status).toBe(201);
  expect(rows[0].refundWindowAcknowledgedAt).toBeUndefined();
});

it("refuses a paid purchase whose buyer did not acknowledge the refund window, before any order", async () => {
  const bare = await purchase(
    new NextRequest("http://localhost/x", { method: "POST" }),
    params,
  );
  expect(bare.status).toBe(400);
  expect((await bare.json()).code).toBe("REFUND_ACK_REQUIRED");
  const unticked = await purchase(
    new NextRequest("http://localhost/x", {
      method: "POST",
      body: JSON.stringify({ refundWindowAcknowledged: false }),
    }),
    params,
  );
  expect(unticked.status).toBe(400);
  expect(createRazorpayOrder).not.toHaveBeenCalled();
  expect(rows).toHaveLength(0);
  // A free product needs no acknowledgement: it is pointed at the claim instead.
  product.pricePaise = 0;
  const free = await purchase(
    new NextRequest("http://localhost/x", { method: "POST" }),
    params,
  );
  expect((await free.json()).code).toBe("FREE_PRODUCT");
});

it("answers the owner's own purchase and claim with OWN_PRODUCT and the owner copy", async () => {
  const asOwner = {
    session: {
      user: { id: "owner_1", expertProfileId: "cp_owner", role: "USER" },
    },
  } as Awaited<ReturnType<typeof requireApiAuth>>;
  vi.mocked(requireApiAuth, { deep: true }).mockResolvedValueOnce(asOwner);
  const bought = await purchase(req(), params);
  expect(bought.status).toBe(400);
  expect(await bought.json()).toEqual({
    code: "OWN_PRODUCT",
    error: "This is your own product — buyers will see a Buy button here.",
  });
  product.pricePaise = 0;
  vi.mocked(requireApiAuth, { deep: true }).mockResolvedValueOnce(asOwner);
  const claimed = await claim(req(), params);
  expect(claimed.status).toBe(400);
  expect((await claimed.json()).code).toBe("OWN_PRODUCT");
  expect(createRazorpayOrder).not.toHaveBeenCalled();
  expect(rows).toHaveLength(0);
});

const downloadOnce = () =>
  download(new Request("http://localhost/x"), {
    params: Promise.resolve({ productId: "dp_1", assetId: "as_1" }),
  });

it("sends a browser refused a download back with a notice instead of raw JSON", async () => {
  const browserDownload = () =>
    download(
      new Request("http://localhost/x", { headers: { accept: "text/html" } }),
      { params: Promise.resolve({ productId: "dp_1", assetId: "as_1" }) },
    );
  // Refunded: no live purchase to lock.
  lockPurchase.mockResolvedValueOnce([]);
  const refunded = await browserDownload();
  expect(refunded.status).toBe(303);
  expect(refunded.headers.get("location")).toBe(
    "http://localhost/explore/products/guide-1?notice=not-entitled",
  );
  // Taken down: the product page is gone for buyers, so the Library explains it.
  assetFindFirst.mockResolvedValueOnce({
    ...asset(1, "VERIFIED"),
    product: { expertProfileId: "cp_owner", takenDownAt: new Date() },
  });
  const takenDown = await browserDownload();
  expect(takenDown.status).toBe(303);
  expect(takenDown.headers.get("location")).toBe(
    "http://localhost/dashboard/go/library?tab=purchases",
  );
  expect(downloadCreate).not.toHaveBeenCalled();
});

it("locks the live purchase in the download transaction: revoked first, download first, repeat", async () => {
  // A refund committed first: no SUCCEEDED row to lock, no URL, no download row.
  lockPurchase.mockResolvedValueOnce([]);
  const revoked = await downloadOnce();
  expect(revoked.status).toBe(403);
  expect(downloadCreate).not.toHaveBeenCalled();
  expect(revoked.headers.get("location")).toBeNull();
  const [sql, ...values] = lockPurchase.mock.calls[0] as [
    TemplateStringsArray,
    ...unknown[],
  ];
  expect(sql.join("?")).toMatch(/status = 'SUCCEEDED'\s+FOR UPDATE/);
  expect(values).toEqual(["dp_1", "buyer_1"]);

  // The download commits first; a later refund waits on the lock.
  lockPurchase.mockResolvedValue([{ id: "dpp_9" }]);
  const res = await downloadOnce();
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("https://r2/signed");
  expect(stamp).toHaveBeenCalledWith({
    where: { id: "dpp_9", status: "SUCCEEDED", firstDownloadedAt: null },
    data: { firstDownloadedAt: expect.any(Date) },
  });
  expect(presign).toHaveBeenCalledWith(
    expect.objectContaining({
      bucket: "digital-products",
      expiresInSeconds: 300,
      responseContentDisposition: expect.stringMatching(/^attachment;/),
    }),
  );

  // A repeat download is served and recorded; the stamp CAS changes nothing.
  stamp.mockResolvedValueOnce({ count: 0 });
  expect((await downloadOnce()).status).toBe(302);
  expect(downloadCreate).toHaveBeenCalledTimes(2);
  expect(downloadCreate).toHaveBeenLastCalledWith({
    data: { purchaseId: "dpp_9", assetId: "as_1" },
  });
});

it("encodes a download name to RFC 8187 attr-char with a quoted ASCII fallback", () => {
  expect(attachmentDisposition("Léa's guide (v2)*.pdf")).toBe(
    `attachment; filename="L_a's guide (v2)*.pdf"; filename*=UTF-8''L%C3%A9a%27s%20guide%20%28v2%29%2A.pdf`,
  );
});

it("serves a stale link the current version under the first name, and sends a browser from a removed file to the product page", async () => {
  rows.push({
    id: "dpp_1",
    productId: "dp_1",
    buyerId: "buyer_1",
    amountPaise: 0,
    status: "SUCCEEDED",
  });
  lockPurchase.mockResolvedValue([{ id: "dpp_1" }]);
  assetFindFirst
    .mockResolvedValueOnce(asset(1, "SUPERSEDED"))
    .mockResolvedValueOnce(asset(3, "VERIFIED"));
  const res = await downloadOnce();
  expect(res.status).toBe(302);
  expect(downloadCreate).toHaveBeenCalledWith({
    data: { purchaseId: "dpp_1", assetId: "as_3" },
  });
  expect(presign.mock.calls[0][0]).toMatchObject({
    key: "products/dp_1/lin_1/as_3.pdf",
    responseContentDisposition: expect.stringContaining('filename="Guide.pdf"'),
  });
  // A replacement in another format keeps the first stem under its own extension.
  assetFindFirst.mockResolvedValueOnce({
    ...asset(4, "VERIFIED"),
    originalName: "Guide final.docx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  await downloadOnce();
  expect(presign.mock.calls[1][0].responseContentDisposition).toContain(
    'filename="Guide.docx"',
  );

  // The lineage has no current version: removed.
  assetFindFirst
    .mockResolvedValueOnce(asset(3, "SUPERSEDED"))
    .mockResolvedValueOnce(null);
  const api = await downloadOnce();
  expect(api.status).toBe(410);
  expect((await api.json()).code).toBe("FILE_REMOVED");
  assetFindFirst
    .mockResolvedValueOnce(asset(3, "SUPERSEDED"))
    .mockResolvedValueOnce(null);
  const browser = await download(
    new Request("http://localhost/x", { headers: { accept: "text/html" } }),
    { params: Promise.resolve({ productId: "dp_1", assetId: "as_3" }) },
  );
  expect(browser.status).toBe(303);
  expect(browser.headers.get("location")).toBe(
    "http://localhost/explore/products/guide-1?notice=file-removed",
  );
});

// Priced and invoiced as a GST-registered platform.
runAsRegisteredPlatform();

it("sells an organisation's product to a member but never to its catalog manager, and refuses a claim once it stops selling", async () => {
  process.env.ENABLE_HOST_ORGS = "true";
  product.expertProfileId = null;
  product.organizationId = "org_a";

  memberRole.role = "MANAGER";
  const own = await purchase(req(), params);
  expect(own.status).toBe(400);
  expect((await own.json()).code).toBe("OWN_PRODUCT");
  expect(createRazorpayOrder).not.toHaveBeenCalled();

  memberRole.role = "LEARNER";
  expect((await purchase(req(), params)).status).toBe(201);
  expect(createRazorpayOrder).toHaveBeenCalledTimes(1);

  // Free: the organisation stops selling between the sale check and the lock.
  rows.length = 0;
  product.pricePaise = 0;
  selling.ok = false;
  const stopped = await claim(req(), params);
  expect(stopped.status).toBe(409);
  expect((await stopped.json()).code).toBe("NOT_FOR_SALE");
  expect(rows).toHaveLength(0);
  expect(stageReceipt).not.toHaveBeenCalled();
});

describe("the fee source a paid purchase of an expert's product stores", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const via = (expertProfileId: string, at = new Date()) =>
    decodeURIComponent(expertShareHref(expertProfileId, at).split("via=")[1]);
  const mintedSource = async (viaToken?: string) => {
    rows.length = 0;
    expect((await purchase(req(viaToken), params)).status).toBe(201);
    return rows[0].attributionSource;
  };

  beforeAll(() => {
    process.env.BETTER_AUTH_SECRET = "a-test-secret-of-sufficient-length";
  });
  afterAll(() => {
    delete process.env.BETTER_AUTH_SECRET;
  });

  it("stores OWN_LINK for this expert's signed link, and MARKETPLACE for a forged, expired or other expert's token or none", async () => {
    const own = via("cp_owner");
    const forged = `${own.slice(0, -1)}${own.endsWith("A") ? "B" : "A"}`;
    expect(await mintedSource(own)).toBe("OWN_LINK");
    expect(await mintedSource(forged)).toBe("MARKETPLACE");
    expect(
      await mintedSource(via("cp_owner", new Date(Date.now() - 31 * DAY_MS))),
    ).toBe("MARKETPLACE");
    expect(await mintedSource(via("cp_other"))).toBe("MARKETPLACE");
    expect(await mintedSource()).toBe("MARKETPLACE");
    expect(relationshipFind).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          expertProfileId_buyerUserId: {
            expertProfileId: "cp_owner",
            buyerUserId: "buyer_1",
          },
        },
      }),
    );
  });

  it("keeps the buyer's stored relationship over the cookie either way", async () => {
    const firstPayment = { capturedAt: new Date(), createdAt: new Date() };
    relationshipFind.mockResolvedValueOnce({
      source: "MARKETPLACE",
      firstPayment,
    });
    expect(await mintedSource(via("cp_owner"))).toBe("MARKETPLACE");
    relationshipFind.mockResolvedValueOnce({
      source: "OWN_LINK",
      firstPayment,
    });
    expect(await mintedSource()).toBe("OWN_LINK");
  });

  it("stores MARKETPLACE for a live referee and never reads or moves a referral", async () => {
    referralFind.mockResolvedValue({
      id: "ref_1",
      referralCode: { userId: "referrer_1" },
    } as never);
    expect(await mintedSource()).toBe("MARKETPLACE");
    expect(referralFind).not.toHaveBeenCalled();
    expect(referralUpdate).not.toHaveBeenCalled();
    referralFind.mockResolvedValue(null);
  });

  it("keeps the first source on a resumed order, and resolves afresh when the price moved", async () => {
    expect(await mintedSource(via("cp_owner"))).toBe("OWN_LINK");
    expect((await purchase(req(), params)).status).toBe(200);
    expect((await purchase(req(via("cp_other")), params)).status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0].attributionSource).toBe("OWN_LINK");

    rows[0].amountPaise = 61_000;
    expect((await purchase(req(), params)).status).toBe(201);
    expect(rows.map((r) => [r.status, r.attributionSource])).toEqual([
      ["FAILED", "OWN_LINK"],
      ["PENDING", "MARKETPLACE"],
    ]);
  });

  it("prices from a token the middleware kept from a product URL: OWN_LINK on that expert's product, MARKETPLACE on another's, nothing on an organisation's", async () => {
    const visited = await middleware(
      new NextRequest(
        `http://localhost/explore/products/guide-1?via=${via("cp_owner")}`,
      ),
    );
    const carried = visited.cookies.get(EXPERT_VIA_COOKIE)?.value;
    expect(carried).toBeDefined();
    expect(await mintedSource(carried)).toBe("OWN_LINK");

    product.expertProfileId = "cp_other";
    expect(await mintedSource(carried)).toBe("MARKETPLACE");

    process.env.ENABLE_HOST_ORGS = "true";
    product.expertProfileId = null;
    product.organizationId = "org_a";
    memberRole.role = "LEARNER";
    expect(await mintedSource(carried)).toBeNull();
  });

  it("stores no source for an organisation's product and never reads the cookie", async () => {
    process.env.ENABLE_HOST_ORGS = "true";
    product.expertProfileId = null;
    product.organizationId = "org_a";
    memberRole.role = "LEARNER";
    const request = req(via("cp_owner"));
    const readCookie = vi.spyOn(request.cookies, "get");
    expect((await purchase(request, params)).status).toBe(201);
    expect(rows[0].attributionSource).toBeNull();
    expect(readCookie).not.toHaveBeenCalled();
    expect(relationshipFind).not.toHaveBeenCalled();
  });
});

it("charges the current price of a product whose page strikes through an earlier one", async () => {
  // Published at ₹800 on 1 October, cut to ₹500 on 5 November: the page strikes ₹800.
  const recorded = [
    { pricePaise: 80_000, effectiveFrom: new Date("2026-10-01T00:00:00Z") },
    { pricePaise: 50_000, effectiveFrom: new Date("2026-11-05T00:00:00Z") },
  ];
  expect(
    struckPricePaise({
      publishedAt: recorded[0].effectiveFrom,
      currentPricePaise: product.pricePaise,
      changes: recorded,
      now: new Date("2026-11-10T00:00:00Z"),
    }),
  ).toBe(80_000);
  const history = { findMany: vi.fn(async () => recorded) };
  Object.assign((await import("../../lib/prisma")).default, {
    digitalProductPriceChange: history,
  });
  Object.assign(tx, { digitalProductPriceChange: history });

  expect((await purchase(req(), params)).status).toBe(201);
  expect(createRazorpayOrder).toHaveBeenCalledWith(
    expect.objectContaining({
      amount: 59_000,
      metadata: expect.objectContaining({ originalAmountPaise: "50000" }),
    }),
  );
  expect(history.findMany).not.toHaveBeenCalled();
});
