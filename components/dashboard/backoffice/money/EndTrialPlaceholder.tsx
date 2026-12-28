import { useId } from "react";

import { Button } from "@/components/ui/button";
import type { BookingOpsView } from "@/lib/backoffice/booking-ops-types";

/** A paid trial still to be held or decided, with money left on it. */
export function isOpenPaidTrial(v: BookingOpsView): boolean {
  return (
    v.type === "TRIAL" &&
    v.payments.some(
      (p) => p.status === "SUCCEEDED" && p.refundedPaise < p.amountPaise,
    ) &&
    v.sessions.some((s) => s.parked || s.completionStatus === "SCHEDULED")
  );
}

/** Staff have no door that ends a paid trial, so the button is off and says what to do instead. */
export function EndTrialPlaceholder() {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-border px-4 py-3 sm:px-5">
      <p id={reasonId} className="min-w-0 text-[13px] text-muted-foreground">
        Not available yet. Use the incident refund for this trial.
      </p>
      {/* `aria-disabled`, not `disabled`: it keeps its place in the tab order, so the reason is reached. */}
      <Button
        type="button"
        variant="outline"
        aria-disabled
        aria-describedby={reasonId}
        className="min-h-10 cursor-not-allowed opacity-60 active:scale-100 hover:bg-background hover:text-foreground"
      >
        End trial
      </Button>
    </div>
  );
}
