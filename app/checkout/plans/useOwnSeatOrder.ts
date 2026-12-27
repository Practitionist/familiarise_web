"use client";

import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useToast } from "@/hooks/use-toast";
import { payPagePath } from "@/lib/payments/pay-link-href";
import { createCheckoutData } from "@/schemas/checkout";

import type { CheckoutPlanFields } from "./components/PlanCheckoutShell";
import { readOwnOpenOrder } from "./useOwnOpenOrderCredits";

/**
 * The buyer's own open order for a seat on an event that reads full: their held
 * seat counts as taken, so without this the last-seat buyer is told "sold out".
 * Opening the page goes to that order. Once payment started on this page it
 * stays, because leaving would close the payment window.
 */
export function useOwnSeatOrder(
  fields: CheckoutPlanFields | null,
  isFull: boolean,
) {
  const router = useRouter();
  const { toast } = useToast();
  const [paying, setPaying] = useState(false);
  const item = useMemo(
    () =>
      fields
        ? createCheckoutData({ ...fields, paymentGateway: "RAZORPAY" })
        : null,
    [fields],
  );
  const read = useCallback(
    () =>
      item
        ? readOwnOpenOrder(item).then(
            (order) => order.paymentId,
            () => null,
          )
        : Promise.resolve(null),
    [item],
  );
  const { data, isLoading } = useQuery({
    queryKey: ["checkout-own-seat-order", item],
    enabled: isFull && !!item,
    // Re-asked whenever the event reads full, never answered from an earlier visit.
    gcTime: 0,
    queryFn: read,
  });
  const ownPaymentId = isFull ? (data ?? null) : null;
  const redirecting = !!ownPaymentId && !paying;
  useEffect(() => {
    if (!redirecting || !ownPaymentId) return;
    toast({
      title: "You're already holding a seat",
      description: "Finish this payment to keep it.",
    });
    router.replace(payPagePath(ownPaymentId));
  }, [redirecting, ownPaymentId, router, toast]);

  const startPaying = useCallback(() => {
    setPaying(true);
    return true;
  }, []);

  return {
    /** The full event's seat is the buyer's own, or that is still being asked mid-payment. */
    held: isFull && paying && (isLoading || !!ownPaymentId),
    /** Nothing to show yet: the order is being looked up, or the page is on its way to it. */
    isLoading: !paying && ((isFull && isLoading) || redirecting),
    startPaying,
    /** Asks again at the press of Pay; checkout resumes the order found. */
    holdsSeatNow: useCallback(async () => (await read()) !== null, [read]),
  };
}
