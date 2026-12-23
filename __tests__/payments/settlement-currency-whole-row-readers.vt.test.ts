/**
 * @vitest-environment node
 */

/**
 * Routes that return payout, referral-credit, top-up and plan rows read whole,
 * or a booking with its plan row nested, name INR beside every amount, under the
 * one key `currency`. Stored rows go
 * through each route's real query, projected onto a mocked Prisma. The plan
 * lists and the org catalog also leave out the unissued certificate flag.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { projectRow } from "../fixtures/prisma-projection";

type Row = Record<string, unknown>;
const mockAt = vi.hoisted(() => new Date("2026-10-01T10:00:00Z"));
const mockExpert = vi.hoisted(() => ({
  id: "ep-1",
  userId: "u-2",
  displayName: "Asha",
  verificationStatus: "VERIFIED",
  deletedAt: null,
  user: { id: "u-2", name: "Asha", email: "a@example.test", image: null },
  payoutAccounts: [],
}));
const mockPlan = vi.hoisted(() => ({
  id: "plan-1",
  title: "Plan",
  pricePaise: 50_000,
  expertProfileId: "ep-1",
  organizationId: "org-1",
  isPublished: true,
  status: "PUBLISHED",
  visibility: "PUBLIC",
  archivedAt: null,
  certificateProvided: true,
  createdAt: mockAt,
  expertProfile: mockExpert,
  topics: [],
  collaborators: [],
  faqs: [],
  outcomes: [],
  prerequisites: [],
}));
const mockRequester = vi.hoisted(() => ({
  id: "lp-1",
  userId: "u-1",
  user: { id: "u-1", name: "Ravi", email: "r@example.test", image: null },
}));
const mockAppointment = vi.hoisted(() => ({
  id: "appt-1",
  deletedAt: null,
  createdAt: mockAt,
  organizationId: null,
  occurrences: [],
  payments: [],
  participants: [],
  statusHistory: [],
  rescheduleRequests: [],
}));
/** One booking of each kind; a query includes the wrapper's own plan. */
const mockBooking = vi.hoisted(() => ({
  id: "00000000-0000-7000-8000-000000000001",
  status: "APPROVED",
  createdAt: mockAt,
  requestedAt: mockAt,
  requestedById: "lp-1",
  learnerProfileId: "lp-1",
  expertProfileId: "ep-1",
  requestedBy: mockRequester,
  learnerProfile: mockRequester,
  expertProfile: mockExpert,
  consultationPlan: mockPlan,
  mentorshipPlan: mockPlan,
  webinarPlan: mockPlan,
  classPlan: mockPlan,
  appointment: mockAppointment,
}));
const mockBookedAppointment = vi.hoisted(() => ({
  ...mockAppointment,
  appointmentType: "WEBINAR",
  consultation: mockBooking,
  mentorship: mockBooking,
  webinar: mockBooking,
  class: mockBooking,
  trial: mockBooking,
}));
const mockRows: Record<string, Row> = vi.hoisted(() => ({
  consultation: mockBooking,
  mentorship: mockBooking,
  webinar: mockBooking,
  class: mockBooking,
  trial: mockBooking,
  appointment: mockBookedAppointment,
  billingAccount: { id: "ba-1", fundingSource: "WALLET" },
  walletTopUp: { id: "wt-1", amountPaise: 100_000, status: "CONFIRMED" },
  payment: {
    id: "pay-1",
    userId: "admin-1",
    paymentIntent: "order_1",
    paymentStatus: "SUCCEEDED",
    description: null,
    amountPaise: 50_000,
    createdAt: mockAt,
    refunds: [],
    legs: [],
    appointment: mockBookedAppointment,
  },
  expertProfile: mockExpert,
  learnerProfile: mockRequester,
  expertPayout: {
    id: "po-1",
    amountPaise: 40_000,
    status: "PAID",
    createdAt: mockAt,
    expertProfile: mockExpert,
    earnings: [
      {
        id: "ee-1",
        expertSharePaise: 40_000,
        createdAt: mockAt,
        payment: { id: "pay-1", amountPaise: 50_000, createdAt: mockAt },
      },
    ],
  },
  referralCredit: {
    id: "rc-1",
    userId: "u-1",
    amountPaise: 10_000,
    usedAmountPaise: 0,
    state: "VESTED",
    expiresAt: null,
    vestedAt: mockAt,
    createdAt: mockAt,
  },
  consultationPlan: mockPlan,
  mentorshipPlan: mockPlan,
  webinarPlan: mockPlan,
  classPlan: mockPlan,
  organizationInvoice: {
    id: "inv-1",
    organizationId: "org-1",
    status: "ISSUED",
    totalPaise: 118_000,
    lineItems: [{ id: "li-1", unitPricePaise: 100_000, taxPaise: 18_000 }],
    creditNotes: [{ id: "cn-1", totalPaise: 11_800, status: "ISSUED" }],
    billedPayments: [{ id: "pay-1", amountPaise: 50_000 }],
    purchaseOrder: null,
    payment: null,
  },
  digitalProduct: {
    id: "dp-1",
    title: "Guide",
    pricePaise: 19_900,
    status: "PUBLISHED",
    expertProfileId: "ep-9",
    organizationId: "org-1",
    sections: [],
  },
  digitalProductPurchase: { id: "dpp-1", amountPaise: 19_900 },
}));
vi.mock("@/lib/payments/billing/org-invoice-settlement", () => ({
  invoiceOutstandingPaise: async () => 106_200,
}));
const mockOps: Record<string, (model: string, args: Row) => unknown> =
  await vi.hoisted(async () => {
    const { projectRow } = await import("../fixtures/prisma-projection");
    return {
      findMany: (model, args) =>
        mockRows[model] ? [projectRow(mockRows[model], args)] : [],
      findFirst: (model, args) =>
        mockRows[model] ? projectRow(mockRows[model], args) : null,
      count: (model) => (mockRows[model] ? 1 : 0),
      aggregate: () => ({ _sum: {} }),
      groupBy: () => [],
    };
  });
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_, model: string) =>
        model === "$transaction"
          ? (reads: Promise<unknown>[]) => Promise.all(reads)
          : new Proxy(
              {},
              {
                get:
                  (__, op: string) =>
                  async (args: Row = {}) =>
                    (
                      mockOps[op] ??
                      mockOps[op.replace(/Unique|OrThrow/g, "")] ??
                      mockOps.findFirst
                    )(model, args),
              },
            ),
    },
  ),
}));
const mockAdmin = vi.hoisted(() => ({
  user: { id: "admin-1", role: "ADMIN", expertProfileId: "ep-1" },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return { session: mockAdmin };
  }),
  requireApiSession: vi.fn(async function () {
    return { session: mockAdmin };
  }),
  isPrivileged: () => true,
  authorizeEventAccess: async () => null,
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: { user: { id: "admin-1", role: "ADMIN" } },
    };
  }),
  requireOrgAccess: vi.fn(async function () {
    return {
      session: { user: { id: "u-1" } },
      member: { id: "m-1", role: "OWNER", status: "ACTIVE" },
      org: { id: "org-1", name: "Acme", canHost: true },
    };
  }),
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "u-1" } };
  }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
