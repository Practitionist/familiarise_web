/**
 * @vitest-environment node
 */

/**
 * No money row stores a currency, yet every payment reader names INR at each
 * level it returns: the row, its refunds and disputes, credits and the org's
 * billing account. Stored rows go through each reader's real query (projected
 * onto a mocked Prisma), so a reader that spreads a row without the key fails.
 */

import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { projectRow } from "../fixtures/prisma-projection";
import { storedConsultation, wrapper } from "../fixtures/stored-bookings";

type Row = Record<string, unknown>;
const mockAt = vi.hoisted(() => new Date("2026-10-01T10:00:00Z"));
const mockRefund = vi.hoisted(() => ({
  id: "r-1",
  amountPaise: 20_000,
  status: "SUCCEEDED",
  reason: null,
  refundId: "rfnd_1",
  paymentGateway: "RAZORPAY",
  deletedAt: null,
  createdAt: mockAt,
  updatedAt: mockAt,
}));
const mockDispute = vi.hoisted(() => ({
  id: "d-1",
  disputeId: "disp_1",
  amountPaise: 50_000,
  status: "NEEDS_RESPONSE",
  reason: "fraud",
  createdAt: mockAt,
}));
const { consultation: mockConsultation } = await vi.hoisted(async () => {
  const { storedConsultation } = await import("../fixtures/stored-bookings");
  return storedConsultation("APPROVED", "paid");
});
/** One captured 1:1 Payment as the tables hold it: no currency column. */
const mockPayment = await vi.hoisted(async () => {
  const { wrapper } = await import("../fixtures/stored-bookings");
  return {
    id: "pay-1",
    userId: "u-l",
    amountPaise: 50_000,
    originalAmountPaise: 50_000,
    taxAmountPaise: 0,
    welcomeDiscountPaise: 0,
    description: null,
    paymentStatus: "SUCCEEDED",
    paymentMethod: "CARD",
    paymentGateway: "RAZORPAY",
    paymentIntent: "order_1",
    isMockPayment: false,
    receiptUrl: null,
    expiresAt: null,
    createdAt: mockAt,
    deletedAt: null,
    parentPaymentId: null,
    organizationId: null,
    organization: null,
    gstRegime: "UNREGISTERED",
    user: { id: "u-l", name: "Asha", email: "asha@example.test" },
    discountCode: null,
    consumerInvoice: null,
    digitalProductPurchase: null,
    legs: [],
    earnings: [],
    refunds: [mockRefund],
    disputes: [mockDispute],
    childPayments: [],
    appointment: wrapper({
      appointmentType: "CONSULTATION",
      consultationId: "c-1",
      consultation: mockConsultation,
      statusHistory: [],
      supportCases: [],
    }),
  };
});
const mockCredit = vi.hoisted(() => ({
  id: "cr-1",
  userId: "u-l",
  amountPaise: 10_000,
  usedAmountPaise: 5_000,
  remainingAmountPaise: 5_000,
  source: "REFERRAL",
  state: "VESTED",
  expiresAt: null,
  createdAt: mockAt,
}));
const mockUsage = vi.hoisted(() => ({
  id: "cu-1",
  amountPaise: 5_000,
  createdAt: mockAt,
  credit: { source: "REFERRAL" },
  payment: mockPayment,
}));
const mockBillingAccount = vi.hoisted(() => ({
  id: "ba-1",
  fundingSource: "WALLET",
  walletBalancePaise: 90_000,
  minBalancePaise: 0,
  creditLimitPaise: null,
}));
const mockOrg = vi.hoisted(() => ({
  id: "org-1",
  name: "Acme",
  slug: "acme",
  status: "ACTIVE",
  canSponsor: true,
  canHost: false,
  requiresPO: false,
  brandingProfile: null,
  billingAccount: mockBillingAccount,
  payoutAccount: null,
  msmeInfo: null,
  orgMemberships: [],
  contracts: [],
  invoices: [],
  purchaseOrders: [],
  auditLogs: [],
}));

