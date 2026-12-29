/** The buyer's side of the Razorpay stand-in: the payment sheet, and what happens at the bank. */
import { createHmac } from "node:crypto";

import type { Page } from "@playwright/test";
import { z } from "zod";

import { RAZORPAY_PORT, RAZORPAY_SECRET } from "./local-env";

const STAND_IN = `http://127.0.0.1:${RAZORPAY_PORT}`;
const paidSchema = z.object({ id: z.string() });
const refundsSchema = z.object({
  items: z.array(z.object({ amount: z.number() })),
});

async function ask(path: string, method = "GET"): Promise<unknown> {
  const answer = await fetch(`${STAND_IN}${path}`, { method });
  if (!answer.ok) {
    throw new Error(
      `${method} ${path}: ${answer.status} ${await answer.text()}`,
    );
  }
  return answer.json();
}

/** Pays the order; the app hears of it only through the gateway's signed event. */
export async function payOrder(orderId: string): Promise<string> {
  const paid = await ask(`/stand-in/orders/${orderId}/pay`, "POST");
  return paidSchema.parse(paid).id;
}

/** What Razorpay's sheet hands the page once the buyer has paid. */
async function payInSheet(orderId: string) {
  const paymentId = await payOrder(orderId);
  return {
    razorpay_order_id: orderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: createHmac("sha256", RAZORPAY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest("hex"),
  };
}

/** Replaces Razorpay's script: its sheet names the order and the amount in paise, and has a button that pays. */
export async function showStandInSheet(page: Page): Promise<void> {
  await page.exposeFunction("payInStandInSheet", payInSheet);
  await page.route("https://checkout.razorpay.com/v1/checkout.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.Razorpay = class {
        constructor(options) { this.options = options; }
        on() {}
        open() {
          const { order_id, amount, handler } = this.options;
          const sheet = document.createElement("dialog");
          sheet.setAttribute("aria-label", "Razorpay");
          sheet.textContent = order_id + " " + amount;
          sheet.style = "position: fixed; top: 0; z-index: 1000000000";
          // An input, so the sheet's own text stays the order and the amount.
          const pay = document.createElement("input");
          pay.type = "button";
          pay.value = "Pay now";
          pay.onclick = async () => {
            const paid = await window.payInStandInSheet(order_id);
            sheet.remove();
            handler(paid);
          };
          sheet.append(pay);
          document.body.append(sheet);
          sheet.show();
        }
      };`,
    }),
  );
}

/** What the gateway sent back to the buyer for this payment, in paise. */
export async function refundedAtGateway(paymentId: string): Promise<number[]> {
  const refunds = await ask(`/v1/payments/${paymentId}/refunds`);
  return refundsSchema.parse(refunds).items.map((refund) => refund.amount);
}
