"use client";

import { useRouter } from "next/navigation";
import type { ReactNode } from "react";

import { CheckoutProblemNotice } from "@/app/checkout/components/CheckoutProblemNotice";
import {
  CheckoutSection,
  CheckoutSplit,
  PayBar,
  PayCard,
  PaymentMethodLine,
  type BackLink,
} from "@/app/checkout/components/CheckoutSplit";
import { useCheckoutProblem } from "@/app/checkout/components/use-checkout-problem";
import {
  BillingStateSelect,
  useBillingState,
} from "@/app/checkout/components/BillingStateSelect";
import RazorpayCheckout, {
  type ExistingRazorpayOrder,
} from "@/app/checkout/components/RazorpayCheckout";
import {
  gatewayFailureMessage,
  reportUnmappedGatewayFailure,
} from "@/lib/payments/gateway-failure-message";
import { checkoutSuccessPath } from "@/lib/payments/pay-link-href";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * #1775 P-1 — opens an order minted at approval (or trial request) in the
 * Razorpay sheet. Never calls `POST /api/checkout`; capture is confirmed by
 * the webhook as for every other order.
 */
export function PayExistingOrder({
  order,
  description,
  needsBuyerState,
  taxContext,
  back = { href: "/dashboard", label: "Your dashboard" },
  details,
  priceRows,
}: Readonly<{
  order: ExistingRazorpayOrder;
  description: string;
  needsBuyerState: boolean;
  taxContext: { billingStateCode: string | null };
  back?: BackLink;
  details?: ReactNode;
  priceRows?: ReactNode;
}>) {
  const router = useRouter();
  const { problem, setProblem, report, clear } = useCheckoutProblem();
  // The pay-link is always buyer-paid, so no org rail can waive the state.
  const billingState = useBillingState(taxContext, null);

  // The order's GST invoice needs the buyer's state, recorded before the sheet opens.
  const saveBuyerState = async (): Promise<boolean> => {
    clear();
    if (!needsBuyerState) return true;
    if (!billingState.validate()) return false;
    let refusal = "Your billing state could not be saved. Try again.";
    try {
      const response = await fetch(
        `/api/checkout/pending/${encodeURIComponent(order.paymentId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(billingState.bodyField),
        },
      );
      if (response.ok) return true;
      const data: { error?: string } = await response.json().catch(() => ({}));
      refusal = data.error ?? refusal;
    } catch {
      // A network failure leaves the order unopened; the notice below says so.
    }
    report({
      title: "Payment not started",
      description: refusal,
      variant: "destructive",
    });
    return false;
  };

  const total = formatCurrencyAmount(order.amount, order.currency);

  return (
    <CheckoutSplit
      back={back}
      aside={
        <PayCard
          label="Price"
          footer={
            <>
              <CheckoutProblemNotice problem={problem} />
              <PaymentMethodLine />
              <PayBar total={total}>
                <RazorpayCheckout
                  existingOrder={order}
                  description={description}
                  className="min-h-12 w-full"
                  label={`Pay ${total}`}
                  onProblem={setProblem}
                  onBeforeCheckout={saveBuyerState}
                  onPaymentSuccess={() => {
                    // The confirming step reads the capture from the server; the booking page would show the pre-capture state.
                    router.push(checkoutSuccessPath(order.orderId));
                  }}
                  onPaymentError={(error) => {
                    if (error.fromGateway) {
                      reportUnmappedGatewayFailure(error, "pay-link");
                    }
                    report({
                      title: "Payment not completed",
                      description:
                        (error.fromGateway ? undefined : error.description) ??
                        gatewayFailureMessage(error).description,
                      variant: "destructive",
                    });
                  }}
                />
              </PayBar>
            </>
          }
        >
          {priceRows}
        </PayCard>
      }
    >
      {details}
      {needsBuyerState && (
        <CheckoutSection>
          <BillingStateSelect {...billingState.selectProps} />
        </CheckoutSection>
      )}
    </CheckoutSplit>
  );
}
