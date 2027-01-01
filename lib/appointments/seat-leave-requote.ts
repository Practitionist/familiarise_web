import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import {
  RefundQuoteChangedSchema,
  type RefundQuoteChanged,
} from "@/schemas/appointments";
import {
  seatLeaveRequest,
  type SeatLeavePreview,
  type ShownSeatQuote,
} from "@/schemas/seat-leave";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import {
  SeatReleaseAnswerSchema,
  SUPPORT_DECIDES_SENTENCE,
  seatReleaseSentence,
} from "@/lib/events/removal-result";
import {
  paymentLandedUnderClick,
  readRefundQuoteChanged,
  refundChangedToast,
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
): ShownSeatQuote | undefined {
  if (!preview?.seated || preview.refused) return undefined;
  return {
    estimatedRefundPaise: preview.estimatedRefundPaise,
    paidByMember: preview.paidByMember,
    memberRefundPaise: preview.memberRefundPaise,
    memberCancelledPaise: preview.memberCancelledPaise,
    creditRestoresInFull: preview.creditRestoresInFull,
    expectedPaid: preview.paid,
    freeBooking: preview.freeBooking,
    supportDecides: preview.supportDecides,
  };
}

/** The seat door's 409 also says whether the seat is paid now. */
const SeatQuoteChangedSchema = RefundQuoteChangedSchema.extend({
  paid: z.boolean(),
  supportDecides: z.boolean().default(false),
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
            memberRefundPaise: requote.data.memberRefundPaise,
            memberCancelledPaise: requote.data.memberCancelledPaise,
            creditRestoresInFull: requote.data.creditRestoresInFull,
            paid: requote.data.paid,
            supportDecides: requote.data.supportDecides,
          }
        : prior,
  );
  return updated?.seated ? updated.currency : "INR";
}

/** The toast for a seat re-quote: the new amount, or that a person now sizes it. */
function seatRequoteToast(
  requote: RefundQuoteChanged,
  body: unknown,
  currency: string,
): { title: string; description: string } {
  const seat = SeatQuoteChangedSchema.safeParse(body);
  if (seat.success && seat.data.supportDecides) {
    return {
      title: "The refund has changed",
      description: `${SUPPORT_DECIDES_SENTENCE} Check the dialog and confirm again.`,
    };
  }
  return refundChangedToast(requote, currency);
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
 * A leave toasts `leftTitle` with what the DELETE answered happened to the
 * money. A changed quote answers 409 and the dialog stays open on the new
 * figure; a payment that landed under an unpaid click closes it.
 */
export async function sendSeatLeave(args: {
  kind: "webinar" | "class";
  eventId: string;
  userId: string;
  appointmentId: string | null | undefined;
  exit?: boolean;
  quote: ShownSeatQuote | undefined;
  queryClient: QueryClient;
  toast: Toast;
  leftTitle: string;
}): Promise<SeatLeaveOutcome> {
  const { url, body } = seatLeaveRequest(args);
  const response = await fetch(url, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: unknown = await response.json().catch(() => ({}));
  if (response.ok) {
    const answer = SeatReleaseAnswerSchema.safeParse(data);
    args.toast({
      title: args.leftTitle,
      ...(answer.success
        ? { description: seatReleaseSentence(answer.data, "learner") }
        : {}),
    });
    return "left";
  }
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
    args.toast(seatRequoteToast(requote, data, currency));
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
