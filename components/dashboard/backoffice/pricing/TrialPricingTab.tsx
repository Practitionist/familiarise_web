"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";

import { ErrorState } from "@/components/dashboard/ErrorState";
import {
  OpsDoorError,
  callOpsDoor,
} from "@/components/dashboard/backoffice/money/ops-door";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const ENDPOINT = "/api/admin/trial-pricing";
const QUERY_KEY = ["admin-trial-pricing"];
const MIN_REASON_LENGTH = 5;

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
function refusalCopy(err: Error): string {
  if (!(err instanceof OpsDoorError)) return err.message;
  if (err.code === "FLOOR_UNCHANGED") {
    return "The minimum is already this amount, so nothing was saved.";
  }
  if (err.code === "FLOOR_CHANGED") {
    return "Someone else changed the minimum while you were editing. Check the new amount and save again.";
  }
  return err.message;
}

function TrialPricingForm({
  currentPaise,
}: Readonly<{ currentPaise: number }>) {
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState(() => paiseToRupees(currentPaise));
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // A saved or reloaded minimum becomes the value the field starts from.
  useEffect(() => {
    setAmount(paiseToRupees(currentPaise));
  }, [currentPaise]);

  const save = useMutation({
    mutationFn: (body: { minTrialPricePaise: number; reason: string }) =>
      callOpsDoor(ENDPOINT, body, "PATCH"),
    onSuccess: () => {
      setReason("");
      setError(null);
      setSaved(true);
    },
    onError: (err: Error) => {
      setSaved(false);
      setError(refusalCopy(err));
    },
    // A conflict means the stored minimum moved, so the form re-reads it either way.
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });

  const nextPaise = rupeesToPaise(amount);
  const changed = nextPaise !== null && nextPaise !== currentPaise;

  const handleSave = () => {
    setError(null);
    setSaved(false);
    if (nextPaise === null) return;
    const trimmed = reason.trim();
    if (trimmed.length < MIN_REASON_LENGTH) {
      setError("Give a reason of at least 5 characters.");
      return;
    }
    save.mutate({ minTrialPricePaise: nextPaise, reason: trimmed });
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label htmlFor="trial-min-price">Minimum trial price (₹)</Label>
          <Input
            id="trial-min-price"
            inputMode="decimal"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setSaved(false);
            }}
          />
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="trial-min-reason">Reason *</Label>
          <Input
            id="trial-min-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Why the minimum is changing"
          />
        </div>
      </div>
      {nextPaise === null && (
        <p role="alert" className="text-sm text-destructive">
          Enter rupees with at most two decimal places, or 0 for free trials.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {saved && (
        <output className="block text-sm text-muted-foreground">
          Minimum trial price saved.
        </output>
      )}
      <div className="flex justify-end">
        <Button
          size="sm"
          onClick={handleSave}
          disabled={!changed || save.isPending}
        >
          {save.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          Save
        </Button>
      </div>
    </div>
  );
}

/** The platform's minimum trial price and the form that changes it with a reason. */
export function TrialPricingTab() {
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: fetchTrialPricing });
  const currentPaise = query.data?.minTrialPricePaise;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          Minimum trial price:{" "}
          {currentPaise === undefined
            ? "—"
            : formatCurrencyAmountDroppingZeroFraction(currentPaise, "INR")}
        </CardTitle>
        <CardDescription>
          No expert can price a trial session below this; 0 allows free trials.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {query.isLoading && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading trial pricing…
          </div>
        )}
        {query.isError && !query.data && (
          <ErrorState onRetry={() => void query.refetch()} />
        )}
        {currentPaise !== undefined && (
          <TrialPricingForm currentPaise={currentPaise} />
        )}
      </CardContent>
    </Card>
  );
}
