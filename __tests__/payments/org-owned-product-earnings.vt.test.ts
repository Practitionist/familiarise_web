/**
 * @vitest-environment node
 */

/**
 * A digital product sale settles through createEarningsFromPayment's real
 * output. An organisation-owned product (no consultant, organisation id on the
 * shim) writes one OrganizationEarnings OWNER row, no consultant row, and one
 * balanced BOOKING journal; the fee follows the organisation's default rate
 * card or, without one, the default platform fee. A consultant-owned product
 * keeps its single-owner path, organisation expert or not.
 *
 * Worked example: ₹500 list price + 18% GST = 59,000 paise charged.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const ORG = "org-seller";
const AUTHOR = "consultant-author";
const PAYMENT_ID = "pay-dp-1";
const HOLD_MS = 168 * 3600_000;

vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryMessage: vi.fn(),
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));
vi.mock("../../lib/collaborators/revenue-split", () => ({
  calculateRevenueSplit: vi.fn(async () => []),
}));
vi.mock("../../lib/api/organizations/rate-card", () => ({
  resolveEffectiveRateCard: vi.fn(),
  isScopedRateCardResolutionEnabled: () => false,
}));

type Entry = { accountId: string; direction: string; amountPaise: bigint };
type LedgerCreate = {
  idempotencyKey: string;
  kind: string;
  paymentId: string | null;
  entries: { create: Entry[] };
};

const created = vi.hoisted(() => ({
  ledger: [] as LedgerCreate[],
  consultant: [] as Array<Record<string, unknown>>,
  org: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../lib/prisma", () => {
  const mockTx = {
    supportCase: { findMany: vi.fn(async () => []) },
    ledgerTransaction: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: LedgerCreate }) => {
        created.ledger.push(data);
        return { id: `ltxn-${created.ledger.length}` };
      }),
    },
    ledgerAccount: {
      createMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    platformFeeSchedule: { findFirst: vi.fn(async () => null) },
    expertFeeWaiver: { findFirst: vi.fn(async () => null) },
    expertCustomerRelationship: { findUnique: vi.fn(async () => null) },
    payment: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    paymentLeg: {
      findMany: vi.fn(async () => [{ source: "CARD", amountPaise: 59_000 }]),
      findUnique: vi.fn(async () => null),
    },
    overageEvent: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    expertEarnings: {
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 1),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.consultant.push(data);
        return { id: `earn-${created.consultant.length}`, ...data };
      }),
    },
    organizationEarnings: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.org.push(data);
        return { id: `org-earn-${created.org.length}`, ...data };
      }),
    },
    organization: {
      findUnique: vi.fn(async function () {
        return { status: "ACTIVE" };
      }),
    },
    organizationInvoice: { count: vi.fn(async () => 1) },
    orgMembership: { findFirst: vi.fn(async () => null) },
    webinarPlan: { findUnique: vi.fn(async () => null) },
    classPlan: { findUnique: vi.fn(async () => null) },
  };
  return {
    __esModule: true,
    default: {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(mockTx),
      ),
      __mockTx: mockTx,
    },
  };
});

import prisma, { type Tx } from "@/lib/prisma";
import { resolveEffectiveRateCard } from "@/lib/api/organizations/rate-card";
import {
  createEarningsFromPayment,
  type CreateEarningsParams,
} from "@/lib/payments/payouts/earnings-service";

const tx = await vi.hoisted(async () => {
  const { default: prisma } = await import("@/lib/prisma");
  return (
    prisma as unknown as {
      __mockTx: {
        orgMembership: { findFirst: Mock };
        organizationEarnings: { findFirst: Mock };
      } & Record<string, unknown>;
    }
  ).__mockTx;
});
const rateCard = vi.mocked(resolveEffectiveRateCard, { deep: true });

const NO_CARD = {
  rateCardId: null,
  platformBps: 0,
  orgBps: 0,
  expertBps: 0,
};

function productSale(
  owner: { expertProfileId: string } | { organizationId: string },
): CreateEarningsParams {
  const payment = {
    id: PAYMENT_ID,
    userId: "buyer-1",
    appointmentId: null,
    amountPaise: 59_000,
    originalAmountPaise: 50_000,
    taxAmountPaise: 9_000,
    organizationId: null,
    billingAccountId: null,
    platformFeeBps: null,
    createdAt: new Date("2026-11-20T10:00:00Z"),
    capturedAt: new Date("2026-11-20T10:00:00Z"),
  } as unknown as CreateEarningsParams["payment"];
  return {
    payment: {
      ...payment,
      appointment: {
        expertProfile:
          "expertProfileId" in owner ? { id: owner.expertProfileId } : null,
        organizationId: "organizationId" in owner ? owner.organizationId : null,
        webinar: null,
        class: null,
      },
    },
    appointmentType: "DIGITAL_PRODUCT",
    teamAt: payment.createdAt,
    tx: tx as unknown as Tx,
  };
}

function lines(txn: LedgerCreate) {
  return txn.entries.create.map((e) => ({
    accountId: e.accountId,
    direction: e.direction,
    paise: Number(e.amountPaise),
  }));
}

function sum(txn: LedgerCreate, direction: "DEBIT" | "CREDIT") {
  return lines(txn)
    .filter((l) => l.direction === direction)
    .reduce((s, l) => s + l.paise, 0);
}

function amount(txn: LedgerCreate, direction: string, accountId: string) {
  return lines(txn)
    .filter((l) => l.direction === direction && l.accountId === accountId)
    .reduce((s, l) => s + l.paise, 0);
}

beforeEach(() => {
  created.ledger = [];
  created.consultant = [];
  created.org = [];
  tx.orgMembership.findFirst.mockResolvedValue(null);
  tx.organizationEarnings.findFirst.mockResolvedValue(null);
  rateCard.mockReset();
});

describe("an organisation-owned product sale", () => {
  it("with the organisation's default rate card: one owner row on the card's fee and a balanced journal", async () => {
    rateCard.mockResolvedValue({
      rateCardId: "rc-org-default",
      platformBps: 1000,
      orgBps: 9000,
      expertBps: 0,
    });
    const before = Date.now();
    await createEarningsFromPayment(productSale({ organizationId: ORG }));
    const after = Date.now();

    expect(rateCard).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ orgId: ORG, membershipOverrideId: null }),
    );
    expect(created.consultant).toEqual([]);
    expect(created.org).toHaveLength(1);
    const row = created.org[0];
    expect(row).toMatchObject({
      organizationId: ORG,
      paymentId: PAYMENT_ID,
      expertProfileId: null,
      role: "OWNER",
      grossAmountPaise: 50_000,
      platformFeePaise: 5_000,
      orgSharePaise: 45_000,
      expertSharePaise: 0,
      rateCardIdApplied: "rc-org-default",
      platformBpsApplied: 1000,
      orgBpsApplied: 9000,
      expertBpsApplied: 0,
      status: "PENDING",
    });
    const holdUntilAt = (row.holdUntilAt as Date).getTime();
    expect(holdUntilAt).toBeGreaterThanOrEqual(before + HOLD_MS);
    expect(holdUntilAt).toBeLessThanOrEqual(after + HOLD_MS);

    expect(created.ledger).toHaveLength(1);
    const journal = created.ledger[0];
    expect(journal).toMatchObject({
      idempotencyKey: `booking:${PAYMENT_ID}`,
      kind: "BOOKING",
      paymentId: PAYMENT_ID,
    });
    expect(amount(journal, "DEBIT", "GATEWAY_CLEARING|_|_|INR")).toBe(59_000);
    expect(amount(journal, "CREDIT", "PLATFORM_FEE|_|_|INR")).toBe(5_000);
    expect(amount(journal, "CREDIT", `ORG_PAYABLE|${ORG}|_|INR`)).toBe(45_000);
    expect(amount(journal, "CREDIT", "GST_PAYABLE|_|_|INR")).toBe(9_000);
    expect(
      lines(journal).some((l) => l.accountId.startsWith("EXPERT_PAYABLE")),
    ).toBe(false);
    expect(sum(journal, "DEBIT")).toBe(sum(journal, "CREDIT"));
  });

  it("without a rate card: the default platform fee", async () => {
    rateCard.mockResolvedValue(NO_CARD);
    await createEarningsFromPayment(productSale({ organizationId: ORG }));

    expect(created.consultant).toEqual([]);
    expect(created.org).toEqual([
      expect.objectContaining({
        organizationId: ORG,
        role: "OWNER",
        grossAmountPaise: 50_000,
        platformFeePaise: 10_000,
        orgSharePaise: 40_000,
        expertSharePaise: 0,
        rateCardIdApplied: null,
        platformBpsApplied: 2000,
      }),
    ]);
    const journal = created.ledger[0];
    expect(amount(journal, "CREDIT", "PLATFORM_FEE|_|_|INR")).toBe(10_000);
    expect(amount(journal, "CREDIT", `ORG_PAYABLE|${ORG}|_|INR`)).toBe(40_000);
    expect(amount(journal, "CREDIT", "GST_PAYABLE|_|_|INR")).toBe(9_000);
    expect(sum(journal, "DEBIT")).toBe(59_000);
    expect(sum(journal, "CREDIT")).toBe(59_000);
  });

  it("delivered twice writes one earnings row and one journal", async () => {
    rateCard.mockResolvedValue(NO_CARD);
    await createEarningsFromPayment(productSale({ organizationId: ORG }));
    tx.organizationEarnings.findFirst.mockResolvedValue({ id: "org-earn-1" });
    await createEarningsFromPayment(productSale({ organizationId: ORG }));

    expect(created.org).toHaveLength(1);
    expect(created.ledger).toHaveLength(1);
  });

  it("with neither a consultant nor an organisation writes nothing", async () => {
    const sale = productSale({ organizationId: ORG });
    await expect(
      createEarningsFromPayment({
        ...sale,
        payment: {
          ...sale.payment,
          appointment: { ...sale.payment.appointment, organizationId: null },
        },
      }),
    ).resolves.toBeNull();
    expect(created.org).toEqual([]);
    expect(created.consultant).toEqual([]);
    expect(created.ledger).toEqual([]);
  });
});

describe("a consultant-owned product sale (unchanged)", () => {
  it("an independent author: one consultant row on the default fee", async () => {
    await createEarningsFromPayment(productSale({ expertProfileId: AUTHOR }));

    expect(created.org).toEqual([]);
    expect(created.consultant).toEqual([
      expect.objectContaining({
        expertProfileId: AUTHOR,
        paymentId: PAYMENT_ID,
        grossAmountPaise: 50_000,
        platformFeePaise: 10_000,
        expertSharePaise: 40_000,
      }),
    ]);
    const journal = created.ledger[0];
    expect(amount(journal, "CREDIT", `EXPERT_PAYABLE|_|${AUTHOR}|INR`)).toBe(
      40_000,
    );
    expect(sum(journal, "DEBIT")).toBe(sum(journal, "CREDIT"));
  });

  it("an organisation expert's product: the expert's organisation split, as resolveOrgSplit gives it", async () => {
    tx.orgMembership.findFirst.mockResolvedValue({
      id: "mem-1",
      rateCardOverrideId: null,
      payoutRecipient: "SELF",
      organization: { id: ORG },
    });
    rateCard.mockResolvedValue({
      rateCardId: "rc-expert",
      platformBps: 1000,
      orgBps: 1000,
      expertBps: 8000,
    });
    await createEarningsFromPayment(productSale({ expertProfileId: AUTHOR }));

    expect(created.consultant).toEqual([
      expect.objectContaining({
        expertProfileId: AUTHOR,
        platformFeePaise: 5_000,
        expertSharePaise: 40_000,
      }),
    ]);
    expect(created.org).toEqual([
      expect.objectContaining({
        organizationId: ORG,
        expertProfileId: AUTHOR,
        role: "OWNER",
        platformFeePaise: 5_000,
        orgSharePaise: 5_000,
        expertSharePaise: 40_000,
      }),
    ]);
    const journal = created.ledger[0];
    expect(amount(journal, "CREDIT", `ORG_PAYABLE|${ORG}|_|INR`)).toBe(5_000);
    expect(sum(journal, "DEBIT")).toBe(sum(journal, "CREDIT"));
  });
});

describe("a consultant-owned product sale on an approved fee schedule", () => {
  const schedule = (
    tx as unknown as { platformFeeSchedule: { findFirst: Mock } }
  ).platformFeeSchedule.findFirst;

  it("charges the own-link rate when the Payment is stamped OWN_LINK, else the marketplace rate", async () => {
    schedule.mockResolvedValue({
      id: "fs-approved",
      marketplaceBps: 2000,
      ownLinkBps: 1000,
    });
    for (const [source, feePaise] of [
      ["OWN_LINK", 5_000],
      ["MARKETPLACE", 10_000],
    ] as const) {
      created.consultant = [];
      const sale = productSale({ expertProfileId: AUTHOR });
      await createEarningsFromPayment({
        ...sale,
        payment: { ...sale.payment, attributionSource: source },
      });
      expect(created.consultant).toEqual([
        expect.objectContaining({
          platformFeePaise: feePaise,
          expertSharePaise: 50_000 - feePaise,
        }),
      ]);
    }
    schedule.mockResolvedValue(null);
  });
});
