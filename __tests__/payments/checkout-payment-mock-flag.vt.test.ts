/**
 * @vitest-environment node
 */

// The checkout's Payment row carries isMockPayment only for a development mock order; a
// wallet, invoice, licence or ₹0 sale is real and stores its rail as paymentMethod NONE.

import { expect, it } from "vitest";
import "../booking-algorithm/setup.vt";
import "../booking/repro/checkout-harness/mocks/setup.vt";

import {
  calls,
  db,
  resetDouble,
} from "../booking/repro/checkout-harness/setup";
import { buildCheckoutInput } from "../booking/repro/checkout-harness/mocks/setup.vt";
import { writeCheckoutPayment } from "../../lib/payments/checkout/commit/payment-row";

type Rail = {
  isMockPayment?: boolean;
  isZeroAmountPayment?: boolean;
  isOrgWalletPayment?: boolean;
  isOrgInvoicedPayment?: boolean;
  isOrgLicensedPayment?: boolean;
};

async function storedRow(rail: Rail, orderId: string) {
  resetDouble({});
  const isOrgSponsoredPayment = Boolean(
    rail.isOrgWalletPayment ||
    rail.isOrgInvoicedPayment ||
    rail.isOrgLicensedPayment,
  );
  await writeCheckoutPayment(
    db as never,
    {
      validatedData: buildCheckoutInput({ appointmentType: "CONSULTATION" }),
      userId: "buyer",
      isMockPayment: Boolean(rail.isMockPayment),
      mintedOrder: { id: orderId, client_secret: null },
      holdExpiresAt: new Date("2030-01-01T08:00:00Z"),
      organizationId: isOrgSponsoredPayment ? "org-1" : null,
      billingAccountId: null,
      isOrgWalletPayment: Boolean(rail.isOrgWalletPayment),
      isOrgInvoicedPayment: Boolean(rail.isOrgInvoicedPayment),
      isOrgLicensedPayment: Boolean(rail.isOrgLicensedPayment),
      isOrgSponsoredPayment,
      isZeroAmountPayment: Boolean(rail.isZeroAmountPayment),
      priced: { amount: 0, originalAmount: 0, currency: "INR" },
    } as never,
    {
      createdAppointment: null,
      bookedPlan: null,
      skipPayment:
        Boolean(rail.isMockPayment) ||
        Boolean(rail.isZeroAmountPayment) ||
        isOrgSponsoredPayment,
      priorSeat: null,
      eventPricePaise: null,
    },
  );
  const { data } = calls.find((c) => c.path === "payment.create")?.args as {
    data: { isMockPayment: boolean; paymentMethod: string };
  };
  return {
    isMockPayment: data.isMockPayment,
    paymentMethod: data.paymentMethod,
  };
}

it.each<[string, Rail, string]>([
  ["WALLET", { isOrgWalletPayment: true }, "org_wallet_1"],
  ["INVOICE", { isOrgInvoicedPayment: true }, "org_invoice_1"],
  ["LICENSE", { isOrgLicensedPayment: true }, "org_license_1"],
  ["₹0 by credits", { isZeroAmountPayment: true }, "free_1"],
  // The dev Mock Pay button on an org-funded sale still debits the org's wallet.
  [
    "Mock Pay on WALLET",
    { isMockPayment: true, isOrgWalletPayment: true },
    "org_wallet_2",
  ],
])("a %s sale is stored as a real NONE-rail sale", async (_name, rail, id) => {
  await expect(storedRow(rail, id)).resolves.toEqual({
    isMockPayment: false,
    paymentMethod: "NONE",
  });
});

it("a development mock order is stored flagged on its CARD instrument", async () => {
  await expect(
    storedRow({ isMockPayment: true }, "order_mock_1"),
  ).resolves.toEqual({ isMockPayment: true, paymentMethod: "CARD" });
});
