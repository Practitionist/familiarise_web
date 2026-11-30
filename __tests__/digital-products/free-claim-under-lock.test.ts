/**
 * @jest-environment node
 */

/**
 * A free claim decides under the product row lock. For an organisation's
 * product it then holds the organisation row with a same-value swap that
 * matches only an ACTIVE, hosting organisation: a deactivation that committed
 * first (or while the claim waited on the row) makes the swap miss, and the
 * claim is refused with no purchase row and no receipt. The pre-transaction
 * reads here say the organisation may sell, as a snapshot taken before the
 * deactivation would. The claim then re-reads, under the same lock, that the
 * product is PUBLISHED and free and that an organisation-only product's
 * claimer is still a member.
 */

jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: jest.fn(async () => ({
    session: {
      user: { id: "buyer_1", consultantProfileId: null, role: "USER" },
    },
  })),
}));
jest.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  checkoutLimiter: {},
}));
jest.mock("../../utils/appointmentlock", () => ({
  BookingLockUnavailableError: class extends Error {},
  DigitalProductPurchaseInProgressError: class extends Error {},
  lockDigitalProductPurchase: (_p: string, _b: string, fn: () => unknown) =>
    fn(),
}));
const mockStageReceipt = jest.fn(async () => [{ staged: { id: "fe_1" } }]);
jest.mock("../../lib/digital-products/purchase-email", () => ({
  prepareDigitalProductReceipt: async (input: { purchaseId: string }) => ({
    purchaseId: input.purchaseId,
  }),
  stageDigitalProductReceipt: () => mockStageReceipt(),
  flushDigitalProductReceipt: async () => undefined,
}));

type Product = {
  id: string;
  consultantProfileId: string | null;
  organizationId: string | null;
  visibility: string;
  status: string;
  takenDownAt: Date | null;
  pricePaise: number;
};
const mockState = {
  product: null as unknown as Product,
  org: { status: "ACTIVE", canHost: true },
  /** Rows the organisation swap matches: 0 when a deactivation committed first. */
  orgSwapCount: 1,
  /** What a write that won the product lock changed, as the claim's transaction reads it. */
  locked: {} as Partial<Product>,
  /** Whether the claimer is still an ACTIVE member when read under the lock. */
  lockedMember: true,
  purchases: [] as Array<Record<string, unknown>>,
};

const mockTx = {
  $executeRaw: jest.fn(async () => 1),
  digitalProduct: {
    findFirst: jest.fn(async () => ({
      id: mockState.product.id,
      consultantProfileId: mockState.product.consultantProfileId,
      organizationId: mockState.product.organizationId,
    })),
    findUnique: jest.fn(async () => ({
      ...mockState.product,
      ...mockState.locked,
    })),
  },
  organization: {
    updateMany: jest.fn(async () => ({ count: mockState.orgSwapCount })),
  },
  membership: {
    findFirst: jest.fn(async () =>
      mockState.lockedMember ? { id: "mem_1" } : null,
    ),
  },
  digitalProductPurchase: {
    findFirst: jest.fn(async () => null),
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
      mockState.purchases.push(data);
      return { id: data.id };
    }),
  },
};

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findUnique: async () => ({
        ...mockState.product,
        organization: mockState.product.organizationId ? mockState.org : null,
      }),
    },
    membership: {
      findUnique: async () => null,
      findFirst: async () => ({ id: "mem_1" }),
    },
    $transaction: (cb: (tx: typeof mockTx) => unknown) => cb(mockTx),
  },
}));

import { POST as claim } from "../../app/api/digital-products/[productId]/claim/route";

const params = { params: Promise.resolve({ productId: "dp_1" }) };
const req = () => new Request("http://localhost/x", { method: "POST" });

function orgProduct(): Product {
  return {
    id: "dp_1",
    consultantProfileId: null,
    organizationId: "org_a",
    visibility: "PUBLIC",
    status: "PUBLISHED",
    takenDownAt: null,
    pricePaise: 0,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ENABLE_HOST_ORGS = "true";
  mockState.product = orgProduct();
  mockState.org = { status: "ACTIVE", canHost: true };
  mockState.orgSwapCount = 1;
  mockState.purchases = [];
  mockState.locked = {};
  mockState.lockedMember = true;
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
      consultantProfileId: "cp_1",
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
    mockState.lockedMember = false;

    const res = await claim(req(), params);

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ORG_MEMBERSHIP_REQUIRED");
    expect(mockState.purchases).toHaveLength(0);
    expect(mockTx.membership.findFirst).toHaveBeenCalledWith({
      where: { userId: "buyer_1", organizationId: "org_a", status: "ACTIVE" },
      select: { id: true },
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
