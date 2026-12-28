/**
 * @vitest-environment node
 */

/**
 * #1470 — the ORG_PAYOUT journal must respect the withholding identity
 * `amountPaise + tdsAmountPaise === netPayoutPaise`.
 *
 * `createOrgPayoutBatch` stores `netPayoutPaise` as the host org's share BEFORE
 * withholding and `amountPaise` as what the rail actually transfers. The
 * completion posting used to debit `netPayoutPaise + tds` and credit CASH
 * `netPayoutPaise`, which balances — so the leg-sum trigger accepted it — while
 * clearing ORG_PAYABLE and crediting CASH by one TDS amount too much on every
 * single org payout. The reversal mirrored the same wrong shape, so only a
 * payout that stayed COMPLETED carried the overstatement.
 *
 * The figures below are the ones observed on deploy-preview-1422 (payout
 * `7cf818fb…`): 852,516 pre-withholding, 852 withheld, 851,664 transferred.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    organizationPayout: {
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      aggregate: vi.fn(),
    },
    organizationEarnings: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn().mockResolvedValue({}),
    },
    orgAuditLog: { create: vi.fn().mockResolvedValue({}) },
    tDSRecord: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    ledgerTransaction: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
  },
}));

vi.mock("../../lib/payments/ledger/post", () => ({
  __esModule: true,
  postLedgerTxn: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn().mockResolvedValue(undefined);
  return {
    __esModule: true,
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
  };
});

vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

vi.mock("../../lib/payments/tax/tds-service", async () => ({
  __esModule: true,
  ...(await vi.importActual<
    typeof import("../../lib/payments/tax/tds-service")
  >("../../lib/payments/tax/tds-service")),
  recordOrgTDSDeduction: vi.fn().mockResolvedValue(undefined),
  recordOrgTdsReversal: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../lib/novu/org-workflows", () => ({
  VISIBILITY_ROLES: undefined,
  rosterForOrg: undefined,
  __esModule: true,
  notifyOrgPayoutCompleted: vi.fn().mockResolvedValue(undefined),
  notifyOrgPayoutFailed: vi.fn().mockResolvedValue([]),
}));

vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  __esModule: true,
  getRazorpayPayoutsService: vi.fn(),
}));

import prisma from "@/lib/prisma";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { recordSystemError } from "@/lib/enterprise/system-events";
import { reportSentryError } from "@/lib/observability/report";
import { recordOrgTDSDeduction } from "@/lib/payments/tax/tds-service";
import {
  markOrgPayoutCompleted,
  markOrgPayoutFailed,
  markOrgPayoutReversed,
  OrgPayoutWithholdingMismatchError,
} from "@/lib/payments/payouts/org-payout-service";
import {
  notifyOrgPayoutCompleted,
  notifyOrgPayoutFailed,
} from "@/lib/novu/org-workflows";

const PAYOUT_ID = "op_7cf818fb";
const ORG_ID = "org-host-1";

/** The deploy-preview figures: pre-withholding, withheld, transferred. */
const NET_PAYOUT_PAISE = 852_516;
const TDS_PAISE = 852;
const AMOUNT_PAISE = 851_664;

const mockedPrisma = prisma as unknown as {
  organizationPayout: {
    updateMany: Mock;
    findUniqueOrThrow: Mock;
    aggregate: Mock;
  };
  organizationEarnings: { updateMany: Mock };
  tDSRecord: { deleteMany: Mock };
  $transaction: Mock;
};

function payoutRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PAYOUT_ID,
    organizationId: ORG_ID,
    netPayoutPaise: NET_PAYOUT_PAISE,
    amountPaise: AMOUNT_PAISE,
    tdsAmountPaise: TDS_PAISE,
    tdsRateAppliedBps: 10, // 0.1% — Section 194-O with a PAN on file
    tdsSectionApplied: "194O",
    currency: "INR",
    organization: { name: "Host Org" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The service runs `prisma.$transaction(async (tx) => ...)`; handing the
  // callback the same mocked client puts every inner call on these spies.
  mockedPrisma.$transaction.mockImplementation(async (fn: unknown) =>
    typeof fn === "function"
      ? (fn as (tx: typeof mockedPrisma) => Promise<unknown>)(mockedPrisma)
      : undefined,
  );
  mockedPrisma.organizationPayout.updateMany.mockResolvedValue({ count: 1 });
  mockedPrisma.organizationEarnings.updateMany.mockResolvedValue({ count: 0 });
  mockedPrisma.organizationPayout.aggregate.mockResolvedValue({
    _sum: { netPayoutPaise: 0 },
  });
  mockedPrisma.organizationPayout.findUniqueOrThrow.mockResolvedValue(
    payoutRow(),
  );
});

