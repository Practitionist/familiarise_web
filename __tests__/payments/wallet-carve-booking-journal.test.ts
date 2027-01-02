/**
 * @vitest-environment node
 */

/**
 * A wallet-funded booking whose CHARGE_MEMBER overage carves the base back to
 * the org must leave balance(WALLET) equal to the post-carve WALLET leg, in
 * either order of booking journal and carve. Runs the real booking journal
 * builder, the real carve and the real postLedgerTxn over an in-memory ledger.
 */

import { describe, expect, it, vi } from "vitest";
import { createEarningsFromPayment } from "@/lib/payments/payouts/earnings-service";
import { recordOverageAtCheckout } from "@/lib/payments/billing/overage-settlement";
import { walletCredit } from "@/lib/api/organizations/wallet";
import { txDouble } from "../fixtures/tx-double";
import { createEarningsHoldStore } from "../fixtures/earnings-hold-store";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { programAssignment: { findUnique: () => Promise.resolve(null) } },
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgProgramOverageDue: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/api/organizations/wallet", () => ({
  walletCredit: vi
    .fn()
    .mockResolvedValue({ balanceAfter: 0, ownerOrgId: "org-iitm" }),
  walletDebit: vi
    .fn()
    .mockResolvedValue({ balanceAfter: 0, ownerOrgId: "org-iitm" }),
}));
vi.mock("../../lib/collaborators/revenue-split", () => ({
  calculateRevenueSplit: vi.fn().mockResolvedValue([]),
}));

const ORG = "org-iitm";
const PAYMENT_ID = "pay-wallet";
const ORIGINAL = 1_140_071;
const TAX = 205_213;
const GROSS = ORIGINAL + TAX;
const BASE = 285_018;
const WALLET_ACCOUNT = `WALLET|${ORG}|_|INR`;

type Entry = {
  accountId: string;
  direction: "DEBIT" | "CREDIT";
  amountPaise: bigint;
};
type Txn = { idempotencyKey: string; entries: { create: Entry[] } };

