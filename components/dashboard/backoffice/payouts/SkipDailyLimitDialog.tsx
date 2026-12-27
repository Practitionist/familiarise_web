"use client";

import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import type { PayoutDetail } from "@/lib/backoffice/payout-detail-schema";
import { dailyCapWait } from "@/lib/backoffice/payout-words";

import { PAYOUTS_QUERY_KEY } from "./PayoutsList";
import { payoutQueryKey } from "./payout-facts";

/** When a payout let over the limit is sent: never before everything else that holds it is lifted. */
function whenItGoes(payout: PayoutDetail, livePayoutsEnabled: boolean) {
  if (!livePayoutsEnabled)
    return "When live payouts are switched on. They aren’t yet";
  const first = [
    (payout.payoutsStopped || payout.expert.pausedAt) && "payouts start again",
    payout.account?.frozenAt && "their bank account is unfrozen",
  ].filter(Boolean);
  const after = first.length > 0 ? ` after ${first.join(" and ")}` : "";
  return `With an hourly payout run${after}`;
}

/** Admin only: lets one approved payout go although it passes the day's limits, which stay for every other. */
export function SkipDailyLimitDialog({
  payout,
  livePayoutsEnabled,
  onClose,
}: Readonly<{
  payout: PayoutDetail;
  livePayoutsEnabled: boolean;
  onClose: () => void;
}>) {
  const door = useDoor([[PAYOUTS_QUERY_KEY], payoutQueryKey(payout.id)]);
  const name = payout.expert.name ?? "this expert";
  const amount = rupees(payout.amountPaise);
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Let ${amount} to ${name} go over the day’s limit?`}
      description="Only this payout. You may be asked to sign in again."
      confirmLabel="Let it go"
      requireReason={{
        label: "Why",
        placeholder: "For example: checked with them, one large session",
      }}
      warning="Once it’s sent it can’t be called back."
      onConfirm={async ({ reason }) => {
        await door(
          `/api/admin/payout-controls/payouts/${payout.id}/bypass-daily-caps`,
          { reason },
          "This payout may go over the day’s limit",
        );
      }}
    >
      <Facts
        items={[
          ...payout.dailyCaps.map((over): [string, string, string] => {
            const { name: limited, limit, sent } = dailyCapWait(payout, over);
            return [limited, limit, sent];
          }),
          ["This payout", amount],
          ["When it goes", whenItGoes(payout, livePayoutsEnabled)],
          [
            "Everyone else",
            "The limits stay, and this one still counts in the day’s total",
          ],
        ]}
      />
    </ConfirmDialog>
  );
}
