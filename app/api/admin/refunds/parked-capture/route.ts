import prisma from "@/lib/prisma";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import {
  findParkedCapture,
  parkedCaptureRefundBody,
  refundParkedCaptureToSource,
} from "@/lib/payments/operations/parked-capture-refund";
import { BOOKING_CAPTURE_CURRENCY } from "@/lib/payments/webhooks/unapplied-capture";

/**
 * Refund to source: returns what a parked capture still holds to the card or UPI it came from, at normal speed.
 * A capture not in INR cannot be priced in rupees, so it counts as above the second-approver threshold.
 */
export const POST = withOpsAction(
  "refunds.manage",
  "refund.parked-capture",
  parkedCaptureRefundBody,
  {
    mode: "gateway",
    target: ({ body }) => ({
      kind: "ParkedCapture",
      id: body.gatewayPaymentId,
    }),
    run: async ({ body, actor, opsActionId }, recordIntent) => {
      await assertMoneyOpsBudget(actor.userId);
      const result = await refundParkedCaptureToSource({
        gatewayPaymentId: body.gatewayPaymentId,
        opsActionId,
        recordIntent,
      });
      return {
        target: { kind: "ParkedCapture", id: body.gatewayPaymentId },
        after: { ...result },
        response: { result },
      };
    },
  },
  {
    stepUp: true,
    secondApprover: {
      route: "/api/admin/refunds/parked-capture",
      target: ({ body }) => ({
        kind: "ParkedCapture",
        id: body.gatewayPaymentId,
      }),
      amountPaise: async (body) => {
        const capture = await findParkedCapture(prisma, body.gatewayPaymentId);
        // A refusal or a capture already refunded moves nothing.
        if (!capture || capture.status === "REFUNDED") return 0;
        if (capture.currency !== BOOKING_CAPTURE_CURRENCY) return Infinity;
        return capture.amountMinor - capture.refundedMinor;
      },
    },
  },
);
