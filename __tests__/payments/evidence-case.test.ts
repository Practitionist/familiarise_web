/**
 * The cheque case's prefilled text and the masked account label it names, byte for byte.
 */
import { expect, it } from "vitest";
import {
  chequeCaseDefaults,
  maskedAccountLabel,
} from "../../lib/payments/payouts/evidence-case";

it.each([
  [
    {
      accountType: "BANK_ACCOUNT",
      upiId: null,
      ifscCode: "HDFC0000053",
      accountNumberLast4: "6789",
    },
    "•••• 6789 · HDFC0000053",
  ],
  [
    {
      accountType: "BANK_ACCOUNT",
      upiId: null,
      ifscCode: null,
      accountNumberLast4: null,
    },
    "•••• ????",
  ],
  [
    {
      accountType: "UPI",
      upiId: "asha@okbank",
      ifscCode: null,
      accountNumberLast4: null,
    },
    "as••••@okbank",
  ],
  [
    {
      accountType: "UPI",
      upiId: "asha",
      ifscCode: null,
      accountNumberLast4: null,
    },
    "as••••",
  ],
])("labels %j as %s", (account, label) => {
  expect(maskedAccountLabel(account)).toBe(label);
});

it("prefills the case with the owner-approved title and description", () => {
  expect(chequeCaseDefaults("pa-1", "•••• 6789 · HDFC0000053")).toEqual({
    issueType: "PAN_CARD_MISMATCH",
    title: "Payout account name check: •••• 6789 · HDFC0000053",
    description:
      "Please check the name on my payout account •••• 6789 · HDFC0000053 against my PAN. I will attach a cancelled cheque or bank statement for this account to this case.\n\nPayout account reference: pa-1",
  });
});
