/**
 * @jest-environment node
 */

/**
 * #1824 QA — a gateway refund that threw after its keyed row was reserved is
 * in flight, not a 500: the door answers that PENDING row, a partial amount
 * keeps the seat, and the owed refund it settled by hand is reported.
 */

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-helpers", () =>
  jest.requireActual("../fixtures/ops-door-mocks").adminSurfaceModule(),
);
jest.mock("../../lib/backoffice/money-limit", () =>
  jest.requireActual("../fixtures/ops-door-mocks").moneyBudgetModule(),
);
jest.mock("../../lib/backoffice/refund-eligibility", () =>
  jest.requireActual("../fixtures/ops-door-mocks").openRefundDoorModule(),
);
/** Today's figures: the refundable balance and the ladder quote the run re-prices against. */
const mockRefundable = jest.fn(async (_paymentId: string) => 0);
const mockLadder = jest.fn(async (_paymentId: string, _pct: number) => ({
  amountPaise: 0,
  proratedBasePaise: 0,
}));
jest.mock("../../lib/backoffice/refund-doors", () => ({
  ...jest.requireActual("../../lib/backoffice/refund-doors"),
  refundablePaymentPaise: (paymentId: string) => mockRefundable(paymentId),
  ladderOverrideAmount: (paymentId: string, pct: number) =>
    mockLadder(paymentId, pct),
}));
const create = jest.fn(async (_a: unknown) => ({ id: "row" }));
/** The refund row a key or id lookup finds: by default only the owed refund it settled by hand. */
const mockRefundRow = jest.fn(
  async (_a: unknown): Promise<Record<string, unknown> | null> => ({
    metadata: {
      settledOwed: {
        key: "cancel:appt_1:pay_1",
        reason: "cancellation",
        owedPaise: 5_000,
        settledPaise: 100,
        stillOwedPaise: 4_900,
        note: "Settled ₹1.00 of the owed ₹50.00; ₹49.00 still owed and retrying.",
      },
    },
  }),
);
/** The payment a ₹0 full refund is checked against: credit-funded unless a case says otherwise. */
const mockPaymentRow = jest.fn(async (_a: unknown) => ({
  paymentIntent: "free_credit_1" as string | null,
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findUnique: (a: unknown) => mockPaymentRow(a) },
    opsActionLog: { create: (a: unknown) => create(a) },
    opsActionProposal: { updateMany: async () => ({ count: 1 }) },
    refund: { findUnique: (a: unknown) => mockRefundRow(a) },
  },
}));
const refundBookingPayment = jest.fn();
jest.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) => refundBookingPayment(...a),
}));
jest.mock("../../lib/payments/operations/refund", () => {
  class RefundGatewayError extends Error {
    constructor(
      message: string,
      public code: string,
    ) {
      super(message);
    }
  }
  return {
    RefundGatewayError,
    RefundValidationError: class extends Error {},
    assertRefundReplayMatches: () => undefined,
    findDedupedRefund: async () => ({
      refundId: "ref_1",
      amountRefundedPaise: 100,
      status: "PENDING",
    }),
  };
});

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/refunds/issue/route";
import { POST as legacy } from "../../app/api/admin/refunds/route";
import { assertRefundDoorOpen } from "../../lib/backoffice/refund-eligibility";
import { RefundGatewayError } from "../../lib/payments/operations/refund";
import { TOP_UP_PRESET_BODY } from "../fixtures/top-up-preset";

it("answers the reserved PENDING refund when the gateway call throws", async () => {
  refundBookingPayment.mockRejectedValueOnce(
    new (RefundGatewayError as unknown as new (m: string, c: string) => Error)(
      "gateway timeout",
      "GATEWAY_REFUND_FAILED",
    ),
  );
  const res = await POST(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        paymentId: "pay_1",
        amountPaise: 100,
        idempotencyKey: "11111111-2222-4333-8444-555555555555",
        reason: "goodwill for a late start",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(200);
  expect((await res.json()).result).toMatchObject({
    refundId: "ref_1",
    status: "PENDING",
    settledOwed: { key: "cancel:appt_1:pay_1", stillOwedPaise: 4_900 },
  });
  expect(refundBookingPayment.mock.calls[0][0]).toMatchObject({
    keepSeatIfPartial: true,
    dedupeKey: "ops:11111111-2222-4333-8444-555555555555",
    settlesOwedByHand: true,
  });
});

const issue = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        ...body,
        idempotencyKey: "21111111-2222-4333-8444-555555555555",
        reason: "the held session's top-up",
      }),
    }),
    { params: Promise.resolve({}) },
  );

