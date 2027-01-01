/**
 * @vitest-environment node
 */

/**
 * #1653 — the six money templates render their amount, their CTA and, for a
 * refund, the policy link; the payout template says "reversed" or "failed"
 * by `kind`. Rendered with react-dom's static markup, which is what
 * `@react-email/render` wraps.
 */

import { expect, it, vi } from "vitest";
vi.mock("../../lib/url", () => ({ getAppUrl: () => "https://app.test" }));

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toPlainText } from "react-email";
import { RefundProcessedEmail } from "@/emails/payments/RefundProcessedEmail";
import { RefundFailedEmail } from "@/emails/payments/RefundFailedEmail";
import { OrgBillingReceiptEmail } from "@/emails/orgs/OrgBillingReceiptEmail";
import { OrgDunningEmail } from "@/emails/payments/OrgDunningEmail";
import { OrgInvoiceOverdueEmail } from "@/emails/orgs/OrgInvoiceOverdueEmail";
import { OrgWalletLowEmail } from "@/emails/orgs/OrgWalletLowEmail";
import { OrgPayoutFailedEmail } from "@/emails/orgs/OrgPayoutFailedEmail";
import { OrgOverageDueEmail } from "@/emails/orgs/OrgOverageDueEmail";

const unsubscribeUrl = "https://app.test/api/notifications/unsubscribe?u=1";

async function renderEmail(element: React.ReactElement) {
  const html = renderToStaticMarkup(element);
  return { html, text: html };
}

/** What a reader of the plain-text part sees, on one line. */
const wordsOf = (html: string) => toPlainText(html).replace(/\s+/g, " ");

it("refund processed: amount, credit note, receipt CTA and the /refund link", async () => {
  const { html, text } = await renderEmail(
    <RefundProcessedEmail
      recipientName="Asha"
      amountText="₹1,200.00"
      planTitle="Weekly Class"
      creditNoteNumber="CN-2026-0001"
      refundPolicyUrl="https://app.test/refund"
      dashboardUrl="https://app.test/dashboard"
      unsubscribeUrl={unsubscribeUrl}
    />,
  );
  expect(text).toContain("₹1,200.00");
  expect(text).toContain("CN-2026-0001");
  expect(text).toContain("5–7 working days");
  expect(html).toContain('href="https://app.test/dashboard"');
  expect(html).toContain('href="https://app.test/refund"');
  expect(html).toContain(`href="${unsubscribeUrl}"`);
});

it("refund processed to an organisation's balance: says so, and promises nothing from a bank", async () => {
  const { text } = await renderEmail(
    <RefundProcessedEmail
      recipientName="Asha"
      amountText="₹1,200.00"
      planTitle="Weekly Class"
      returnedTo="ORGANISATION"
      refundPolicyUrl="https://app.test/refund"
      dashboardUrl="https://app.test/dashboard"
    />,
  );
  expect(text).toContain(
    "went back to your organisation&#x27;s balance. You were not charged",
  );
  expect(text).not.toContain("on its way");
  expect(text).not.toContain("5–7 working days");
});

it("credits restored: says the credits are back on the account, and names no bank", async () => {
  const { text } = await renderEmail(
    <RefundProcessedEmail
      recipientName="Asha"
      amountText="₹1,200.00"
      planTitle="Weekly Class"
      returnedTo="CREDITS"
      refundPolicyUrl="https://app.test/refund"
      dashboardUrl="https://app.test/dashboard"
    />,
  );
  expect(text).toContain("Your credits have been restored");
  expect(text).toContain("have been returned to your account");
  expect(text).not.toMatch(/bank|on its way|working days/i);
});

it("refund failed: amount and a mailto CTA to the support inbox", async () => {
  const { html, text } = await renderEmail(
    <RefundFailedEmail
      recipientName="Asha"
      amountText="₹1,200.00"
      supportEmail="support@familiarisenow.com"
    />,
  );
  expect(text).toContain("₹1,200.00");
  expect(html).toContain('href="mailto:support@familiarisenow.com"');
});

