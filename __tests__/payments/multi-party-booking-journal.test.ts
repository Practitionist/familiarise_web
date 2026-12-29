/**
 * @vitest-environment node
 */

/**
 * #773 — multi-collaborator BOOKING journal coverage.
 *
 * `createEarningsFromPayment` must post ONE balanced `booking:<paymentId>`
 * transaction covering owner + every collaborator + their host orgs:
 *
 *   Dr funding legs (GATEWAY_CLEARING/…/DISCOUNT plug)
 *     == Cr PLATFORM_FEE (primary fee + settled collabs' org-card fee slices)
 *      + Cr EXPERT_PAYABLE per party (settled collabs NET of org cut)
 *      + Cr ORG_PAYABLE per host org (primary + per-collab)
 *      + Cr GST_PAYABLE.
 *
 * Unlike collaborator-org-earnings.test.ts (which stubs postLedgerTxn), this
 * suite runs the REAL postLedgerTxn against the mock tx, so the Σdebit ==
 * Σcredit invariant is genuinely enforced — an unbalanced posting fails the
 * test the same way it would roll back a production booking (#812).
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
const ORG_LEARNPRO = "org-learnpro";
const ORG_ANOTHER = "org-another-agency";
const PRIMARY_PROFILE = "expert-primary";
const COLLAB_HOST_PROFILE = "expert-collab-hosted";
const COLLAB_INDEP_PROFILE = "expert-collab-independent";
const PLAN_ID = "plan-webinar-1";
const PAYMENT_ID = "payment-1";

vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryMessage: vi.fn(),
}));

vi.mock("../../lib/feature-flags", () => ({
  ENABLE_HOST_ORGS: true,
}));

vi.mock("../../lib/collaborators/revenue-split", () => ({
  calculateRevenueSplit: vi.fn(),
}));

vi.mock("../../lib/api/organizations/rate-card", () => ({
  resolveEffectiveRateCard: vi.fn(),
  // #1335 — settlement destructures this from the same module; a partial mock
  // leaves it undefined and every split throws before it resolves a card.
  isScopedRateCardResolutionEnabled: () => false,
}));

type CapturedLedgerCreate = {
  idempotencyKey: string;
  kind: string;
  paymentId: string | null;
  entries: {
    create: Array<{
      accountId: string;
      direction: "DEBIT" | "CREDIT";
      amountPaise: bigint;
    }>;
  };
};

type CapturedEarningsCreate = {
  expertProfileId: string;
  platformFeePaise: number;
  expertSharePaise: number;
  role?: string;
};

type CapturedOrgEarningsCreate = {
  organizationId: string;
  grossAmountPaise: number;
  platformFeePaise: number;
  orgSharePaise: number;
  expertSharePaise: number;
};

let capturedLedgerTxns: CapturedLedgerCreate[] = vi.hoisted(() => []);
let capturedEarnings: CapturedEarningsCreate[] = vi.hoisted(() => []);
let capturedOrgEarnings: CapturedOrgEarningsCreate[] = vi.hoisted(() => []);

// What followed the capture has its own database suite; these sales have nothing after them.
vi.mock("../../lib/payments/operations/late-accrual", () => ({
  settleLateAccrualTx: vi.fn(),
}));
vi.mock("../../lib/prisma", async () => {
  const { earningsTxBase } = await vi.importActual<
    typeof import("../fixtures/earnings-tx-base")
  >("../fixtures/earnings-tx-base");
  const mockTx = {
    ...earningsTxBase(),
    ledgerTransaction: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi
        .fn()
        .mockImplementation(
          async ({ data }: { data: CapturedLedgerCreate }) => {
            capturedLedgerTxns.push(data);
            return { id: "ltxn-" + capturedLedgerTxns.length };
          },
        ),
    },
    expertEarnings: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi
        .fn()
        .mockImplementation(
          async ({ data }: { data: CapturedEarningsCreate }) => {
            capturedEarnings.push(data);
            return { id: "earn-" + capturedEarnings.length, ...data };
          },
        ),
    },
    organizationEarnings: {
      create: vi
        .fn()
        .mockImplementation(
          async ({ data }: { data: CapturedOrgEarningsCreate }) => {
            capturedOrgEarnings.push(data);
            return { id: "org-earn-" + capturedOrgEarnings.length, ...data };
          },
        ),
    },
  };
  return (
    await vi.importActual<typeof import("../fixtures/earnings-tx-base")>(
      "../fixtures/earnings-tx-base",
    )
  ).prismaOnEarningsTx(mockTx);
});

import prisma from "@/lib/prisma";
import { calculateRevenueSplit } from "@/lib/collaborators/revenue-split";
import { resolveEffectiveRateCard } from "@/lib/api/organizations/rate-card";
import { createEarningsFromPayment } from "@/lib/payments/payouts/earnings-service";
import { reportSentryMessage } from "@/lib/observability/report";

const mockedTx = (
  prisma as unknown as {
    __mockTx: {
      orgMembership: { findFirst: Mock };
      webinarPlan: { findUnique: Mock };
      expertEarnings: { findFirst: Mock; create: Mock };
      ledgerTransaction: { findUnique: Mock; create: Mock };
      paymentLeg: { findMany: Mock };
      overageEvent: { findMany: Mock };
    };
  }
).__mockTx;

const mockedReport = vi.mocked(reportSentryMessage, { deep: true });
const mockedCalculateSplit = calculateRevenueSplit as MockedFunction<
  typeof calculateRevenueSplit
>;
const mockedResolveRateCard = resolveEffectiveRateCard as MockedFunction<
  typeof resolveEffectiveRateCard
>;

function makePayment(
  overrides: Partial<{
    id: string;
    amountPaise: number;
    originalAmountPaise: number;
    taxAmountPaise: number;
  }> = {},
) {
  return {
    id: overrides.id ?? PAYMENT_ID,
    amountPaise: overrides.amountPaise ?? 118_000,
    originalAmountPaise: overrides.originalAmountPaise ?? 100_000,
    taxAmountPaise: overrides.taxAmountPaise ?? 18_000,
    createdAt: new Date("2026-04-01T00:00:00Z"),
    appointment: {
      expertProfile: { id: PRIMARY_PROFILE },
      webinar: { webinarPlanId: PLAN_ID },
      class: null,
    },
  } as unknown as Parameters<typeof createEarningsFromPayment>[0]["payment"];
}

function setMembershipMap(
  map: Record<
    string,
    { orgId: string; payoutRecipient?: "SELF" | "ORGANIZATION" } | null
  >,
) {
  mockedTx.orgMembership.findFirst.mockImplementation(
    async (args: {
      where: { expertProfileId: string; organizationId?: string };
    }) => {
      const cfg = map[args.where.expertProfileId];
      const asked = args.where.organizationId;
      if (!cfg || (asked && asked !== cfg.orgId)) return null;
      return {
        id: `mem-${args.where.expertProfileId}`,
        rateCardOverrideId: null,
        payoutRecipient: cfg.payoutRecipient ?? "SELF",
        organization: { id: cfg.orgId },
      };
    },
  );
}

/** Standard rate card: 10% platform / 5% org / 85% expert. */
function setStandardRateCard() {
  mockedResolveRateCard.mockImplementation(async function (_tx, params) {
    return {
      rateCardId: `rc-${params.orgId}`,
      platformBps: 1000,
      orgBps: 500,
      expertBps: 8500,
    };
  });
}

