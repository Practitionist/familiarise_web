/**
 * @vitest-environment node
 *
 * A payment trace opens by the gateway order id a buyer reads from the confirming page, and names the
 * payment by its own id, so it reads as the trace opened by that id does.
 */
import { beforeEach, expect, it, vi } from "vitest";

const PAYMENT_ID = "0190a000-0000-7000-8000-000000000001";
const ORDER_ID = "order_Abc123XyZ45678";

const mockPaymentFind = vi.hoisted(() => vi.fn());
const mockParkedFind = vi.hoisted(() => vi.fn(async () => null));

vi.mock("../../lib/prisma", () => {
  const empty = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    count: async () => 0,
  };
  const models: Record<string, unknown> = {
    payment: { ...empty, findUnique: mockPaymentFind },
    parkedCapture: { ...empty, findUnique: mockParkedFind },
  };
  return {
    __esModule: true,
    default: new Proxy(models, {
      get: (target, prop: string) => target[prop] ?? empty,
    }),
  };
});

import { readEntityTrace } from "@/lib/backoffice/entity-trace";

const at = new Date("2026-12-01T10:00:00.000Z");
const storedPayment = {
  id: PAYMENT_ID,
  amountPaise: 50_000,
  paymentStatus: "SUCCEEDED",
  paymentGateway: "RAZORPAY",
  paymentIntent: ORDER_ID,
  gatewayPaymentId: "pay_Abc123XyZ45678",
  userId: "user_1",
  appointmentId: null,
  organizationId: null,
  hostOrganizationId: null,
  billableToOrgInvoiceId: null,
  parentPaymentId: null,
  refundOwedPaise: null,
  refundOwedReason: null,
  refundOwedAt: null,
  capturedAt: at,
  lastReconciledAt: null,
  deletedAt: null,
  createdAt: at,
  updatedAt: at,
  user: { id: "user_1", name: "Asha", email: "asha@example.com" },
  childPayments: [],
};

const viewer = { userId: "staff_1", role: "STAFF", seesSystemEvents: false };

beforeEach(() => {
  mockPaymentFind.mockReset();
  mockParkedFind.mockClear();
  mockPaymentFind.mockImplementation(
    async (args: { where: { id?: string; paymentIntent?: string } }) =>
      args.where.id === PAYMENT_ID || args.where.paymentIntent === ORDER_ID
        ? storedPayment
        : null,
  );
});

it("opens a payment by its gateway order id in one read and names it by its own id", async () => {
  const trace = await readEntityTrace({
    kind: "payment",
    id: ORDER_ID,
    viewer,
  });

  expect(mockPaymentFind).toHaveBeenCalledTimes(1);
  expect(mockPaymentFind.mock.calls[0][0]).toMatchObject({
    where: { paymentIntent: ORDER_ID },
    relationLoadStrategy: "join",
  });
  expect(trace).toMatchObject({
    kind: "payment",
    id: PAYMENT_ID,
    paymentIds: [PAYMENT_ID],
    customer: { name: "Asha" },
  });
  expect(trace?.sentryHref).toContain(encodeURIComponent(`"${PAYMENT_ID}"`));
});

it("reads as the trace opened by the payment's own id", async () => {
  const byOrder = await readEntityTrace({
    kind: "payment",
    id: ORDER_ID,
    viewer,
  });
  const byId = await readEntityTrace({
    kind: "payment",
    id: PAYMENT_ID,
    viewer,
  });

  expect(byOrder).toEqual(byId);
});

it("takes the order prefix in any case and keeps the rest as typed", async () => {
  const trace = await readEntityTrace({
    kind: "payment",
    id: "ORDER_Abc123XyZ45678",
    viewer,
  });

  expect(mockPaymentFind.mock.calls[0][0]).toMatchObject({
    where: { paymentIntent: ORDER_ID },
  });
  expect(trace?.id).toBe(PAYMENT_ID);
  expect(
    await readEntityTrace({
      kind: "payment",
      id: "order_abc123xyz45678",
      viewer,
    }),
  ).toBeNull();
});

it("finds nothing for an order id no payment names, and asks no parked capture", async () => {
  expect(
    await readEntityTrace({
      kind: "payment",
      id: "order_Unknown0000001",
      viewer,
    }),
  ).toBeNull();
  expect(mockParkedFind).not.toHaveBeenCalled();
});

it("does not read an order id from a stored intent that is not a gateway order", async () => {
  expect(
    await readEntityTrace({ kind: "payment", id: "free_0001", viewer }),
  ).toBeNull();
  expect(mockPaymentFind).not.toHaveBeenCalled();
  expect(mockParkedFind).not.toHaveBeenCalled();
});