// schemas/plans loads `bad-words` (ESM-only) through utils/contentValidation.
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/content-validation-stub.vt")
    >("../fixtures/content-validation-stub.vt"),
);

/** Each `pick`ed money row's currency, read off the JSON as a client reads it. */
const currencies = (body: Row, pick: (b: Row) => unknown[]) =>
  (JSON.parse(JSON.stringify(pick(body))) as { currency?: string }[]).map(
    (r) => r?.currency,
  );
const B = (b: Row) => b as Record<string, Record<string, unknown>>;

type Case = [string, string, Row, (b: Row) => unknown[], number];
it.each<Case>([
  [
    "admin payout detail",
    "@/app/api/admin/payouts/[id]/route",
    { id: "po-1" },
    (b) => {
      const payout = B(b).payout;
      const earnings = payout.earnings as Row[];
      return [payout, ...earnings, ...earnings.map((e) => e.payment)];
    },
    3,
  ],
  [
    "referral credits",
    "@/app/api/referrals/credits/route",
    {},
    (b) => [B(b).data, ...(B(b).data.history as unknown[])],
    2,
  ],
  [
    "org invoice detail",
    "@/app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route",
    { orgId: "org-1", invoiceId: "inv-1" },
    (b) => {
      const { invoice } = B(b);
      return [
        invoice,
        ...(invoice.lineItems as unknown[]),
        ...(invoice.creditNotes as unknown[]),
        ...(invoice.billedPayments as unknown[]),
      ];
    },
    4,
  ],
  [
    "an expert's digital products",
    "@/app/api/digital-products/route",
    {},
    (b) => b.data as unknown[],
    1,
  ],
  [
    "an organisation's digital products",
    "@/app/api/organizations/[orgId]/digital-products/route",
    { orgId: "org-1" },
    (b) => b.data as unknown[],
    1,
  ],
  [
    "a digital product",
    "@/app/api/digital-products/[productId]/route",
    { productId: "dp-1" },
    (b) => [b.data],
    1,
  ],
  [
    "a digital product purchase",
    "@/app/api/digital-products/purchases/[purchaseId]/route",
    { purchaseId: "dpp-1" },
    (b) => [b.data],
    1,
  ],
  [
    "consultation plan list",
    "@/app/api/plans/consultations/route",
    {},
    (b) => b.data as unknown[],
    1,
  ],
  [
    "subscription plan list",
    "@/app/api/plans/subscriptions/route",
    {},
    (b) => b.data as unknown[],
    1,
  ],
  [
    "webinar plan list",
    "@/app/api/plans/webinars/route",
    {},
    (b) => b.data as unknown[],
    1,
  ],
  [
    "class plan list",
    "@/app/api/plans/classes/route",
    {},
    (b) => b.data as unknown[],
    1,
  ],
  [
    "consultation plan detail",
    "@/app/api/plans/consultations/[consultationPlanId]/route",
    { consultationPlanId: "plan-1" },
    (b) => [b.data],
    1,
  ],
  [
    "org catalog",
    "@/app/api/organizations/[orgId]/catalog/route",
    { orgId: "org-1" },
    (b) => [...(b.webinars as unknown[]), ...(b.classes as unknown[])],
    2,
  ],
  ...(
    [
      ["consultation", "consultations/[consultationId]", "consultationPlan"],
      ["subscription", "subscriptions/[subscriptionId]", "mentorshipPlan"],
      ["webinar", "webinars/[webinarId]", "webinarPlan"],
      ["class", "classes/[classId]", "classPlan"],
    ] as const
  ).map(([kind, path, plan]): Case => [
    `${kind} booking detail`,
    `@/app/api/bookings/${path}/route`,
    { [`${kind}Id`]: mockBooking.id },
    (b) => [B(b).data[plan]],
    1,
  ]),
  ...(
    [
      ["webinar bookings", "bookings/webinars", "webinarPlan"],
      ["class bookings", "bookings/classes", "classPlan"],
      ["trials", "trials", "mentorshipPlan"],
    ] as const
  ).map(([name, path, plan]): Case => [
    name,
    `@/app/api/${path}/route`,
    {},
    (b) => (b.data as Row[]).map((row) => row[plan]),
    1,
  ]),
  [
    "trial detail",
    "@/app/api/trials/[trialId]/route",
    { trialId: mockBooking.id },
    (b) => [B(b).data.mentorshipPlan],
    1,
  ],
  [
    "expert planner",
    "@/app/api/dashboard/consultant/[consultantId]/planner/route",
    { consultantId: "ep-1" },
    (b) => {
      const { webinars, classes } = B(b).data as Record<string, Row[]>;
      return [webinars[0].webinarPlan, classes[0].classPlan];
    },
    2,
  ],
  [
    "scheduling appointment detail",
    "@/app/api/scheduling/appointments/[appointmentId]/route",
    { appointmentId: mockBooking.id },
    (b) => {
      const data = B(b).data as Record<string, Row>;
      return [
        data.consultation.consultationPlan,
        data.mentorship.mentorshipPlan,
        data.webinar.webinarPlan,
        data.class.classPlan,
      ];
    },
    4,
  ],
  [
    "wallet top-ups",
    "@/app/api/organizations/[orgId]/billing-account/wallet/top-ups/route",
    { orgId: "org-1" },
    (b) => b.data as unknown[],
    1,
  ],
  [
    "checkout verification",
    "@/app/api/checkout/verify/route",
    {},
    (b) => {
      const booked = b.appointment as Record<string, Row>;
      return [
        b,
        booked.consultation.consultationPlan,
        booked.mentorship.mentorshipPlan,
        booked.webinar.webinarPlan,
        booked.class.classPlan,
      ];
    },
    5,
  ],
])("GET %s names INR on each money row", async (_, mod, params, pick, n) => {
  const { GET } = await import(mod);
  const res = await GET(
    new NextRequest("http://x/api/route?payment_intent=order_1"),
    { params: Promise.resolve(params) },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as Row;
  expect(currencies(body, pick)).toEqual(Array(n).fill("INR"));
  expect(JSON.stringify(body)).not.toContain("priceCurrency");
});

it.each([
  ["webinar plan list", "@/app/api/plans/webinars/route", {}],
  ["class plan list", "@/app/api/plans/classes/route", {}],
  [
    "org catalog",
    "@/app/api/organizations/[orgId]/catalog/route",
    { orgId: "org-1" },
  ],
])("GET %s omits a stored certificateProvided", async (_, mod, params) => {
  const { GET } = await import(mod);
  const res = await GET(new NextRequest("http://x/api/route"), {
    params: Promise.resolve(params),
  });
  const json = JSON.stringify(await res.json());
  expect(json).toContain('"plan-1"');
  expect(json).not.toContain("certificateProvided");
});
