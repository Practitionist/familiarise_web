/**
 * The one row per payment that leaves a released seat's refund to a person
 * (`seat-share-unrecorded:<paymentId>`): the facts stored on it, and its
 * message, rendered from the payment's refunds as they stand when it is read.
 */
import { Prisma, RefundStatus } from "@prisma/client";
import { z } from "zod";

import type { PrismaLike, Tx } from "@/lib/prisma";
import { recordSystemEventsTx } from "@/lib/enterprise/system-events";
import {
  disputeAwaitsFigure,
  disputeReturnedPaise,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";
import { formatDateLabel } from "@/lib/time/display";
import { rupees } from "./owed-refund-failure";
import {
  SEAT_SHARE_UNRECORDED_PREFIX,
  type PaymentRefund,
} from "./refund-purpose";

/** Refunds that moved, or are moving, money. */
const LIVE_REFUND_STATUS_LIST: RefundStatus[] = [
  RefundStatus.SUCCEEDED,
  RefundStatus.PENDING,
];
export const LIVE_REFUND_STATUSES: ReadonlySet<string> = new Set(
  LIVE_REFUND_STATUS_LIST,
);

/** A refund that records no purpose and went through after the door that released the seat had read it as failed. */
const lateRefundSchema = z.object({
  refundPaise: z.number(),
  /** What the gateway said: the refund went through, or is in flight again. */
  live: z.enum(["processed", "pending"]),
  at: z.string(),
  /** What the release door refunded or stamped for the seat's undelivered sessions. */
  releasePaise: z.number(),
  /** The door's refund was still owed, so it was held for the person instead of sent. */
  held: z.boolean(),
});

/** What the row stores; `undeliveredPaise` is the release's own figure, absent on a late refund's row. */
export const seatShareRowSchema = z.object({
  paymentId: z.string(),
  appointmentId: z.string().nullable(),
  cause: z.string(),
  undeliveredPaise: z.number().optional(),
  bankFigurePaise: z.number(),
  balancePaise: z.number(),
  firstCause: z.string().optional(),
  firstParkedAt: z.string().optional(),
  late: lateRefundSchema.optional(),
});
export type SeatShareRow = z.infer<typeof seatShareRowSchema>;

/** The money the message reads: the payment's live refunds, the bank's figure and the refundable balance. */
type RowMoney = {
  refunds: readonly PaymentRefund[];
  bankFigurePaise: number;
  balancePaise: number;
};

/** The refunds of a payment as an operator row lists them. */
export const refundsLine = (refunds: readonly PaymentRefund[]) =>
  refunds
    .map(
      (r) =>
        `${rupees(Number(r.amountPaise))} under ${r.dedupeKey ?? "no key"}`,
    )
    .join("; ");

/** The row's text, from its stored facts and the money as it stands. */
export function seatShareRowMessage(row: SeatShareRow, money: RowMoney) {
  const figure =
    money.bankFigurePaise > 0
      ? ` The bank took ${rupees(money.bankFigurePaise)} on a dispute.`
      : "";
  const earlier = row.firstCause
    ? ` First parked by ${row.firstCause} at ${row.firstParkedAt ?? "an earlier release"}.`
    : "";
  const facts = `Refunded so far: ${refundsLine(money.refunds)}.`;
  const tail = `${figure} Refundable balance: ${rupees(money.balancePaise)}.${earlier} Work out what is still owed and refund it by hand.`;
  const { late } = row;
  if (late) {
    const on = formatDateLabel(new Date(late.at), { zone: LAUNCH_TIMEZONE });
    const went =
      late.live === "processed"
        ? `went through on ${on}`
        : `was back in flight at the gateway on ${on}`;
    const release = late.held
      ? `, so the ${rupees(late.releasePaise)} owed for the seat's undelivered sessions was held and not sent.`
      : `. ${rupees(late.releasePaise)} was already refunded for the seat's undelivered sessions.`;
    return `Payment ${row.paymentId}: a refund of ${rupees(late.refundPaise)} that had failed when the seat was released (${row.cause}) ${went} and records no purpose${release} ${facts}${tail}`;
  }
  return `Payment ${row.paymentId}: the seat was released (${row.cause}) and nothing was refunded for it, because a refund on this payment does not record what it paid for. ${facts} Undelivered when released: ${rupees(row.undeliveredPaise ?? 0)}.${tail}`;
}

/** What a parked row keeps of the first door that parked the payment. */
const firstParkSchema = z.object({
  cause: z.string(),
  firstCause: z.string().optional(),
  firstParkedAt: z.string().optional(),
});

export const seatShareRowKey = (paymentId: string) =>
  `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}`;

/**
 * Writes one row per payment, each with the refunds it was decided on. A row
 * that replaces an earlier one for its payment keeps the first door's cause and
 * time; nothing is preset.
 */
export async function recordSeatShareRowsTx(
  tx: Tx,
  rows: readonly {
    row: Omit<SeatShareRow, "firstCause" | "firstParkedAt">;
    refunds: readonly PaymentRefund[];
  }[],
): Promise<void> {
  if (rows.length === 0) return;
  const seen = await tx.systemEvent.findMany({
    where: {
      correlationId: { in: rows.map((r) => seatShareRowKey(r.row.paymentId)) },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, correlationId: true, context: true, createdAt: true },
  });
  const events = rows.map(({ row, refunds }) => {
    const correlationId = seatShareRowKey(row.paymentId);
    const firstRow = seen.find((e) => e.correlationId === correlationId);
    const first = firstRow ? firstParkSchema.safeParse(firstRow.context) : null;
    const stored: SeatShareRow =
      firstRow && first?.success
        ? {
            ...row,
            firstCause: first.data.firstCause ?? first.data.cause,
            firstParkedAt:
              first.data.firstParkedAt ?? firstRow.createdAt.toISOString(),
          }
        : row;
    return {
      category: "PAYMENT" as const,
      severity: "WARN" as const,
      message: seatShareRowMessage(stored, {
        refunds,
        bankFigurePaise: row.bankFigurePaise,
        balancePaise: row.balancePaise,
      }),
      context: stored,
      correlationId,
    };
  });
  // One row per payment: the rows replaced go in one statement, the new ones in another.
  if (seen.length > 0) {
    await tx.systemEvent.deleteMany({
      where: { id: { in: seen.map((e) => e.id) } },
    });
  }
  await recordSystemEventsTx(tx, events);
}

/** A payment's live refunds, the bank's recorded figure and its refundable balance, from one read of it. */
export function paymentMoney(payment: {
  amount: number | bigint;
  refunds: readonly {
    dedupeKey: string | null;
    amountPaise: number | bigint;
    status: string;
    metadata?: unknown;
  }[];
  disputes: readonly {
    amountPaise: number | bigint;
    status: string;
    deductedAmountPaise: number | bigint | null;
  }[];
}) {
  const refunds = payment.refunds.map((r) => ({
    dedupeKey: r.dedupeKey,
    amountPaise: Number(r.amountPaise),
    status: r.status,
    metadata: r.metadata ?? null,
  }));
  const disputes = payment.disputes.map((d) => ({
    amountPaise: Number(d.amountPaise),
    status: d.status,
    deductedAmountPaise:
      d.deductedAmountPaise === null ? null : Number(d.deductedAmountPaise),
  }));
  return {
    refunds,
    bankFigurePaise: disputes
      .filter((d) => !disputeAwaitsFigure(d))
      .reduce((sum, d) => sum + disputeReturnedPaise(d), 0),
    balancePaise: refundableBalancePaise(Number(payment.amount), {
      refunds,
      disputes,
    }),
  };
}

/** The payment's columns {@link paymentMoney} reads, with its live refunds oldest first. */
export const PAYMENT_MONEY_SELECT = {
  amount: true,
  refunds: {
    where: { status: { in: LIVE_REFUND_STATUS_LIST } },
    orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
    select: {
      id: true,
      dedupeKey: true,
      amountPaise: true,
      status: true,
      metadata: true,
      createdAt: true,
    },
  },
  disputes: {
    select: { amountPaise: true, status: true, deductedAmountPaise: true },
  },
} satisfies Prisma.PaymentSelect;

/**
 * Each listed row's message with the refunds, the bank's figure and the
 * balance read now, in one statement whatever the count; a row whose facts
 * do not parse keeps its stored message.
 */
export async function liveSeatShareMessages(
  db: PrismaLike,
  events: readonly { correlationId: string | null; context: unknown }[],
): Promise<Map<string, string>> {
  const rows = new Map<string, SeatShareRow>();
  for (const e of events) {
    if (!e.correlationId?.startsWith(SEAT_SHARE_UNRECORDED_PREFIX)) continue;
    const parsed = seatShareRowSchema.safeParse(e.context);
    if (parsed.success) rows.set(e.correlationId, parsed.data);
  }
  if (rows.size === 0) return new Map();
  const payments = await db.payment.findMany({
    where: { id: { in: [...rows.values()].map((r) => r.paymentId) } },
    relationLoadStrategy: "join",
    select: { id: true, ...PAYMENT_MONEY_SELECT },
  });
  const messages = new Map<string, string>();
  for (const [correlationId, row] of rows) {
    const payment = payments.find((p) => p.id === row.paymentId);
    if (!payment) continue;
    messages.set(
      correlationId,
      seatShareRowMessage(row, paymentMoney(payment)),
    );
  }
  return messages;
}
