import { z } from "zod";

import { BANK_REFERENCE } from "@/lib/backoffice/bank-reference";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { needsTypedConfirm, TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

/** What a door that records a bank transfer an admin already made is told of it. */
export const sentTransferShape = {
  amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  bankReference: z
    .string()
    .trim()
    .regex(
      BANK_REFERENCE,
      "bankReference is the bank's reference (UTR): 6 to 35 letters and digits.",
    ),
  sentOn: z.string().date(),
  ...typedConfirmShape,
};

/** The typed word from ₹10,000, the operator's money budget, and a day that has come. */
export async function assertSentTransfer(
  sent: { amountPaise: number; sentOn: string; confirm?: string },
  actorUserId: string,
): Promise<void> {
  assertTypedConfirm(
    sent.confirm,
    TYPED_CONFIRM_WORDS.pay,
    needsTypedConfirm(sent.amountPaise),
  );
  await assertMoneyOpsBudget(actorUserId);
  if (new Date(`${sent.sentOn}T00:00:00Z`) > new Date()) {
    throw new OpsRefusal(
      "SENT_IN_FUTURE",
      "The date you sent it cannot be in the future.",
      400,
    );
  }
}