/** The words of an invoice email, without its markup. */
const billingWords = async (
  props: Partial<React.ComponentProps<typeof OrgBillingReceiptEmail>>,
) =>
  wordsOf(
    (
      await renderEmail(
        <OrgBillingReceiptEmail
          kind="INVOICE_ISSUED"
          recipientName="Asha"
          orgName="Acme"
          invoiceNumber="ACME-2026-0007"
          amountText="₹50,000.00"
          dueDateText="1 Sep 2026"
          dashboardUrl="https://app.test/i"
          creditFrom="ACME-2026-0001"
          {...props}
        />,
      )
    ).text,
  );

it("org invoice emails: what earlier credit paid, and what is left to pay", async () => {
  expect(await billingWords({})).not.toContain("Credit");
  expect(
    await billingWords({ creditText: "₹11,800.00", owedText: "₹38,200.00" }),
  ).toContain(
    "is due on 1 Sep 2026. Credit from earlier invoices (ACME-2026-0001) took ₹11,800.00 off it, so ₹38,200.00 is left to pay.",
  );
  const covered = await billingWords({
    amountText: "₹5,000.00",
    creditText: "₹5,000.00",
    creditPaidAll: true,
  });
  expect(covered).toContain(
    "in the amount of ₹5,000.00 has been issued. Credit from earlier invoices (ACME-2026-0001) paid all of it, so there is nothing to pay.",
  );
  expect(covered).toContain("View invoice");
  expect(covered).not.toContain("is due on");
  expect(
    await billingWords({
      kind: "INVOICE_PAID",
      amountText: "₹38,200.00",
      creditText: "₹11,800.00",
    }),
  ).toContain(
    "We received your payment of ₹38,200.00 for invoice ACME-2026-0007 on Acme. Credit from earlier invoices (ACME-2026-0001) paid the other ₹11,800.00.",
  );
  expect(
    await billingWords({
      kind: "INVOICE_PAID",
      amountText: "₹5,000.00",
      creditText: "₹5,000.00",
      creditPaidAll: true,
    }),
  ).toContain(
    "Credit from earlier invoices (ACME-2026-0001) paid all ₹5,000.00 of invoice ACME-2026-0007 on Acme, so there is nothing to pay.",
  );
  expect(
    await billingWords({ kind: "INVOICE_PAID", creditCameBack: true }),
  ).toContain(
    "Nothing is left to pay for invoice ACME-2026-0007 on Acme. Credit it had given to another invoice came back to it when that invoice was cancelled.",
  );
});

it("an invoice settled by credit note says how much money came, and never that it was paid", async () => {
  const words = await billingWords({
    kind: "INVOICE_PAID",
    byCreditNote: { total: "₹11,800.00", received: "₹0.00" },
  });
  expect(words).toContain(
    "Invoice ACME-2026-0007 settled by credit note for Acme",
  );
  expect(words).toContain(
    "Invoice ACME-2026-0007 of ₹11,800.00 for Acme is settled by credit note, so nothing is left to pay. Money received for it: ₹0.00.",
  );
  expect(words).toContain("View invoice");
  expect(words).not.toMatch(/paid|payment|receipt/i);
});

it("a refused member: the sponsor reads who, what is used up and what to do", async () => {
  const { text } = await renderEmail(
    <OrgDunningEmail
      kind="PROGRAM_EXHAUSTED"
      recipientName="Meera"
      orgName="Acme"
      programName="Coaching"
      assigneeName="Priya Nair"
      used="4 of 4 sessions"
      periodEnd="1 February 2027"
      actionUrl="https://app.test/p"
    />,
  );
  const words = wordsOf(text);
  expect(words).toContain("A member’s booking was refused: Coaching");
  expect(words).toContain(
    "Priya Nair could not book under Coaching at Acme. They have used 4 of 4 sessions, and too little is left for this booking.",
  );
  expect(words).toContain("raise the programme’s limit");
  expect(words).toContain(
    "the only notice for the period that ends on 1 February 2027",
  );
});

it("a mentorship past the limit: the sponsor reads whose, and to raise the limit", async () => {
  const { text } = await renderEmail(
    <OrgDunningEmail
      kind="PROGRAM_EXHAUSTED"
      mentorship
      orgName="Acme"
      programName="Coaching"
      assigneeName="Priya Nair"
      used="4 of 4 sessions"
      periodEnd="1 February 2027"
      actionUrl="https://app.test/p"
    />,
  );
  const words = wordsOf(text);
  expect(words).toContain("A mentorship needs more than your limit: Coaching");
  expect(words).toContain(
    "Priya Nair’s mentorship needs more sessions than your limit allows under Coaching at Acme. They have used 4 of 4 sessions, so the next session could not be set.",
  );
  expect(words).toContain("Raise the programme’s limit to continue.");
  expect(words).not.toContain("could not book");
});

