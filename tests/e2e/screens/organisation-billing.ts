import type { Page } from "@playwright/test";

/** `/dashboard/organization/<id>/billing`: the wallet, the invoices and what is not invoiced yet. */
export function organisationBillingScreen(page: Page) {
  const main = page.getByRole("main");
  const addMoney = page.getByRole("dialog", { name: "Add money" });
  return {
    async open(organisationId: string) {
      await page.goto(`/dashboard/organization/${organisationId}/billing`);
    },
    /** The first amount on the Wallet tab; the ones below it are the money in and out. */
    balance: main.getByText(/^₹[\d,.]+$/).first(),
    /** One line of the wallet's money in and out, or of what is not invoiced yet. */
    line: (what: string) =>
      main.getByRole("listitem").filter({ hasText: what }),
    async addMoney(rupees: string) {
      await main.getByRole("button", { name: "Add money" }).click();
      await addMoney.getByLabel("Amount").fill(rupees);
      await addMoney.getByRole("button", { name: "Continue" }).click();
    },
    async showPaymentsMade() {
      await main.getByRole("link", { name: "Payments you made" }).click();
    },
    async showNotInvoicedYet() {
      await main.getByRole("link", { name: "Not invoiced yet" }).click();
    },
    async openInvoice(invoiceNumber: string) {
      await main
        .getByRole("listitem")
        .getByRole("link", { name: new RegExp(`^${invoiceNumber}`) })
        .click();
    },
  };
}

/** `/dashboard/organization/<id>/billing/invoices/<invoiceId>`: one invoice. */
export function organisationInvoiceScreen(page: Page) {
  const main = page.getByRole("main");
  return {
    heading: (invoiceNumber: string) =>
      page.getByRole("heading", {
        level: 1,
        name: `Invoice ${invoiceNumber}`,
      }),
    async pay(amount: string) {
      await main
        .getByRole("button", { name: `Pay ${amount}`, exact: true })
        .click();
    },
    payButton: main.getByRole("button", { name: /^Pay ₹/ }),
    // The toast is also announced to screen readers, so the words can match twice.
    paidNotice: (invoiceNumber: string) =>
      page.getByText(`Invoice ${invoiceNumber} is paid`).first(),
    status: (word: string) => main.getByText(word, { exact: true }).first(),
  };
}
