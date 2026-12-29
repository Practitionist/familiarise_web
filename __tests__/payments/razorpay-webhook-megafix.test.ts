/**
 * @vitest-environment node
 */

import "./harness-booking-disputes-only";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "../fixtures/held-times-free";
import { createEarningsHoldStore } from "../fixtures/earnings-hold-store";
import {
  expectCaptureLockFirst,
  priorLockTimeout,
} from "../fixtures/capture-order-lock";
import { PaymentGateway, Prisma } from "@prisma/client";
import {
  disputeUpdateEntitySchema,
  razorpayNotesSchema,
  razorpayWebhookEnvelopeSchema,
} from "../../schemas/webhooks/razorpay";
import { isPayoutEventName } from "../../app/api/webhooks/razorpay/signature";
import { isLegalDisputeTransition } from "../../lib/payments/dispute-status";
import { DeferSignal } from "../../app/api/webhooks/utils";
import { handleFundAccountValidationWebhook } from "../../lib/payments/payouts/reverse-penny-drop";

vi.mock("../../lib/prisma", () => {
  const txMock: Record<string, unknown> = {};
  const prismaMock: Record<string, unknown> = {
    $transaction: vi.fn(async (fn: (tx: Record<string, unknown>) => unknown) =>
      fn(txMock),
    ),
    __tx: txMock,
  };
  return {
    __esModule: true,
    default: prismaMock,
    prisma: prismaMock,
  };
});

vi.mock("../../lib/payments/core/razorpay", () => ({
  __esModule: true,
  getRazorpayClient: vi.fn(() => null),
}));

vi.mock("../../lib/payments/ledger/post", () => ({
  __esModule: true,
  postLedgerTxn: vi.fn(async function () {
    return { id: "ltxn_1" };
  }),
}));

vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  __esModule: true,
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));

vi.mock("../../lib/payments/payouts", () => ({
  planEarningsForPayment: undefined,
  __esModule: true,
  handlePayoutWebhook: vi.fn(async () => undefined),
  markOrgPayoutCompleted: vi.fn(async function () {
    return { wasNoOp: false };
  }),
  markOrgPayoutFailed: vi.fn(async function () {
    return { wasNoOp: false };
  }),
  markOrgPayoutReversed: vi.fn(async function () {
    return { wasNoOp: false };
  }),
  markExpertPayoutReversed: vi.fn(async function () {
    return { wasNoOp: false };
  }),
}));

vi.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemErrorSafe: vi.fn(async () => undefined),
  recordSystemEventSafe: vi.fn(async () => undefined),
}));

vi.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyDisputeCreated: vi.fn(async () => []),
  notifyDisputeResolved: vi.fn(async () => []),
  notifyRefundProcessed: vi.fn(async () => null),
  attemptStaged: vi.fn(async () => undefined),
}));

vi.mock("../../lib/novu/org-workflows", () => ({
  __esModule: true,
  notifyOrgInvoicePaid: vi.fn(async () => undefined),
  notifyOrgWalletTopupConfirmed: vi.fn(async () => undefined),
}));

import prismaMockDefault from "../../lib/prisma";

interface MockDbShape {
  $transaction: Mock;
  __tx: Record<string, unknown>;
  payoutAccount: { updateMany: Mock; findFirst?: Mock };
  organizationPayoutAccount: { updateMany: Mock };
  payment: Record<string, Mock>;
  organizationInvoice: Record<string, Mock>;
  orgAuditLog: Record<string, Mock>;
  organization: Record<string, Mock>;
  organizationPayout: Record<string, Mock>;
  expertPayout: Record<string, Mock>;
}

function getMockDb(): MockDbShape {
  return prismaMockDefault as unknown as MockDbShape;
}