it("forwards the held top-up the preset names to the writer, which records what it pays", async () => {
  refundBookingPayment.mockResolvedValueOnce({
    refundId: "ref_2",
    amountRefundedPaise: TOP_UP_PRESET_BODY.amountPaise,
    status: "SUCCEEDED",
  });
  const res = await issue({ ...TOP_UP_PRESET_BODY });
  expect(res.status).toBe(200);
  expect(refundBookingPayment.mock.calls.at(-1)?.[0]).toMatchObject({
    paymentId: TOP_UP_PRESET_BODY.paymentId,
    amountPaise: TOP_UP_PRESET_BODY.amountPaise,
    settlesOwedByHand: true,
    paysTopUp: TOP_UP_PRESET_BODY.paysTopUp,
  });
});

it("refuses a held top-up of another payment, before any refund", async () => {
  const calls = refundBookingPayment.mock.calls.length;
  const res = await issue({
    ...TOP_UP_PRESET_BODY,
    paysTopUp: "owed-already-held:pay_2:occ:occ_4:pay:pay_2",
  });
  expect(res.status).toBe(400);
  expect(refundBookingPayment.mock.calls.length).toBe(calls);
});

describe("a refund sends the figure its second-approver check cleared", () => {
  const KEY = "31111111-2222-4333-8444-555555555555";
  const lastSent = () => refundBookingPayment.mock.calls.at(-1)?.[0];
  const direct = (body: Record<string, unknown>) =>
    POST(
      new NextRequest("https://x.test/api/admin/refunds/issue", {
        method: "POST",
        body: JSON.stringify({
          paymentId: "pay_1",
          idempotencyKey: KEY,
          reason: "learner asked for a refund",
          ...body,
        }),
      }),
      { params: Promise.resolve({}) },
    );
  /** A proposal a second admin approved at `amountPaise`, replayed through the door. */
  const approved = (body: Record<string, unknown>, amountPaise: number) =>
    POST.executeApproved({
      proposal: {
        id: "prop_1",
        action:
          body.tierOverridePct === undefined
            ? "refund.issue"
            : "refund.override",
        requestBody: {
          paymentId: "pay_1",
          idempotencyKey: KEY,
          reason: "learner asked for a refund",
          ...body,
        },
        routeParams: {},
        proposedById: "admin_a",
        amountPaise,
      },
      actor: { userId: "admin_b", role: "ADMIN" },
    });

  beforeEach(() => {
    refundBookingPayment.mockReset();
    refundBookingPayment.mockResolvedValue({
      refundId: "ref_9",
      amountRefundedPaise: 0,
      status: "SUCCEEDED",
    });
    mockRefundable.mockReset();
    mockLadder.mockReset();
  });

  it("an unheld full refund sends the balance it was priced at", async () => {
    mockRefundable.mockResolvedValue(2_000_000);
    expect((await direct({})).status).toBe(200);
    expect(lastSent()).toMatchObject({
      amountPaise: 2_000_000,
      replayOnly: false,
    });
  });

  it("an approved full refund sends the approved amount", async () => {
    mockRefundable.mockResolvedValue(3_000_000);
    await approved({}, 3_000_000);
    expect(lastSent()).toMatchObject({ amountPaise: 3_000_000 });
  });

  it.each([
    ["grew", 4_000_000],
    ["shrank", 1_500_000],
  ])(
    "an approved full refund whose balance %s is refused, sending nothing",
    async (_moved, quotePaise) => {
      mockRefundable.mockResolvedValue(quotePaise);
      await expect(approved({}, 3_000_000)).rejects.toMatchObject({
        code: "REFUND_QUOTE_CHANGED",
        detail: { clearedPaise: 3_000_000, quotePaise },
      });
      expect(refundBookingPayment).not.toHaveBeenCalled();
    },
  );

  it("an unheld override whose quote moved since it was priced is refused", async () => {
    mockLadder
      .mockResolvedValueOnce({ amountPaise: 10_000, proratedBasePaise: 0 })
      .mockResolvedValueOnce({ amountPaise: 3_000_000, proratedBasePaise: 0 });
    const res = await direct({ tierOverridePct: 60 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "REFUND_QUOTE_CHANGED",
      clearedPaise: 10_000,
      quotePaise: 3_000_000,
    });
    expect(refundBookingPayment).not.toHaveBeenCalled();

    mockLadder.mockResolvedValue({ amountPaise: 10_000, proratedBasePaise: 0 });
    expect((await direct({ tierOverridePct: 60 })).status).toBe(200);
    expect(lastSent()).toMatchObject({ amountPaise: 10_000 });
  });

  it("an approved override sends the approved quote, and is refused when today's quote differs", async () => {
    mockLadder.mockResolvedValue({
      amountPaise: 3_000_000,
      proratedBasePaise: 0,
    });
    await approved({ tierOverridePct: 60 }, 3_000_000);
    expect(lastSent()).toMatchObject({ amountPaise: 3_000_000 });

    refundBookingPayment.mockClear();
    mockLadder.mockResolvedValue({
      amountPaise: 2_000_000,
      proratedBasePaise: 0,
    });
    await expect(
      approved({ tierOverridePct: 60 }, 3_000_000),
    ).rejects.toMatchObject({ code: "REFUND_QUOTE_CHANGED" });
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });

  it("an explicit amount is sent as given, without re-pricing", async () => {
    expect((await direct({ amountPaise: 100 })).status).toBe(200);
    expect(lastSent()).toMatchObject({ amountPaise: 100 });
    expect(mockRefundable).not.toHaveBeenCalled();
  });

  it("a credit-funded full refund, priced at ₹0, sends no amount", async () => {
    mockRefundable.mockResolvedValue(0);
    expect((await direct({})).status).toBe(200);
    expect(lastSent()).toMatchObject({ amountPaise: undefined });
  });

  it("a replay sends no amount and may only answer the stored refund", async () => {
    jest
      .mocked(assertRefundDoorOpen)
      .mockResolvedValueOnce({ amountPaise: 2_000_000 })
      .mockResolvedValueOnce({ amountPaise: 2_000_000 });
    expect((await direct({})).status).toBe(200);
    expect(lastSent()).toMatchObject({
      amountPaise: undefined,
      replayOnly: true,
    });
    expect(mockRefundable).not.toHaveBeenCalled();
  });

  // A double-click: the first click's refund lands between pricing and the run's door check.
  it("a replay the run sees but pricing did not may still only answer the stored refund", async () => {
    mockRefundable.mockResolvedValue(2_000_000);
    jest
      .mocked(assertRefundDoorOpen)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ amountPaise: 2_000_000 });
    expect((await direct({})).status).toBe(200);
    expect(lastSent()).toMatchObject({
      amountPaise: undefined,
      replayOnly: true,
    });
  });

  it("the legacy door sends a replay the run sees but pricing did not as replay-only", async () => {
    mockRefundable.mockResolvedValue(2_000_000);
    jest
      .mocked(assertRefundDoorOpen)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ amountPaise: 2_000_000 });
    const res = await legacy(
      new NextRequest("https://x.test/api/admin/refunds", {
        method: "POST",
        headers: { "idempotency-key": "admin-refund-key-0002" },
        body: JSON.stringify({
          paymentId: "pay_1",
          reason: "learner asked for a refund",
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(200);
    expect(lastSent()).toMatchObject({
      amountPaise: undefined,
      replayOnly: true,
    });
  });

  it("the legacy door's approved full refund sends the approved amount", async () => {
    mockRefundable.mockResolvedValue(3_000_000);
    await legacy.executeApproved({
      proposal: {
        id: "prop_2",
        action: "refund.issue",
        requestBody: {
          paymentId: "pay_1",
          idempotencyKey: "admin-refund-key-0001",
          reason: "learner asked for a refund",
        },
        routeParams: {},
        proposedById: "admin_a",
        amountPaise: 3_000_000,
      },
      actor: { userId: "admin_b", role: "ADMIN" },
    });
    expect(lastSent()).toMatchObject({ amountPaise: 3_000_000 });
  });
});

describe("a second click whose quote the first click's refund moved answers that refund", () => {
  /** The first click's ₹20,000 refund, reserved under the shared key and pending at the gateway. */
  const FIRST = {
    id: "ref_first",
    paymentId: "pay_1",
    amountPaise: 2_000_000,
    status: "PENDING",
    metadata: null,
    payment: { paymentIntent: "order_card_1" },
  };
  const doors = {
    issue: () =>
      POST(
        new NextRequest("https://x.test/api/admin/refunds/issue", {
          method: "POST",
          body: JSON.stringify({
            paymentId: "pay_1",
            idempotencyKey: "41111111-2222-4333-8444-555555555555",
            reason: "learner asked for a refund",
          }),
        }),
        { params: Promise.resolve({}) },
      ),
    legacy: () =>
      legacy(
        new NextRequest("https://x.test/api/admin/refunds", {
          method: "POST",
          headers: { "idempotency-key": "admin-refund-key-0003" },
          body: JSON.stringify({
            paymentId: "pay_1",
            reason: "learner asked for a refund",
          }),
        }),
        { params: Promise.resolve({}) },
      ),
  };

  const defaultRow = mockRefundRow.getMockImplementation();
  beforeEach(() => {
    refundBookingPayment.mockReset();
    mockRefundable.mockReset();
    mockRefundRow.mockReset();
    if (defaultRow) mockRefundRow.mockImplementation(defaultRow);
    // Priced at ₹20,000; by the run the first click's reservation has taken it.
    mockRefundable.mockResolvedValueOnce(2_000_000).mockResolvedValueOnce(0);
  });

  it.each(["issue", "legacy"] as const)(
    "the %s door answers the refund already under the key, sending nothing",
    async (door) => {
      mockRefundRow.mockResolvedValueOnce(FIRST);
      const res = await doors[door]();
      expect(res.status).toBe(200);
      expect((await res.json()).result).toMatchObject({
        refundId: "ref_first",
        amountRefundedPaise: 2_000_000,
        rail: "GATEWAY",
        status: "PENDING",
      });
      expect(refundBookingPayment).not.toHaveBeenCalled();
    },
  );

  it.each(["issue", "legacy"] as const)(
    "the %s door still refuses a moved quote when no refund is under the key",
    async (door) => {
      mockRefundRow.mockResolvedValueOnce(null);
      const res = await doors[door]();
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("REFUND_QUOTE_CHANGED");
      expect(refundBookingPayment).not.toHaveBeenCalled();
    },
  );
});

describe("a full refund priced at ₹0", () => {
  const send = {
    issue: () =>
      POST(
        new NextRequest("https://x.test/api/admin/refunds/issue", {
          method: "POST",
          body: JSON.stringify({
            paymentId: "pay_1",
            idempotencyKey: "51111111-2222-4333-8444-555555555555",
            reason: "learner asked for a refund",
          }),
        }),
        { params: Promise.resolve({}) },
      ),
    legacy: () =>
      legacy(
        new NextRequest("https://x.test/api/admin/refunds", {
          method: "POST",
          headers: { "idempotency-key": "admin-refund-key-0009" },
          body: JSON.stringify({
            paymentId: "pay_1",
            reason: "learner asked for a refund",
          }),
        }),
        { params: Promise.resolve({}) },
      ),
  };

  beforeEach(() => {
    refundBookingPayment.mockReset();
    refundBookingPayment.mockResolvedValue({
      refundId: "r",
      status: "SUCCEEDED",
    });
    mockRefundable.mockReset();
    mockRefundable.mockResolvedValue(0);
  });

  it.each(["issue", "legacy"] as const)(
    "on a gateway payment the %s door refuses it, so a balance freed after pricing is never sent unapproved",
    async (door) => {
      mockPaymentRow.mockResolvedValueOnce({ paymentIntent: "order_1" });
      const res = await send[door]();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "NOTHING_TO_REFUND" });
      expect(refundBookingPayment).not.toHaveBeenCalled();
    },
  );

  it.each(["issue", "legacy"] as const)(
    "on a credit-funded payment the %s door sends no amount",
    async (door) => {
      mockPaymentRow.mockResolvedValueOnce({ paymentIntent: "free_credit_1" });
      expect((await send[door]()).status).toBe(200);
      expect(refundBookingPayment).toHaveBeenLastCalledWith(
        expect.objectContaining({ amountPaise: undefined }),
      );
    },
  );
});
