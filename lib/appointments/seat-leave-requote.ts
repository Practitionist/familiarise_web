import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { RefundQuoteChangedSchema } from "@/schemas/appointments";
import { seatLeaveRequest, type SeatLeavePreview } from "@/schemas/seat-leave";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import {
  paymentLandedUnderClick,
  readRefundQuoteChanged,
  refundChangedToast,
  type ShownCancelQuote,
} from "./cancel-requote";

export const seatLeavePreviewUrl = (appointmentId: string, exit = false) =>
  `/api/appointments/${appointmentId}/cancel/preview?scope=seat${exit ? "&mode=exit" : ""}`;

/** The cache key a seat leave (or class exit) dialog reads its quote under. */
export const seatLeavePreviewQueryKey = (
  appointmentId: string | null | undefined,
  exit = false,
) => ["seat-leave-preview", appointmentId ?? null, exit] as const;

/** What a leave click binds to: the seat quote shown, or nothing while none can be confirmed. */
export function shownSeatQuote(
  preview: SeatLeavePreview | undefined,
): ShownCancelQuote | undefined {
  if (!preview?.seated || preview.refused) return undefined;
  return {
    estimatedRefundPaise: preview.estimatedRefundPaise,
    creditRestoresInFull: preview.creditRestoresInFull,
    expectedPaid: preview.paid,
    freeBooking: preview.freeBooking,
  };
}

/** The seat door's 409 also says whether the seat is paid now. */
const SeatQuoteChangedSchema = RefundQuoteChangedSchema.extend({
  paid: z.boolean(),
});

/** Re-renders an open seat dialog on the server's new terms, so the next click confirms them. */
function applySeatRefundRequote(
  queryClient: QueryClient,
  queryKey: ReturnType<typeof seatLeavePreviewQueryKey>,
  body: unknown,
): string {
  const requote = SeatQuoteChangedSchema.safeParse(body);
  const updated = queryClient.setQueryData<SeatLeavePreview>(
    queryKey,
    (prior) =>
      prior?.seated && requote.success
        ? {
            ...prior,
            estimatedRefundPaise: requote.data.refundPaise,
            creditRestoresInFull: requote.data.creditRestoresInFull,
            paid: requote.data.paid,
          }
        : prior,
  );
  return updated?.seated ? updated.currency : "INR";
}

/** `left` released the seat; `requoted` keeps the dialog open on new terms; `closed` ends it without leaving. */
export type SeatLeaveOutcome = "left" | "requoted" | "closed";

type Toast = (t: {
  title: string;
  description?: string;
  variant?: "destructive";
}) => void;

/**
 * Sends a learner's leave (or class exit) bound to the quote the dialog showed.
 * A changed quote answers 409 and the dialog stays open on the new figure; a
 * payment that landed under an unpaid click closes it.
 */
export async function sendSeatLeave(args: {
  kind: "webinar" | "class";
  eventId: string;
  userId: string;
  appointmentId: string | null | undefined;
  exit?: boolean;
  quote: ShownCancelQuote | undefined;
  queryClient: QueryClient;
  toast: Toast;
}): Promise<SeatLeaveOutcome> {
  const { url, body } = seatLeaveRequest(args);
  const response = await fetch(url, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: unknown = await response.json().catch(() => ({}));
  if (response.ok) return "left";
  const queryKey = seatLeavePreviewQueryKey(args.appointmentId, args.exit);
  const requote = response.status === 409 ? readRefundQuoteChanged(data) : null;
  if (requote && paymentLandedUnderClick(args.quote)) {
    args.toast({
      title: "Your payment just went through",
      description: "Review the refund before you leave.",
    });
    return "closed";
  }
  if (requote) {
    const currency = applySeatRefundRequote(args.queryClient, queryKey, data);
    args.toast(refundChangedToast(requote, currency));
    return "requoted";
  }
  if (response.status === 409) {
    void args.queryClient.invalidateQueries({ queryKey });
    args.toast({
      title: "You can't leave right now",
      description: errorMessageFromBody(data, "Failed to leave the event"),
      variant: "destructive",
    });
    return "requoted";
  }
  throw new Error(errorMessageFromBody(data, "Failed to leave the event"));
}
