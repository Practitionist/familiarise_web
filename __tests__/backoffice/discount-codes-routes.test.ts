/**
 * @vitest-environment node
 */

/**
 * The discount code routes: a create checkout will price, an edit that is
 * compare-and-set on the row it read, the lock once a code has been used, and
 * one audit row per change that landed.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));

const mockCodes = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  updateMany: vi.fn(),
  fields: { maxUses: "maxUses column" },
}));
const mockPayments = vi.hoisted(() => ({ findFirst: vi.fn() }));
const mockOpsLog = vi.hoisted(() => ({
  create: vi.fn(async function (_args: { data: Record<string, unknown> }) {
    return {
      id: "ops-row",
    };
  }),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    get discountCode() {
      return mockCodes;
    },
    get payment() {
      return mockPayments;
    },
    get opsActionLog() {
      return mockOpsLog;
    },
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(db),
  };
  return { __esModule: true, default: db };
});

import { GET, POST } from "../../app/api/admin/discount-codes/route";
import { PATCH } from "../../app/api/admin/discount-codes/[codeId]/route";
import { discountCodePageSchema } from "../../lib/backoffice/discount-codes";
import {
  computeDiscountPaise,
  isWellFormedDiscount,
} from "../../lib/payments/pricing/derive-checkout-amount";

const CODE_ID = "0193a1b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b";
const reason = "Launch campaign for December";
const FUTURE = "2099-01-01T00:00:00.000Z";

const post = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("http://test/api/admin/discount-codes", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
const patch = (body: Record<string, unknown>, codeId = CODE_ID) =>
  PATCH(
    new NextRequest(`http://test/api/admin/discount-codes/${codeId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ codeId }) },
  );

const stored = {
  code: "WELCOME10",
  description: "Welcome offer",
  discountType: "PERCENTAGE",
  percentBps: 1000,
  amountPaise: null,
  isActive: true,
  expiresAt: null,
  maxUses: 100,
  currentUses: 0,
  maxDiscountPaise: 30_000,
};
const percentage = {
  code: "welcome10 ",
  discountType: "PERCENTAGE",
  percentBps: 1000,
  reason,
};
const fixedAmount = {
  code: "FLAT200",
  discountType: "FIXED_AMOUNT",
  amountPaise: 20_000,
  reason,
};
const auditRow = () => mockOpsLog.create.mock.calls[0][0].data;

beforeEach(() => {
  vi.clearAllMocks();
  mockCodes.findMany.mockResolvedValue([]);
  mockCodes.count.mockResolvedValue(0);
  mockCodes.findUnique.mockResolvedValue({ ...stored });
  mockCodes.create.mockResolvedValue({ id: "new-code" });
  mockCodes.updateMany.mockResolvedValue({ count: 1 });
  mockPayments.findFirst.mockResolvedValue(null);
});

describe("POST /api/admin/discount-codes", () => {
  it("creates the code in the form checkout looks up, with a UUIDv7 id, and writes one audit row", async () => {
    const res = await post({
      ...percentage,
      maxDiscountPaise: 30_000,
      maxUses: 100,
      expiresAt: FUTURE,
      description: " Welcome offer ",
    });
    expect(res.status).toBe(201);
    const { data } = mockCodes.create.mock.calls[0][0];
    expect(data).toMatchObject({
      code: "WELCOME10",
      description: "Welcome offer",
      discountType: "PERCENTAGE",
      percentBps: 1000,
      amountPaise: null,
      maxUses: 100,
      maxDiscountPaise: 30_000,
      expiresAt: new Date(FUTURE),
    });
    expect(data.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({
      actorUserId: "admin-1",
      surface: "discounts.manage",
      action: "discountCode.create",
      targetKind: "DiscountCode",
      targetId: "new-code",
      reason,
      after: expect.objectContaining({ code: "WELCOME10", expiresAt: FUTURE }),
    });
  });

  it("creates a fixed amount in paise with no cap, limit or expiry", async () => {
    const res = await post(fixedAmount);
    expect(res.status).toBe(201);
    expect(mockCodes.create.mock.calls[0][0].data).toMatchObject({
      code: "FLAT200",
      discountType: "FIXED_AMOUNT",
      percentBps: null,
      amountPaise: 20_000,
      maxDiscountPaise: null,
      maxUses: null,
      expiresAt: null,
    });
  });

  it.each([
    ["a percentage", percentage],
    ["a fixed amount", fixedAmount],
  ])("stores %s as a row checkout prices", async (_name, body) => {
    expect((await post(body)).status).toBe(201);
    const { data } = mockCodes.create.mock.calls[0][0];
    expect(isWellFormedDiscount(data)).toBe(true);
    expect(() => computeDiscountPaise(100_000, data)).not.toThrow();
  });

  it("answers a duplicate code with a plain 409 from the unique index, and no audit row", async () => {
    mockCodes.create.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );
    const res = await post(percentage);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "CODE_TAKEN",
      error: "The code WELCOME10 already exists.",
    });
    // The index decides: the route never reads first to see whether the code is free.
    expect(mockCodes.findUnique).not.toHaveBeenCalled();
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ["no reason", { ...percentage, reason: undefined }],
    ["a code with a space inside", { ...percentage, code: "WEL COME" }],
    ["a code of two characters", { ...percentage, code: "AB" }],
    ["a percentage of 0", { ...percentage, percentBps: 0 }],
    ["a percentage above 100", { ...percentage, percentBps: 10_100 }],
    ["a fractional basis point", { ...percentage, percentBps: 12.5 }],
    ["a percentage with no value", { ...percentage, percentBps: undefined }],
    [
      "a percentage with a fixed amount too",
      { ...percentage, amountPaise: 500 },
    ],
    [
      "a fixed amount of fractional paise",
      { ...fixedAmount, amountPaise: 100.5 },
    ],
    [
      "a fixed amount past what a number holds exactly",
      { ...fixedAmount, amountPaise: Number.MAX_SAFE_INTEGER + 1 },
    ],
    [
      "a fixed amount with a percentage too",
      { ...fixedAmount, percentBps: 1000 },
    ],
    ["a cap on a fixed amount", { ...fixedAmount, maxDiscountPaise: 10_000 }],
    ["a cap of zero", { ...percentage, maxDiscountPaise: 0 }],
    ["a use limit of zero", { ...percentage, maxUses: 0 }],
    ["a fractional use limit", { ...percentage, maxUses: 1.5 }],
    [
      "a currency, which a code never names",
      { ...percentage, currency: "USD" },
    ],
    [
      "an expiry in the past",
      { ...percentage, expiresAt: "2020-01-01T00:00:00.000Z" },
    ],
    [
      "an expiry that is not an instant",
      { ...percentage, expiresAt: "next week" },
    ],
  ])("refuses %s with a 400 and writes nothing", async (_name, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(typeof (await res.json()).error).toBe("string");
    expect(mockCodes.create).not.toHaveBeenCalled();
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/admin/discount-codes/[codeId]", () => {
  it("pauses a code by compare-and-set on every value it read, and records before and after", async () => {
    const res = await patch({ isActive: false, reason });
    expect(res.status).toBe(200);
    expect(mockCodes.updateMany).toHaveBeenCalledTimes(1);
    const { where, data } = mockCodes.updateMany.mock.calls[0][0];
    expect(where).toEqual({ id: CODE_ID, ...stored });
    expect(data).toMatchObject({ isActive: false, code: "WELCOME10" });
    expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({
      surface: "discounts.manage",
      action: "discountCode.update",
      targetKind: "DiscountCode",
      targetId: CODE_ID,
      reason,
      before: expect.objectContaining({ isActive: true }),
      after: expect.objectContaining({ isActive: false }),
    });
    // A pause changes no term, so the lock's payment read is never needed.
    expect(mockPayments.findFirst).not.toHaveBeenCalled();
  });

  it("409 CODE_CHANGED with no audit row when someone else's change landed first", async () => {
    mockCodes.updateMany.mockResolvedValue({ count: 0 });
    const res = await patch({ description: "New wording", reason });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "CODE_CHANGED",
      error: "This code was changed by someone else. Reload and try again.",
    });
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ["the same values", { isActive: true, description: "Welcome offer" }],
    ["no field at all", {}],
    ["the same expiry and limit", { expiresAt: null, maxUses: 100 }],
  ])(
    "409 CODE_UNCHANGED for %s, with no write and no audit row",
    async (_name, body) => {
      const res = await patch({ ...body, reason });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("CODE_UNCHANGED");
      expect(mockCodes.updateMany).not.toHaveBeenCalled();
      expect(mockOpsLog.create).not.toHaveBeenCalled();
    },
  );

  it("changes the terms of a code no one has used, re-checking in the write that no payment holds it", async () => {
    const res = await patch({ percentBps: 1500, code: "welcome15", reason });
    expect(res.status).toBe(200);
    expect(mockPayments.findFirst).toHaveBeenCalledWith({
      where: { discountCodeId: CODE_ID },
      select: { id: true },
    });
    const { where, data } = mockCodes.updateMany.mock.calls[0][0];
    expect(where).toEqual({
      id: CODE_ID,
      ...stored,
      payments: { none: {} },
    });
    expect(data).toMatchObject({ percentBps: 1500, code: "WELCOME15" });
  });

  describe("once the code has been used", () => {
    const locked = [
      ["the code", { code: "OTHER10" }],
      [
        "the type",
        {
          discountType: "FIXED_AMOUNT",
          percentBps: null,
          amountPaise: 20_000,
          maxDiscountPaise: null,
        },
      ],
      ["the value", { percentBps: 2000 }],
    ] as const;

    it.each(locked)(
      "refuses to change %s after a counted use",
      async (_name, body) => {
        mockCodes.findUnique.mockResolvedValue({ ...stored, currentUses: 1 });
        const res = await patch({ ...body, reason });
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("CODE_IN_USE");
        expect(mockCodes.updateMany).not.toHaveBeenCalled();
        expect(mockOpsLog.create).not.toHaveBeenCalled();
      },
    );

    it.each(locked)(
      "refuses to change %s when a payment was priced with it, even with no use counted",
      async (_name, body) => {
        mockPayments.findFirst.mockResolvedValue({ id: "pay-1" });
        const res = await patch({ ...body, reason });
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("CODE_IN_USE");
        expect(mockCodes.updateMany).not.toHaveBeenCalled();
      },
    );

    it("still changes the description, state, expiry, limit and cap", async () => {
      mockCodes.findUnique.mockResolvedValue({ ...stored, currentUses: 12 });
      const res = await patch({
        description: "Extended",
        isActive: false,
        expiresAt: FUTURE,
        maxUses: 50,
        maxDiscountPaise: 20_000,
        reason,
      });
      expect(res.status).toBe(200);
      expect(mockCodes.updateMany.mock.calls[0][0].data).toMatchObject({
        description: "Extended",
        isActive: false,
        expiresAt: new Date(FUTURE),
        maxUses: 50,
        maxDiscountPaise: 20_000,
      });
    });

    it("refuses a use limit below the uses already counted", async () => {
      mockCodes.findUnique.mockResolvedValue({ ...stored, currentUses: 12 });
      const res = await patch({ maxUses: 11, reason });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "MAX_USES_BELOW_USES",
        error:
          "This code has been used 12 times, so its limit cannot be lower.",
      });
      expect(mockCodes.updateMany).not.toHaveBeenCalled();
    });

    it("accepts a use limit equal to the uses already counted", async () => {
      mockCodes.findUnique.mockResolvedValue({ ...stored, currentUses: 12 });
      expect((await patch({ maxUses: 12, reason })).status).toBe(200);
    });
  });

  it.each([
    ["an expiry in the past", { expiresAt: "2020-01-01T00:00:00.000Z" }],
    ["a percentage above 100", { percentBps: 10_100 }],
    [
      "a fixed amount that keeps its cap",
      { discountType: "FIXED_AMOUNT", percentBps: null, amountPaise: 20_000 },
    ],
    [
      "a fixed amount that keeps its percentage",
      { discountType: "FIXED_AMOUNT" },
    ],
    ["a currency, which a code never names", { currency: "USD" }],
    ["no reason", { isActive: false, reason: undefined }],
  ])("refuses %s with a 400 and writes nothing", async (_name, body) => {
    const res = await patch({ reason, ...body });
    expect(res.status).toBe(400);
    expect(mockCodes.updateMany).not.toHaveBeenCalled();
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it("answers a rename onto an existing code with a plain 409", async () => {
    mockCodes.updateMany.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );
    const res = await patch({ code: "TAKEN10", reason });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "CODE_TAKEN",
      error: "The code TAKEN10 already exists.",
    });
  });

  it.each([
    ["an id that is not an id", "not-an-id", 0],
    ["an id no code has", CODE_ID, 1],
  ])("answers 404 for %s", async (_name, codeId, reads) => {
    mockCodes.findUnique.mockResolvedValue(null);
    const res = await patch({ isActive: false, reason }, codeId);
    expect(res.status).toBe(404);
    // Free text is never compared against the id column.
    expect(mockCodes.findUnique).toHaveBeenCalledTimes(reads);
  });
});

describe("GET /api/admin/discount-codes", () => {
  const get = (query = "") =>
    GET(new NextRequest(`http://test/api/admin/discount-codes${query}`));

  it("returns a page the screen's schema parses, saying which codes a payment references", async () => {
    const createdAt = new Date("2026-12-01T00:00:00.000Z");
    mockCodes.findMany.mockResolvedValue([
      {
        id: "c-1",
        ...stored,
        currentUses: 0,
        createdAt,
        payments: [{ id: "p" }],
      },
      { id: "c-2", ...stored, code: "FRESH", createdAt, payments: [] },
    ]);
    mockCodes.count.mockResolvedValue(2);
    const res = await get();
    expect(res.status).toBe(200);
    const page = discountCodePageSchema.parse(await res.json());
    expect(page.codes.map((code) => code.referencedByPayment)).toEqual([
      true,
      false,
    ]);
    expect(page.codes[0].currentUses).toBe(0);
    expect(page).toMatchObject({ total: 2, page: 1, limit: 20 });
    const args = mockCodes.findMany.mock.calls[0][0];
    expect(args.relationLoadStrategy).toBe("join");
    expect(args.orderBy.at(-1)).toEqual({ id: "asc" });
    expect(args.where).toEqual({});
  });

  it("searches by the code in its stored form, never by id", async () => {
    await get("?q=%20welcome%20");
    expect(mockCodes.findMany.mock.calls[0][0].where).toEqual({
      code: { contains: "WELCOME" },
    });
  });

  it.each([
    ["PAUSED", { isActive: false }],
    ["EXPIRED", { isActive: true, expiresAt: { lt: expect.any(Date) } }],
  ])("filters %s codes", async (state, where) => {
    await get(`?state=${state}`);
    expect(mockCodes.findMany.mock.calls[0][0].where).toEqual(where);
    expect(mockCodes.count.mock.calls[0][0].where).toEqual(where);
  });

  it("filters used-up codes by comparing the uses with the limit column", async () => {
    await get("?state=USED_UP");
    expect(mockCodes.findMany.mock.calls[0][0].where).toEqual({
      isActive: true,
      AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { gte: expect.any(Date) } }] },
        { maxUses: { not: null }, currentUses: { gte: "maxUses column" } },
      ],
    });
  });

  it("reads every code for a state it does not know", async () => {
    await get("?state=DELETED");
    expect(mockCodes.findMany.mock.calls[0][0].where).toEqual({});
  });
});
