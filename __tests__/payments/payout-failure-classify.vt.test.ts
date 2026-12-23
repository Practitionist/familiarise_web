import { describe, expect, it } from "vitest";
import { classifyPayoutFailure } from "@/lib/payments/payouts/payout-failure-class";

const failed = (code: string | null, source: string | null = null) =>
  classifyPayoutFailure({ code, source, gatewayStatus: "failed" });

describe("classifyPayoutFailure", () => {
  it.each([
    ["bank_account_closed", "beneficiary_bank"],
    ["bank_account_frozen", "beneficiary_bank"],
    ["bank_account_invalid", "beneficiary_bank"],
    ["beneficiary_account_dormant", "beneficiary_bank"],
    ["invalid_ifsc_code", "beneficiary_bank"],
    ["beneficiary_account_invalid", "business"],
    ["beneficiary_vpa_invalid", "business"],
    ["invalid_beneficiary", "business"],
  ])("%s is BAD_ACCOUNT", (code, source) => {
    expect(failed(code, source)).toEqual({
      cls: "BAD_ACCOUNT",
      known: true,
      code,
      source,
    });
  });

  it.each([
    "beneficiary_bank_failure",
    "beneficiary_bank_offline",
    "beneficiary_bank_technical_error",
    "beneficiary_psp_offline",
    "npci_beneficiary_timeout",
    "gateway_down",
    "gateway_technical_error",
    "gateway_timeout",
    "server_error_temporary",
    "insufficient_funds",
    "amount_limit_exhausted_neft",
  ])("%s is TRANSIENT", (code) => {
    expect(failed(code)).toMatchObject({ cls: "TRANSIENT", known: true });
  });

  it.each([
    "beneficiary_bank_rejected",
    "transaction_limit_exceeded",
    "imps_not_allowed",
    "server_error",
  ])("%s is OTHER", (code) => {
    expect(failed(code)).toMatchObject({ cls: "OTHER", known: true });
  });

  it("an unknown code is OTHER and marked unknown", () => {
    expect(failed("some_new_reason", "gateway")).toEqual({
      cls: "OTHER",
      known: false,
      code: "some_new_reason",
      source: "gateway",
    });
  });

  it("no code at all is OTHER, and not an unknown code", () => {
    expect(failed(null)).toEqual({
      cls: "OTHER",
      known: true,
      code: null,
      source: null,
    });
  });

  it("a rejection or a cancellation is OTHER whatever its code", () => {
    for (const gatewayStatus of ["rejected", "cancelled"]) {
      expect(
        classifyPayoutFailure({
          code: "gateway_timeout",
          source: "gateway",
          gatewayStatus,
        }),
      ).toMatchObject({ cls: "OTHER", known: true });
    }
  });

  it("a returned payout classes by its code like a failed one", () => {
    expect(
      classifyPayoutFailure({
        code: "bank_account_closed",
        source: "beneficiary_bank",
        gatewayStatus: "reversed",
      }),
    ).toMatchObject({ cls: "BAD_ACCOUNT" });
  });

  it("case and spacing are normalised", () => {
    expect(failed("  Bank Account Closed ", " Beneficiary_Bank ")).toEqual({
      cls: "BAD_ACCOUNT",
      known: true,
      code: "bank_account_closed",
      source: "beneficiary_bank",
    });
    expect(failed("GATEWAY-TIMEOUT")).toMatchObject({
      cls: "TRANSIENT",
      code: "gateway_timeout",
    });
  });
});
