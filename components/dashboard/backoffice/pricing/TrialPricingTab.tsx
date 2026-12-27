"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { rupees } from "@/components/dashboard/backoffice/money/money-parts";
import { TextField } from "@/components/dashboard/form/fields";
import {
  OpsDoorError,
  useDoor,
} from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";

const ENDPOINT = "/api/admin/trial-pricing";
const QUERY_KEY = ["admin-trial-pricing"];

const trialPricingSchema = z.object({
  minTrialPricePaise: z.number().int().nonnegative(),
});

async function fetchTrialPricing() {
  return readListBody(
    await fetch(ENDPOINT),
    trialPricingSchema,
    "Trial pricing could not load.",
  );
}

/** The route's two conflicts in the operator's words; any other refusal keeps the route's own. */
function refusalCopy(error: unknown): unknown {
  if (!(error instanceof OpsDoorError)) return error;
  if (error.code === "FLOOR_UNCHANGED") {
    return new Error("It is already this amount, so nothing was saved.");
  }
  if (error.code === "FLOOR_CHANGED") {
    return new Error(
      "Someone else changed it while you were editing. Check the new amount and save again.",
    );
  }
  return error;
}

/** Sets a new lowest trial price, over the one the dialog shows. */
function ChangeDialog({
  currentPaise,
  onClose,
}: Readonly<{ currentPaise: number; onClose: () => void }>) {
  const door = useDoor([QUERY_KEY]);
  const [amount, setAmount] = useState(() => paiseToRupees(currentPaise));
  const nextPaise = rupeesToPaise(amount);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Change the lowest trial price"
      description={`It is ${rupees(currentPaise)} now. No expert can price a trial session below it.`}
      confirmLabel="Save it"
      canConfirm={nextPaise !== null && nextPaise !== currentPaise}
      requireReason={{ placeholder: "Why it is changing" }}
      onConfirm={async ({ reason }) => {
        await door(
          ENDPOINT,
          { minTrialPricePaise: nextPaise, reason },
          "Lowest trial price saved",
          "PATCH",
        ).catch((error: unknown) => {
          throw refusalCopy(error);
        });
      }}
    >
      <TextField
        id="trial-min-price"
        label="Lowest price (₹)"
        inputMode="decimal"
        value={amount}
        onChange={setAmount}
        hint="0 allows free trials."
        problem={
          nextPaise === null
            ? "Enter rupees with at most two decimals, or 0."
            : null
        }
      />
    </ConfirmDialog>
  );
}

/** The lowest price of a trial session and the step that changes it. */
export function TrialPricingTab() {
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: fetchTrialPricing });
  const [changing, setChanging] = useState(false);
  const currentPaise = query.data?.minTrialPricePaise;

  let body = <Skeleton className="h-7 w-40" />;
  if (currentPaise !== undefined)
    body = (
      <>
        <p className="text-lg font-semibold">
          {currentPaise === 0
            ? "Free trials are allowed"
            : rupees(currentPaise)}
        </p>
        <p className="text-sm text-muted-foreground">
          No expert can price a trial session below this.
        </p>
      </>
    );
  else if (query.isError)
    body = (
      <ErrorState
        title="The trial price could not be loaded"
        onRetry={() => void query.refetch()}
      />
    );

  return (
    <>
      <Panel
        title="Lowest trial price"
        action={
          currentPaise !== undefined && (
            <Button
              variant="outline"
              className="min-h-10"
              onClick={() => setChanging(true)}
            >
              Change it
            </Button>
          )
        }
      >
        <div className="space-y-1 p-4 sm:p-5">{body}</div>
      </Panel>
      {changing && currentPaise !== undefined && (
        <ChangeDialog
          currentPaise={currentPaise}
          onClose={() => setChanging(false)}
        />
      )}
    </>
  );
}
