import { expect, it } from "vitest";
import { payoutFailureLine } from "@/lib/dashboard/payout-failure-words";

const exhausted = {
  status: "FAILED",
  amountPaise: 400_000,
  failureClass: "TRANSIENT" as const,
  failureCode: "gateway_timeout",
  attempt: 3,
  completedBeforeReturn: false,
  retried: false,
  moneyWaiting: true,
  retryPossible: true,
};

it("a third transient failure promises the weekly payout only while one can pay the money", () => {
  expect(payoutFailureLine(exhausted)).toBe(
    "We tried three times to send your payout of ₹4,000 and the transfer didn't go through. The money is safe in your balance and will go out with the next weekly payout.",
  );
  expect(payoutFailureLine({ ...exhausted, retryPossible: false })).toBe(
    "We tried three times to send your payout of ₹4,000 and the transfer didn't go through.",
  );
});
