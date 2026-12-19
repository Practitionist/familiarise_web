import prisma from "@/lib/prisma";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import {
  TYPED_CONFIRM_WORDS,
  needsTypedConfirmIn,
} from "@/lib/ui/typed-confirm";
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
  { ...parkedCaptureRefundBody, ...typedConfirmShape },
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
    // A capture at or above the typed-confirm line, or in another currency, carries REFUND.
    precheck: async ({ body }) => {
      const capture = await prisma.parkedCapture.findUnique({
        where: { gatewayPaymentId: body.gatewayPaymentId },
        select: { amountMinor: true, currency: true },
      });
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.refund,
        capture !== null &&
          needsTypedConfirmIn(capture.amountMinor, capture.currency),
      );
    },
  },
);
