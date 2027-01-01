/**
 * The go-live moment: when the live Razorpay keys went in. A payment captured before it is practice money, and
 * practice money never pays an expert or a host organisation. See docs/finance/40-payouts/01-how-payouts-work.md.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";

/** The platform still took payments on test keys on this day, so an earlier moment is a typing mistake. */
const EARLIEST = new Date("2026-12-31T00:00:00+05:30");

/** A date, a time and a zone ("2027-01-10T18:00:00+05:30" or "…Z"); a value without a zone is refused. */
const goLiveSchema = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .refine((at) => at >= EARLIEST);

export type GoLive =
  { state: "unset" } | { state: "invalid" } | { state: "set"; at: Date };

export function readGoLive(): GoLive {
  const raw = process.env.PAYMENTS_LIVE_FROM?.trim();
  if (!raw) return { state: "unset" };
  const parsed = goLiveSchema.safeParse(raw);
  return parsed.success
    ? { state: "set", at: parsed.data }
    : { state: "invalid" };
}

/** What is wrong with the setting, by name: a wrong value always, a missing one once live payouts are on. */
export function goLiveProblem(): string | null {
  const { state } = readGoLive();
  if (state === "invalid") {
    return "PAYMENTS_LIVE_FROM (not a date and time with a zone, on or after 31 December 2026)";
  }
  return state === "unset" && ENABLE_LIVE_PAYOUTS ? "PAYMENTS_LIVE_FROM" : null;
}

const goLiveAt = (): Date | null => {
  const goLive = readGoLive();
  return goLive.state === "set" ? goLive.at : null;
};

/** Dated by its capture, or by its creation for a payment that has no capture time. */
export function dated(range: Prisma.DateTimeFilter): Prisma.PaymentWhereInput {
  return {
    OR: [{ capturedAt: range }, { capturedAt: null, createdAt: range }],
  };
}

/** Payments that are not practice money, for a count or a page; every payment while no moment is set. */
export function realPaymentWhere(): Prisma.PaymentWhereInput {
  const at = goLiveAt();
  return at ? dated({ gte: at }) : {};
}

/** Payments a payout may pay from: as {@link realPaymentWhere}, and none at all under a wrong value. */
export function payablePaymentWhere(): Prisma.PaymentWhereInput {
  return readGoLive().state === "invalid"
    ? { id: { in: [] } }
    : realPaymentWhere();
}

/** Practice payments; null while no moment is set. */
export function practicePaymentWhere(): Prisma.PaymentWhereInput | null {
  const at = goLiveAt();
  return at ? dated({ lt: at }) : null;
}

/** {@link practicePaymentWhere} on a row already read. */
export function isPracticePayment(payment: {
  capturedAt: Date | null;
  createdAt: Date;
}): boolean {
  const at = goLiveAt();
  return at !== null && (payment.capturedAt ?? payment.createdAt) < at;
}

/** {@link realPaymentWhere} as a condition on the "Payment" row joined as `alias`. */
export function realPaymentSql(alias: "p" | "pay"): Prisma.Sql {
  const at = goLiveAt();
  if (!at) return Prisma.sql`TRUE`;
  const p = Prisma.raw(alias);
  return Prisma.sql`COALESCE(${p}."capturedAt", ${p}."createdAt") >= ${at}::timestamptz`;
}
