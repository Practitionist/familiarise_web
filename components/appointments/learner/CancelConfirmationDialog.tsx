"use client";

import { useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useQuery } from "@tanstack/react-query";
import { Loader2, AlertTriangle } from "lucide-react";
import { formatCurrencyAmount } from "@/utils/formatting";
import { EXPERT_CANCEL_RELIABILITY_LINE } from "@/lib/booking/expert-reliability-rules";
import { REFUND_ENDS_RECORDING_ACCESS } from "@/lib/stream/recording-copy";
import {
  awaitingResultLine,
  payerSentence,
  FREE_BOOKING_REFUND_LINE,
  goesBackPaise,
  refundDetailLines,
  refundRailLine,
  supportDecidedSeatsLine,
} from "@/lib/appointments/payment-display";
import {
  CancelRefundPreviewSchema,
  type CancelRefundPreview,
} from "@/schemas/appointments";
import type { SeatLeavePreview } from "@/schemas/seat-leave";
import {
  cancelPreviewQueryKey,
  cancelPreviewUrl,
  cancelRefusalFrom,
  CancelRefusedError,
  refundNowSentence,
  type ShownCancelQuote,
  UNPAID_CANCEL_QUOTE,
} from "@/lib/appointments/cancel-requote";
import { shownSeatQuote } from "@/lib/appointments/seat-leave-requote";
import { SUPPORT_DECIDES_SENTENCE } from "@/lib/events/removal-result";
import { CLASS_LEAVE_RULE } from "@/lib/payments/operations/cancellation-policy";
import { useSeatLeavePreview } from "./useSeatLeavePreview";

interface CancelConfirmationDialogProps {
  isOpen: boolean;
  /**
   * Receives the quote the viewer saw, so the cancel can refund exactly the
   * amount shown and answer 409 when its own quote differs.
   */
  onConfirm: (quote?: ShownCancelQuote) => void;
  onCancel: () => void;
  title: string;
  /** The other side, by name; null for a host's webinar or class audience. */
  expert: string | null;
  appointmentType: string;
  isLoading?: boolean;
  /**
   * Booking is APPROVED_PENDING_PAYMENT — nothing has been charged, so the
   * dialog reads as "cancel the request" rather than warning about an
   * irreversible cancellation of a paid session.
   */
  isPendingPayment?: boolean;
  /**
   * #1005 — group self-leave uses different copy than a full booking cancel.
   */
  mode?: "cancel" | "leave";
  /**
   * #1167 — enables the concrete refund quote. Absent means the caller cannot
   * name the Appointment row, and the dialog keeps the policy sentence.
   */
  appointmentId?: string | null;
  /**
   * #1846 — a quote endpoint other than the appointment cancel preview; the
   * trial cancel passes `/api/trials/[trialId]/cancel/preview`.
   */
  previewUrl?: string | null;
  /**
   * Who is cancelling. The expert cancels someone else's booking: the
   * client is refunded in full and it counts against the expert's
   * reliability, so the buyer's "you paid" copy never reaches them.
   */
  viewerRole?: "learner" | "expert";
}