describe("#1470 — markOrgPayoutCompleted ORG_PAYOUT posting", () => {
  it("debits ORG_PAYABLE pre-withholding and credits CASH post-withholding", async () => {
    const result = await markOrgPayoutCompleted(PAYOUT_ID);

    expect(result).toEqual({ wasNoOp: false, status: "COMPLETED" });
    expect(postLedgerTxn).toHaveBeenCalledTimes(1);
    const [, txnArg] = (postLedgerTxn as Mock).mock.calls[0];
    expect(txnArg.idempotencyKey).toBe(`orgpayout:${PAYOUT_ID}`);
    expect(txnArg.kind).toBe("ORG_PAYOUT");
    expect(txnArg.postings).toEqual([
      {
        account: { kind: "ORG_PAYABLE", organizationId: ORG_ID },
        direction: "DEBIT",
        amountPaise: NET_PAYOUT_PAISE, // 852,516 — NOT 853,368
      },
      {
        account: { kind: "CASH" },
        direction: "CREDIT",
        amountPaise: AMOUNT_PAISE, // 851,664 — NOT 852,516
      },
      {
        account: { kind: "TDS_PAYABLE" },
        direction: "CREDIT",
        amountPaise: TDS_PAISE, // 852
      },
    ]);
  });

  it("files the 194-O return on the pre-withholding gross, not gross + TDS", async () => {
    // One prior COMPLETED payout of 1,000,000 pre-withholding in the same FY.
    mockedPrisma.organizationPayout.aggregate.mockResolvedValue({
      _sum: { netPayoutPaise: 1_000_000 },
    });

    await markOrgPayoutCompleted(PAYOUT_ID);

    expect(recordOrgTDSDeduction).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        tdsAmountPaise: TDS_PAISE,
        // 1,000,000 + 852,516. The old code added both payouts' TDS on top.
        cumulativeAmountCreditedPaise: 1_852_516,
      }),
    );
  });

  it("files the TDS record under the first submission's year and quarter, not the completion clock", async () => {
    // Submitted on 31 March (FY 2025-26, Q4), confirmed by the bank on 1 April.
    mockedPrisma.organizationPayout.findUniqueOrThrow.mockResolvedValue(
      payoutRow({ tdsDeductedAt: new Date("2026-03-31T10:00:00.000Z") }),
    );
    vi.useFakeTimers({ now: new Date("2026-04-01T06:00:00.000Z") });
    try {
      await markOrgPayoutCompleted(PAYOUT_ID);
    } finally {
      vi.useRealTimers();
    }

    expect(recordOrgTDSDeduction).toHaveBeenCalledWith(
      expect.objectContaining({ financialYear: "2025-26", quarter: 4 }),
    );
    // The year's running total counts earlier payouts by their own deduction date.
    const window = { gte: expect.any(Date), lt: expect.any(Date) };
    expect(
      mockedPrisma.organizationPayout.aggregate.mock.calls[0][0].where,
    ).toMatchObject({
      OR: [
        { tdsDeductedAt: window },
        { tdsDeductedAt: null, processedAt: window },
      ],
    });
  });

  it("refuses to post a guessed figure when the withholding identity is broken", async () => {
    // The pre-#1470 row shape: amountPaise never reduced by the withholding.
    mockedPrisma.organizationPayout.findUniqueOrThrow.mockResolvedValue(
      payoutRow({ amountPaise: NET_PAYOUT_PAISE }),
    );

    await expect(markOrgPayoutCompleted(PAYOUT_ID)).rejects.toThrow(
      OrgPayoutWithholdingMismatchError,
    );

    // Nothing was journalled, so the CAS transaction rolls back and the
    // at-least-once webhook (or the stuck-payout sweep) re-drives it.
    expect(postLedgerTxn).not.toHaveBeenCalled();
    expect(recordOrgTDSDeduction).not.toHaveBeenCalled();
    expect(recordSystemError).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        category: "PAYOUT",
        summary: expect.stringContaining("ORG_PAYOUT_WITHHOLDING_MISMATCH"),
        context: expect.objectContaining({
          orgPayoutId: PAYOUT_ID,
          netPayoutPaise: NET_PAYOUT_PAISE,
          amountPaise: NET_PAYOUT_PAISE,
          tdsAmountPaise: TDS_PAISE,
        }),
      }),
    );
    expect(reportSentryError).toHaveBeenCalledWith(
      expect.any(OrgPayoutWithholdingMismatchError),
      expect.objectContaining({
        subsystem: "payments",
        op: "markOrgPayoutCompleted",
      }),
    );
  });

  it("refuses a negative payout that satisfies the identity arithmetically", async () => {
    // #1473 review — -852,516 + 0 === -852,516 passes the equation, and the
    // posting site skips the journal for anything not > 0, so without the
    // non-negativity guard this row would settle COMPLETED with no ledger entry.
    mockedPrisma.organizationPayout.findUniqueOrThrow.mockResolvedValue(
      payoutRow({
        netPayoutPaise: -NET_PAYOUT_PAISE,
        amountPaise: -NET_PAYOUT_PAISE,
        tdsAmountPaise: 0,
      }),
    );

    await expect(markOrgPayoutCompleted(PAYOUT_ID)).rejects.toThrow(
      OrgPayoutWithholdingMismatchError,
    );

    expect(postLedgerTxn).not.toHaveBeenCalled();
    expect(recordOrgTDSDeduction).not.toHaveBeenCalled();
  });
});

