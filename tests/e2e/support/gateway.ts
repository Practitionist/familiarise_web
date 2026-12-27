/** The buyer's side of the Razorpay stand-in: the payment sheet, and what happens at the bank. */
import type { Page } from "@playwright/test";
import { z } from "zod";

import { RAZORPAY_PORT } from "./local-env";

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

/** Replaces Razorpay's script: its sheet names the order and the amount it asks for, in paise. */
export async function showStandInSheet(page: Page): Promise<void> {
  await page.route("https://checkout.razorpay.com/v1/checkout.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.Razorpay = class {
        constructor(options) { this.options = options; }
        on() {}
        open() {
          const sheet = document.createElement("dialog");
          sheet.setAttribute("aria-label", "Razorpay");
          sheet.textContent = this.options.order_id + " " + this.options.amount;
          document.body.append(sheet);
          sheet.show();
        }
      };`,
    }),
  );
}

/** Pays the order; the app hears of it only through the gateway's signed event. */
export async function payOrder(orderId: string): Promise<string> {
  const paid = await ask(`/stand-in/orders/${orderId}/pay`, "POST");
  return paidSchema.parse(paid).id;
}

/** What the gateway sent back to the buyer for this payment, in paise. */
export async function refundedAtGateway(paymentId: string): Promise<number[]> {
  const refunds = await ask(`/v1/payments/${paymentId}/refunds`);
  return refundsSchema.parse(refunds).items.map((refund) => refund.amount);
}
