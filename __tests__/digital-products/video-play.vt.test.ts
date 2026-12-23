/**
 * @vitest-environment node
 */

/**
 * The play route grants an inline link to a video under the download route's
 * entitlement lock: a SUCCEEDED buyer, the owner and operators play; a
 * refunded buyer and a stranger do not. A stale link resolves to the current
 * version, the first play stamps the refund-window end once, and a streamed
 * row is written at most once per purchase and file in 24 hours. Download of
 * a video waits on the expert's allowVideoDownload. The link is signed before
 * access is recorded, so a signing failure never closes the refund window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
type Viewer = { id: string; expertProfileId: string | null; role: string };
let mockViewer: Viewer = vi.hoisted(() => ({
  id: "buyer_1",
  expertProfileId: null,
  role: "USER",
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: mockViewer } }),
  isPrivileged: (role: string) => role === "ADMIN",
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  digitalProductDownloadLimiter: {},
}));
// The one r2-client call these routes can make.
const presign = vi.hoisted(() =>
  vi.fn(
    (o: { expiresInSeconds?: number }) =>
      `https://r2/signed?ttl=${o.expiresInSeconds}`,
  ),
);
vi.mock("../../lib/storage/r2-client", () => ({
  createR2PresignedGetUrl: (o: { expiresInSeconds?: number }) => presign(o),
}));

interface Purchase {
  id: string;
  productId: string;
  buyerId: string;
  status: string;
  firstDownloadedAt: Date | null;
}
interface Download {
  purchaseId: string;
  assetId: string;
  isStreamed: boolean;
  createdAt: Date;
}
interface Asset {
  id: string;
  lineageId: string;
  version: number;
  status: string;
  storageKey: string;
  originalName: string;
  mimeType: string;
  durationSeconds: number | null;
  product: {
    expertProfileId: string;
    takenDownAt: Date | null;
    allowVideoDownload: boolean;
  };
}
const mockPurchases: Purchase[] = vi.hoisted(() => []);
const mockDownloads: Download[] = vi.hoisted(() => []);
const mockAssets: Asset[] = vi.hoisted(() => []);
const mockProductFlags = vi.hoisted(() => ({ allowVideoDownload: false }));
let mockClock = vi.hoisted(() => new Date("2026-11-29T10:00:00Z"));
const mockTx = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../lib/prisma", () => {
  const tx = {
    // SELECT … FOR UPDATE: the live purchase as of this transaction's turn.
    $queryRaw: async (
      _sql: TemplateStringsArray,
      productId: string,
      buyerId: string,
    ) =>
      mockPurchases
        .filter(
          (p) =>
            p.productId === productId &&
            p.buyerId === buyerId &&
            p.status === "SUCCEEDED",
        )
        .map((p) => ({ id: p.id })),
    digitalProductPurchase: {
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; status: string; firstDownloadedAt?: null };
        data: Partial<Purchase>;
      }) => {
        const hit = mockPurchases.filter(
          (p) =>
            p.id === where.id &&
            p.status === where.status &&
            (!("firstDownloadedAt" in where) || p.firstDownloadedAt === null),
        );
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      },
    },
    digitalProductDownload: {
      findFirst: async ({
        where,
      }: {
        where: {
          purchaseId: string;
          assetId: string;
          isStreamed: boolean;
          createdAt: { gt: Date };
        };
      }) =>
        mockDownloads.find(
          (d) =>
            d.purchaseId === where.purchaseId &&
            d.assetId === where.assetId &&
            d.isStreamed === where.isStreamed &&
            d.createdAt > where.createdAt.gt,
        ) ?? null,
      create: async ({
        data,
      }: {
        data: { purchaseId: string; assetId: string; isStreamed?: boolean };
      }) => {
        mockDownloads.push({
          isStreamed: false,
          ...data,
          createdAt: mockClock,
        });
        return data;
      },
    },
  };
  let queue: Promise<unknown> = Promise.resolve();
  return {
    __esModule: true,
    default: {
      digitalProduct: {
        findUnique: async () => ({ slug: "course-1" }),
      },
      digitalProductAsset: {
        findFirst: async ({
          where,
        }: {
          where: { id?: string; lineageId?: string; status?: string };
        }) => {
          const hit = mockAssets.find(
            (a) =>
              (where.id === undefined || a.id === where.id) &&
              (where.lineageId === undefined ||
                a.lineageId === where.lineageId) &&
              (where.status === undefined || a.status === where.status),
          );
          return hit
            ? { ...hit, product: { ...hit.product, ...mockProductFlags } }
            : null;
        },
        findMany: async () => [
          { lineageId: "lin_1", originalName: "Lesson 1.mp4" },
        ],
      },
      // The purchase row lock: one transaction at a time.
      $transaction: (cb: (t: typeof tx) => Promise<unknown>) => {
        mockTx.count += 1;
        const run = queue.then(() => cb(tx));
        queue = run.catch(() => undefined);
        return run;
      },
    },
  };
});

import { GET as play } from "../../app/api/digital-products/[productId]/assets/[assetId]/play/route";
import { GET as download } from "../../app/api/digital-products/[productId]/assets/[assetId]/download/route";
import { assetPlaybackSchema } from "../../schemas/digital-products";
import prisma from "../../lib/prisma";

const asset = (
  id: string,
  version: number,
  status: string,
  mimeType = "video/mp4",
): Asset => ({
  id,
  lineageId: "lin_1",
  version,
  status,
  storageKey: `products/dp_1/lin_1/${id}.mp4`,
  originalName: "Lesson 1.mp4",
  mimeType,
  durationSeconds: 3 * 3600,
  product: {
    expertProfileId: "cp_owner",
    takenDownAt: null,
    allowVideoDownload: false,
  },
});
const call = (
  route: typeof play,
  assetId = "as_2",
  headers: Record<string, string> = {},
) =>
  route(new Request("http://localhost/x", { headers }), {
    params: Promise.resolve({ productId: "dp_1", assetId }),
  });
const buyer = (status = "SUCCEEDED"): Purchase => ({
  id: "dpp_1",
  productId: "dp_1",
  buyerId: "buyer_1",
  status,
  firstDownloadedAt: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockPurchases.length = 0;
  mockDownloads.length = 0;
  mockAssets.length = 0;
  mockAssets.push(asset("as_1", 1, "SUPERSEDED"), asset("as_2", 2, "VERIFIED"));
  mockProductFlags.allowVideoDownload = false;
  mockClock = new Date("2026-11-29T10:00:00Z");
  vi.useFakeTimers({
    now: mockClock,
    toNotFake: ["nextTick", "setImmediate"],
  });
  mockViewer = { id: "buyer_1", expertProfileId: null, role: "USER" };
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});
afterEach(() => vi.useRealTimers());

describe("play", () => {
  it("lets a SUCCEEDED buyer, the owner and an operator play; refuses a refunded buyer and a stranger", async () => {
    mockPurchases.push(buyer());
    const ok = await call(play);
    expect(ok.status).toBe(200);
    const body = assetPlaybackSchema.parse(await ok.json());
    // Three hours of video: 1 h + 2 × 3 h = 7 h.
    expect(body.url).toBe("https://r2/signed?ttl=25200");
    expect(body.expiresAt).toBe("2026-11-29T17:00:00.000Z");
    expect(presign).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "products/dp_1/lin_1/as_2.mp4",
        bucket: "digital-products",
        responseContentDisposition: "inline",
      }),
    );
    expect(ok.headers.get("cache-control")).toBe("no-store");

    mockPurchases[0].status = "REFUNDED";
    const refunded = await call(play);
    expect(refunded.status).toBe(403);
    expect((await refunded.json()).code).toBe("NOT_ENTITLED");

    mockViewer = { id: "stranger", expertProfileId: null, role: "USER" };
    expect((await call(play)).status).toBe(403);

    mockViewer = { id: "owner", expertProfileId: "cp_owner", role: "USER" };
    expect((await call(play)).status).toBe(200);
    mockViewer = { id: "ops", expertProfileId: null, role: "ADMIN" };
    expect((await call(play)).status).toBe(200);
    // The owner and operators leave no access row; the buyer left one.
    expect(mockDownloads).toHaveLength(1);
  });

  it("resolves a superseded id to the current version and answers a removed one as download does", async () => {
    mockPurchases.push(buyer());
    expect((await call(play, "as_1")).status).toBe(200);
    expect(mockDownloads[0]).toMatchObject({
      assetId: "as_2",
      isStreamed: true,
    });

    mockAssets[1].status = "SUPERSEDED";
    const removed = await call(play, "as_1");
    expect(removed.status).toBe(410);
    expect((await removed.json()).code).toBe("FILE_REMOVED");
    expect((await call(play, "as_missing")).status).toBe(404);
  });

  it("stamps firstDownloadedAt once and writes one streamed row per 24 hours", async () => {
    mockPurchases.push(buyer());
    await call(play);
    const first = mockPurchases[0].firstDownloadedAt;
    expect(first).toEqual(mockClock);
    mockClock = new Date("2026-11-29T20:00:00Z");
    vi.setSystemTime(mockClock);
    await call(play);
    await call(play);
    expect(mockPurchases[0].firstDownloadedAt).toBe(first);
    expect(mockDownloads).toHaveLength(1);

    mockClock = new Date("2026-11-30T10:00:01Z");
    vi.setSystemTime(mockClock);
    await call(play);
    expect(mockDownloads.map((d) => d.isStreamed)).toEqual([true, true]);
  });

  it("refuses to play a file that is not a video", async () => {
    mockPurchases.push(buyer());
    mockAssets[1].mimeType = "application/pdf";
    const res = await call(play);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_PLAYABLE");
    expect(mockDownloads).toHaveLength(0);
    expect(mockPurchases[0].firstDownloadedAt).toBeNull();
  });

  it("orders a refund racing a play by the purchase lock", async () => {
    // The refund locks the purchase first: the play finds nothing to lock and returns no link.
    mockPurchases.push(buyer());
    const refund = (tx: {
      digitalProductPurchase: { updateMany: (a: object) => Promise<unknown> };
    }) =>
      tx.digitalProductPurchase.updateMany({
        where: { id: "dpp_1", status: "SUCCEEDED" },
        data: { status: "REFUNDED" },
      });
    const refundFirst = prisma.$transaction(refund as never);
    const lost = call(play);
    await refundFirst;
    const refused = await lost;
    expect(refused.status).toBe(403);
    expect(await refused.json()).not.toHaveProperty("url");
    expect(mockDownloads).toHaveLength(0);

    // The play locks first: it is recorded, and the refund commits after it.
    mockPurchases[0].status = "SUCCEEDED";
    const entered = mockTx.count + 1;
    const won = call(play);
    while (mockTx.count < entered) {
      await new Promise((r) => setImmediate(r));
    }
    const refundAfter = prisma.$transaction(refund as never);
    expect((await won).status).toBe(200);
    await refundAfter;
    expect(mockDownloads).toHaveLength(1);
    expect(mockPurchases[0].status).toBe("REFUNDED");
  });
});

describe("download of a video", () => {
  it("is refused without allowVideoDownload, before any access is recorded", async () => {
    mockPurchases.push(buyer());
    const res = await call(download);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error:
        "The expert lets buyers watch this video in the app but not download it",
      code: "VIDEO_DOWNLOAD_DISABLED",
    });
    expect(mockDownloads).toHaveLength(0);
    expect(mockPurchases[0].firstDownloadedAt).toBeNull();
    const browser = await call(download, "as_2", { accept: "text/html" });
    expect(browser.status).toBe(303);
    expect(browser.headers.get("location")).toBe(
      "http://localhost/explore/products/course-1?notice=video-stream-only",
    );
  });

  it("is served when the expert allows it", async () => {
    mockPurchases.push(buyer());
    mockProductFlags.allowVideoDownload = true;
    const res = await call(download);
    expect(res.status).toBe(302);
    expect(mockDownloads).toEqual([
      expect.objectContaining({ assetId: "as_2", isStreamed: false }),
    ]);
    expect(presign).toHaveBeenCalledWith(
      expect.objectContaining({
        expiresInSeconds: 300,
        responseContentDisposition: expect.stringMatching(/^attachment;/),
      }),
    );
  });
});

describe("a signing failure on first access", () => {
  const unsigned = () => {
    expect(mockPurchases[0].firstDownloadedAt).toBeNull();
    expect(mockDownloads).toHaveLength(0);
    expect(mockTx.count).toBe(0);
  };
  beforeEach(() => {
    mockPurchases.push(buyer());
    mockTx.count = 0;
  });

  it("leaves the play unrecorded when the signer throws or the products bucket is not configured", async () => {
    presign.mockImplementationOnce(() => {
      throw new Error("R2 is not configured");
    });
    await expect(call(play)).rejects.toThrow("R2 is not configured");
    unsigned();

    delete process.env.R2_DIGITAL_PRODUCTS_BUCKET;
    await expect(call(play)).rejects.toThrow(
      "R2_DIGITAL_PRODUCTS_BUCKET is not configured",
    );
    unsigned();
  });

  it("leaves the download unrecorded when the signer throws or the products bucket is not configured", async () => {
    mockAssets[1].mimeType = "application/pdf";
    presign.mockImplementationOnce(() => {
      throw new Error("R2 is not configured");
    });
    await expect(call(download)).rejects.toThrow("R2 is not configured");
    unsigned();

    delete process.env.R2_DIGITAL_PRODUCTS_BUCKET;
    await expect(call(download)).rejects.toThrow(
      "R2_DIGITAL_PRODUCTS_BUCKET is not configured",
    );
    unsigned();

    // Once signing works, the first download is recorded as before.
    process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
    const res = await call(download);
    expect(res.status).toBe(302);
    expect(mockPurchases[0].firstDownloadedAt).toEqual(mockClock);
    expect(mockDownloads).toHaveLength(1);
  });
});