it("org money refunded twice, and credit sent back: why, how much, and no word of a pause", async () => {
  const twice = {
    kind: "INVOICE_REFUNDED_TWICE",
    amountText: "₹11,800.00",
    refundedAfter: "lowered invoice ACME-2026-0009",
  } as const;
  const due = await billingWords({ ...twice, owedText: "₹11,800.00" });
  expect(due).toContain("Invoice ACME-2026-0007 is due again");
  expect(due).toContain(
    "By mistake, we refunded ₹11,800.00 that Acme had paid for invoice ACME-2026-0007, after that money had already lowered invoice ACME-2026-0009. So the invoice is due again, and ₹11,800.00 is left to pay.",
  );
  expect(due).not.toMatch(/paused/i);
  expect(await billingWords({ ...twice, owedText: null })).toContain(
    "Your organisation’s other credit covers it, so you owe nothing.",
  );
  expect(
    await billingWords({
      kind: "CREDIT_SENT_BACK",
      amountText: "₹6,800.00",
      bankReference: "UTR123456",
    }),
  ).toContain(
    "We sent Acme ₹6,800.00 by bank transfer, reference UTR123456. It is credit from its invoices that no next invoice will use.",
  );
});

it("org invoice overdue: invoice, amount, reminder number and the pay CTA", async () => {
  const { html, text } = await renderEmail(
    <OrgInvoiceOverdueEmail
      orgName="Acme"
      invoiceNumber="INV-42"
      amountText="₹50,000.00"
      dueDateText="1 Sep 2026"
      daysLate={14}
      reminderStage={2}
      payUrl="https://app.test/dashboard/organization/org_1/billing"
    />,
  );
  expect(text).toContain("INV-42 is 14 days overdue");
  expect(wordsOf(text)).toContain(
    "was due on 1 Sep 2026, and ₹50,000.00 of it is still unpaid.",
  );
  expect(text).toContain("reminder 2");
  expect(html).toContain(
    'href="https://app.test/dashboard/organization/org_1/billing"',
  );
});

it("org wallet low: balance, floor and the top-up CTA", async () => {
  const { html, text } = await renderEmail(
    <OrgWalletLowEmail
      orgName="Acme"
      balanceText="₹900.00"
      floorText="₹5,000.00"
      topUpUrl="https://app.test/dashboard/organization/org_1/billing"
    />,
  );
  expect(text).toContain("₹900.00");
  expect(text).toContain("₹5,000.00");
  expect(html).toContain(
    'href="https://app.test/dashboard/organization/org_1/billing"',
  );
});

it("org payout failed: FAILED and REVERSED read differently", async () => {
  const base = {
    orgName: "Acme",
    amountText: "₹10,000.00",
    reason: "Beneficiary account closed",
    dashboardUrl: "https://app.test/dashboard/organization/org_1/payouts",
  };
  const failed = await renderEmail(
    <OrgPayoutFailedEmail kind="FAILED" {...base} />,
  );
  const reversed = await renderEmail(
    <OrgPayoutFailedEmail kind="REVERSED" {...base} />,
  );
  expect(failed.text).toContain("A payout to Acme failed");
  expect(failed.text).toContain("could not be sent");
  expect(reversed.text).toContain("A payout to Acme was reversed");
  expect(reversed.text).toContain("back in the payable balance");
  expect(failed.text).toContain("₹10,000.00");
  expect(failed.html).toContain(`href="${base.dashboardUrl}"`);
});

it("org overage due: amount, programme and the pay CTA", async () => {
  const { html, text } = await renderEmail(
    <OrgOverageDueEmail
      recipientName="Ravi"
      orgName="Acme"
      programTitle="Leadership Track"
      amountText="₹800.00"
      dueByText="20 Sep 2026"
      payUrl="https://app.test/dashboard/overage?charge=ov_1"
    />,
  );
  expect(text).toContain("₹800.00");
  expect(text).toContain("Leadership Track");
  expect(text).toContain("Please pay by 20 Sep 2026");
  expect(html).toContain(
    'href="https://app.test/dashboard/overage?charge=ov_1"',
  );
});
