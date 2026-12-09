/**
 * @jest-environment node
 */

/**
 * Routes that return payout, referral-credit and plan rows read whole name
 * INR beside every amount, under the one key `currency`. Stored rows go
 * through each route's real query, projected onto a mocked Prisma.
 */
import { NextRequest } from "next/server";
import { projectRow } from "../fixtures/prisma-projection";

type Row = Record<string, unknown>;
const mockAt = new Date("2026-10-01T10:00:00Z");
const mockExpert = {
  id: "ep-1",
  userId: "u-2",
  displayName: "Asha",
  verificationStatus: "VERIFIED",
  deletedAt: null,
  user: { id: "u-2", name: "Asha", email: "a@example.test", image: null },
  payoutAccounts: [],
};
const mockPlan = {
  id: "plan-1",
  title: "Plan",
  pricePaise: 50_000,
  expertProfileId: "ep-1",
  organizationId: "org-1",
  isPublished: true,
  status: "PUBLISHED",
  visibility: "PUBLIC",
  archivedAt: null,
  createdAt: mockAt,
  expertProfile: mockExpert,
  topics: [],
  collaborators: [],
  faqs: [],
  outcomes: [],
  prerequisites: [],
};
const mockRows: Record<string, Row> = {
  expertPayout: {
    id: "po-1",
    amount: 40_000,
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
};
const mockOps: Record<string, (model: string, args: Row) => unknown> = {
  findMany: (model, args) =>
    mockRows[model] ? [projectRow(mockRows[model], args)] : [],
  findFirst: (model, args) =>
    mockRows[model] ? projectRow(mockRows[model], args) : null,
  count: (model) => (mockRows[model] ? 1 : 0),
  aggregate: () => ({ _sum: {} }),
};
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_, model: string) =>
        new Proxy(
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
jest.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: jest.fn(async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  })),
  requireOrgAccess: jest.fn(async () => ({
    session: { user: { id: "u-1" } },
    member: { id: "m-1", role: "OWNER", status: "ACTIVE" },
    org: { id: "org-1", name: "Acme", canHost: true },
  })),
}));
jest.mock("@/lib/auth-server", () => ({
  getSession: jest.fn(async () => ({ user: { id: "u-1" } })),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
// schemas/plans loads `bad-words` (ESM-only) through utils/contentValidation.
jest.mock("../../utils/contentValidation", () =>
  jest.requireActual("../fixtures/content-validation-stub"),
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
    (b) => B(b).data.history as unknown[],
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
])("GET %s names INR on each money row", async (_, mod, params, pick, n) => {
  const { GET } = await import(mod);
  const res = await GET(new NextRequest("http://x/api/route"), {
    params: Promise.resolve(params),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Row;
  expect(currencies(body, pick)).toEqual(Array(n).fill("INR"));
  expect(JSON.stringify(body)).not.toContain("priceCurrency");
});