/** Decode the captured postings into { accountId, direction, paise } rows. */
function legsOf(txn: CapturedLedgerCreate) {
  return txn.entries.create.map((e) => ({
    accountId: e.accountId,
    direction: e.direction,
    paise: Number(e.amountPaise),
  }));
}

function legAmount(
  txn: CapturedLedgerCreate,
  direction: "DEBIT" | "CREDIT",
  accountId: string,
): number {
  return legsOf(txn)
    .filter((l) => l.direction === direction && l.accountId === accountId)
    .reduce((s, l) => s + l.paise, 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedLedgerTxns = [];
  capturedEarnings = [];
  capturedOrgEarnings = [];
  mockedTx.expertEarnings.findFirst.mockResolvedValue(null);
  mockedTx.ledgerTransaction.findUnique.mockResolvedValue(null);
  mockedTx.paymentLeg.findMany.mockResolvedValue([]);
  mockedTx.overageEvent.findMany.mockResolvedValue([]);
  setStandardRateCard();
});

describe("#773 multi-party booking journal", () => {
  it("posts ONE balanced booking txn with per-party credit legs (hosted collab NET, org + fee slices split out)", async () => {
    // The plan is the hosted collaborator's own organisation's, so its card settles their slice.
    mockedTx.webinarPlan.findUnique.mockResolvedValueOnce({
      organizationId: ORG_ANOTHER,
    });
    mockedTx.webinarPlan.findUnique.mockResolvedValueOnce({
      organizationId: ORG_ANOTHER,
    });
    setMembershipMap({
      [PRIMARY_PROFILE]: { orgId: ORG_LEARNPRO },
      [COLLAB_HOST_PROFILE]: { orgId: ORG_ANOTHER },
      [COLLAB_INDEP_PROFILE]: null, // independent — full share, no org legs
    });

    // 100_000 pre-fee gross + 18_000 GST = 118_000 charged.
    // Pre-fee gross slices sum to exact payment.originalAmountPaise (100_000):
    // - Owner (50_000 on 10/5/85 card): fee 5_000, org 2_500, expert 42_500
    // - Hosted collab (30_000 on 10/5/85 card): fee 3_000, org 1_500, expert 25_500
    // - Independent collab (20_000 on 20% B2C card): fee 4_000, expert 16_000
    mockedCalculateSplit.mockResolvedValue([
      { expertProfileId: PRIMARY_PROFILE, share: 50_000, role: "OWNER" },
      {
        expertProfileId: COLLAB_HOST_PROFILE,
        share: 30_000,
        role: "CO_HOST",
      },
      {
        expertProfileId: COLLAB_INDEP_PROFILE,
        share: 20_000,
        role: "CO_HOST",
      },
    ]);

    await createEarningsFromPayment({
      payment: makePayment(),
      appointmentType: "WEBINAR",
      teamAt: new Date("2026-10-09T10:00:00Z"),
    });

    // Exactly ONE booking txn, keyed booking:<paymentId>.
    expect(capturedLedgerTxns).toHaveLength(1);
    const txn = capturedLedgerTxns[0];
    expect(txn.idempotencyKey).toBe(`booking:${PAYMENT_ID}`);
    expect(txn.kind).toBe("BOOKING");
    expect(txn.paymentId).toBe(PAYMENT_ID);

    // Balanced to the paise (postLedgerTxn would have thrown otherwise, but
    // assert explicitly so a stub regression can't mask it).
    const legs = legsOf(txn);
    const debit = legs
      .filter((l) => l.direction === "DEBIT")
      .reduce((s, l) => s + l.paise, 0);
    const credit = legs
      .filter((l) => l.direction === "CREDIT")
      .reduce((s, l) => s + l.paise, 0);
    expect(debit).toBe(118_000);
    expect(credit).toBe(118_000);

    // Funding side: gateway clearing (no PaymentLegs), no discount gap.
    expect(legAmount(txn, "DEBIT", "GATEWAY_CLEARING|_|_|INR")).toBe(118_000);

    // Single fee per slice: 5_000 (owner) + 3_000 (hosted collab) + 4_000 (indep collab) = 12_000.
    expect(legAmount(txn, "CREDIT", "PLATFORM_FEE|_|_|INR")).toBe(12_000);
    expect(
      legAmount(txn, "CREDIT", `EXPERT_PAYABLE|_|${PRIMARY_PROFILE}|INR`),
    ).toBe(42_500);
    // Hosted collaborator: NET of ORG_ANOTHER's rate card cut + fee.
    expect(
      legAmount(txn, "CREDIT", `EXPERT_PAYABLE|_|${COLLAB_HOST_PROFILE}|INR`),
    ).toBe(25_500);
    // Independent collaborator: single 20% B2C fee deducted from gross slice.
    expect(
      legAmount(txn, "CREDIT", `EXPERT_PAYABLE|_|${COLLAB_INDEP_PROFILE}|INR`),
    ).toBe(16_000);
    expect(legAmount(txn, "CREDIT", `ORG_PAYABLE|${ORG_LEARNPRO}|_|INR`)).toBe(
      2_500,
    );
    expect(legAmount(txn, "CREDIT", `ORG_PAYABLE|${ORG_ANOTHER}|_|INR`)).toBe(
      1_500,
    );
    expect(legAmount(txn, "CREDIT", "GST_PAYABLE|_|_|INR")).toBe(18_000);

    // The cached rows mirror the journal (EARNINGS_LEDGER_DRIFT contract):
    // each collaborator's ExpertEarnings carries its single-fee slice + net share.
    const hostedRow = capturedEarnings.find(
      (e) => e.expertProfileId === COLLAB_HOST_PROFILE,
    );
    expect(hostedRow).toMatchObject({
      expertSharePaise: 25_500,
      platformFeePaise: 3_000,
    });
    const indepRow = capturedEarnings.find(
      (e) => e.expertProfileId === COLLAB_INDEP_PROFILE,
    );
    expect(indepRow).toMatchObject({
      expertSharePaise: 16_000,
      platformFeePaise: 4_000,
    });
    const anotherOrgRow = capturedOrgEarnings.find(
      (r) => r.organizationId === ORG_ANOTHER,
    );
    expect(anotherOrgRow).toMatchObject({
      grossAmountPaise: 30_000,
      platformFeePaise: 3_000,
      orgSharePaise: 1_500,
      expertSharePaise: 25_500,
    });
  });

  it("floors the marketplace platform fee — each party's slice absorbs its floor remainder", async () => {
    // No HOST orgs anywhere -> flat 20% B2C fee per party slice.
    setMembershipMap({
      [PRIMARY_PROFILE]: null,
      [COLLAB_INDEP_PROFILE]: null,
    });

    // Pre-fee gross slices sum to 99_999:
    // - Owner (74_999): fee floor(74_999 * 20%) = 14_999, net = 60_000
    // - Independent collab (25_000): fee floor(25_000 * 20%) = 5_000, net = 20_000
    mockedCalculateSplit.mockResolvedValue([
      { expertProfileId: PRIMARY_PROFILE, share: 74_999, role: "OWNER" },
      {
        expertProfileId: COLLAB_INDEP_PROFILE,
        share: 25_000,
        role: "CO_HOST",
      },
    ]);

    await createEarningsFromPayment({
      payment: makePayment({
        amountPaise: 99_999,
        originalAmountPaise: 99_999,
        taxAmountPaise: 0,
      }),
      appointmentType: "WEBINAR",
      teamAt: new Date("2026-10-09T10:00:00Z"),
    });

    expect(capturedLedgerTxns).toHaveLength(1);
    const txn = capturedLedgerTxns[0];
    expect(legAmount(txn, "CREDIT", "PLATFORM_FEE|_|_|INR")).toBe(19_999);
    expect(
      legAmount(txn, "CREDIT", `EXPERT_PAYABLE|_|${PRIMARY_PROFILE}|INR`),
    ).toBe(60_000);
    expect(
      legAmount(txn, "CREDIT", `EXPERT_PAYABLE|_|${COLLAB_INDEP_PROFILE}|INR`),
    ).toBe(20_000);
    const legs = legsOf(txn);
    const debit = legs
      .filter((l) => l.direction === "DEBIT")
      .reduce((s, l) => s + l.paise, 0);
    const credit = legs
      .filter((l) => l.direction === "CREDIT")
      .reduce((s, l) => s + l.paise, 0);
    expect(debit).toBe(99_999);
    expect(credit).toBe(99_999);
  });

  it("is idempotent at the journal level — an existing booking:<paymentId> txn is never re-posted", async () => {
    setMembershipMap({
      [PRIMARY_PROFILE]: { orgId: ORG_LEARNPRO },
      [COLLAB_HOST_PROFILE]: { orgId: ORG_ANOTHER },
    });
    mockedCalculateSplit.mockResolvedValue([
      { expertProfileId: PRIMARY_PROFILE, share: 70_000, role: "OWNER" },
      {
        expertProfileId: COLLAB_HOST_PROFILE,
        share: 30_000,
        role: "CO_HOST",
      },
    ]);
    const deliver = () =>
      createEarningsFromPayment({
        payment: makePayment(),
        appointmentType: "WEBINAR",
        teamAt: new Date("2026-10-09T10:00:00Z"),
      });

    // The first delivery posts the journal.
    await deliver();
    expect(capturedLedgerTxns).toHaveLength(1);
    const posted = capturedLedgerTxns[0].entries.create;
    expect(
      legAmount(capturedLedgerTxns[0], "DEBIT", "GATEWAY_CLEARING|_|_|INR"),
    ).toBe(118_000);

    // Crash-recovery shape: that journal survived and the earnings
    // transaction is replayed, asking to post the same lines again.
    mockedTx.ledgerTransaction.findUnique.mockImplementation(
      async ({ where }: { where: { idempotencyKey: string } }) =>
        where.idempotencyKey === `booking:${PAYMENT_ID}`
          ? {
              id: "ltxn-existing",
              kind: "BOOKING",
              paymentId: PAYMENT_ID,
              invoiceId: null,
              payoutId: null,
              entries: posted,
            }
          : null,
    );
    mockedTx.ledgerTransaction.create.mockClear();
    capturedLedgerTxns = [];
    mockedReport.mockClear();

    const ownerId = await deliver();

    expect(ownerId).not.toBeNull();
    expect(mockedTx.ledgerTransaction.create).not.toHaveBeenCalled();
    expect(capturedLedgerTxns).toHaveLength(0);
    // The replay matched the stored journal: the quiet short-circuit, no mismatch report.
    expect(mockedReport.mock.calls.map(([message]) => message)).toEqual([
      "Ledger posting idempotency short-circuit",
    ]);
    expect(mockedReport.mock.calls[0][1]).toMatchObject({
      expected: true,
      extra: { idempotencyKey: `booking:${PAYMENT_ID}` },
    });
  });

  it("is idempotent on redelivery — existing earnings short-circuit before any journal work", async () => {
    setMembershipMap({ [PRIMARY_PROFILE]: { orgId: ORG_LEARNPRO } });
    mockedCalculateSplit.mockResolvedValue([]);
    mockedTx.expertEarnings.findFirst.mockResolvedValue({
      id: "earn-existing",
    });

    const result = await createEarningsFromPayment({
      payment: makePayment(),
      appointmentType: "WEBINAR",
      teamAt: new Date("2026-10-09T10:00:00Z"),
    });

    expect(result).toBe("earn-existing");
    expect(mockedTx.expertEarnings.create).not.toHaveBeenCalled();
    expect(mockedTx.ledgerTransaction.create).not.toHaveBeenCalled();
  });
});

