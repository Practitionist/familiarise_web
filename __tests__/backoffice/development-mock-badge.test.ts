/**
 * @vitest-environment node
 */

// The back office labels a payment "Mock" only for a development mock order. A wallet,
// invoice, licence or ₹0 sale is real, whether stored before or after the flag meant only that.

import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));

type Row = Record<string, unknown>;

/** What Postgres returns for `select`: only the selected fields, nested selects followed. */
function project(row: Row, select: Row): Row {
  const out: Row = {};
  for (const [key, spec] of Object.entries(select)) {
    const value = row[key];
    if (spec === true) {
      out[key] = value;
      continue;
    }
    const nested = (spec as { select?: Row }).select;
    if (!nested || value === null || value === undefined) {
      out[key] = value ?? null;
      continue;
    }
    out[key] = Array.isArray(value)
      ? value.map((v) => project(v as Row, nested))
      : project(value as Row, nested);
  }
  return out;
}

const sale = vi.hoisted(() => (id: string, over: Row): Row => ({
  id,
  amountPaise: 50_000,
  originalAmountPaise: 50_000,
  taxAmountPaise: 0,
  welcomeDiscountPaise: null,
  description: null,
  receiptUrl: null,
  paymentIntent: `intent_${id}`,
  gatewayPaymentId: null,
  paymentGateway: "RAZORPAY",
  paymentStatus: "SUCCEEDED",
  expiresAt: null,
  capturedAt: null,
  createdAt: new Date("2026-11-01T10:00:00Z"),
  user: { id: "u-1", name: "Riya", email: "riya@example.test" },
  appointment: null,
  discountCode: null,
  refunds: [],
  disputes: [],
  consumerInvoice: null,
  legs: [],
  earnings: [],
  digitalProductPurchase: null,
  ...over,
}));

const ROWS = vi.hoisted(() => [
  sale("wallet-now", { paymentMethod: "NONE", isMockPayment: false }),
  // Written before checkout stopped flagging its no-instrument sales.
  sale("wallet-before", { paymentMethod: "NONE", isMockPayment: true }),
  sale("dev-mock", { paymentMethod: "CARD", isMockPayment: true }),
  sale("card", { paymentMethod: "UPI", isMockPayment: false }),
]);
const MOCK_BY_ID = {
  "wallet-now": false,
  "wallet-before": false,
  "dev-mock": true,
  card: false,
};

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findMany: async (args: { select: Row }) =>
        ROWS.map((r) => project(r, args.select)),
      count: async () => ROWS.length,
      findUnique: async (args: { where: { id: string }; select: Row }) => {
        const row = ROWS.find((r) => r.id === args.where.id);
        return row ? project(row, args.select) : null;
      },
    },
    opsActionLog: { create: async () => ({ id: "export-audit" }) },
  },
}));

import { GET as paymentsGet } from "../../app/api/admin/payments/route";
import { readPaymentDetail } from "../../lib/backoffice/payment-detail-read";

it("the payments list flags only the development mock", async () => {
  const res = await paymentsGet(
    new NextRequest("http://test/api/admin/payments"),
  );
  const body = (await res.json()) as {
    payments: { id: string; isMockPayment: boolean }[];
  };
  expect(
    Object.fromEntries(body.payments.map((p) => [p.id, p.isMockPayment])),
  ).toEqual(MOCK_BY_ID);
});

it("the CSV export's Mock payment column says Yes only for the development mock", async () => {
  const res = await paymentsGet(
    new NextRequest("http://test/api/admin/payments?format=csv"),
  );
  const [header, ...lines] = (await res.text())
    .trimEnd()
    .split("\r\n")
    .map((line) => line.split(","));
  const mock = header.indexOf("Mock payment");
  const recordId = header.indexOf("Record ID");
  expect(
    Object.fromEntries(lines.map((l) => [l[recordId], l[mock] === "Yes"])),
  ).toEqual(MOCK_BY_ID);
});

it.each(Object.entries(MOCK_BY_ID))(
  "the payment page reads %s as mock: %s",
  async (id, mock) => {
    await expect(readPaymentDetail(id)).resolves.toMatchObject({
      isMockPayment: mock,
    });
  },
);
