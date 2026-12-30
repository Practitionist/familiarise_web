/**
 * Holds a STAFF refund to the limits before anything changes: under the member's and the booking's refund locks it is priced, refused
 * above a limit, and reserved on the door's audit row. The door frees both once that row is final, and an outcome
 * nobody knows keeps them and the reservation, so no parallel or later refund slips past. ADMIN is not held.
 */
import prisma from "@/lib/prisma";
import {
  assertBoundedRefund,
  lockStaffRefunds,
  type MoneyActor,
  type RefundCharge,
} from "@/lib/support/money-policy";
import {
  STAFF_REFUND_PER_PAYMENT_PAISE,
  STAFF_REFUND_ROLLING_PAISE,
} from "@/lib/support/staff-refund-limits";
import { UserRoleEnum } from "@/schemas/user";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";
import type { OpsActor, RecordOpsIntent } from "./ops-action-log";
import { OpsRefusal } from "./ops-refusal-error";

export const refundTotalPaise = (charges: readonly RefundCharge[]): number =>
  charges.reduce((sum, charge) => sum + charge.newPaise, 0);

export const moneyActorOf = (actor: OpsActor): MoneyActor => ({
  userId: actor.userId,
  role: UserRoleEnum.parse(actor.role),
});

/** Prices a gateway door's refund under the locks and writes a STAFF reservation on its REQUESTED row; `release` frees them. */
export async function reserveStaffRefund(
  door: {
    actor: MoneyActor;
    bookingRef: string;
    recordIntent: RecordOpsIntent;
  },
  price: () => Promise<RefundCharge[]>,
): Promise<{ charges: RefundCharge[]; release: () => Promise<void> }> {
  const release = await lockStaffRefunds(door.actor, door.bookingRef);
  try {
    const charges = await price();
    await assertBoundedRefund(prisma, door.actor, charges);
    if (door.actor.role === "STAFF") {
      await door.recordIntent({ reservedPaise: refundTotalPaise(charges) });
    }
    return { charges, release };
  } catch (error) {
    await release();
    throw error;
  }
}

const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

const DECISION_REFUSAL: Readonly<Record<string, string>> = {
  ADMIN_REQUIRED: `This can refund more than ${rupees(STAFF_REFUND_PER_PAYMENT_PAISE)} on one payment, counting what is already refunded or due back on it, or change the expert's pay by more than that. Nothing was changed. An admin can decide it.`,
  STAFF_DAILY_LIMIT: `This would take your refunds and pay corrections past ${rupees(STAFF_REFUND_ROLLING_PAISE)} in 24 hours. Nothing was changed. An admin can decide it.`,
};

/** A limit's refusal in the words of a decision that refunds, under the same code. */
export function inDecisionWords(error: unknown): unknown {
  const words =
    error instanceof OpsRefusal ? DECISION_REFUSAL[error.code] : undefined;
  return error instanceof OpsRefusal && words
    ? new OpsRefusal(error.code, words, error.httpStatus)
    : error;
}
