/**
 * The go-live moment: when the live Razorpay keys went in. A payment captured before it is practice money: it pays
 * nobody, gets no tax document and earns no credit. See docs/finance/40-payouts/11-practice-money-and-the-go-live-moment.md.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { collectionsAreLive } from "@/lib/payments/core/razorpay-key-mode";

/** The platform still took payments on test keys on this day, so an earlier moment is a typing mistake. */
const EARLIEST = new Date("2026-12-31T00:00:00+05:30");

/**
 * A date, a time and a zone ("2027-01-10T18:00:00+05:30" or "…Z"); a value without a zone is refused, and so is a part
 * of a second, because the gateway dates a payment by whole ones.
 */
const goLiveSchema = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .refine((at) => at >= EARLIEST && at.getMilliseconds() === 0);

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

/** The moment once it has passed. What ends practice money waits for it: the setting is made shortly before. */
export function passedGoLive(now: Date = new Date()): Date | null {
  const at = goLiveAt();
  return at && now >= at ? at : null;
}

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

/**
 * What a tax document would be for. Until the moment is set every sale is a test, but not once live collection keys
 * are in: then, and under a wrong value, none can be judged, so no document is made or numbered.
 */
export type SaleKind = "REAL" | "TEST" | "UNDECIDED";

export function saleKindAt(at: Date): SaleKind {
  const goLive = readGoLive();
  if (goLive.state === "set") return at >= goLive.at ? "REAL" : "TEST";
  return goLive.state === "invalid" || collectionsAreLive()
    ? "UNDECIDED"
    : "TEST";
}

/** {@link saleKindAt} of a payment, dated by its capture. */
export const saleKind = (payment: {
  capturedAt: Date | null;
  createdAt: Date;
}): SaleKind => saleKindAt(payment.capturedAt ?? payment.createdAt);

/** The payments whose {@link saleKind} is REAL. */
export function taxablePaymentWhere(): Prisma.PaymentWhereInput {
  return readGoLive().state === "set" ? realPaymentWhere() : { id: { in: [] } };
}

/** For the jobs that make tax documents: they fail while no sale can be judged, so a missing invoice is never silent. */
export function assertSalesCanBeJudged(): void {
  if (saleKindAt(new Date()) !== "UNDECIDED") return;
  throw new Error(
    "PAYMENTS_LIVE_FROM is missing or wrong while it is needed: a test sale can't be told from a real one",
  );
}
