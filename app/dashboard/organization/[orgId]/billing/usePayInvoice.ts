"use client";

/**
 * Pays one invoice in Razorpay's window. The webhook marks it paid, so the page
 * waits up to 20 seconds for that before it says the bank is still confirming.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { loadScript } from "@/app/checkout/plans/utils";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { refusalText, sendJson } from "@/lib/dashboard/org-commerce/request";
import { buildCheckoutOptions } from "@/lib/payments/client/checkout-options";
import {
  gatewayFailureMessage,
  reportUnmappedGatewayFailure,
} from "@/lib/payments/gateway-failure-message";
import { buildRazorpayPrefill } from "@/lib/payments/razorpay-prefill";
import { billingKey, invoiceDetailUrl, invoicesKey } from "./billing-api";

const invoicePayResponseSchema = z.object({
  razorpayOrderId: z.string().startsWith("order_"),
  keyId: z.string().min(1),
  amountPaise: z.number().int().positive(),
  currency: z.string().length(3),
  invoice: z.object({ id: z.string(), invoiceNumber: z.string() }),
});

const POLL_INTERVAL_MS = 1000;
const POLL_ATTEMPTS = 20;

const statusOnly = z.object({ invoice: z.object({ status: z.string() }) });

async function waitUntilPaid(orgId: string, invoiceId: string) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    const res = await fetch(invoiceDetailUrl(orgId, invoiceId)).catch(
      () => null,
    );
    const read = res?.ok ? statusOnly.safeParse(await res.json()) : null;
    if (read?.success && read.data.invoice.status === "PAID") return true;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return false;
}

export function usePayInvoice(orgId: string) {
  const { data: session } = useSession();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (invoiceId: string) => {
      const order = invoicePayResponseSchema.parse(
        await sendJson(`${invoiceDetailUrl(orgId, invoiceId)}/pay`, "POST"),
      );
      const loaded = await loadScript(
        "https://checkout.razorpay.com/v1/checkout.js",
      ).catch(() => false);
      if (!loaded || !window.Razorpay) return { order, outcome: "blocked" };
      const prefill = buildRazorpayPrefill({
        name: session?.user?.name ?? null,
        email: session?.user?.email ?? null,
        phone: session?.user?.phone ?? null,
      });
      const outcome = await new Promise<"captured" | "closed">((resolve) => {
        const rzp = new window.Razorpay(
          buildCheckoutOptions({
            keyId: order.keyId,
            amount: order.amountPaise,
            currency: order.currency,
            name: "Familiarise",
            description: `Invoice ${order.invoice.invoiceNumber}`,
            orderId: order.razorpayOrderId,
            prefill: Object.keys(prefill).length > 0 ? prefill : undefined,
            handler: () => resolve("captured"),
            onDismiss: () => resolve("closed"),
            theme: { color: "#2563EB" },
          }),
        );
        // The window stays open to try again, so only closing it ends the attempt.
        rzp.on("payment.failed", ({ error }) => {
          reportUnmappedGatewayFailure(error, "org-invoice");
          toast({
            title: "The payment didn’t go through",
            description: gatewayFailureMessage(error).description,
            variant: "destructive",
          });
        });
        rzp.open();
      });
      if (outcome !== "captured") return { order, outcome };
      return {
        order,
        outcome: (await waitUntilPaid(orgId, invoiceId)) ? "paid" : "waiting",
      };
    },
    onSuccess: ({ order, outcome }) => {
      void queryClient.invalidateQueries({ queryKey: invoicesKey(orgId) });
      void queryClient.invalidateQueries({ queryKey: billingKey(orgId) });
      const { invoiceNumber } = order.invoice;
      if (outcome === "paid") {
        toast({ title: `Invoice ${invoiceNumber} is paid` });
      } else if (outcome === "waiting") {
        toast({
          title: "We have your payment",
          description:
            "The bank is still confirming it. The invoice shows as paid once it does, so don’t pay again.",
        });
      } else if (outcome === "blocked") {
        toast({
          title: "The payment window couldn’t open",
          description: "Turn off your ad blocker for this page and try again.",
          variant: "destructive",
        });
      }
    },
    onError: (error) =>
      toast({
        title: "The payment couldn’t start",
        description: refusalText(error),
        variant: "destructive",
      }),
  });
}