describe("#1470 — markOrgPayoutReversed mirrors the corrected posting", () => {
  it("debits CASH post-withholding and credits ORG_PAYABLE pre-withholding", async () => {
    const result = await markOrgPayoutReversed(
      PAYOUT_ID,
      "bank returned funds",
    );

    expect(result).toEqual({ wasNoOp: false, status: "REVERSED" });
    expect(postLedgerTxn).toHaveBeenCalledTimes(1);
    const [, txnArg] = (postLedgerTxn as Mock).mock.calls[0];
    expect(txnArg.idempotencyKey).toBe(`orgpayout-reversal:${PAYOUT_ID}`);
    expect(txnArg.postings).toEqual([
      {
        account: { kind: "CASH" },
        direction: "DEBIT",
        amountPaise: AMOUNT_PAISE, // 851,664
      },
      {
        account: { kind: "ORG_PAYABLE", organizationId: ORG_ID },
        direction: "CREDIT",
        amountPaise: NET_PAYOUT_PAISE, // 852,516
      },
      {
        account: { kind: "TDS_PAYABLE" },
        direction: "DEBIT",
        amountPaise: TDS_PAISE, // 852
      },
    ]);
  });

  it("refuses the reversal when the withholding identity is broken", async () => {
    mockedPrisma.organizationPayout.findUniqueOrThrow.mockResolvedValue(
      payoutRow({ amountPaise: NET_PAYOUT_PAISE }),
    );

    await expect(
      markOrgPayoutReversed(PAYOUT_ID, "bank returned funds"),
    ).rejects.toThrow(OrgPayoutWithholdingMismatchError);

    expect(postLedgerTxn).not.toHaveBeenCalled();
    expect(recordSystemError).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.stringContaining("ORG_PAYOUT_WITHHOLDING_MISMATCH"),
      }),
    );
    expect(reportSentryError).toHaveBeenCalledWith(
      expect.any(OrgPayoutWithholdingMismatchError),
      expect.objectContaining({ op: "markOrgPayoutReversed" }),
    );
  });
});

describe("#1474 — payout bells report the received figure, not the gross", () => {
  it("COMPLETED bell carries post-withholding amountPaise + the TDS slice", async () => {
    await markOrgPayoutCompleted(PAYOUT_ID);

    expect(notifyOrgPayoutCompleted).toHaveBeenCalledTimes(1);
    const [, payload] = (notifyOrgPayoutCompleted as Mock).mock.calls[0];
    // The org reconciles this against its bank credit: 851,664, not 852,516.
    expect(payload.amountPaise).toBe(AMOUNT_PAISE);
    expect(payload.netPayoutPaise).toBe(NET_PAYOUT_PAISE);
    expect(payload.tdsAmountPaise).toBe(TDS_PAISE);
  });

  it("REVERSED bell carries the returned post-withholding cash + the TDS slice", async () => {
    await markOrgPayoutReversed(PAYOUT_ID, "bank returned funds");

    expect(notifyOrgPayoutFailed).toHaveBeenCalledTimes(1);
    const [, payload] = (notifyOrgPayoutFailed as Mock).mock.calls[0];
    expect(payload.kind).toBe("REVERSED");
    expect(payload.amountPaise).toBe(AMOUNT_PAISE);
    expect(payload.netPayoutPaise).toBe(NET_PAYOUT_PAISE);
    expect(payload.tdsAmountPaise).toBe(TDS_PAISE);
  });

  it("PROCESSING→FAILED bell names the attempted gross with zero withholding, even when the row retains batch-time TDS", async () => {
    // The batch persists a computed tdsAmountPaise that is only actually
    // withheld at COMPLETED. A pre-settlement failure must not render it.
    mockedPrisma.organizationPayout.findUniqueOrThrow.mockResolvedValue(
      payoutRow({ tdsAmountPaise: TDS_PAISE }),
    );

    const result = await markOrgPayoutFailed(PAYOUT_ID, "gateway rejected");

    expect(result).toEqual({ wasNoOp: false, status: "FAILED" });
    expect(notifyOrgPayoutFailed).toHaveBeenCalledTimes(1);
    const [, payload] = (notifyOrgPayoutFailed as Mock).mock.calls[0];
    expect(payload.kind).toBe("FAILED");
    expect(payload.amountPaise).toBe(NET_PAYOUT_PAISE);
    expect(payload.netPayoutPaise).toBe(NET_PAYOUT_PAISE);
    expect(payload.tdsAmountPaise).toBe(0);
  });
});
