"use client";

import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import type { ParkedCaptureRefundAction } from "@/lib/backoffice/needs-attention";
import { capturedAmountText } from "@/lib/payments/captured-amount";
import { useDoor } from "./money/ops-door";

export const PARKED_CAPTURE_REFUND_URL = "/api/admin/refunds/parked-capture";

const refundAnswer = z.object({
  result: z
    .object({
      amountMinor: z.number().int().positive().optional(),
      currency: z.string().optional(),
      captureStatus: z.string().optional(),
    })
    .optional(),
});

/** The toast after the door answers, naming what the server asked the gateway for. */
export function refundSentToast(data: Record<string, unknown>): string {
  const result = refundAnswer.safeParse(data).data?.result;
  if (result?.amountMinor !== undefined && result.currency) {
    return `Refund of ${capturedAmountText(result.amountMinor, result.currency)} sent to Razorpay`;
  }
  if (result?.captureStatus === "REFUNDED") {
    return "This payment is already refunded";
  }
  return "Refund sent to Razorpay";
}

/** The body the dialog posts: the gateway payment, the operator's reason and the word they typed. */
export const parkedCaptureRefundRequest = (
  gatewayPaymentId: string,
  reason: string,
  confirm?: string,
) => ({ gatewayPaymentId, reason, ...(confirm ? { confirm } : {}) });

/** What the button and its dialog say for each step the row offers. */
function buttonCopy(action: ParkedCaptureRefundAction) {
  if (action.step === "resend_attempt") {
    return {
      label: "Send it again",
      title: `Send the ${action.heldText} refund again?`,
      description:
        "Razorpay never answered the first time. This is the same request, so they can’t be refunded twice.",
      confirm: `Send ${action.heldText} again`,
    };
  }
  return {
    label: "Refund it",
    title: `Refund ${action.heldText}?`,
    description:
      "It leaves this list once Razorpay says the money went back. Razorpay keeps its own fee.",
    confirm: `Refund ${action.heldText}`,
  };
}

/**
 * Sends back a payment nothing could take, or sends again a request Razorpay never answered; off while the row
 * waits for Razorpay. `onSettled` re-reads the list after any answer.
 */
export function ParkedCaptureRefundButton({
  action,
  onSettled,
}: Readonly<{ action: ParkedCaptureRefundAction; onSettled?: () => void }>) {
  const [open, setOpen] = useState(false);
  const door = useDoor([]);
  const copy = buttonCopy(action);
  return (
    <>
      <Button
        variant="outline"
        disabled={action.step === "waiting"}
        onClick={() => setOpen(true)}
      >
        {copy.label}
      </Button>
      {open && (
        <ConfirmDialog
          open
          tone="destructive"
          onOpenChange={setOpen}
          title={copy.title}
          description={copy.description}
          confirmLabel={copy.confirm}
          requireReason={{}}
          requireTyped={action.confirmWord}
          warning={`${action.heldText} goes back to the card or UPI it came from. It can’t be undone.`}
          onConfirm={async ({ reason, typed }) => {
            try {
              await door(
                PARKED_CAPTURE_REFUND_URL,
                parkedCaptureRefundRequest(
                  action.gatewayPaymentId,
                  reason ?? "",
                  typed,
                ),
                refundSentToast,
              );
            } finally {
              // A refusal can mean Razorpay already has the refund, so the list is read again either way.
              onSettled?.();
            }
          }}
        />
      )}
    </>
  );
}
