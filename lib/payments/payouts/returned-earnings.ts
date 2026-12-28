/**
 * What a payout that paid nobody hands back. A share whose session was ruled not held while the bank had it lost its
 * date then, so it waits PENDING instead of going to the next batch; a share the platform had left with its payee
 * is taken back now, because the bank no longer has it. The caller has moved the payout by compare-and-set.
 */
import { EarningStatus } from "@prisma/client";

import { EARNINGS_HOLDING_MISS } from "@/lib/booking/misses";
import type { Tx } from "@/lib/prisma";
import {
  applyCappedEarningReversal,
  applyCappedOrgEarningReversal,
} from "./earning-reversal-cas";
import { postKeptPayReturned, readKeptPay } from "./kept-pay";

/** No date, or one still ahead: its session does not stand, or was dated again. */
const undated = (now: Date) => [
  { holdUntilAt: null },
  { holdUntilAt: { gt: now } },
];
/** A share of a whole booking keeps its date, and a session still to be made up or refunded holds it. */
const HELD_BY_MISS = {
  payment: { appointment: { occurrences: { some: EARNINGS_HOLDING_MISS } } },
};

/** The shares still `from` on an expert payout that failed (BATCHED) or came back after it completed (PAID). */
export async function returnExpertShares(
  tx: Tx,
  payoutId: string,
  from: "BATCHED" | "PAID" = "BATCHED",
): Promise<void> {
  const rows = await tx.expertEarnings.findMany({
    where: { payoutId, status: from },
    select: { id: true, paymentId: true, expertProfileId: true },
  });
  const back = {
    payoutId: null,
    releasedFromPayoutId: payoutId,
    ...(from === "PAID" ? { paidAt: null } : {}),
  };
  const linked = { payoutId, status: from };
  await tx.expertEarnings.updateMany({
    where: {
      ...linked,
      OR: [
        { cycleOrdinal: { not: null }, OR: undated(new Date()) },
        { cycleOrdinal: null, ...HELD_BY_MISS },
      ],
    },
    data: { ...back, status: EarningStatus.PENDING },
  });
  await tx.expertEarnings.updateMany({
    where: linked,
    data: { ...back, status: EarningStatus.READY },
  });
  const kept = await readKeptPay(tx, [
    ...new Set(rows.map((r) => r.paymentId)),
  ]);
  for (const k of kept) {
    const row = rows.find((r) => r.id === k.shareId);
    if (!row) continue;
    const share = await tx.expertEarnings.findUniqueOrThrow({
      where: { id: row.id },
      select: {
        id: true,
        expertSharePaise: true,
        refundedSharePaise: true,
        status: true,
      },
    });
    const { reversedPaise } = await applyCappedEarningReversal(
      tx,
      share,
      k.paise,
      { cause: "REFUND", refundId: k.refundId },
    );
    await postKeptPayReturned(
      tx,
      k,
      { kind: "EXPERT_PAYABLE", expertProfileId: row.expertProfileId },
      reversedPaise,
    );
  }
}

/** {@link returnExpertShares} on the organisation rail. */
export async function returnOrgShares(
  tx: Tx,
  payoutId: string,
  from: "BATCHED" | "PAID" = "BATCHED",
): Promise<void> {
  const rows = await tx.organizationEarnings.findMany({
    where: { orgPayoutId: payoutId, status: from },
    select: { id: true, paymentId: true, organizationId: true },
  });
  const back = {
    orgPayoutId: null,
    ...(from === "BATCHED" ? { releasedFromPayoutId: payoutId } : {}),
  };
  const linked = { orgPayoutId: payoutId, status: from };
  await tx.organizationEarnings.updateMany({
    where: { ...linked, OR: [...undated(new Date()), HELD_BY_MISS] },
    data: { ...back, status: EarningStatus.PENDING },
  });
  await tx.organizationEarnings.updateMany({
    where: linked,
    data: { ...back, status: EarningStatus.READY },
  });
  const kept = await readKeptPay(tx, [
    ...new Set(rows.map((r) => r.paymentId)),
  ]);
  for (const k of kept) {
    const row = rows.find((r) => r.id === k.shareId);
    if (!row) continue;
    const share = await tx.organizationEarnings.findUniqueOrThrow({
      where: { id: row.id },
      select: {
        id: true,
        orgSharePaise: true,
        refundedAmountPaise: true,
        status: true,
      },
    });
    const { reversedPaise } = await applyCappedOrgEarningReversal(
      tx,
      share,
      k.paise,
    );
    await postKeptPayReturned(
      tx,
      k,
      { kind: "ORG_PAYABLE", organizationId: row.organizationId },
      reversedPaise,
    );
  }
}
