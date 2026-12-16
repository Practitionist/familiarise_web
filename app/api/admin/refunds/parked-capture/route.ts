import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import {
  parkedCaptureRefundBody,
  refundParkedCaptureToSource,
} from "@/lib/payments/operations/parked-capture-refund";

/**
 * Refund to source: returns what a parked capture still holds to the card or UPI it came from, at normal speed.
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
  },
);
