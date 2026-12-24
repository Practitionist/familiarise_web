/**
 * @vitest-environment node
 */

/**
 * A free claim decides under the product row lock. For an organisation's
 * product it then holds the organisation row with a same-value swap that
 * matches only an ACTIVE, hosting organisation: a deactivation that committed
 * first (or while the claim waited on the row) makes the swap miss, and the
 * claim is refused with no purchase row and no receipt. The pre-transaction
 * reads here say the organisation may sell, as a snapshot taken before the
 * deactivation would. The claim then re-reads, under the same lock, that the
 * product is PUBLISHED and free, and holds an organisation-only product's
 * claimer's ACTIVE membership row the same way, so a removal lands wholly
 * before the claim (refused) or after it (the entitlement stands).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: {
        user: { id: "buyer_1", expertProfileId: null, role: "USER" },
      },
    };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  checkoutLimiter: {},
}));
vi.mock("../../utils/appointmentlock", () => ({
  BookingLockUnavailableError: class extends Error {},
  DigitalProductPurchaseInProgressError: class extends Error {},
  lockDigitalProductPurchase: (_p: string, _b: string, fn: () => unknown) =>
    fn(),
}));
const mockStageReceipt = vi.hoisted(() =>
  vi.fn(async () => [{ staged: { id: "fe_1" } }]),
);
vi.mock("../../lib/digital-products/purchase-email", () => ({
  prepareDigitalProductReceipt: async (input: { purchaseId: string }) => ({
    purchaseId: input.purchaseId,
  }),
  stageDigitalProductReceipt: () => mockStageReceipt(),
  flushDigitalProductReceipt: async () => undefined,
}));

type Product = {
  id: string;
  expertProfileId: string | null;
  organizationId: string | null;
  visibility: string;
  status: string;
  takenDownAt: Date | null;
  pricePaise: number;
};
const mockState = vi.hoisted(() => ({
  product: null as unknown as Product,
  org: { status: "ACTIVE", canHost: true },
  /** Rows the organisation swap matches: 0 when a deactivation committed first. */
  orgSwapCount: 1,
  /** What a write that won the product lock changed, as the claim's transaction reads it. */
  locked: {} as Partial<Product>,
  /** The claimer's membership row as the database holds it. */
  memberStatus: "ACTIVE",
  /** Whether the claim's transaction holds the membership row until it ends. */
  memberRowHeld: false,
  /** Where a concurrent removal runs: before the claim reaches the membership, or just before its insert. */
  removalAt: null as null | "beforeMembership" | "beforeInsert",
  /** The order in which the claim's insert and the removal took effect. */
  effects: [] as string[],
  purchases: [] as Array<Record<string, unknown>>,
}));

/** Removals that wait on the claim's hold of the membership row; they run when its transaction ends. */
const mockWaitingRemovals: Array<() => void> = vi.hoisted(() => []);

/** A removal writes the membership row; while the claim holds that row, it waits for the claim to end. */
function mockRemoveMember() {
  const remove = () => {
    mockState.memberStatus = "REMOVED";
    mockState.effects.push("removed");
  };
  if (mockState.memberRowHeld) mockWaitingRemovals.push(remove);
  else remove();
}

const mockTx = vi.hoisted(() => ({
  $executeRaw: vi.fn(async () => 1),
  digitalProduct: {
    findFirst: vi.fn(async function () {
      return {
        id: mockState.product.id,
        expertProfileId: mockState.product.expertProfileId,
        organizationId: mockState.product.organizationId,
      };
    }),
    findUnique: vi.fn(async function () {
      return {
        ...mockState.product,
        ...mockState.locked,
      };
    }),
  },
  organization: {
    updateMany: vi.fn(async () => {
      if (mockState.removalAt === "beforeMembership") mockRemoveMember();
      return { count: mockState.orgSwapCount };
    }),
  },
  orgMembership: {
    findFirst: vi.fn(async () =>
      mockState.memberStatus === "ACTIVE" ? { id: "mem_1" } : null,
    ),
    updateMany: vi.fn(async ({ where }: { where: { status: string } }) => {
      if (where.status !== mockState.memberStatus) return { count: 0 };
      mockState.memberRowHeld = true;
      return { count: 1 };
    }),
  },
  digitalProductPurchase: {
    findFirst: vi.fn(async () => null),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      if (mockState.removalAt === "beforeInsert") mockRemoveMember();
      mockState.purchases.push(data);
      mockState.effects.push("claimed");
      return { id: data.id };
    }),
  },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findUnique: async () => ({
        ...mockState.product,
        organization: mockState.product.organizationId ? mockState.org : null,
      }),
    },
    orgMembership: {
      findUnique: async () => null,
      findFirst: async () => ({ id: "mem_1" }),
    },
    $transaction: async (cb: (tx: typeof mockTx) => unknown) => {
      try {
        return await cb(mockTx);
      } finally {
        mockState.memberRowHeld = false;
        for (const removal of mockWaitingRemovals.splice(0)) removal();
      }
    },
  },
}));

import { POST as claim } from "../../app/api/digital-products/[productId]/claim/route";

const params = { params: Promise.resolve({ productId: "dp_1" }) };
const req = () => new Request("http://localhost/x", { method: "POST" });

