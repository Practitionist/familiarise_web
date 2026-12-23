/**
 * @vitest-environment node
 */

/**
 * The org that SOLD the plan is the org that gets paid.
 *
 * Host-side earnings resolve the settling org from the expert's `OrgMembership`,
 * and the rule was "oldest ACTIVE EXPERT membership at a canHost org wins".
 * That was fine while nothing could set `Plan.organizationId` — every plan was
 * personal, so the expert's own host org was the only sensible answer.
 *
 * The org catalog changes that. Once Org B can publish a plan delivered by an
 * expert who ALSO belongs to Org A, the oldest-membership rule pays Org A for
 * something Org B sold. ADR 18 already records oldest-membership-wins as
 * "known-crude"; this is where it becomes wrong rather than merely crude.
 *
 * These tests pin the resulting rule:
 *   - org-owned plan  -> the OWNING org settles, whatever the join order
 *   - personal plan   -> unchanged, oldest membership still wins
 *   - owning org where the expert is not an ACTIVE expert -> no self-dealing,
 *     fall back rather than pay an org someone does not work for
 */

import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockedFunction,
} from "vitest";
const EXPERT = "consultant-expert";
const ORG_SELLER = "org-seller-b";
const ORG_OLDEST = "org-oldest-a";
const PAYMENT_ID = "pay-catalog-1";
const PLAN_ID = "webinar-plan-1";

interface CapturedCreate {
  paymentId: string;
  organizationId: string;
  [k: string]: unknown;
}

const capturedOrgEarnings: CapturedCreate[] = vi.hoisted(() => []);

vi.mock("../../lib/collaborators/revenue-split", () => ({
  calculateRevenueSplit: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../lib/api/organizations/rate-card", () => ({
  resolveEffectiveRateCard: vi.fn(),
  // #1335 — settlement destructures this from the same module; a partial mock
  // leaves it undefined and every split throws before it resolves a card.
  isScopedRateCardResolutionEnabled: () => false,
}));
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

vi.mock("../../lib/payments/ledger/post", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/ledger/post")>(
    "../../lib/payments/ledger/post",
  )),
  postLedgerTxn: vi
    .fn()
    .mockResolvedValue({ transactionId: "ltxn-stub", created: true }),
}));

// What followed the capture has its own database suite; these sales have nothing after them.
vi.mock("../../lib/payments/operations/late-accrual", () => ({
  settleLateAccrualTx: vi.fn(),
}));
vi.mock("../../lib/prisma", async () => {
  const mockTx = {
    ledgerAccount: {
      findFirst: vi.fn().mockResolvedValue(null),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    supportCase: { findMany: vi.fn(async () => []) },
    ledgerTransaction: { findUnique: vi.fn().mockResolvedValue(null) },
    expertEarnings: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(async function ({
        data,
      }: {
        data: object;
      }) {
        return {
          id: "earn-1",
          ...data,
        };
      }),
    },
    ...(
      await vi.importActual<typeof import("../fixtures/no-member-overage.vt")>(
        "../fixtures/no-member-overage.vt",
      )
    ).noMemberOverage(),
    expertProfile: { update: vi.fn().mockResolvedValue({}) },
    organization: {
      findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
    },
    organizationInvoice: { count: vi.fn().mockResolvedValue(1) },
    organizationEarnings: {
      create: vi
        .fn()
        .mockImplementation(async ({ data }: { data: CapturedCreate }) => {
          capturedOrgEarnings.push(data);
          return { id: "org-earn-1", ...data };
        }),
    },
    orgMembership: { findFirst: vi.fn() },
    webinarPlan: { findUnique: vi.fn() },
    classPlan: {
      findUnique: vi.fn().mockResolvedValue({ organizationId: null }),
    },
  };
  return {
    __esModule: true,
    default: {
      $transaction: vi
        .fn()
        .mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn(mockTx),
        ),
      __mockTx: mockTx,
    },
  };
});

import { resolveEffectiveRateCard } from "@/lib/api/organizations/rate-card";
import { createEarningsFromPayment } from "@/lib/payments/payouts/earnings-service";

