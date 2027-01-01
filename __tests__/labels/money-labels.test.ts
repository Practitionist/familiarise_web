import { describe, expect, it } from "vitest";
import {
  WALLET_REASON_LABEL,
  type WalletEntryReason,
  disputeReasonText,
  disputeStatusLabel,
  walletReasonLabel,
} from "@/lib/labels/money-labels";
import { payoutNoticeReason } from "@/lib/dashboard/earnings-state";

describe("money label maps", () => {
  it("names every wallet reason in words, never the enum", () => {
    const reasons: WalletEntryReason[] = [
      "TOPUP",
      "BOOKING",
      "OVERAGE_SURCHARGE",
      "OVERAGE_SURCHARGE_RETURNED",
      "REFUND",
      "TOPUP_REFUND",
      "TOPUP_REFUND_SHORTFALL",
      "TOPUP_TAKEN_BACK",
      "INVOICE_REFUND",
      "OVERAGE_MEMBER_BILLED",
      "OVERAGE_MEMBER_UNPAID",
      "WALLET_ADJUSTMENT",
    ];
    expect(Object.keys(WALLET_REASON_LABEL).sort()).toEqual(
      [...reasons].sort(),
    );
    for (const reason of reasons) {
      expect(walletReasonLabel(reason)).not.toMatch(/_|^[A-Z ]+$/);
    }
    expect(walletReasonLabel("TOPUP")).toBe("Top-up");
    expect(walletReasonLabel("REFUND")).toBe("Refund or chargeback");
    expect(walletReasonLabel("WALLET_ADJUSTMENT")).toBe(
      "Adjustment by our team",
    );
    expect(walletReasonLabel("TOPUP_REFUND_SHORTFALL")).toBe(
      "Refunded top-up already spent: added to the amount owed",
    );
  });

  it("reads gateway dispute codes as words and passes prose through", () => {
    expect(disputeReasonText("product_not_received")).toBe(
      "Goods never arrived",
    );
    expect(disputeReasonText("some_new_code")).toBe("Some new code");
    expect(disputeReasonText("Chargeback")).toBe("Chargeback");
    expect(disputeReasonText("Customer says the class never ran")).toBe(
      "Customer says the class never ran",
    );
    expect(disputeStatusLabel("WARNING_NEEDS_RESPONSE")).not.toMatch(/_/);
  });

  it("gives a payout notice plain words, never gateway text or ids", () => {
    expect(payoutNoticeReason("REVERSED", "pout_ABC reversed")).toBe(
      "the amount is back in your balance",
    );
    expect(payoutNoticeReason("FAILED", "RazorpayX failure pout_XYZ")).toBe(
      "we couldn't send this payout",
    );
    expect(payoutNoticeReason("FAILED", "invalid_account_number")).toBe(
      "your bank details did not match",
    );
  });
});
