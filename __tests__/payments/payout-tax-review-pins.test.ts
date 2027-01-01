/**
 * @vitest-environment node
 *
 * Pins for the payout and GST review round: the shared refund gate ignores
 * zero-amount credit restorations, a failed payout re-opens its clawback
 * recovery in the same transaction, and commercial credit notes stay out of
 * the GSTR-1 register.
 */
import { beforeEach, expect, it, vi } from "vitest";
const mockPostLedgerTxn = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ transactionId: "txn", created: true }),
);
vi.mock("@/lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));
vi.mock("../../lib/payments/ledger/post", () => ({
  __esModule: true,
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
  ledgerAccountId: vi.fn(),
  ledgerBalancePaise: vi.fn(),
}));

const mockCreditNoteFindMany = vi.hoisted(() => vi.fn());
const mockConsumerNoteFindMany = vi.hoisted(() => vi.fn());
// The register refuses to write without the platform's own supplier identity;
// here it is configured, so the run proceeds.
vi.mock("../../lib/pdf/supplier", async () => ({
  ...(await vi.importActual<typeof import("../../lib/pdf/supplier")>(
    "../../lib/pdf/supplier",
  )),
  platformSupplierForJob: () => ({
    name: "Practitionist (OPC) Private Limited",
    gstin: "06AAFCF1234Q1ZN",
    address:
      "T 3 Fl 701, M3M Merlin, Main Gujjar Rd Sec 67, Gurgaon, Gurgaon - 122018, Haryana, India",
    email: "billing@familiarise.test",
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    consumerInvoice: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
    },
    organizationInvoice: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
    },
    consumerCreditNote: {
      findMany: (...a: unknown[]) => mockConsumerNoteFindMany(...a),
      count: vi.fn().mockResolvedValue(0),
      updateMany: vi.fn(),
    },
    creditNote: {
      findMany: (...a: unknown[]) => mockCreditNoteFindMany(...a),
      count: vi.fn().mockResolvedValue(1),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  CONSUMER_INVOICEABLE_PAYMENT_WHERE: undefined,
  mintConsumerInvoice: vi.fn(),
}));
vi.mock("../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: vi.fn().mockResolvedValue(undefined),
}));

import { RefundStatus } from "@prisma/client";
import { MONEY_OWED_PAYMENT } from "@/scripts/earnings/release-earnings";
import { releaseClawbackRecovery } from "@/lib/payments/payouts/clawback-recovery";
import { runGstOutwardRegisterExport } from "@/jobs/compliance/gst-outward-register-export";
import { txDouble } from "../fixtures/tx-double";

beforeEach(() => {
  vi.clearAllMocks();
  mockCreditNoteFindMany.mockResolvedValue([]);
  mockConsumerNoteFindMany.mockResolvedValue([]);
});

it("gates both payout rails on cash refunds only, never a credit restoration", () => {
  const some = MONEY_OWED_PAYMENT.refundInFlight.refunds.some;
  expect(some.amountPaise).toEqual({ gt: 0 });
  expect(some.status.notIn).toEqual([
    RefundStatus.FAILED,
    RefundStatus.CANCELLED,
  ]);
});

it("re-opens the recovery of a failed payout once, mirroring its journal", async () => {
  const recovery = {
    idempotencyKey: "clawback-recovery:po_1",
    kind: "ORG_PAYOUT",
    entries: [
      {
        direction: "DEBIT",
        amountPaise: BigInt(40_000),
        account: {
          kind: "ORG_PAYABLE",
          organizationId: "org_1",
          expertProfileId: null,
        },
      },
      {
        direction: "CREDIT",
        amountPaise: BigInt(40_000),
        account: {
          kind: "CASH",
          organizationId: null,
          expertProfileId: null,
        },
      },
    ],
  };
  const findMany = vi.fn().mockResolvedValueOnce([recovery]);
  const tx = txDouble({ ledgerTransaction: { findMany } });

  await releaseClawbackRecovery(tx, "po_1");

  expect(mockPostLedgerTxn).toHaveBeenCalledWith(tx, {
    idempotencyKey: "clawback-recovery-release:po_1",
    kind: "ORG_PAYOUT",
    payoutId: "po_1",
    description: expect.any(String),
    postings: [
      {
        account: {
          kind: "ORG_PAYABLE",
          organizationId: "org_1",
          expertProfileId: null,
        },
        direction: "CREDIT",
        amountPaise: 40_000,
      },
      {
        account: {
          kind: "CASH",
          organizationId: null,
          expertProfileId: null,
        },
        direction: "DEBIT",
        amountPaise: 40_000,
      },
    ],
  });

  // Already released: a second terminal move posts nothing.
  findMany.mockResolvedValueOnce([
    recovery,
    { ...recovery, idempotencyKey: "clawback-recovery-release:po_1" },
  ]);
  await releaseClawbackRecovery(tx, "po_1");
  expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
});

it("keeps commercial credit notes out of the GSTR-1 register", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});

  await runGstOutwardRegisterExport({ limit: 25 });

  for (const findMany of [mockCreditNoteFindMany, mockConsumerNoteFindMany]) {
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      isCommercial: false,
    });
  }
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("1 commercial credit note(s)"),
  );
});
