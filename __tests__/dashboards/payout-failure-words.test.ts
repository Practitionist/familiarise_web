import { expect, it } from "vitest";
import {
  payoutFailureLine,
  returnedMoneySentMessage,
} from "@/lib/dashboard/payout-failure-words";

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
  earlierAccount: false,
};

it("a third transient failure promises the weekly payout only while one can pay the money", () => {
  expect(payoutFailureLine(exhausted)).toBe(
    "We tried three times to send your payout of ₹4,000 and the transfer didn't go through. The money is safe in your balance and will go out with the next weekly payout.",
  );
  expect(payoutFailureLine({ ...exhausted, retryPossible: false })).toBe(
    "We tried three times to send your payout of ₹4,000 and the transfer didn't go through.",
  );
});

it("money sent back is called what it is, however it had reached us: from a payout or by bank transfer", () => {
  expect(returnedMoneySentMessage(120_000, false)).toBe(
    "We sent you ₹1,200 by bank transfer: money you had already paid us that is no longer owed.",
  );
  expect(returnedMoneySentMessage(120_000, true)).toBe(
    "We sent your organisation ₹1,200 by bank transfer: money your organisation had already paid us that is no longer owed.",
  );
});
