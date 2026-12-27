"use client";

import { useQuery } from "@tanstack/react-query";

import { DestructiveNotice } from "@/components/dashboard/TypedConfirm";
import {
  canRefundSession,
  type SessionDecision,
} from "@/lib/backoffice/void-word";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  cancelImpactSchema,
  sessionRefundPreviewSchema,
  voidImpactSchema,
  type CancelImpact,
  type SessionRefundPreview,
  type VoidImpact,
} from "@/schemas/backoffice/door-impact";
import { formatCurrencyAmount } from "@/utils/formatting";

const counted = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What the bulk cancel sends back by itself, and what it leaves for a person. */
const CANCEL_REFUNDS =
  "Every paid session not yet held is refunded in full; a part-used booking paid with credit, or one with an open dispute, is left for a person to decide. This cannot be undone.";

/** What a ban or suspension cancels, in words; without a count it says what happens to any there are. */
export function cancelImpactText(impact: CancelImpact | undefined): string {
  if (!impact)
    return `Any upcoming bookings they made or host are cancelled. ${CANCEL_REFUNDS}`;
  const total = impact.booked + impact.hosted;
  if (total === 0)
    return "They have no upcoming bookings of their own, so nothing is cancelled or refunded.";
  const scope = [
    impact.booked > 0 &&
      "In a class or webinar they booked, only their own seat ends.",
    impact.hosted > 0 && "What they host is cancelled for everyone in it.",
  ]
    .filter(Boolean)
    .join(" ");
  return `This cancels ${counted(total, "upcoming booking")}: ${impact.booked} they booked and ${impact.hosted} they host. ${scope} ${CANCEL_REFUNDS}`;
}

/** What voiding a class or webinar session does for its paid seats, in words. */
export function voidImpactText(impact: VoidImpact | undefined): string {
  if (!impact)
    return "Unless this session is made up within 14 days, the paid seats that held it are refunded for it; one on hold, paid with credit or with no record of what it bought is left for a person to decide. A refund cannot be undone.";
  const { refundedSeats, reviewSeats } = impact;
  if (refundedSeats + reviewSeats === 0)
    return "No paid seat held this session, so nobody is refunded.";
  const review =
    reviewSeats > 0
      ? `, ${reviewSeats} left for a person to decide (on hold, paid with credit, or with no record of what they bought)`
      : "";
  return `Unless this session is made up within 14 days: ${counted(refundedSeats, "paid seat")} refunded for it${review}. A refund cannot be undone.`;
}

/** The suspend and ban dialogs' banner, counted when the dialog opens. */
export function CancelImpactNotice({ userId }: Readonly<{ userId: string }>) {
  const { data } = useQuery({
    queryKey: ["cancel-impact", userId],
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/users/${encodeURIComponent(userId)}/cancel-impact`,
        ),
        cancelImpactSchema,
        "The bookings could not be counted",
      ),
    // Counted again each time the dialog opens.
    gcTime: 0,
  });
  return <DestructiveNotice>{cancelImpactText(data)}</DestructiveNotice>;
}

/** The banner of a dialog that voids a group session or confirms its void; none for any other outcome. */
export function useVoidWarning(
  occurrenceId: string,
  asks: boolean,
): string | undefined {
  const { data } = useQuery({
    queryKey: ["void-impact", occurrenceId],
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/sessions/${encodeURIComponent(occurrenceId)}/outcome`,
        ),
        voidImpactSchema,
        "The paid seats could not be counted",
      ),
    enabled: asks,
    gcTime: 0,
  });
  return asks ? voidImpactText(data) : undefined;
}

/** A session decision's refund as its dialog shows it: confirm waits until it is known and allowed. */
export interface SessionRefundState {
  canConfirm: boolean;
  /** Undefined for a decision that refunds nobody, which asks nothing. */
  query?: {
    data: SessionRefundPreview | undefined;
    isError: boolean;
    retry: () => void;
  };
}

/** What `decision` on the session can refund, and why this operator may not take it. */
export function useSessionRefund(
  occurrenceId: string | undefined,
  decision: SessionDecision,
): SessionRefundState {
  const asks = occurrenceId !== undefined && canRefundSession(decision);
  const { data, isError, refetch } = useQuery({
    queryKey: ["session-refund", occurrenceId, decision],
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/sessions/${encodeURIComponent(occurrenceId ?? "")}/refund?decision=${decision}`,
        ),
        sessionRefundPreviewSchema,
        "The refund could not be worked out",
      ),
    enabled: asks,
    gcTime: 0,
  });
  if (!asks) return { canConfirm: true };
  return {
    canConfirm: data !== undefined && data.refusal === null,
    query: { data, isError, retry: () => void refetch() },
  };
}

/** The refund a session decision can lead to, in words, with the reason only an admin may take it. */
export function SessionRefundNote({
  refund: { query },
}: Readonly<{ refund: SessionRefundState }>) {
  if (!query) return null;
  const { data, isError, retry } = query;
  if (!data) {
    return isError ? (
      <p role="alert" className="text-sm text-destructive">
        The refund could not be worked out.{" "}
        <button type="button" className="underline" onClick={retry}>
          Try again
        </button>
      </p>
    ) : (
      <p className="text-sm text-muted-foreground">Working out the refund…</p>
    );
  }
  return (
    <>
      {data.refundPaise > 0 && (
        <p className="text-sm">
          This can refund up to{" "}
          <span className="font-medium tabular-nums">
            {formatCurrencyAmount(data.refundPaise, "INR")}
          </span>
          , now or later.
        </p>
      )}
      {data.refusal && (
        <p role="alert" className="text-sm text-destructive">
          {data.refusal}
        </p>
      )}
    </>
  );
}
