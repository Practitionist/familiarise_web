/** What the two referral notices say: no reason for a refusal, and the day credit ends. */
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ReferralBonusEmail } from "../../emails/payments/ReferralBonusEmail";

const common = {
  counterpartyName: "Dev Shah",
  amountText: "₹420.00",
  dashboardUrl: "https://app.test/payments",
};

it("a refused referral names the friend and gives no reason", () => {
  const html = renderToStaticMarkup(
    <ReferralBonusEmail {...common} kind="VOIDED" amountText="₹0.00" />,
  );
  expect(html).toContain("Your referral of Dev Shah didn’t count");
  expect(html).not.toMatch(/refund|charge|bank|fraud|device|₹0/i);
});

it("credit that ends soon is named with its first day", () => {
  const html = renderToStaticMarkup(
    <ReferralBonusEmail
      {...common}
      kind="CREDIT_EXPIRING"
      expiresOn="20 Mar 2031"
    />,
  );
  expect(html).toContain("₹420.00 of your referral credit ends soon");
  expect(html).toContain("20 Mar 2031");
});