function orgProduct(): Product {
  return {
    id: "dp_1",
    expertProfileId: null,
    organizationId: "org_a",
    visibility: "PUBLIC",
    status: "PUBLISHED",
    takenDownAt: null,
    pricePaise: 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ENABLE_HOST_ORGS = "true";
  mockState.product = orgProduct();
  mockState.org = { status: "ACTIVE", canHost: true };
  mockState.orgSwapCount = 1;
  mockState.purchases = [];
  mockState.locked = {};
  mockState.memberStatus = "ACTIVE";
  mockState.memberRowHeld = false;
  mockState.removalAt = null;
  mockState.effects = [];
  mockWaitingRemovals.length = 0;
});

describe("a free claim of an organisation's product", () => {
  it("is refused when a deactivation committed first: the organisation swap matches no row", async () => {
    mockState.orgSwapCount = 0;

    const res = await claim(req(), params);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_FOR_SALE");
    expect(mockState.purchases).toHaveLength(0);
    expect(mockStageReceipt).not.toHaveBeenCalled();
  });

  it("holds the organisation row after the product lock and before the purchase insert", async () => {
    const res = await claim(req(), params);

    expect(res.status).toBe(201);
    expect(mockState.purchases).toEqual([
      expect.objectContaining({ amountPaise: 0, status: "SUCCEEDED" }),
    ]);
    expect(mockTx.organization.updateMany).toHaveBeenCalledWith({
      where: { id: "org_a", status: "ACTIVE", canHost: true },
      data: { canHost: true },
    });
    const lockAt = mockTx.$executeRaw.mock.invocationCallOrder[0];
    const swapAt = mockTx.organization.updateMany.mock.invocationCallOrder[0];
    const insertAt =
      mockTx.digitalProductPurchase.create.mock.invocationCallOrder[0];
    expect(lockAt).toBeLessThan(swapAt);
    expect(swapAt).toBeLessThan(insertAt);
  });
});

describe("a free claim of a consultant's product", () => {
  it("writes no organisation row", async () => {
    mockState.product = {
      ...orgProduct(),
      expertProfileId: "cp_1",
      organizationId: null,
    };

    const res = await claim(req(), params);

    expect(res.status).toBe(201);
    expect(mockTx.organization.updateMany).not.toHaveBeenCalled();
  });
});

describe("a free claim re-checked under the product lock", () => {
  it("is refused with PRICE_CHANGED when a price edit won the lock", async () => {
    mockState.locked = { pricePaise: 50_000 };

    const res = await claim(req(), params);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PRICE_CHANGED");
    expect(mockState.purchases).toHaveLength(0);
    expect(mockStageReceipt).not.toHaveBeenCalled();
  });

  it("is refused as not for sale when an archive won the lock", async () => {
    mockState.locked = { status: "ARCHIVED" };

    const res = await claim(req(), params);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_FOR_SALE");
    expect(mockState.purchases).toHaveLength(0);
  });

  it("refuses an organisation-only product once the claimer's membership was removed", async () => {
    mockState.product = { ...orgProduct(), visibility: "ORG_ONLY" };
    mockState.memberStatus = "REMOVED";

    const res = await claim(req(), params);

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ORG_MEMBERSHIP_REQUIRED");
    expect(mockState.purchases).toHaveLength(0);
    expect(mockTx.orgMembership.updateMany).toHaveBeenCalledWith({
      where: { userId: "buyer_1", organizationId: "org_a", status: "ACTIVE" },
      data: { status: "ACTIVE" },
    });
  });

  it("claims as before when nothing changed, for a member of an organisation-only product", async () => {
    mockState.product = { ...orgProduct(), visibility: "ORG_ONLY" };

    const res = await claim(req(), params);

    expect(res.status).toBe(201);
    expect(mockState.purchases).toEqual([
      expect.objectContaining({ amountPaise: 0, status: "SUCCEEDED" }),
    ]);
  });
});

describe("an organisation-only free claim racing the claimer's removal", () => {
  beforeEach(() => {
    mockState.product = { ...orgProduct(), visibility: "ORG_ONLY" };
  });

  it("removal first: a removal that commits before the claim reaches the membership refuses the claim", async () => {
    mockState.removalAt = "beforeMembership";

    const res = await claim(req(), params);

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ORG_MEMBERSHIP_REQUIRED");
    expect(mockState.purchases).toHaveLength(0);
    expect(mockStageReceipt).not.toHaveBeenCalled();
    expect(mockState.effects).toEqual(["removed"]);
  });

  it("claim first: the claim holds the membership row, so a removal arriving before the insert waits for the claim to commit", async () => {
    mockState.removalAt = "beforeInsert";

    const res = await claim(req(), params);

    expect(res.status).toBe(201);
    expect(mockState.purchases).toHaveLength(1);
    expect(mockState.effects).toEqual(["claimed", "removed"]);
    expect(mockState.memberStatus).toBe("REMOVED");
  });

  it("holds the membership after the product lock and the organisation row, before the insert", async () => {
    const res = await claim(req(), params);

    expect(res.status).toBe(201);
    const lockAt = mockTx.$executeRaw.mock.invocationCallOrder[0];
    const orgAt = mockTx.organization.updateMany.mock.invocationCallOrder[0];
    const memberAt =
      mockTx.orgMembership.updateMany.mock.invocationCallOrder[0];
    const insertAt =
      mockTx.digitalProductPurchase.create.mock.invocationCallOrder[0];
    expect(lockAt).toBeLessThan(orgAt);
    expect(orgAt).toBeLessThan(memberAt);
    expect(memberAt).toBeLessThan(insertAt);
  });

  it("writes no membership row for a public product", async () => {
    mockState.product = orgProduct();

    const res = await claim(req(), params);

    expect(res.status).toBe(201);
    expect(mockTx.orgMembership.updateMany).not.toHaveBeenCalled();
  });
});
