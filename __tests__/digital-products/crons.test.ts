/**
 * @vitest-environment node
 */

/**
 * The two digital product sweeps: pending (and recently failed) standalone
 * purchases are settled from Razorpay or failed after 24 hours, rotating by
 * their last check, and the bucket is trimmed to what the rows name, retiring
 * an abandoned upload before its object is deleted.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
  readJobCheckpoint: vi.fn(async () => "products/a/x/v1.pdf"),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
const holding = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: (id: string) => holding(id),
  fetchRazorpayOrder: async (id: string) => ({
    id,
    notes: { type: "digital_product_purchase" },
  }),
}));
vi.mock("../../lib/digital-products/purchase-email", () => ({
  owedReceiptWhere: () => ({ receiptOwed: true }),
  stageOwedDigitalProductReceipts: async () => ({
    checked: 0,
    handled: 0,
    failedIds: [],
  }),
}));
const route = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  routeCapturedPayment: (...a: unknown[]) => route(...a),
}));
const r2Delete = vi.hoisted(() =>
  vi.fn(async function (_opts: { key: string }) {
    return { success: true };
  }),
);
const r2List = vi.hoisted(() => vi.fn());
const r2Abort = vi.hoisted(() =>
  vi.fn(async function (_opts: { key: string; uploadId: string }) {
    return {
      success: true,
    };
  }),
);
vi.mock("../../lib/storage/r2-client", () => ({
  deleteR2Object: (opts: { key: string }) => r2Delete(opts),
  listR2Keys: (...a: unknown[]) => r2List(...a),
  abortR2MultipartUpload: (opts: { key: string; uploadId: string }) =>
    r2Abort(opts),
}));

const HOUR = 60 * 60_000;
type Where = { status: string };
const ago = (ms: number) => new Date(Date.now() - ms);
const dpUpdate = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return { count: 1 };
  }),
);
const dpFindMany = vi.hoisted(() => vi.fn());
const dpFindUnique = vi.hoisted(() => vi.fn());
const assetFindMany = vi.hoisted(() => vi.fn());
const assetQueryRaw = vi.hoisted(() =>
  vi.fn(
    async (
      ..._a: unknown[]
    ): Promise<{ id: string; storageKey: string }[]> => [],
  ),
);
const assetUpdateMany = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
const assetDeleteMany = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
const uploadFindMany = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<{ storageKey: string }[]> => []),
);
const uploadUpdateMany = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return { count: 1 };
  }),
);
const assetRetire = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<{ id: string }[]> => []),
);
const mockStageNotice = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _notice: unknown) => {}),
);
vi.mock("../../lib/storage/upload-closed-notice", () => ({
  stageUploadClosedNotice: (tx: unknown, notice: unknown) =>
    mockStageNotice(tx, notice),
}));
const mockTx = vi.hoisted(() => ({
  digitalProductAsset: {
    updateManyAndReturn: (args: unknown) => assetRetire(args),
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProductPurchase: {
      findMany: (...a: unknown[]) => dpFindMany(...a),
      findUnique: (...a: unknown[]) => dpFindUnique(...a),
      updateMany: (args: unknown) => dpUpdate(args),
    },
    $queryRaw: (...a: unknown[]) => assetQueryRaw(...a),
    digitalProductAsset: {
      findMany: (...a: unknown[]) => assetFindMany(...a),
      updateMany: (...a: unknown[]) => assetUpdateMany(...(a as [])),
      deleteMany: (...a: unknown[]) => assetDeleteMany(...(a as [])),
    },
    multipartUpload: {
      findMany: (args: unknown) => uploadFindMany(args),
      updateMany: (args: unknown) => uploadUpdateMany(args),
    },
    $transaction: (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx),
  },
}));

import {
  hasStandalonePurchaseWork,
  reconcileStandalonePurchases,
} from "../../scripts/payments/reconcile-standalone-purchases";
import { reconcileDigitalProductStorage } from "../../lib/digital-products/storage-sweep";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
  dpFindUnique.mockResolvedValue({ status: "SUCCEEDED" });
  const pending = [
    {
      id: "dpp_cap",
      gatewayOrderId: "order_cap",
      status: "PENDING",
      createdAt: ago(HOUR),
    },
    {
      id: "dpp_old",
      gatewayOrderId: "order_old",
      status: "PENDING",
      createdAt: ago(30 * HOUR),
    },
    {
      id: "dpp_live",
      gatewayOrderId: "order_live",
      status: "PENDING",
      createdAt: ago(30 * HOUR),
    },
  ];
  dpFindMany.mockImplementation(async ({ where }: { where: Where }) =>
    where.status === "PENDING" ? pending : [],
  );
});

it("routes captured orders, fails empty ones after 24 hours and leaves live ones pending", async () => {
  holding.mockImplementation(async (id: string) =>
    id === "order_cap"
      ? { kind: "captured", paymentId: "pay_1", amountPaise: 59_000 }
      : id === "order_live"
        ? { kind: "live" }
        : { kind: "empty" },
  );
  const result = await reconcileStandalonePurchases({ limit: 5 });
  expect(result).toMatchObject({
    scanned: 3,
    recovered: 1,
    expired: 1,
    errors: 0,
  });
  expect(route).toHaveBeenCalledWith({
    orderId: "order_cap",
    notes: { type: "digital_product_purchase" },
    amountPaise: 59_000,
    currency: "INR",
    gatewayPaymentId: "pay_1",
    captureTime: { kind: "payment_started", at: undefined },
  });
  expect(dpUpdate).toHaveBeenCalledWith({
    where: { id: "dpp_old", status: "PENDING" },
    data: { status: "FAILED", reconciledAt: expect.any(Date) },
  });
  expect(dpUpdate).toHaveBeenCalledWith({
    where: { id: "dpp_live", status: "PENDING" },
    data: { reconciledAt: expect.any(Date) },
  });
  // PENDING and FAILED (inside the recovery window) each get a slice; REFUNDED is never read.
  const calls = dpFindMany.mock.calls.map(
    ([a]) => a as { where: Where; take: number; orderBy: unknown[] },
  );
  expect(calls.map((c) => [c.where.status, c.take])).toEqual([
    ["PENDING", 5],
    ["FAILED", 2],
  ]);
  expect(calls[0].orderBy[0]).toEqual({
    reconciledAt: { sort: "asc", nulls: "first" },
  });
});

interface Row {
  id: string;
  gatewayOrderId: string;
  status: string;
  createdAt: Date;
  reconciledAt: Date | null;
}

/** Back the digital rail with rows that honour status, rotation order, take and CAS. */
function useStore(store: Row[]) {
  dpFindMany.mockImplementation(
    async ({ where, take }: { where: Where; take: number }) =>
      store
        .filter((r) => r.status === where.status)
        .sort(
          (a, b) =>
            (a.reconciledAt?.getTime() ?? -1) -
              (b.reconciledAt?.getTime() ?? -1) ||
            a.createdAt.getTime() - b.createdAt.getTime(),
        )
        .slice(0, take),
  );
  dpFindUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) =>
      store.find((r) => r.id === where.id),
  );
  dpUpdate.mockImplementation(async (args: unknown) => {
    const { where, data } = args as {
      where: { id: string; status: string };
      data: Partial<Row>;
    };
    const row = store.find(
      (r) => r.id === where.id && r.status === where.status,
    );
    if (row) Object.assign(row, data);
    return { count: row ? 1 : 0 };
  });
}

