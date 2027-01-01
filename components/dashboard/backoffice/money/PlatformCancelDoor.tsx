"use client";

import { useQuery } from "@tanstack/react-query";

import {
  cancelPreviewQueryKey,
  cancelPreviewUrl,
  cancelRefusalFrom,
  CancelRefusedError,
  shownQuoteBody,
} from "@/lib/appointments/cancel-requote";
import {
  CancelRefundPreviewSchema,
  type CancelRefundPreview,
} from "@/schemas/appointments";
import {
  STAFF_REFUND_PER_PAYMENT_PAISE,
  STAFF_REFUND_ROLLING_PAISE,
} from "@/lib/support/staff-refund-limits";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  awaitingResultLine,
  refundDetailLines,
  refundTermsNote,
  supportDecidedSeatsLine,
} from "@/lib/appointments/payment-display";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { DoorDialog, type Door } from "./DoorDialog";

/** The staff refund caps refuse with these codes; the copy names who can finish the cancel. */
export const PLATFORM_CANCEL_REFUSAL_COPY: Readonly<Record<string, string>> = {
  ADMIN_REQUIRED: `This cancel refunds more than ${formatCurrencyAmount(STAFF_REFUND_PER_PAYMENT_PAISE, "INR")} on one payment, which only an admin can send. Ask an admin to cancel it.`,
  STAFF_DAILY_LIMIT: `This refund would take you past the ${formatCurrencyAmount(STAFF_REFUND_ROLLING_PAISE, "INR")} staff refund limit for the last 24 hours. Ask an admin to cancel it.`,
  STAFF_REFUND_IN_PROGRESS:
    "Another refund of yours is still being sent. Try again in a moment.",
};

function RefundLine({
  preview,
}: Readonly<{
  preview: { isPending: boolean; data?: CancelRefundPreview; error: unknown };
}>) {
  if (preview.isPending)
    return (
      <p className="text-sm text-muted-foreground">Estimating the refund…</p>
    );
  if (preview.error instanceof CancelRefusedError)
    return <p className="text-sm text-destructive">{preview.error.message}</p>;
  const quote = preview.data;
  if (!quote)
    return (
      <p className="text-sm text-destructive">
        The refund could not be estimated, so this booking cannot be cancelled
        here yet.
      </p>
    );
  if (quote.paid === false)
    return <p className="text-sm">Nothing was paid, so nothing is refunded.</p>;
  const amount = formatCurrencyAmount(
    quote.estimatedRefundPaise,
    quote.currency,
  );
  return (
    <p className="text-sm">
      Refunds <span className="font-medium tabular-nums">{amount}</span>
      {quote.wholeEvent
        ? ` across ${quote.attendeeCount ?? 0} paid attendees.${refundDetailLines(quote, "learners")}`
        : `${refundTermsNote(quote)}${refundDetailLines(quote)}`}
      {quote.creditRestoresInFull ? " The credits come back in full." : ""}
      {quote.sessionsAwaitingResult ? ` ${awaitingResultLine(quote)}` : ""}
      {quote.wholeEvent && (quote.supportSeatCount ?? 0) > 0
        ? ` ${supportDecidedSeatsLine(quote.supportSeatCount ?? 0, quote.attendeeCount ?? 0)}`
        : ""}
    </p>
  );
}

type PricedQuote = Exclude<CancelRefundPreview, { paid: false }>;

interface CancelDoorProps {
  appointmentId: string;
  open: boolean;
  invalidate: readonly (readonly unknown[])[];
  onClose: () => void;
}

/** A door that cancels a whole booking: it shows the refund the cancel will send and confirms only once that is known. */
function QuotedCancelDoor({
  appointmentId,
  open,
  invalidate,
  onClose,
  doorFor,
}: Readonly<
  CancelDoorProps & { doorFor: (quote: PricedQuote | undefined) => Door }
>) {
  const previewUrl = cancelPreviewUrl(encodeURIComponent(appointmentId));
  const preview = useQuery<CancelRefundPreview>({
    queryKey: cancelPreviewQueryKey(previewUrl),
    queryFn: async () => {
      const res = await fetch(previewUrl, {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        const refusal = cancelRefusalFrom(await res.json().catch(() => null));
        throw refusal ?? new Error("Could not estimate the refund");
      }
      const parsed = CancelRefundPreviewSchema.safeParse(await res.json());
      if (!parsed.success) throw new Error("Could not estimate the refund");
      return parsed.data;
    },
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  if (!open) return null;
  const quote =
    preview.data && preview.data.paid !== false ? preview.data : undefined;
  return (
    <DoorDialog
      door={doorFor(quote)}
      canConfirm={preview.isSuccess}
      refusalCopy={PLATFORM_CANCEL_REFUSAL_COPY}
      invalidate={[...invalidate, cancelPreviewQueryKey(previewUrl)]}
      onClose={onClose}
    >
      <RefundLine preview={preview} />
    </DoorDialog>
  );
}

/**
 * The platform cancel door for a whole booking: the refund it will send, a
 * reason, the typed CANCEL and step-up. The door has no per-session scope.
 */
export function PlatformCancelDoor(props: Readonly<CancelDoorProps>) {
  return (
    <QuotedCancelDoor
      {...props}
      doorFor={(quote) => ({
        url: `/api/staff/appointments/${encodeURIComponent(props.appointmentId)}/cancel`,
        title: "Cancel this booking",
        description:
          "Cancels the whole booking for everyone on it, not one session, and both parties are notified.",
        confirm: "Cancel booking",
        success: () => "Booking cancelled",
        typed: TYPED_CONFIRM_WORDS.cancel,
        warning:
          "Everyone on the booking loses their sessions and the refund shown below is sent. A cancel cannot be undone.",
        body: {
          cancellationReason: "OTHER",
          expectedRefundPaise: 0,
          ...shownQuoteBody(quote),
        },
      })}
    />
  );
}

/** The admin's cancel of a whole class series, with the paid seats and the total it refunds. */
export function SeriesCancelDoor({
  classId,
  ...props
}: Readonly<CancelDoorProps & { classId: string }>) {
  return (
    <QuotedCancelDoor
      {...props}
      doorFor={() => ({
        url: `/api/admin/class-series/${encodeURIComponent(classId)}/cancel-series`,
        title: "Cancel the whole series",
        description: "Every seat is refunded for the sessions not delivered.",
        confirm: "Cancel series",
        success: () => "Series cancelled",
        typed: TYPED_CONFIRM_WORDS.cancel,
        warning:
          "Every remaining session is cancelled for every attendee, and each seat's refund is sent. A cancel cannot be undone.",
      })}
    />
  );
}