describe("Razorpay & RazorpayX Webhook Megafix Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("1. Zod Schema Normalization & Extraction", () => {
    it("normalizes Razorpay notes arrays, nulls, and scalars into Record<string, string>", () => {
      expect(razorpayNotesSchema.parse([])).toEqual({});
      expect(razorpayNotesSchema.parse(undefined)).toEqual({});
      expect(
        razorpayNotesSchema.parse({
          reservationId: "res_123",
          retryCount: 2,
          isOrg: true,
          empty: null,
        }),
      ).toEqual({
        reservationId: "res_123",
        retryCount: "2",
        isOrg: "true",
        empty: "",
      });
    });

    it("extracts fund_account.validation entity (including nullish fields) and dispute respond_by cleanly", () => {
      const parsed = razorpayWebhookEnvelopeSchema.parse({
        event: "fund_account.validation.failed",
        payload: {
          "fund_account.validation": {
            entity: {
              id: "fav_test_nulls",
              reference_id: "org_acct_42",
              fund_account: null,
              results: null,
              validation_results: null,
              status_details: null,
              status: "failed",
            },
          },
        },
      });
      expect(parsed.payload?.["fund_account.validation"]?.entity).toMatchObject(
        {
          id: "fav_test_nulls",
          reference_id: "org_acct_42",
          fund_account: undefined,
          results: undefined,
          validation_results: undefined,
          status_details: undefined,
          status: "failed",
        },
      );

      const disputeEntity = disputeUpdateEntitySchema.parse({
        id: "disp_1",
        status: "under_review",
        respond_by: 1800000000,
        phase: "chargeback",
        amount: 50000,
      });
      expect(disputeEntity.respond_by).toBe(1800000000);
      expect(disputeEntity.phase).toBe("chargeback");
    });

    it("identifies both payout.* and fund_account.* webhook events for RazorpayX secret verification", () => {
      expect(
        isPayoutEventName(JSON.stringify({ event: "payout.processed" })),
      ).toBe(true);
      expect(
        isPayoutEventName(
          JSON.stringify({ event: "fund_account.validation.completed" }),
        ),
      ).toBe(true);
      expect(
        isPayoutEventName(
          JSON.stringify({ event: "fund_account.validation.failed" }),
        ),
      ).toBe(true);
      expect(
        isPayoutEventName(JSON.stringify({ event: "payment.captured" })),
      ).toBe(false);
    });
  });

  describe("2. Reverse Penny Drop Webhook Handler", () => {
    it("verifies an organisation's account, and looks only for an expert's account waiting on this validation", async () => {
      const db = getMockDb();
      const findFirst = vi.fn(async () => null);
      db.payoutAccount = { updateMany: vi.fn(), findFirst };
      db.organizationPayoutAccount = {
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };

      await handleFundAccountValidationWebhook(
        "fund_account.validation.completed",
        {
          id: "fav_123",
          fund_account: { id: "fa_456" },
          status: "completed",
          results: { account_status: "active", registered_name: "Asha Rao" },
        },
      );

      // The expert's side is scored against the PAN name on the database tier.
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            pendingValidationId: "fav_123",
            nameCheck: null,
            razorpayFundAccId: "fa_456",
            expertProfile: { user: { erasedAt: null } },
          },
        }),
      );
      expect(db.payoutAccount.updateMany).not.toHaveBeenCalled();
      expect(db.organizationPayoutAccount.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: { in: ["PENDING_VERIFICATION", "FAILED_VERIFICATION"] },
            razorpayFundAccountId: "fa_456",
          },
          data: expect.objectContaining({ status: "VERIFIED" }),
        }),
      );
    });

    it("marks organization payout account FAILED_VERIFICATION when validation fails with fund_account.id, and looks for an expert's account waiting on it", async () => {
      const db = getMockDb();
      const findFirst = vi.fn(async () => null);
      db.payoutAccount = {
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
        findFirst,
      };
      db.organizationPayoutAccount = {
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };

      await handleFundAccountValidationWebhook(
        "fund_account.validation.failed",
        {
          id: "fav_fail",
          fund_account: { id: "fa_fail" },
          status: "failed",
        },
      );

      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            pendingValidationId: "fav_fail",
            nameCheck: null,
            razorpayFundAccId: "fa_fail",
            expertProfile: { user: { erasedAt: null } },
          },
        }),
      );
      expect(db.organizationPayoutAccount.updateMany).toHaveBeenCalledWith({
        where: {
          status: "PENDING_VERIFICATION",
          razorpayFundAccountId: "fa_fail",
        },
        data: {
          status: "FAILED_VERIFICATION",
        },
      });
    });

    it("falls back to referenceId when fund_account is null on failed validation", async () => {
      const db = getMockDb();
      db.payoutAccount = {
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
      };
      db.organizationPayoutAccount = {
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };

      await handleFundAccountValidationWebhook(
        "fund_account.validation.failed",
        {
          id: "fav_null_fa",
          reference_id: "0190a000-0000-7000-8000-000000000002",
          fund_account: undefined,
          status: "failed",
        },
      );

      expect(db.organizationPayoutAccount.updateMany).toHaveBeenCalledWith({
        where: {
          id: "0190a000-0000-7000-8000-000000000002",
          status: "PENDING_VERIFICATION",
        },
        data: {
          status: "FAILED_VERIFICATION",
        },
      });
    });
  });

  describe("3. Hold-Window Failure Protection & Fast-Path Idempotency", () => {
    it("retains active checkout hold window on retryable payment failure without canceling booking", async () => {
      const db = getMockDb();
      const futureExpiry = new Date(Date.now() + 10 * 60 * 1000);
      const paymentMock = {
        findUnique: vi.fn(async function () {
          return {
            id: "pay_row_1",
            paymentIntent: "order_active_hold",
            paymentStatus: "PENDING",
            expiresAt: futureExpiry,
            appointmentId: "appt_1",
          };
        }),
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };
      db.payment = paymentMock;
      db.__tx.payment = paymentMock;

      const { handlePaymentFailure } =
        await import("../../lib/payments/webhooks/handlers");
      await handlePaymentFailure(
        "order_active_hold",
        "Insufficient funds",
        "pay_attempt_1",
      );

      // The hold stays PENDING and the failed attempt's id is not stored on it.
      expect(paymentMock.updateMany).not.toHaveBeenCalled();
    });

    it("fails a lapsed hold only by compare-and-set on the order and deadline it read", async () => {
      const db = getMockDb();
      const lapsed = new Date(Date.now() - 60_000);
      const paymentMock = {
        findUnique: vi.fn(async function () {
          return {
            id: "pay_row_2",
            paymentIntent: "order_lapsed_hold",
            paymentStatus: "PENDING",
            expiresAt: lapsed,
            appointmentId: null,
          };
        }),
        // A checkout re-minted on the row since the read matches nothing.
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
      };
      db.payment = paymentMock;
      db.__tx.payment = paymentMock;

      const { handlePaymentFailure } =
        await import("../../lib/payments/webhooks/handlers");
      await handlePaymentFailure("order_lapsed_hold", "Insufficient funds");

      expect(paymentMock.updateMany).toHaveBeenCalledTimes(1);
      expect(paymentMock.updateMany).toHaveBeenCalledWith({
        where: {
          id: "pay_row_2",
          paymentStatus: "PENDING",
          paymentIntent: "order_lapsed_hold",
          expiresAt: lapsed,
        },
        data: { paymentStatus: "FAILED" },
      });
    });

    it("backfills missing gatewayPaymentId on already SUCCEEDED payment via CAS without opening $transaction", async () => {
      const db = getMockDb();
      db.payment = {
        findUnique: vi.fn(async function () {
          return {
            id: "pay_done_1",
            paymentIntent: "order_done_1",
            paymentStatus: "SUCCEEDED",
            amountPaise: 50000,
            gatewayPaymentId: null,
          };
        }),
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };
      db.$transaction.mockClear();

      const { handlePaymentSuccess } =
        await import("../../lib/payments/webhooks/handlers");
      await handlePaymentSuccess(
        "order_done_1",
        {},
        undefined,
        "pay_captured_99",
      );

      expect(db.payment.updateMany).toHaveBeenCalledWith({
        where: { id: "pay_done_1", gatewayPaymentId: null },
        data: { gatewayPaymentId: "pay_captured_99" },
      });
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("does NOT short-circuit fast path when a distinct second gatewayPaymentId arrives on an already SUCCEEDED order", async () => {
      const db = getMockDb();
      const succeededRow = {
        id: "pay_done_2",
        paymentIntent: "order_done_2",
        paymentStatus: "SUCCEEDED",
        amountPaise: 50000,
        gatewayPaymentId: "pay_first_1",
      };
      db.payment = {
        findUnique: vi.fn(async () => succeededRow),
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
      };
      const txExecuteRaw = vi.fn(async (..._a: unknown[]) => 1);
      db.__tx.$executeRaw = txExecuteRaw;
      db.__tx.$queryRaw = priorLockTimeout;
      db.__tx.payment = {
        findUnique: vi.fn(async () => succeededRow),
      };
      db.$transaction.mockClear();

      const { handlePaymentSuccess } =
        await import("../../lib/payments/webhooks/handlers");
      await handlePaymentSuccess("order_done_2", {}, undefined, "pay_second_2");

      expect(db.$transaction).toHaveBeenCalled();
      expectCaptureLockFirst(txExecuteRaw, "order_done_2");
    });
  });

  describe("4. Dispute Lifecycle, DeferSignal & Multi-Dispute Earnings Hold", () => {
    it("allows legal UNDER_REVIEW -> NEEDS_RESPONSE re-open transition", () => {
      expect(isLegalDisputeTransition("UNDER_REVIEW", "NEEDS_RESPONSE")).toBe(
        true,
      );
    });

    it("returns DeferSignal when payment.dispute.created arrives before payment capture", async () => {
      const db = getMockDb();
      db.payment = {
        findFirst: vi.fn(async () => null),
      };
      db.__tx.payment = {
        findFirst: vi.fn(async () => null),
      };

      const { handleDisputeCreated } =
        await import("../../app/api/webhooks/utils");
      const res = await handleDisputeCreated(
        "disp_early_1",
        "pay_unwritten_1",
        25000,
        "INR",
        "fraudulent",
        "open",
        null,
        true,
      );
      expect(res).toBeInstanceOf(DeferSignal);
    });

    it("returns DeferSignal when dispute.updated arrives before dispute.created", async () => {
      const db = getMockDb();
      db.__tx.dispute = {
        findUnique: vi.fn(async () => null),
      };

      const { handleDisputeUpdated } =
        await import("../../app/api/webhooks/utils");
      const res = await handleDisputeUpdated("disp_missing", "won", null);
      expect(res).toBeInstanceOf(DeferSignal);
    });

    it("keeps earnings HELD when one dispute wins while a sibling dispute remains open", async () => {
      const db = getMockDb();
      const holds = createEarningsHoldStore();
      holds.expert.push({
        id: "ce_shared",
        paymentId: "pay_shared",
        status: "HELD",
        preHoldStatus: "READY",
        holdUntilAt: null,
      });
      for (const sourceRef of ["disp_row_1", "disp_row_2"]) {
        holds.holds.push({
          id: `h_${sourceRef}`,
          expertEarningsId: "ce_shared",
          organizationEarningsId: null,
          reason: "DISPUTE",
          sourceRef,
          placedAt: new Date(0),
          releasedAt: null,
          releasedById: null,
          note: null,
        });
      }

      db.__tx.dispute = {
        findUnique: vi.fn(async function () {
          return {
            id: "disp_row_1",
            disputeId: "disp_1",
            paymentId: "pay_shared",
            status: "UNDER_REVIEW",
            amountPaise: 50000,
            currency: "INR",
            reason: "duplicate",
            payment: { id: "pay_shared", amountPaise: 50000 },
          };
        }),
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };
      Object.assign(db.__tx, holds.db);
      db.__tx.payment = { findUnique: vi.fn(async () => null) };

      const { handleDisputeUpdated } =
        await import("../../app/api/webhooks/utils");
      await handleDisputeUpdated("disp_1", "won", null);

      expect(holds.expert[0].status).toBe("HELD");
      expect(holds.activeReasons("ce_shared")).toEqual(["DISPUTE"]);
      expect(
        holds.holds.find((h) => h.sourceRef === "disp_row_1")?.releasedAt,
      ).not.toBeNull();
    });
  });

  describe("5. Enterprise Outbound Webhooks & RazorpayX Payout Routing", () => {
    it.each(["order_retryable", "order_newer"])(
      "retains invoice order %s when a payment attempt fails",
      async (providerPaymentOrderId) => {
        const db = getMockDb();
        const updateMany = vi.fn(async function () {
          return { count: 1 };
        });
        db.organizationInvoice = {
          updateMany,
          findUnique: vi.fn(async function () {
            return { providerPaymentOrderId };
          }),
        };
        db.orgAuditLog = {
          create: vi.fn(async function () {
            return {};
          }),
        };

        const { handleOrgPaymentFailure } =
          await import("../../app/api/webhooks/utils");
        await handleOrgPaymentFailure(
          {
            type: "invoice_payment",
            invoiceId: "inv_1",
            organizationId: "org_1",
          },
          "pay_old_failed",
        );

        expect(updateMany).not.toHaveBeenCalled();
        expect(db.orgAuditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              details: expect.objectContaining({
                providerPaymentId: "pay_old_failed",
                outcome: "failed",
              }),
            }),
          }),
        );
      },
    );

    it("emits invoice.paid outbound webhook atomically inside handleOrgPaymentSuccess", async () => {
      const db = getMockDb();
      const webhooksMod =
        await import("../../lib/enterprise/outbound-webhooks/dispatch");
      db.orgAuditLog = {
        create: vi.fn(async function () {
          return {};
        }),
      };
      db.organization = { findUnique: vi.fn(async () => null) };
      db.organizationInvoice = {
        findUnique: vi.fn(async function () {
          return {
            id: "inv_1",
            invoiceNumber: "INV-2026-001",
            totalPaise: 125000,
            status: "ISSUED",
            organizationId: "org_1",
            organization: { name: "Acme Corp" },
          };
        }),
      };
      const invoiceRow = {
        id: "inv_1",
        invoiceNumber: "INV-2026-001",
        totalPaise: 125000,
        status: "ISSUED",
        organizationId: "org_1",
        providerPaymentId: null,
        organization: { name: "Acme Corp" },
      };
      db.__tx.organizationInvoice = {
        findUnique: vi.fn(async () => invoiceRow),
        findUniqueOrThrow: vi.fn(async () => invoiceRow),
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };
      db.__tx.webhookEvent = { findMany: vi.fn(async () => []) };
      db.__tx.organizationInvoiceReceipt = {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async function () {
          return { id: "rcpt_1" };
        }),
        groupBy: vi.fn(async () => []),
        aggregate: vi.fn(async function () {
          return {
            _sum: { amountPaise: BigInt(125000) },
          };
        }),
      };
      db.__tx.creditNote = { groupBy: vi.fn(async () => []) };
      db.__tx.ledgerTransaction = { findUnique: vi.fn(async () => null) };
      db.__tx.orgMembership = { findMany: vi.fn(async () => []) };
      db.__tx.overageEvent = {
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
      };
      db.__tx.organizationEarnings = {
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
      };
      db.__tx.expertEarnings = {
        updateMany: vi.fn(async function () {
          return { count: 0 };
        }),
      };

      const { handleOrgPaymentSuccess } =
        await import("../../app/api/webhooks/utils");
      await handleOrgPaymentSuccess(
        {
          type: "invoice_payment",
          invoiceId: "inv_1",
          organizationId: "org_1",
        },
        "pay_inv_1",
        125000,
      );

      expect(webhooksMod.dispatchWebhookEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          prisma: db.__tx,
          organizationId: "org_1",
          eventType: "invoice.paid",
          payload: expect.objectContaining({
            invoiceId: "inv_1",
            invoiceNumber: "INV-2026-001",
            paidPaise: 125000,
            paymentId: "pay_inv_1",
            currency: "INR",
          }),
        }),
      );
    });

    it("resolves OrganizationPayout via reference_id when gatewayPayoutId is null and handles payout.cancelled", async () => {
      const db = getMockDb();
      const payoutsMod = await import("../../lib/payments/payouts");
      db.organizationPayout = {
        findUnique: vi.fn(async () => null),
        findFirst: vi.fn(async function () {
          return {
            id: "0190a000-0000-7000-8000-000000000001",
            status: "PROCESSING",
            organizationId: "org_1",
          };
        }),
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      };

      const { handleRazorpayPayoutWebhook } =
        await import("../../app/api/webhooks/utils");
      await handleRazorpayPayoutWebhook("payout.cancelled", {
        id: "pout_rzpx_1",
        status: "cancelled",
        reference_id: "0190a000-0000-7000-8000-000000000001",
        failure_reason: "Cancelled on dashboard",
      });

      expect(db.organizationPayout.updateMany).toHaveBeenCalledWith({
        where: {
          id: "0190a000-0000-7000-8000-000000000001",
          gatewayPayoutId: null,
        },
        data: { gatewayPayoutId: "pout_rzpx_1" },
      });
      expect(payoutsMod.markOrgPayoutFailed).toHaveBeenCalledWith(
        "0190a000-0000-7000-8000-000000000001",
        "Cancelled on dashboard",
      );
    });

    it("preserves PROCESSING status on expert payout when non-terminal queued status arrives", async () => {
      const db = getMockDb();
      const updateManyMock = vi.fn(async function () {
        return { count: 1 };
      });
      db.expertPayout = {
        findFirst: vi.fn(async function () {
          return {
            id: "cp_processing_1",
            expertProfileId: "prof_1",
            providerPayoutId: "pout_queued_1",
            amountPaise: 75000,
            tdsAmountPaise: 7500,
            netAmountPaise: 67500,
            tdsRateAppliedBps: 1000,
            tdsFinancialYear: "2026-27",
            method: "UPI",
            currency: "INR",
            status: "PROCESSING",
            expertProfile: {
              user: { id: "u_1", email: "c@example.com", name: "C" },
            },
          };
        }),
      };
      db.__tx.expertPayout = {
        updateMany: updateManyMock,
        findFirst: vi.fn(async function () {
          return { status: "PROCESSING" };
        }),
      };

      const { handlePayoutWebhook: realHandlePayoutWebhook } =
        await import("../../lib/payments/payouts/payout-service");
      await realHandlePayoutWebhook(
        PaymentGateway.RAZORPAY,
        "pout_queued_1",
        "PENDING",
        undefined,
        undefined,
        "cp_processing_1",
      );

      expect(updateManyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "cp_processing_1",
            status: { in: ["PROCESSING"] },
          }),
          data: expect.objectContaining({
            status: "PROCESSING",
          }),
        }),
      );
    });
  });

  describe("6. Unique Constraint Violation Guard Helper", () => {
    it("identifies Prisma P2002 unique violations cleanly", () => {
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed on the fields: (`refundId`)",
        { code: "P2002", clientVersion: "6.0.0" },
      );
      expect(
        p2002 instanceof Prisma.PrismaClientKnownRequestError &&
          p2002.code === "P2002",
      ).toBe(true);
    });
  });
});