it("rotates a full page of failing gateway reads so a captured order behind it settles", async () => {
  const store: Row[] = [
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `dpp_bad${i}`,
      gatewayOrderId: `order_bad${i}`,
      status: "PENDING",
      createdAt: ago(3 * HOUR + i),
      reconciledAt: null,
    })),
    {
      id: "dpp_good",
      gatewayOrderId: "order_good",
      status: "PENDING",
      createdAt: ago(2 * HOUR),
      reconciledAt: null,
    },
  ];
  const created = new Map(store.map((r) => [r.id, r.createdAt]));
  useStore(store);
  holding.mockImplementation(async (id: string) => {
    if (id.startsWith("order_bad")) throw new Error("gateway 500");
    return id === "order_good"
      ? { kind: "captured", paymentId: "pay_g", amountPaise: 59_000 }
      : { kind: "empty" };
  });
  route.mockImplementation(async ({ orderId }: { orderId: string }) => {
    const row = store.find((r) => r.gatewayOrderId === orderId);
    if (row) row.status = "SUCCEEDED";
  });

  const first = await reconcileStandalonePurchases({ limit: 5 });
  expect(first.errors).toBe(5);
  expect(store.slice(0, 5).every((r) => r.reconciledAt)).toBe(true);
  const second = await reconcileStandalonePurchases({ limit: 5 });
  expect(second.recovered).toBe(1);
  expect(store.find((r) => r.id === "dpp_good")?.status).toBe("SUCCEEDED");
  // The failures keep their order, status and expiry clock.
  for (const row of store.slice(0, 5)) {
    expect(row).toMatchObject({
      status: "PENDING",
      gatewayOrderId: row.id.replace("dpp_", "order_"),
    });
    expect(row.createdAt).toBe(created.get(row.id));
  }
});

