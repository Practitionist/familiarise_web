/**
 * @vitest-environment node
 */

// #1771 row 7 — the org PUT forwards the account number to RazorpayX and
// never stores it; only the last four digits reach the row.
import { expect, it, vi } from "vitest";
const upsert = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      id: "opa1",
      version: 1,
      status: "PENDING_VERIFICATION",
    };
  }),
);
const tx = vi.hoisted(() => ({
  organizationPayoutAccount: { findUnique: vi.fn(async () => null), upsert },
  orgAuditLog: {
    create: vi.fn(async function () {
      return {};
    }),
  },
  organizationEarnings: { count: vi.fn(async () => 0) },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    organizationPayoutAccount: {
      findUniqueOrThrow: vi.fn(async function () {
        return {};
      }),
    },
    orgMembership: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      org: { canHost: true, billingEmail: null },
      member: { id: "m1" },
      session: { session: { createdAt: new Date() } },
    };
  }),
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: vi.fn(),
  isRazorpayPayoutsConfigured: () => false,
}));

import { NextRequest } from "next/server";
import { PUT } from "@/app/api/organizations/[orgId]/payout-account/route";

it("writes no account number, only the last four", async () => {
  const req = new NextRequest("http://localhost/api", {
    method: "PUT",
    body: JSON.stringify({
      accountHolderName: "Acme Studio",
      accountNumber: "123456789012",
      bankName: "HDFC",
      ifscCode: "HDFC0000001",
    }),
  });
  const res = await PUT(req, { params: Promise.resolve({ orgId: "o1" }) });

  expect(res.status).toBe(200);
  const written = JSON.stringify(upsert.mock.calls);
  expect(written).not.toContain("123456789012");
  expect(written).toContain('"accountNumberLast4":"9012"');
});
