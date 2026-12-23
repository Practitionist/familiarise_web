import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { refundInFlightOr } from "@/lib/backoffice/refund-doors";
import { assertRefundDoorOpen } from "@/lib/backoffice/refund-eligibility";
import {
  assertShareRefundFits,
  readUnrecordedShareRow,
  type UnrecordedShareRow,
} from "@/lib/backoffice/unrecorded-share";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import prisma from "@/lib/prisma";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import { RefundReplayExpiredError } from "@/lib/payments/operations/refund";
import { TYPED_CONFIRM_WORDS, needsTypedConfirm } from "@/lib/ui/typed-confirm";

/** A replay of this row's refund, or a new one that fits what the row may still send. */
async function sizeShareRefund(
  row: UnrecordedShareRow,
  amountPaise: number,
): Promise<{ replay: boolean }> {
  const replay = await assertRefundDoorOpen(row.paymentId, row.refundKey, {
    amountPaise,
  });
  if (replay) return { replay: true };
  await assertShareRefundFits(prisma, row, amountPaise);
  return { replay: false };
}

/** "Refund the share" on a row left to a person: one refund under the row's own key, which a second click replays and every later door counts once. */
export const POST = withOpsAction(
  "refunds.manage",
  "refund.unrecorded-share",
  {
    rowId: z.string().uuid(),
    paymentId: z.string().min(1),
    amountPaise: z.number().int().positive(),
    ...typedConfirmShape,
  },
  {
    mode: "gateway",
    target: ({ body }) => ({ kind: "Payment", id: body.paymentId }),
    run: async ({ body, actor, priced }) => {
      const row = await readUnrecordedShareRow(prisma, body);
      await assertMoneyOpsBudget(actor.userId);
      const { replay } = await sizeShareRefund(row, body.amountPaise);
      if (priced?.replay && !replay) throw new RefundReplayExpiredError();
      const result = await refundBookingPayment({
        paymentId: row.paymentId,
        amountPaise: body.amountPaise,
        reason: `ops refund of a share left to a person: ${body.reason}`,
        initiatedByUserId: actor.userId,
        dedupeKey: row.refundKey,
        keepSeatIfPartial: true,
        settlesOwedByHand: true,
        replayOnly: priced?.replay === true || replay,
        assertInTx: (tx) => assertShareRefundFits(tx, row, body.amountPaise),
      }).catch((err: unknown) =>
        refundInFlightOr(err, row.refundKey, {
          paymentId: row.paymentId,
          amountPaise: body.amountPaise,
        }),
      );
      return {
        target: { kind: "Payment", id: row.paymentId },
        before: { rowId: row.id, sharePaise: row.sharePaise },
        after: { ...result },
        response: { result },
      };
    },
  },
  {
    stepUp: true,
    price: async (body) => {
      const row = await readUnrecordedShareRow(prisma, body);
      const { replay } = await sizeShareRefund(row, body.amountPaise);
      if (replay) return { amountPaise: 0, replay: true };
      // At or above the typed-confirm line the body carries REFUND, refused before any audit row.
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.refund,
        needsTypedConfirm(body.amountPaise),
      );
      return { amountPaise: body.amountPaise, replay: false };
    },
  },
);
