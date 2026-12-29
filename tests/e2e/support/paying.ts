/** A buyer's way through a paid checkout, from the summary to the page that says it is booked. */
import type { Page } from "@playwright/test";

import { checkoutScreen } from "../screens/checkout";
import { checkoutSuccessScreen } from "../screens/checkout-success";

import { expect } from "./test";

/** The sheet asks for exactly this many paise; the buyer pays in it. */
export async function payTheSheet(
  page: Page,
  amountPaise: number,
): Promise<void> {
  const checkout = checkoutScreen(page);
  await expect(checkout.gatewaySheet).toHaveText(
    new RegExp(String.raw`^order_\w+ ${amountPaise}$`),
  );
  await checkout.payInSheet();
}

/** Needs `showStandInSheet` on the page. `booked` is the heading of the page a paid order lands on. */
export async function payAtCheckout(
  page: Page,
  { amountPaise, booked }: { amountPaise: number; booked: string },
): Promise<void> {
  const checkout = checkoutScreen(page);
  await checkout.chooseBillingState("Karnataka");
  await checkout.payButton.click();
  await payTheSheet(page, amountPaise);
  await expect(checkoutSuccessScreen(page).heading(booked)).toBeVisible();
}