it("never lets a page of dead FAILED rows block a PENDING capture, and counts only settled ones", async () => {
  // Captured but refunded by the handler, so each re-route leaves the row FAILED.
  const store: Row[] = [
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `dpp_dead${i}`,
      gatewayOrderId: `order_dead${i}`,
      status: "FAILED",
      createdAt: ago(48 * HOUR + i),
      reconciledAt: null,
    })),
    {
      id: "dpp_cap",
      gatewayOrderId: "order_cap",
      status: "PENDING",
      createdAt: ago(HOUR),
      reconciledAt: ago(HOUR / 4),
    },
  ];
  useStore(store);
  holding.mockResolvedValue({
    kind: "captured",
    paymentId: "pay_x",
    amountPaise: 59_000,
  });
  route.mockImplementation(async ({ orderId }: { orderId: string }) => {
    if (orderId === "order_cap") store[5].status = "SUCCEEDED";
  });

  const result = await reconcileStandalonePurchases({ limit: 5 });
  expect(store[5].status).toBe("SUCCEEDED");
  // The PENDING capture and two FAILED re-routes.
  expect(route).toHaveBeenCalledTimes(3);
  expect(result).toMatchObject({ scanned: 3, recovered: 1, errors: 0 });
});

it("reports idle work only for a digital product purchase", async () => {
  const findFirst = vi.fn();
  // No other purchase table: a read of one would throw.
  const db = { digitalProductPurchase: { findFirst } } as never;
  const now = new Date();

  findFirst.mockResolvedValueOnce({ id: "dpp_1" });
  await expect(hasStandalonePurchaseWork(db, now, () => false)).resolves.toBe(
    true,
  );
  findFirst.mockResolvedValueOnce(null);
  await expect(hasStandalonePurchaseWork(db, now, () => false)).resolves.toBe(
    false,
  );
  expect(findFirst).toHaveBeenCalledTimes(2);
});

const deadRow = (id: string, storageKey: string, status: string) => ({
  id,
  storageKey,
  status,
  originalName: `${id}.pdf`,
  product: {
    id: "p",
    title: "Interview guide",
    organizationId: null,
    expertProfile: { userId: "expert_1" },
  },
  multipartUpload: null,
});