const project = await vi.hoisted(async () => {
  const { projectRow } = await import("../fixtures/prisma-projection");
  return (row: Row) => (args: Row) => Promise.resolve(projectRow(row, args));
});
const projectAll = await vi.hoisted(async () => {
  const { projectRow } = await import("../fixtures/prisma-projection");
  return (rows: Row[]) => (args: Row) =>
    Promise.resolve(rows.map((r) => projectRow(r, args)));
});
const mockModels: Record<
  string,
  Record<string, (a: Row) => unknown>
> = vi.hoisted(() => ({
  payment: {
    findUnique: project(mockPayment),
    findMany: projectAll([mockPayment]),
    count: () => Promise.resolve(1),
  },
  referralCredit: {
    findMany: projectAll([mockCredit]),
    aggregate: () => Promise.resolve({ _sum: {} }),
  },
  referralCreditUsage: { findMany: projectAll([mockUsage]) },
  user: {
    findUnique: project({
      id: "u-l",
      name: "Asha",
      expertProfile: null,
      learnerProfile: { id: "cee-1" },
      orgMemberships: [],
      erasureRequests: [],
      payments: [mockPayment],
    }),
  },
  orgMembership: {
    findMany: projectAll([
      { id: "m-1", role: "OWNER", status: "ACTIVE", organization: mockOrg },
    ]),
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_, model: string) =>
        new Proxy(
          {},
          {
            get: (__, op: string) =>
              mockModels[model]?.[op] ??
              (() => Promise.resolve(op === "findMany" ? [] : null)),
          },
        ),
    },
  ),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return { error: null };
  }),
}));
vi.mock("@/lib/observability/sentry-issues", () => ({
  findUserIssues: vi.fn(async () => []),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { GET as adminPaymentDetail } from "@/app/api/admin/payments/[paymentId]/route";
import { readConsulteePayments } from "@/lib/data/consultee-payments";
import {
  orgDetailsInclude,
  redactOrgDetailsForRole,
} from "@/lib/data/org-details-include";
import { getOperatorOrganizations } from "@/lib/data/org-workspace";
import { readUser360, readUser360Section } from "@/lib/backoffice/user-360";

/** The `currency` of each item, read off the JSON as a client reads it. */
const currencies = (items: unknown) =>
  (JSON.parse(JSON.stringify(items ?? [])) as { currency?: string }[]).map(
    (i) => i.currency,
  );

it("the admin payment detail names INR on the payment, its refunds and its disputes", async () => {
  const res = await adminPaymentDetail(new NextRequest("http://x"), {
    params: Promise.resolve({
      paymentId: "0193a8b2-0000-7000-8000-0000000000b2",
    }),
  });
  const body = await res.json();
  expect(currencies([body])).toEqual(["INR"]);
  expect(currencies(body.refunds)).toEqual(["INR"]);
  expect(currencies(body.disputes)).toEqual(["INR"]);
});

it("the learner's payment history names INR on rows, presented payments and credits", async () => {
  const history = await readConsulteePayments({
    consulteeId: "cee-1",
    userId: "u-l",
    orgScope: { kind: "personal" },
  });
  expect(currencies(history.payments)).toEqual(["INR"]);
  expect(currencies(history.payments[0].presentation.payments)).toEqual([
    "INR",
  ]);
  expect(currencies(history.credits)).toEqual(["INR"]);
  expect(currencies(history.creditUsages.map((u) => u.payment))).toEqual([
    "INR",
  ]);
});

it("the org's billing account names INR, redacted or not", async () => {
  const org = projectRow(mockOrg, { include: orgDetailsInclude }) as Parameters<
    typeof redactOrgDetailsForRole
  >[0];
  for (const role of ["OWNER", "MEMBER"] as const) {
    expect(
      currencies([redactOrgDetailsForRole(org, role).billingAccount]),
    ).toEqual(["INR"]);
  }
  const { data } = await getOperatorOrganizations("u-l");
  expect(currencies(data.map((m) => m.organization.billingAccount))).toEqual([
    "INR",
  ]);
});

it("the user 360 names INR on each payment", async () => {
  const view = await readUser360("u-l");
  expect(currencies([view?.overview.lastPayment])).toEqual(["INR"]);
  const payments = await readUser360Section("u-l", "payments");
  expect(currencies(payments?.rows)).toEqual(["INR"]);
});
