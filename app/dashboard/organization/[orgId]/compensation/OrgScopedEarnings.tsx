"use client";

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { Facts } from "@/components/dashboard/form/parts";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import {
  AWAITING_ORG_HINT,
  AWAITING_ORG_LABEL,
  newExpertHoldCopy,
} from "@/lib/dashboard/hold-copy";

const answer = z.object({
  totals: z.object({
    available: z.number(),
    pending: z.number(),
    paidOut: z.number(),
    awaitingOrg: z.number(),
  }),
  /** Sessions behind the first two sums, in this organisation. */
  rowCounts: z
    .object({ AVAILABLE: z.number(), PENDING: z.number() })
    .optional(),
});

const sessions = (n: number | undefined) =>
  n === undefined ? undefined : n === 1 ? "1 session" : `${n} sessions`;

/**
 * The expert's own earnings under this organisation, from the personal earnings
 * API's organisation scope (membership-checked server-side). Paid out is
 * account-wide: payouts batch across scopes.
 */
export function OrgScopedEarnings({ orgId }: Readonly<{ orgId: string }>) {
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: ["expert-earnings-org", orgId],
    queryFn: async () => {
      const res = await fetch(
        `/api/expert/earnings?orgScope=${encodeURIComponent(orgId)}&limit=1`,
      );
      if (!res.ok) throw new Error("We couldn’t load your earnings.");
      return answer.parse(await res.json());
    },
  });

  if (isPending) return <PanelSkeleton />;
  if (isError) {
    return (
      <ErrorState
        title="We couldn’t load your earnings"
        description="Your money is safe. Check your connection and try again."
        onRetry={() => void refetch()}
      />
    );
  }
  return (
    <div className="space-y-2">
      <Facts
        items={[
          {
            label: "Ready for your next payout",
            value: rupees(data.totals.available),
            hint: sessions(data.rowCounts?.AVAILABLE),
          },
          {
            label: "In the refund window",
            value: rupees(data.totals.pending),
            hint: sessions(data.rowCounts?.PENDING),
          },
          {
            label: "Paid to you",
            value: rupees(data.totals.paidOut),
            hint: "After tax deducted (TDS), across all your payouts",
          },
        ]}
      />
      {data.totals.awaitingOrg > 0 && (
        <p className="text-sm text-muted-foreground">
          {AWAITING_ORG_LABEL}: {rupees(data.totals.awaitingOrg)}.{" "}
          {AWAITING_ORG_HINT}
        </p>
      )}
      {data.totals.pending > 0 && (
        <p className="text-sm text-muted-foreground">{newExpertHoldCopy()}</p>
      )}
    </div>
  );
}