function makeWorld(legPaise: number) {
  const txns: Txn[] = [];
  const leg = { source: "WALLET", amountPaise: legPaise };
  const payment = { amountPaise: legPaise, taxAmountPaise: TAX };
  const holds = createEarningsHoldStore();
  const overageCreate = vi.fn().mockResolvedValue({ id: "ev-1" });
  const tx = {
    ...holds.db,
    expertEarnings: {
      ...holds.db.expertEarnings,
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(async ({ data }: { data: { status: "PENDING" } }) => {
        const row = { id: `ce-${holds.expert.length}`, ...data };
        holds.expert.push({ ...row, paymentId: PAYMENT_ID });
        return row;
      }),
    },
    ledgerTransaction: {
      findUnique: vi.fn(
        async ({ where }: { where: { idempotencyKey: string } }) => {
          const i = txns.findIndex(
            (t) => t.idempotencyKey === where.idempotencyKey,
          );
          return i < 0 ? null : { id: `ltxn-${i}` };
        },
      ),
      create: vi.fn(async ({ data }: { data: Txn }) => {
        txns.push(data);
        return { id: `ltxn-${txns.length - 1}` };
      }),
    },
    ledgerAccount: {
      createMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    paymentLeg: {
      findMany: vi.fn(async () => [{ ...leg }]),
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { paymentId_source: { source: string } };
        }) => (where.paymentId_source.source === "WALLET" ? { ...leg } : null),
      ),
      update: vi.fn(
        async ({
          data,
        }: {
          data: { amountPaise: { decrement?: number; increment?: number } };
        }) => {
          leg.amountPaise +=
            (data.amountPaise.increment ?? 0) -
            (data.amountPaise.decrement ?? 0);
        },
      ),
    },
    payment: {
      // No payment of a member's stands beside it.
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn(
        async ({
          data,
        }: {
          data: { amountPaise?: { decrement?: number } };
        }) => {
          payment.amountPaise -= data.amountPaise?.decrement ?? 0;
        },
      ),
      findUnique: vi.fn(async function () {
        return {
          amountPaise: payment.amountPaise,
          billingAccountId: "ba-iitm",
        };
      }),
      findUniqueOrThrow: vi.fn(async () => ({
        amountPaise: payment.amountPaise,
        refunds: [],
        disputes: [],
      })),
      create: vi.fn(async function () {
        return { id: "side-1" };
      }),
    },
    supportCase: { findMany: vi.fn(async () => []) },
    platformFeeSchedule: { findFirst: vi.fn().mockResolvedValue(null) },
    expertFeeWaiver: { findFirst: vi.fn().mockResolvedValue(null) },
    expertCustomerRelationship: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    orgMembership: { findFirst: vi.fn().mockResolvedValue(null) },
    billingAccount: {
      findUnique: vi.fn().mockResolvedValue({ fundingSource: "WALLET" }),
    },
    organization: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ status: "ACTIVE", dataResidencyRegion: "IN" }),
    },
    organizationInvoice: { count: vi.fn().mockResolvedValue(1) },
    program: {
      findFirst: vi.fn().mockResolvedValue({
        licensedSeatConfig: {
          overageBehavior: "CHARGE_MEMBER",
          priceCapPerEngagementPaise: BASE,
          coveredEngagementsPerCycle: 5,
          overageSurchargeBps: null,
          maxOveragePerCyclePaise: null,
        },
        creditPoolConfig: null,
      }),
    },
    programAssignment: { findUnique: vi.fn().mockResolvedValue(null) },
    overageEvent: {
      findMany: vi.fn().mockResolvedValue([]),
      aggregate: vi
        .fn()
        .mockResolvedValue({ _sum: { basePaise: 0, surchargePaise: 0 } }),
      create: overageCreate,
      // The member's side payment stays unpaid once the carve has minted it.
      updateMany: vi.fn(async function () {
        return {
          count: overageCreate.mock.calls.length,
        };
      }),
    },
    bookingUtilization: {
      findUnique: vi.fn().mockResolvedValue({ id: "bu" }),
    },
  };

  const journal = () =>
    createEarningsFromPayment({
      payment: {
        id: PAYMENT_ID,
        amountPaise: payment.amountPaise,
        originalAmountPaise: ORIGINAL,
        taxAmountPaise: TAX,
        organizationId: ORG,
        billingAccountId: "ba-iitm",
        createdAt: new Date("2026-10-18T17:57:57Z"),
        appointment: { expertProfile: { id: "expert-1" } },
      } as unknown as Parameters<
        typeof createEarningsFromPayment
      >[0]["payment"],
      appointmentType: "CONSULTATION",
      teamAt: new Date("2026-10-09T10:00:00Z"),
      tx: txDouble(tx),
    });
  const carve = () =>
    recordOverageAtCheckout({
      tx: txDouble(tx),
      programAssignmentId: "asg-1",
      utilization: {
        programType: "LICENSED_SEAT",
        engagementsConsumedDelta: 1,
        engagementsUsedAfter: 6,
        consumedPaiseAfter: 0,
        creditBudgetPaise: null,
        usageLedgerEntryId: "ule-1",
      },
      bookingPricePaise: GROSS,
      paymentId: PAYMENT_ID,
      userId: "member-1",
      organizationId: ORG,
      paymentGateway: "RAZORPAY",
      isLazyAllocation: true,
    });
  const net = (accountId: string) =>
    txns
      .flatMap((t) => t.entries.create)
      .filter((e) => e.accountId === accountId)
      .reduce(
        (s, e) =>
          s + (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise),
        0,
      );
  const balanced = () => txns.every((t) => sumSigned(t) === 0);
  return { leg, journal, carve, net, balanced, holds };
}

function sumSigned(t: Txn): number {
  return t.entries.create.reduce(
    (s, e) => s + (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise),
    0,
  );
}

describe("wallet-funded booking with a member overage carve", () => {
  it.each([
    ["the carve lands after the booking journal", true],
    ["the carve lands before the booking journal", false],
  ])("balance(WALLET) equals the post-carve leg when %s", async (_, after) => {
    const world = makeWorld(GROSS);
    if (after) {
      await world.journal();
      await world.carve();
    } else {
      await world.carve();
      await world.journal();
    }

    expect(world.leg.amountPaise).toBe(GROSS - BASE);
    expect(world.net(WALLET_ACCOUNT)).toBe(GROSS - BASE);
    expect(world.net("DISCOUNT|_|_|INR")).toBe(BASE);
    expect(world.net("PLATFORM_FEE|_|_|INR")).toBe(-228_014);
    expect(world.balanced()).toBe(true);
    // Whichever runs first, the earning waits for the member's payment.
    expect(world.holds.expert[0]).toMatchObject({ status: "HELD" });
    expect(world.holds.activeReasons("ce-0")).toEqual(["OVERAGE"]);
    expect(walletCredit).toHaveBeenCalledTimes(1);
    expect(walletCredit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        billingAccountId: "ba-iitm",
        amountPaise: BASE,
      }),
    );
  });
});
