/** An expert's own class whose sessions were held and their pay sent to the bank, and a session of it that is ruled not held and never made up. Import `harness-payout-mock-setup` first. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { outstandingClawbackPaise } from "../../../lib/payments/payouts/clawback-recovery";
import { runReconcileLedgers } from "../../../scripts/reconcile/reconcile-ledgers";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { seedHost } from "./harness";
import { sweepOwed } from "./harness-ban";
import {
  type ClassWithSeat,
  DAY_MS,
  rulesHeld,
  soloClassWithSeat,
} from "./harness-class-pay";
import {
  deliverCompletion,
  mintApproved,
  payoutOf,
  seedVerifiedAccount,
  send,
} from "./harness-payout-failures";
import { razorpayX } from "./harness-payout-mocks";

export const PRICE = 600_000;
export const UNIT = 150_000;
/** One session's share of the expert. */
export const SHARE = 120_000;

export type SoloWorld = Awaited<ReturnType<typeof soloClassWithSeat>>;

/** The expert's own class, sessions 1 to `held` held and their pay sent a month ago; `paid` leaves it completed. */
export async function paySent(held: number, paid = true, price = PRICE) {
  const host = await seedHost();
  await seedVerifiedAccount(host.expertProfileId);
  const w = await soloClassWithSeat(host, price);
  for (let n = 1; n <= held; n += 1) await rulesHeld(w.cls, n);
  await releaseEarningsFromHold();
  const payout = await mintApproved(host.expertProfileId);
  const providerPayoutId = await send(payout.id, razorpayX.createPayout);
  if (paid) await deliverCompletion(providerPayoutId);
  const sentAt = new Date(Date.now() - 30 * DAY_MS);
  await prisma.expertPayout.update({
    where: { id: payout.id },
    data: { sendStartedAt: sentAt, ...(paid ? { processedAt: sentAt } : {}) },
  });
  return { ...w, payout, providerPayoutId };
}

/** The class gives no make-up for the session in its fourteen days, so each seat is refunded for it. */
export async function noMakeUp(
  w: Pick<ClassWithSeat, "cls" | "seat">,
  number: number,
) {
  const missedAt = new Date(Date.now() - 20 * DAY_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: w.cls.occurrenceIds[number - 1] },
    data: {
      voidedAt: missedAt,
      outcomeAt: missedAt,
      outcomeConfirmedAt: missedAt,
    },
  });
  await settleCancelledSessions();
  await sweepOwed(w.seat.paymentId);
}

type Accounts = "PLATFORM_GOODWILL" | "EXPERT_PAYABLE" | "ORG_PAYABLE";

/** What stands on one account for a sale and its payout, debits positive. */
export async function standing(
  kind: Accounts,
  of: { paymentId: string; payoutId: string },
) {
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      account: { kind },
      transaction: {
        OR: [{ paymentId: of.paymentId }, { payoutId: of.payoutId }],
      },
    },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum + (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise),
    0,
  );
}

/** Who holds what of an expert's payout: its status, their debt, the platform's cost of the sale and what is still owed to them. */
export async function expertBooks(w: {
  host: { expertProfileId: string };
  seat: { paymentId: string };
  payout: { id: string };
}) {
  const of = { paymentId: w.seat.paymentId, payoutId: w.payout.id };
  return {
    status: (await payoutOf(w.payout.id)).status,
    owes: await outstandingClawbackPaise(prisma, {
      rail: "EXPERT",
      expertProfileId: w.host.expertProfileId,
    }),
    borneByPlatform: await standing("PLATFORM_GOODWILL", of),
    stillOwedToExpert: -(await standing("EXPERT_PAYABLE", of)) || 0,
  };
}

/** What the ledger audit reports about one sale and its payout. Its own scope makes it run now, never answer today's stored verdict. */
export async function auditFindings(of: {
  paymentId: string;
  payoutId?: string;
}) {
  const opts = { scope: `db-tier-${randomUUID()}` };
  let report = await runReconcileLedgers(opts);
  while (report.summary.status === "RUNNING") {
    report = await runReconcileLedgers(opts);
  }
  return report.findings.filter(
    (f) =>
      f.paymentId === of.paymentId ||
      (of.payoutId !== undefined && f.payoutId === of.payoutId),
  );
}
