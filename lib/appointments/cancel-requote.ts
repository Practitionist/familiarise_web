import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import {
  RefundQuoteChangedSchema,
  type CancelRefundPreview,
  type RefundQuoteChanged,
} from "@/schemas/appointments";
import { formatCurrencyAmount } from "@/utils/formatting";

/** The quote a cancel click carries back, so the server charges what was shown. */
export type ShownCancelQuote = {
  estimatedRefundPaise: number;
  /** The booking's member pays it whole, so all that goes back is theirs; read by the dialog, never sent. */
  paidByMember?: boolean;
  /** What goes back to a member for an extra session, and what they are no longer asked for one. */
  memberRefundPaise?: number;
  memberCancelledPaise?: number;
  creditRestoresInFull?: boolean;
  /** False when the dialog showed an unpaid booking. */
  expectedPaid?: boolean;
  /** The dialog showed a free booking; read by the confirmation toast, never sent. */
  freeBooking?: boolean;
};

/** The binding for a dialog that showed an unpaid booking (an approval awaiting payment). */
export const UNPAID_CANCEL_QUOTE: ShownCancelQuote = {
  estimatedRefundPaise: 0,
  expectedPaid: false,
};

export const cancelPreviewUrl = (appointmentId: string) =>
  `/api/appointments/${appointmentId}/cancel/preview`;

/** The cache key every cancel dialog reads its quote under. */
export const cancelPreviewQueryKey = (url: string) =>
  ["cancel-refund-preview", url] as const;

/** The cancel POST body fields that bind the click to the quote it showed. */
export function shownQuoteBody(quote: ShownCancelQuote | undefined) {
  if (!quote) return {};
  return {
    expectedRefundPaise: quote.estimatedRefundPaise,
    ...(quote.memberRefundPaise === undefined
      ? {}
      : { expectedMemberRefundPaise: quote.memberRefundPaise }),
    ...(quote.memberCancelledPaise === undefined
      ? {}
      : { expectedMemberCancelledPaise: quote.memberCancelledPaise }),
    ...(quote.creditRestoresInFull === undefined
      ? {}
      : { expectedCreditRestoresInFull: quote.creditRestoresInFull }),
    ...(quote.expectedPaid === undefined
      ? {}
      : { expectedPaid: quote.expectedPaid }),
  };
}

/** A re-quote of a click made on an unpaid screen: the payment landed, so the dialog must reopen on the paid quote. */
export const paymentLandedUnderClick = (quote: ShownCancelQuote | undefined) =>
  quote?.expectedPaid === false;

/** The trial door's 409 body, which nests the current quote under `quote`. */
const TrialQuoteChangedSchema = z
  .object({
    code: z.literal("REFUND_QUOTE_CHANGED"),
    quote: z.object({
      estimatedRefundPaise: z.number(),
      refundPct: z.number(),
      lessEarlierRefunds: z.boolean().optional(),
      creditRestoresInFull: z.boolean(),
    }),
  })
  .transform(({ code, quote }): RefundQuoteChanged => ({
    code,
    refundPaise: quote.estimatedRefundPaise,
    refundPct: quote.refundPct,
    lessEarlierRefunds: quote.lessEarlierRefunds,
    creditRestoresInFull: quote.creditRestoresInFull,
  }));

/** The server's current figure from a 409 that refused the click's figure or found none, or null for any other answer. */
export function readRefundQuoteChanged(
  body: unknown,
): RefundQuoteChanged | null {
  const parsed = RefundQuoteChangedSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const trial = TrialQuoteChangedSchema.safeParse(body);
  return trial.success ? trial.data : null;
}

/**
 * Re-renders an open dialog's quote with the server's new figure, so the next
 * click confirms it. Returns the quote's currency for the toast.
 */
export function applyRefundRequote(
  queryClient: QueryClient,
  previewUrl: string,
  requote: RefundQuoteChanged,
): string {
  const updated = queryClient.setQueryData<CancelRefundPreview>(
    cancelPreviewQueryKey(previewUrl),
    (prior) =>
      prior && prior.paid !== false
        ? {
            ...prior,
            estimatedRefundPaise: requote.refundPaise,
            refundPct: requote.refundPct,
            lessEarlierRefunds: requote.lessEarlierRefunds,
            creditRestoresInFull: requote.creditRestoresInFull,
            ...(requote.sessionsAwaitingResult === undefined
              ? {}
              : { sessionsAwaitingResult: requote.sessionsAwaitingResult }),
            ...(requote.outageSessions === undefined
              ? {}
              : {
                  outageSessions: requote.outageSessions,
                  outageRefundPaise: requote.outageRefundPaise,
                }),
            ...(requote.memberRefundPaise === undefined
              ? {}
              : {
                  memberRefundPaise: requote.memberRefundPaise,
                  memberCancelledPaise: requote.memberCancelledPaise,
                }),
            // The server only re-quotes a paid booking.
            ...(prior.expectedPaid === undefined ? {} : { expectedPaid: true }),
          }
        : prior,
  );
  return updated && updated.paid !== false ? updated.currency : "INR";
}

/** The sentence naming a re-quoted refund, shared by the dialog and the toast. */
export function refundNowSentence(
  requote: Pick<
    RefundQuoteChanged,
    "refundPaise" | "creditRestoresInFull" | "memberRefundPaise"
  >,
  currency: string,
): string {
  // Only a booking its member paid whole gives its payer nothing and the member something.
  const paise = requote.refundPaise || (requote.memberRefundPaise ?? 0);
  return requote.creditRestoresInFull
    ? "It now returns your credits in full."
    : `It is now ${formatCurrencyAmount(paise, currency)}.`;
}

/** The toast for a cancel the server re-quoted: it names the new amount. */
export function refundChangedToast(
  requote: RefundQuoteChanged,
  currency: string,
): { title: string; description: string } {
  return {
    title:
      requote.code === "REFUND_QUOTE_REQUIRED"
        ? "Check the refund first"
        : "The refund has changed",
    description: `${refundNowSentence(requote, currency)} Check it in the dialog and confirm again.`,
  };
}

/**
 * A cancel door refusing with nothing committed: the session is about to
 * start, under way or held, or another refund on the booking must finish first.
 */
const CancelRefusalSchema = z.object({
  code: z.enum([
    "SESSION_IN_PROGRESS",
    "SESSION_ALREADY_DELIVERED",
    "REFUND_IN_PROGRESS",
    "REFUND_NEEDS_SUPPORT",
    "CANCEL_WAITS_FOR_VERDICT",
  ]),
  error: z.string(),
});

/** The dialog shows this refusal's sentence and offers no confirm. */
export class CancelRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CancelRefusedError";
  }
}

/** 409 codes meaning the booking already moved on; any other 409 is a refusal to show. */
const ALREADY_SETTLED_CODES: ReadonlySet<string> = new Set([
  "NOT_CANCELLABLE",
  "BOOKING_CHANGED",
  "ILLEGAL_TRANSITION",
]);

/** Whether a 409 cancel answer means "already cancelled or changed — refresh". */
export function cancelAlreadySettled(code: string | undefined): boolean {
  return code === undefined || ALREADY_SETTLED_CODES.has(code);
}

/** The refusal in a preview or cancel answer, or null for any other body. */
export function cancelRefusalFrom(body: unknown): CancelRefusedError | null {
  const parsed = CancelRefusalSchema.safeParse(body);
  return parsed.success ? new CancelRefusedError(parsed.data.error) : null;
}