/**
 * #1458 / Sentry FAMILIARISE_WEB-28 — the BOOKING posting's credits are all
 * derived from `payment.originalAmountPaise` (+ tax), while its debits are the
 * funding legs plus a DISCOUNT plug clamped at >= 0. The posting therefore
 * balances only while Σ(funding legs) <= originalAmountPaise + tax; anything that
 * pushes a funding leg above the nominal price throws LedgerImbalanceError and
 * the booking commits with no journal entry at all.
 */
describe("#1458 org-overage rails keep the booking journal balanced", () => {
  it("WALLET + CHARGE_ORG: the wallet leg alone funds the price and the posting balances", async () => {
    // The exact #1458 payment: a 258,326-paise wallet debit on a 218,920 +
    // 39,406 booking. Before the fix an OVERAGE_INVOICE_ACCRUAL leg of 248,326
    // was added and Payment.amount became 506,652, so debits overshot the
    // credits by the marginal and the journal was dropped.
    setMembershipMap({ [PRIMARY_PROFILE]: null });
    mockedCalculateSplit.mockResolvedValue([]);
    mockedTx.paymentLeg.findMany.mockResolvedValue([
      { source: "WALLET", amountPaise: 258_326 },
    ]);

    await createEarningsFromPayment({
      payment: makePayment({
        amountPaise: 258_326,
        originalAmountPaise: 218_920,
        taxAmountPaise: 39_406,
      }),
      appointmentType: "CONSULTATION",
      teamAt: new Date("2026-10-09T10:00:00Z"),
    });

    const txn = capturedLedgerTxns[0];
    const legs = legsOf(txn);
    const debit = legs
      .filter((l) => l.direction === "DEBIT")
      .reduce((s, l) => s + l.paise, 0);
    const credit = legs
      .filter((l) => l.direction === "CREDIT")
      .reduce((s, l) => s + l.paise, 0);
    expect(debit).toBe(258_326);
    expect(credit).toBe(258_326);
    // No leg was added and no amount bumped, so the wallet debit is the whole
    // funding side and the platform absorbs nothing as DISCOUNT.
    expect(legAmount(txn, "DEBIT", "WALLET|_|_|INR")).toBe(258_326);
    expect(legAmount(txn, "DEBIT", "DISCOUNT|_|_|INR")).toBe(0);
    expect(mockedTx.overageEvent.findMany).not.toHaveBeenCalled();
  });

  it("INVOICE + CHARGE_ORG with a surcharge: the surcharge is credited to PLATFORM_FEE", async () => {
    // #785's carve leaves INVOICE_ACCRUAL at 0 and OVERAGE_INVOICE_ACCRUAL at
    // base + surcharge, and bumps Payment.amount by the surcharge — which is
    // real funding that sits OUTSIDE originalAmountPaise. The surcharge is platform
    // revenue for exceeding the cap, so it credits PLATFORM_FEE.
    setMembershipMap({ [PRIMARY_PROFILE]: null });
    mockedCalculateSplit.mockResolvedValue([]);
    mockedTx.paymentLeg.findMany.mockResolvedValue([
      { source: "INVOICE_ACCRUAL", amountPaise: 0 },
      { source: "OVERAGE_INVOICE_ACCRUAL", amountPaise: 125_000 },
    ]);
    mockedTx.overageEvent.findMany.mockResolvedValue([
      { surchargePaise: 25_000 },
    ]);

    await createEarningsFromPayment({
      payment: makePayment({
        amountPaise: 125_000,
        originalAmountPaise: 100_000,
        taxAmountPaise: 0,
      }),
      appointmentType: "CONSULTATION",
      teamAt: new Date("2026-10-09T10:00:00Z"),
    });

    const txn = capturedLedgerTxns[0];
    const legs = legsOf(txn);
    const debit = legs
      .filter((l) => l.direction === "DEBIT")
      .reduce((s, l) => s + l.paise, 0);
    const credit = legs
      .filter((l) => l.direction === "CREDIT")
      .reduce((s, l) => s + l.paise, 0);
    expect(debit).toBe(125_000);
    expect(credit).toBe(125_000);
    // 20% of the nominal 100_000 plus the whole 25_000 surcharge; the
    // expert pool stays on the nominal price alone.
    expect(legAmount(txn, "CREDIT", "PLATFORM_FEE|_|_|INR")).toBe(45_000);
    expect(
      legAmount(txn, "CREDIT", `EXPERT_PAYABLE|_|${PRIMARY_PROFILE}|INR`),
    ).toBe(80_000);
  });
});

describe("a LICENSE-funded booking", () => {
  it("books no GST: the licence invoice already carries it", async () => {
    setMembershipMap({ [PRIMARY_PROFILE]: null });
    mockedCalculateSplit.mockResolvedValue([]);
    mockedTx.paymentLeg.findMany.mockResolvedValue([
      { source: "LICENSE", amountPaise: 0 },
    ]);

    // Checkout writes taxAmountPaise 0 for a licence booking.
    await createEarningsFromPayment({
      payment: makePayment({
        amountPaise: 118_000,
        originalAmountPaise: 100_000,
        taxAmountPaise: 0,
      }),
      appointmentType: "CONSULTATION",
      teamAt: new Date("2026-10-09T10:00:00Z"),
    });

    const txn = capturedLedgerTxns[0];
    expect(legAmount(txn, "DEBIT", "DISCOUNT|_|_|INR")).toBe(100_000);
    expect(legAmount(txn, "CREDIT", "GST_PAYABLE|_|_|INR")).toBe(0);
    const credit = legsOf(txn)
      .filter((l) => l.direction === "CREDIT")
      .reduce((s, l) => s + l.paise, 0);
    expect(credit).toBe(100_000);
  });
});