export function CancelConfirmationDialog({
  isOpen,
  onConfirm,
  onCancel,
  title,
  expert,
  appointmentType,
  isLoading = false,
  isPendingPayment = false,
  mode = "cancel",
  appointmentId,
  previewUrl,
  viewerRole = "learner",
}: Readonly<CancelConfirmationDialogProps>) {
  const isLeave = mode === "leave";
  const asExpert = viewerRole === "expert";

  // Only the cancel path: an unpaid request has nothing to quote, and leaving a
  // group event refunds through the roster route rather than this one.
  const quoteUrl =
    previewUrl ?? (appointmentId ? cancelPreviewUrl(appointmentId) : null);
  const previewEnabled = isOpen && !!quoteUrl && !isLeave && !isPendingPayment;
  const {
    data: preview,
    isLoading: isPreviewLoading,
    isError: isPreviewError,
    error: previewError,
    refetch: refetchPreview,
  } = useQuery<CancelRefundPreview>({
    queryKey: cancelPreviewQueryKey(quoteUrl ?? ""),
    queryFn: async () => {
      const response = await fetch(
        quoteUrl as string,
        // R18 — the quote had no deadline, and the confirm button is disabled
        // while it loads. A hung request therefore did not just withhold the
        // number, it locked the user out of cancelling their own booking
        // behind a spinner that never stopped.
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!response.ok) {
        const refusal =
          response.status === 409
            ? cancelRefusalFrom(await response.json().catch(() => null))
            : null;
        throw refusal ?? new Error("Could not estimate the refund");
      }
      const parsed = CancelRefundPreviewSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error("Could not estimate the refund");
      return parsed.data;
    },
    enabled: previewEnabled,
    // Money owed moves with the clock (the notice tiers), so this is never
    // served from cache across openings.
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  // Leaving a seat quotes it under the rule the DELETE runs: a webinar is
  // refused inside its window, a class is priced on the ladder.
  const seatPreviewEnabled = isOpen && !!appointmentId && isLeave;
  const {
    data: seatPreview,
    isLoading: isSeatPreviewLoading,
    isError: isSeatPreviewError,
    refetch: refetchSeatPreview,
  } = useSeatLeavePreview(appointmentId, { enabled: seatPreviewEnabled });
  // A leave confirms the quote it shows, so with none loaded there is nothing to confirm.
  const seatQuoteMissing = isLeave && isSeatPreviewError;
  // The first figure shown this opening, so a server re-quote is named in the dialog.
  const [firstQuotedPaise, setFirstQuotedPaise] = useState<number | null>(null);
  const seatQuote = shownSeatQuote(seatPreview);
  const cancelQuotedPaise =
    preview?.paid === false ? null : goesBackOf(preview);
  const quotedPaise = isLeave ? goesBackOf(seatQuote) : cancelQuotedPaise;
  useEffect(() => {
    if (!isOpen) setFirstQuotedPaise(null);
    else if (quotedPaise !== null)
      setFirstQuotedPaise((first) => first ?? quotedPaise);
  }, [isOpen, quotedPaise]);
  const requoted =
    quotedPaise !== null &&
    firstQuotedPaise !== null &&
    quotedPaise !== firstQuotedPaise;

  const seatRefused = !!seatPreview?.seated && seatPreview.refused;
  const cancelRefusal =
    previewError instanceof CancelRefusedError ? previewError.message : null;
  // A paid cancel confirms the refund it shows; a host's whole event binds none.
  const cancelQuoteMissing =
    previewEnabled &&
    isPreviewError &&
    !preview &&
    !cancelRefusal &&
    appointmentType !== "Webinar" &&
    appointmentType !== "Class";

  // Every booking type can have recordings; a learner's full refund ends their access to them.
  const recordingAccessLine = (
    <p className="text-muted-foreground text-sm">
      {REFUND_ENDS_RECORDING_ACCESS}
    </p>
  );

  const renderLeaveLine = () => {
    if (seatPreview?.seated && seatPreview.refused) {
      return (
        <p className="text-red-600 text-sm font-medium">
          {seatPreview.message}
        </p>
      );
    }
    if (seatPreview?.seated && (seatPreview.freeBooking || !seatPreview.paid)) {
      return (
        <p className="text-muted-foreground text-sm">
          {FREE_BOOKING_REFUND_LINE}
        </p>
      );
    }
    if (seatPreview?.seated) {
      return (
        <>
          {requoted && !seatPreview.supportDecides && (
            <p className="text-sm font-medium text-amber-700" role="status">
              The refund changed while this was open.{" "}
              {refundNowSentence(
                {
                  refundPaise: goesBackPaise(seatPreview),
                  creditRestoresInFull: seatPreview.creditRestoresInFull,
                },
                seatPreview.currency,
              )}
            </p>
          )}
          <SeatRefundLine preview={seatPreview} />
          {recordingAccessLine}
        </>
      );
    }
    if (seatQuoteMissing) {
      return (
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">
            We couldn&apos;t load what leaving refunds just now. You can leave
            once it has loaded.
          </p>
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 text-sm"
            onClick={() => void refetchSeatPreview()}
          >
            Load it again
          </Button>
        </div>
      );
    }
    return (
      <>
        <p className="text-muted-foreground text-sm">
          You will be removed from this event. If you paid for a seat, a refund
          is issued under the event&apos;s cancellation policy.
        </p>
        {recordingAccessLine}
      </>
    );
  };

  // Flattened from a nested ternary — Sonar flags nested ternaries in JSX;
  // the three outcomes are easier to skim as sequential assignments.
  let dialogTitle: string;
  if (isLeave) {
    dialogTitle = `Leave ${appointmentType}?`;
  } else if (appointmentType === "Trial") {
    // A trial awaiting payment is a held booking, never a request.
    dialogTitle = "Cancel this trial?";
  } else if (isPendingPayment) {
    dialogTitle = `Cancel ${appointmentType} request?`;
  } else {
    dialogTitle = `Cancel ${appointmentType}?`;
  }

  // The expert's line names the client's full refund; the reliability line
  // below it stands even when the quote could not be loaded.
  const expertRefundLine = (quoted?: { paise: number; currency: string }) => (
    <p className="text-muted-foreground text-sm">
      {quoted ? (
        <>
          {expert ?? "Whoever paid"} gets a full refund of{" "}
          <strong className="text-foreground">
            {formatCurrencyAmount(quoted.paise, quoted.currency)}
          </strong>
        </>
      ) : (
        <>
          {expert
            ? `If they paid, ${expert} gets a full refund`
            : "Everyone who paid is refunded what they're owed. Anyone who already had sessions is settled by our team"}
        </>
      )}
      .
    </p>
  );

  /**
   * The refund line. A quote only replaces the policy sentence when the server
   * actually produced one; a preview that failed offers to load it again,
   * since a paid cancel must confirm the figure.
   */
  const renderRefundLine = () => {
    if (isPreviewLoading) {
      return (
        <p className="text-muted-foreground text-sm inline-flex items-center gap-1.5">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Checking what you&apos;d get back…
        </p>
      );
    }
    if (cancelRefusal) {
      return (
        <p className="text-red-600 text-sm font-medium">{cancelRefusal}</p>
      );
    }
    if (cancelQuoteMissing) {
      return (
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">
            We couldn&apos;t load the refund just now. You can cancel once it
            has loaded.
          </p>
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 text-sm"
            onClick={() => void refetchPreview()}
          >
            Try again
          </Button>
        </div>
      );
    }
    if (!preview) {
      if (asExpert) return expertRefundLine();
      return (
        <>
          <p className="text-muted-foreground text-sm">
            If a payment was captured, any refund follows the booking&apos;s
            cancellation policy.
          </p>
          {recordingAccessLine}
        </>
      );
    }
    if (preview.paid === false) {
      return (
        <p className="text-muted-foreground text-sm">
          {FREE_BOOKING_REFUND_LINE}
        </p>
      );
    }
    // Cancelling a class or webinar refunds the whole roster: a webinar seat
    // in full, a class seat the sessions it has not had.
    if (preview.wholeEvent) {
      const attendees = preview.attendeeCount ?? 0;
      const bySupport = preview.supportSeatCount ?? 0;
      const supportLine = supportDecidedSeatsLine(bySupport, attendees);
      if (attendees === 0 && bySupport === 0) {
        return (
          <p className="text-muted-foreground text-sm">
            Nobody has paid for a seat yet, so cancelling refunds nothing.
          </p>
        );
      }
      if (attendees === 0) {
        return <p className="text-muted-foreground text-sm">{supportLine}</p>;
      }
      return (
        <p className="text-muted-foreground text-sm">
          Cancelling this event refunds all{" "}
          <strong className="text-foreground">
            {attendees} {attendees === 1 ? "attendee" : "attendees"}
          </strong>{" "}
          {appointmentType === "Class"
            ? "for the sessions not yet held"
            : "in full"}{" "}
          —{" "}
          <strong className="text-foreground">
            ~
            {formatCurrencyAmount(
              preview.estimatedRefundPaise,
              preview.currency,
            )}
          </strong>{" "}
          in total.{refundDetailLines(preview, "learners")}
          {supportLine ? ` ${supportLine}` : ""}
        </p>
      );
    }
    // No captured payment funds the booking (an unpaid hold or request): nothing to refund.
    if (preview.expectedPaid === false) {
      return (
        <p className="text-muted-foreground text-sm">
          {FREE_BOOKING_REFUND_LINE}
        </p>
      );
    }
    if (asExpert) {
      if (preview.freeBooking) {
        return (
          <p className="text-muted-foreground text-sm">
            {FREE_BOOKING_REFUND_LINE}
          </p>
        );
      }
      // What the learner pays by themselves is named whole: back to their card, or no longer asked.
      const memberLine = preview.paidByMember && refundDetailLines(preview);
      if (memberLine) {
        return (
          <p className="text-muted-foreground text-sm">{memberLine.trim()}</p>
        );
      }
      return expertRefundLine({
        paise: goesBackPaise(preview),
        currency: preview.currency,
      });
    }
    // One sentence per rail, shared with the payments surfaces (#1675 X6).
    // #1846 — a quote that knows the paid amount shows the breakdown too.
    return (
      <>
        {preview.grossPaise !== undefined && (
          <p className="text-muted-foreground text-sm">
            You paid{" "}
            <strong className="text-foreground">
              {formatCurrencyAmount(preview.grossPaise, preview.currency)}
            </strong>
            .
            {!preview.lessEarlierRefunds &&
              ` At this notice the cancellation policy returns ${preview.refundPct}% of it.`}
          </p>
        )}
        {preview.fundingRail && !preview.freeBooking && (
          <p className="text-muted-foreground text-sm">
            {payerSentence(
              preview.fundingRail === "INTERNAL" ? "ORG" : "SELF",
              preview.payerOrganizationName ?? null,
            )}
            .
          </p>
        )}
        <p className="text-muted-foreground text-sm">
          {preview.creditReturnNeedsReview
            ? "Your refund will be reviewed by our team, who will return the credit for the sessions not yet held."
            : refundRailLine(preview.fundingRail, preview)}
        </p>
        {!preview.freeBooking && recordingAccessLine}
      </>
    );
  };

  // An expert's button promises a refund only when there is one to give.
  const wholeEvent =
    !!preview && "wholeEvent" in preview && !!preview.wholeEvent;
  const nothingToRefund =
    !!preview &&
    (preview.paid === false ||
      !!preview.freeBooking ||
      ("expectedPaid" in preview && preview.expectedPaid === false) ||
      (wholeEvent &&
        (preview.attendeeCount ?? 0) === 0 &&
        (preview.supportSeatCount ?? 0) === 0));

  /** What the click binds to: the quote shown, or the unpaid screen of an approval awaiting payment. */
  const shownQuote = (): ShownCancelQuote | undefined => {
    if (isLeave) return seatQuote;
    if (isPendingPayment) return UNPAID_CANCEL_QUOTE;
    if (!preview || preview.paid === false) return undefined;
    return {
      estimatedRefundPaise: preview.estimatedRefundPaise,
      paidByMember: preview.paidByMember,
      memberRefundPaise: preview.memberRefundPaise,
      memberCancelledPaise: preview.memberCancelledPaise,
      creditRestoresInFull: preview.creditRestoresInFull,
      expectedPaid: preview.expectedPaid,
      freeBooking: preview.freeBooking,
    };
  };

  return (
    <AlertDialog open={isOpen} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-red-500" />
            {dialogTitle}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                Are you sure you want to {isLeave ? "leave" : "cancel"}{" "}
                <strong>&quot;{title}&quot;</strong>
                {expert && (
                  <>
                    {" "}
                    with <strong>{expert}</strong>
                  </>
                )}
                ?
              </p>
              {isLeave ? (
                renderLeaveLine()
              ) : isPendingPayment ? (
                <p className="text-muted-foreground">
                  {appointmentType === "Trial"
                    ? "You haven't been charged — this cancels the held trial and frees its time."
                    : "You haven't been charged — this releases the approved request without any payment."}
                </p>
              ) : (
                <>
                  <p className="text-red-600 font-medium">
                    This action cannot be undone.
                  </p>
                  {requoted && preview && preview.paid !== false && (
                    <p
                      className="text-sm font-medium text-amber-700"
                      role="status"
                    >
                      The refund changed while this was open.{" "}
                      {refundNowSentence(
                        {
                          refundPaise: goesBackPaise(preview),
                          creditRestoresInFull: !!preview.creditRestoresInFull,
                        },
                        preview.currency,
                      )}
                    </p>
                  )}
                  {previewEnabled ||
                  appointmentType === "Consultation" ||
                  appointmentType === "Mentorship" ||
                  appointmentType === "Trial"
                    ? renderRefundLine()
                    : null}
                  {preview &&
                    preview.paid !== false &&
                    !preview.freeBooking &&
                    !!preview.sessionsAwaitingResult && (
                      <p className="text-muted-foreground text-sm">
                        {awaitingResultLine(preview)}
                      </p>
                    )}
                  {asExpert && (
                    <p className="text-muted-foreground text-sm">
                      {EXPERT_CANCEL_RELIABILITY_LINE}
                    </p>
                  )}
                </>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel} disabled={isLoading}>
            {isLeave ? "Stay enrolled" : "Keep booking"}
          </AlertDialogCancel>
          {/* A plain button: the dialog stays open until the caller's answer, so a re-quote shows here. */}
          <Button
            type="button"
            onClick={() => onConfirm(shownQuote())}
            disabled={
              isLoading ||
              isPreviewLoading ||
              isSeatPreviewLoading ||
              seatQuoteMissing ||
              cancelQuoteMissing ||
              seatRefused ||
              !!cancelRefusal
            }
            variant="destructive"
          >
            {isLoading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
                {isLeave ? "Leaving..." : "Cancelling..."}
              </>
            ) : isLeave ? (
              "Yes, Leave"
            ) : asExpert && !nothingToRefund ? (
              "Cancel and refund"
            ) : (
              `Cancel ${wholeEvent ? "event" : appointmentType === "Trial" ? "trial" : "booking"}`
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

const goesBackOf = (
  quote: Parameters<typeof goesBackPaise>[0] | undefined,
): number | null => (quote ? goesBackPaise(quote) : null);

/** What leaving a paid seat returns now: credits whole, or an amount for the sessions left. */
export function SeatRefundLine({
  preview,
}: Readonly<{ preview: Extract<SeatLeavePreview, { seated: true }> }>) {
  if (preview.supportDecides) {
    return (
      <p className="text-muted-foreground text-sm">
        {SUPPORT_DECIDES_SENTENCE}
      </p>
    );
  }
  if (preview.creditRestoresInFull) {
    return (
      <p className="text-muted-foreground text-sm">
        Leaving now returns your credits in full.
      </p>
    );
  }
  const sessions = preview.remainingSessions;
  const unpaid = !!preview.paidByMember && !!preview.memberCancelledPaise;
  return (
    <>
      <p className="text-muted-foreground text-sm">
        {unpaid ? (
          refundDetailLines(preview, "you").trim()
        ) : (
          <>
            Leaving now refunds{" "}
            <strong className="text-foreground">
              {formatCurrencyAmount(goesBackPaise(preview), preview.currency)}
            </strong>
            {sessions ? ` for the ${sessions} remaining sessions.` : "."}
            {preview.paidByMember ? "" : refundDetailLines(preview, "you")}
          </>
        )}
      </p>
      {/* A class seat's quote is the ladder; a webinar's has no remaining-session count. */}
      {preview.remainingSessions !== null && (
        <p className="text-muted-foreground text-sm">{CLASS_LEAVE_RULE}</p>
      )}
    </>
  );
}