it("tells the uploader once that an abandoned product file upload was cancelled", async () => {
  assetFindMany
    .mockResolvedValueOnce([
      deadRow("a_pend", "products/p/d/v1.pdf", "PENDING"),
    ])
    .mockResolvedValueOnce([
      { id: "a_pend", storageKey: "products/p/d/v1.pdf" },
    ]);
  r2List.mockResolvedValueOnce({ keys: [], truncated: false, objects: [] });
  assetRetire.mockResolvedValueOnce([{ id: "a_pend" }]);

  await reconcileDigitalProductStorage({ limit: 25 });

  expect(mockStageNotice).toHaveBeenCalledTimes(1);
  expect(mockStageNotice).toHaveBeenCalledWith(mockTx, {
    uploaderId: "expert_1",
    entityId: "a_pend",
    fileName: "a_pend.pdf",
    target: "Interview guide",
    outcome: "expired",
    dashboardUrl: "/dashboard/go/expert/products",
    organizationId: null,
  });
});

it("purges old versions, retires a dead upload before deleting it and deletes only unnamed old objects", async () => {
  assetQueryRaw.mockResolvedValueOnce([
    { id: "a_sup", storageKey: "products/p/a/v1.pdf" },
  ]);
  assetFindMany
    .mockResolvedValueOnce([
      deadRow("a_rej", "products/p/b/v1.zip", "REJECTED"),
      deadRow("a_pend", "products/p/d/v1.pdf", "PENDING"),
    ])
    // A commit verified a_pend before the retire CAS, so only a_rej is retired.
    .mockResolvedValueOnce([{ id: "a_rej", storageKey: "products/p/b/v1.zip" }])
    .mockResolvedValueOnce([{ storageKey: "products/p/c/v1.pdf" }]);
  assetUpdateMany.mockResolvedValueOnce({ count: 1 });
  r2List.mockResolvedValueOnce({
    keys: [
      "products/p/c/v1.pdf",
      "products/p/orphan/v1.pdf",
      "products/p/new/v1.pdf",
    ],
    truncated: true,
    objects: [
      { key: "products/p/c/v1.pdf", lastModified: ago(48 * HOUR) },
      { key: "products/p/orphan/v1.pdf", lastModified: ago(48 * HOUR) },
      { key: "products/p/new/v1.pdf", lastModified: ago(HOUR) },
    ],
  });
  const result = await reconcileDigitalProductStorage({ limit: 25 });
  expect(result).toMatchObject({
    supersededPurged: 1,
    uploadsCleared: 1,
    orphansDeleted: 1,
    failed: 0,
    checkpoint: "products/p/new/v1.pdf",
  });
  expect(r2List).toHaveBeenCalledWith(
    expect.objectContaining({ startAfter: "products/a/x/v1.pdf" }),
  );
  expect(r2Delete.mock.calls.map(([o]) => o.key)).toEqual([
    "products/p/a/v1.pdf",
    "products/p/b/v1.zip",
    "products/p/orphan/v1.pdf",
  ]);
  // Superseded over 30 days ago, or behind its lineage's two newest versions.
  const purgeSql = (assetQueryRaw.mock.calls[0][0] as string[]).join("?");
  expect(purgeSql).toMatch(/"supersededAt" < \?/);
  expect(purgeSql).toMatch(/b\.version > a\.version[\s\S]*OFFSET 1/);
  expect(assetUpdateMany).toHaveBeenCalledWith({
    where: { id: { in: ["a_sup"] }, status: "SUPERSEDED", purgedAt: null },
    data: { purgedAt: expect.any(Date) },
  });
  expect(assetRetire).toHaveBeenCalledWith({
    where: { id: { in: ["a_pend"] }, status: "PENDING" },
    data: { status: "REJECTED", rejectReason: "ABANDONED" },
    select: { id: true },
  });
  // The commit won the race, so nobody is told the upload was abandoned.
  expect(mockStageNotice).not.toHaveBeenCalled();
  expect(assetDeleteMany).toHaveBeenCalledWith({
    where: { id: { in: ["a_rej"] }, status: "REJECTED" },
  });
});