const tx = await vi.hoisted(async () => {
  const { default: prisma } = await import("@/lib/prisma");
  return (
    prisma as unknown as {
      __mockTx: {
        orgMembership: { findFirst: Mock };
        webinarPlan: { findUnique: Mock };
      };
    }
  ).__mockTx;
});

const mockedRateCard = resolveEffectiveRateCard as MockedFunction<
  typeof resolveEffectiveRateCard
>;

function payment() {
  return {
    id: PAYMENT_ID,
    amountPaise: 100_000,
    originalAmountPaise: 100_000,
    createdAt: new Date("2026-07-30T00:00:00Z"),
    appointment: {
      expertProfile: { id: EXPERT },
      webinar: { webinarPlanId: PLAN_ID },
      class: null,
    },
  } as unknown as Parameters<typeof createEarningsFromPayment>[0]["payment"];
}

beforeEach(() => {
  capturedOrgEarnings.length = 0;
  mockedRateCard.mockImplementation((async (
    _t: unknown,
    params: { orgId: string | null },
  ) => ({
    rateCardId: `rc-${params.orgId}`,
    platformBps: 1000,
    orgBps: 500,
    expertBps: 8500,
    ownerOrgId: params.orgId,
    ownerContractId: null,
  })) as unknown as typeof resolveEffectiveRateCard);
});

describe("org-owned plans settle to the selling org", () => {
  it("pays the OWNING org, not the expert's oldest membership", async () => {
    tx.webinarPlan.findUnique.mockResolvedValue({
      organizationId: ORG_SELLER,
    });
    // The scoped lookup finds the expert at the seller org.
    tx.orgMembership.findFirst.mockImplementation(
      async (args: { where: { organizationId?: string } }) =>
        args.where.organizationId === ORG_SELLER
          ? {
              id: "mem-seller",
              rateCardOverrideId: null,
              payoutRecipient: "SELF",
              organization: { id: ORG_SELLER },
            }
          : {
              id: "mem-oldest",
              rateCardOverrideId: null,
              payoutRecipient: "SELF",
              organization: { id: ORG_OLDEST },
            },
    );

    await createEarningsFromPayment({
      payment: payment(),
      appointmentType: "WEBINAR",
    } as unknown as Parameters<typeof createEarningsFromPayment>[0]);

    expect(capturedOrgEarnings).toHaveLength(1);
    expect(capturedOrgEarnings[0].organizationId).toBe(ORG_SELLER);
    // The regression this guards: Org A being paid for Org B's sale.
    expect(capturedOrgEarnings[0].organizationId).not.toBe(ORG_OLDEST);
  });

  it("falls back to the oldest membership for a personal plan", async () => {
    tx.webinarPlan.findUnique.mockResolvedValue({ organizationId: null });
    tx.orgMembership.findFirst.mockResolvedValue({
      id: "mem-oldest",
      rateCardOverrideId: null,
      payoutRecipient: "SELF",
      organization: { id: ORG_OLDEST },
    });

    await createEarningsFromPayment({
      payment: payment(),
      appointmentType: "WEBINAR",
    } as unknown as Parameters<typeof createEarningsFromPayment>[0]);

    expect(capturedOrgEarnings).toHaveLength(1);
    expect(capturedOrgEarnings[0].organizationId).toBe(ORG_OLDEST);
  });

  it("does not pay an owning org the expert does not work for", async () => {
    // Plan claims ORG_SELLER, but the expert holds no ACTIVE EXPERT membership
    // there — the scoped query returns null and we fall back rather than
    // letting a plan row direct money to an org on its own say-so.
    tx.webinarPlan.findUnique.mockResolvedValue({
      organizationId: ORG_SELLER,
    });
    tx.orgMembership.findFirst.mockImplementation(
      async (args: { where: { organizationId?: string } }) =>
        args.where.organizationId === ORG_SELLER
          ? null
          : {
              id: "mem-oldest",
              rateCardOverrideId: null,
              payoutRecipient: "SELF",
              organization: { id: ORG_OLDEST },
            },
    );

    await createEarningsFromPayment({
      payment: payment(),
      appointmentType: "WEBINAR",
    } as unknown as Parameters<typeof createEarningsFromPayment>[0]);

    expect(capturedOrgEarnings).toHaveLength(1);
    expect(capturedOrgEarnings[0].organizationId).toBe(ORG_OLDEST);
  });
});
