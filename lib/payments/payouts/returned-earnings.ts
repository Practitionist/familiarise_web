/**
 * What a payout that paid nobody hands back. A share whose session was ruled not held while the bank had it lost its
 * date then, so it waits PENDING instead of going to the next batch; a share the platform had left with its payee
 * is taken back now, because the bank no longer has it. The caller has moved the payout by compare-and-set.
 */
import { EarningStatus, type Prisma } from "@prisma/client";

import { EARNINGS_HOLDING_MISS } from "@/lib/booking/misses";
import { GOODWILL_NAME_PREFIX } from "@/lib/payments/operations/platform-miss";
import type { Tx } from "@/lib/prisma";
import {
  applyCappedEarningReversal,
  applyCappedOrgEarningReversal,
} from "./earning-reversal-cas";
import {
  endKeptPayAgain,
  type KeptPay,
  postKeptPayReturned,
  readKeptPay,
} from "./kept-pay";
import { endSessionPay } from "./session-pay";

type From = "BATCHED" | "PAID";

/** What says whether a share still stands: its date, and for a share of a whole booking a session still to be made up or refunded. */
const STANDING_SELECT = {
  id: true,
  paymentId: true,
  cycleOrdinal: true,
  holdUntilAt: true,
  payment: {
    select: {
      appointment: {
        select: {
          occurrences: {
            where: EARNINGS_HOLDING_MISS,
            select: { id: true },
            take: 1,
          },
        },
      },
    },
  },
} satisfies Prisma.ExpertEarningsSelect & Prisma.OrganizationEarningsSelect;

const stands = (row: {
  cycleOrdinal: number | null;
  holdUntilAt: Date | null;
  payment: { appointment: { occurrences: unknown[] } | null };
}): boolean =>
  row.holdUntilAt !== null &&
  row.holdUntilAt <= new Date() &&
  (row.cycleOrdinal !== null || !row.payment.appointment?.occurrences.length);

/** What the platform had left with the payee of these shares. */
const keptOn = async (
  tx: Tx,
  rows: readonly { id: string; paymentId: string }[],
): Promise<KeptPay[]> => {
  const kept = await readKeptPay(tx, [
    ...new Set(rows.map((r) => r.paymentId)),
  ]);
  return kept.filter((k) => rows.some((r) => r.id === k.shareId));
};

/** The shares still `from` on an expert payout that failed (BATCHED) or came back after it completed (PAID). */
export async function returnExpertShares(
  tx: Tx,
  payoutId: string,
  from: From = "BATCHED",
): Promise<void> {
  const linked = { payoutId, status: from };
  const rows = await tx.expertEarnings.findMany({
    relationLoadStrategy: "join",
    where: linked,
    select: { ...STANDING_SELECT, expertProfileId: true },
  });
  const back = {
    payoutId: null,
    releasedFromPayoutId: payoutId,
    ...(from === "PAID" ? { paidAt: null } : {}),
  };
  const fallen = rows.filter((r) => !stands(r)).map((r) => r.id);
  if (fallen.length > 0) {
    await tx.expertEarnings.updateMany({
      where: { id: { in: fallen }, ...linked },
      data: { ...back, status: EarningStatus.PENDING },
    });
  }
  await tx.expertEarnings.updateMany({
    where: linked,
    data: { ...back, status: EarningStatus.READY },
  });
  for (const kept of await keptOn(tx, rows)) {
    const share = await tx.expertEarnings.findUniqueOrThrow({
      where: { id: kept.shareId },
      select: {
        id: true,
        expertProfileId: true,
        expertSharePaise: true,
        refundedSharePaise: true,
        status: true,
      },
    });
    const { reversedPaise } = await applyCappedEarningReversal(
      tx,
      share,
      kept.paise,
      kept.name.startsWith(GOODWILL_NAME_PREFIX)
        ? { cause: "GOODWILL_COVERED" }
        : { cause: "REFUND", refundId: kept.name },
    );
    await postKeptPayReturned(
      tx,
      kept,
      { kind: "EXPERT_PAYABLE", expertProfileId: share.expertProfileId },
      reversedPaise,
      payoutId,
    );
  }
  if (from === "PAID") {
    await endKeptPayAgain(tx, payoutId, await endSessionPay(tx, payoutId));
  }
}

/** {@link returnExpertShares} on the organisation rail. */
export async function returnOrgShares(
  tx: Tx,
  payoutId: string,
  from: From = "BATCHED",
): Promise<void> {
  const linked = { orgPayoutId: payoutId, status: from };
  const rows = await tx.organizationEarnings.findMany({
    relationLoadStrategy: "join",
    where: linked,
    select: STANDING_SELECT,
  });
  const back = {
    orgPayoutId: null,
    ...(from === "BATCHED" ? { releasedFromPayoutId: payoutId } : {}),
  };
  const fallen = rows.filter((r) => !stands(r)).map((r) => r.id);
  if (fallen.length > 0) {
    await tx.organizationEarnings.updateMany({
      where: { id: { in: fallen }, ...linked },
      data: { ...back, status: EarningStatus.PENDING },
    });
  }
  await tx.organizationEarnings.updateMany({
    where: linked,
    data: { ...back, status: EarningStatus.READY },
  });
  for (const kept of await keptOn(tx, rows)) {
    const share = await tx.organizationEarnings.findUniqueOrThrow({
      where: { id: kept.shareId },
      select: {
        id: true,
        organizationId: true,
        orgSharePaise: true,
        refundedAmountPaise: true,
        status: true,
      },
    });
    const { reversedPaise } = await applyCappedOrgEarningReversal(
      tx,
      share,
      kept.paise,
    );
    await postKeptPayReturned(
      tx,
      kept,
      { kind: "ORG_PAYABLE", organizationId: share.organizationId },
      reversedPaise,
      payoutId,
    );
  }
  if (from === "PAID") {
    await endKeptPayAgain(tx, payoutId, await endSessionPay(tx, payoutId));
  }
}
