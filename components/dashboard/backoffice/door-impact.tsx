"use client";

import { useQuery } from "@tanstack/react-query";

import { DestructiveNotice } from "@/components/dashboard/TypedConfirm";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  cancelImpactSchema,
  voidImpactSchema,
  type CancelImpact,
  type VoidImpact,
} from "@/schemas/backoffice/door-impact";

const upcoming = (count: number) =>
  `${count} upcoming booking${count === 1 ? "" : "s"}`;

/** What a ban or suspension cancels, in words; without a count it says what happens to any there are. */
export function cancelImpactText(impact: CancelImpact | undefined): string {
  if (!impact)
    return "Any upcoming bookings they made or host are cancelled, and every paid session not yet held is refunded in full. This cannot be undone.";
  const total = impact.booked + impact.hosted;
  if (total === 0)
    return "They have no upcoming bookings of their own, so nothing is cancelled or refunded.";
  return `This cancels ${upcoming(total)}: ${impact.booked} they booked and ${impact.hosted} they host, for everyone in them. Every paid session not yet held is refunded in full. This cannot be undone.`;
}

/** What voiding a class or webinar session refunds, in words. */
export function voidImpactText(impact: VoidImpact | undefined): string {
  if (!impact)
    return "Every paid seat that held this session is refunded for it unless it is made up within 14 days. A refund cannot be undone.";
  if (impact.paidSeats === 0)
    return "No paid seat held this session, so nobody is refunded.";
  return `${impact.paidSeats} paid seat${impact.paidSeats === 1 ? "" : "s"} held this session. Unless it is made up within 14 days, each is refunded for it. A refund cannot be undone.`;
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
