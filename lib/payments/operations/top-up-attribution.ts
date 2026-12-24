/**
 * Which held top-ups an operator's hand refund paid, recorded on its Refund row
 * when it is written, and read back by a released seat's share.
 */
import { RefundStatus } from "@prisma/client";
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import { refundPaidForPaise } from "@/lib/booking/class-series";
import {
  namesSameObligation,
  readSessionShare,
  sessionKeyOccurrence,
} from "@/lib/booking/session-number-refunds";
import type {
  HandSettledOwed,
  PaidSessionPart,
  PaidTopUp,
} from "@/schemas/refund-metadata";
import { RefundValidationError } from "./refund";
import { owedKeyBase } from "./owed-refund-failure";
import type { OwedMarkerInput } from "./refund-owed";
import { topUpDoorKey } from "./top-up-record";

/** The event that settles a held top-up inside a released seat's figure, whole or in part, keyed `top-up-settled:<the top-up's event key>`. */
export const TOP_UP_SETTLED_PREFIX = "top-up-settled:";

/** The event that takes a dispute's return off a held top-up, keyed `top-up-netted:<the top-up's event key>:<the dispute's row id>`. */
export const TOP_UP_NETTED_PREFIX = "top-up-netted:";

/** What a door that lost the owed-marker stamp recorded: the top-up it could not add. */
export const owedHeldContextSchema = z.object({
  paymentId: z.string(),
  heldKey: z.string(),
  owedPaise: z.number().positive(),
});

/** What a settling event recorded: how much of the top-up the seat's figure took in, and what stayed owed under it. */
export const topUpSettledContextSchema = z.object({
  settledPaise: z.number().positive(),
  leftPaise: z.number().nonnegative().default(0),
});

/** What a netting event recorded: the top-up it came off, and by how much. */
export const topUpNettedContextSchema = z.object({
  ref: z.string(),
  nettedPaise: z.number().positive(),
});

/** What a held top-up still owes by recorded payments only: what refunds paid of its door key ({@link refundPaidForPaise}), less settlements and netting. */
async function recordedTopUpUnpaidPaise(
  tx: Pick<Tx, "systemEvent" | "refund">,
  paymentId: string,
  ref: string,
  doorKey: string,
): Promise<number> {
  const opened = await tx.systemEvent.findFirst({
    where: { category: "PAYMENT", correlationId: ref },
    orderBy: { createdAt: "asc" },
    select: { context: true },
  });
  const held = owedHeldContextSchema.safeParse(opened?.context);
  if (!held.success || held.data.paymentId !== paymentId) return 0;
  const settlements = (
    await tx.systemEvent.findMany({
      where: {
        category: "PAYMENT",
        correlationId: `${TOP_UP_SETTLED_PREFIX}${ref}`,
      },
      select: { context: true },
    })
  ).map((e) => topUpSettledContextSchema.safeParse(e.context).data);
  if (settlements.some((s) => !s || s.leftPaise === 0)) return 0;
  const settledPaise = settlements.reduce(
    (sum, s) => sum + (s?.settledPaise ?? 0),
    0,
  );
  const nettings = await tx.systemEvent.findMany({
    where: {
      category: "PAYMENT",
      correlationId: { startsWith: `${TOP_UP_NETTED_PREFIX}${ref}:` },
    },
    select: { correlationId: true, context: true },
  });
  const netted = new Map<string, number>();
  for (const e of nettings) {
    const ctx = topUpNettedContextSchema.safeParse(e.context);
    if (e.correlationId && ctx.success && !netted.has(e.correlationId)) {
      netted.set(e.correlationId, ctx.data.nettedPaise);
    }
  }
  const refunds = await tx.refund.findMany({
    where: {
      paymentId,
      status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
    },
    select: { dedupeKey: true, amountPaise: true, metadata: true },
  });
  const paid = refunds.reduce(
    (sum, r) =>
      sum +
      refundPaidForPaise(
        r,
        paymentId,
        (key) => owedKeyBase(key) === owedKeyBase(doorKey),
      ),
    0,
  );
  const nettedPaise = [...netted.values()].reduce((a, b) => a + b, 0);
  return Math.max(0, held.data.owedPaise - settledPaise - nettedPaise - paid);
}

/**
 * The top-up an operator's hand refund pays, written beside `settledOwed`: what
 * is left of the refund after the owed refund it settled first. Refused when
 * that is more than the named top-up still owes. Nothing when it names no
 * top-up of this payment.
 */
export async function paysTopUpsTx(
  tx: Pick<Tx, "systemEvent" | "refund">,
  paymentId: string,
  input: OwedMarkerInput,
  args: { handPaise: number; settled: HandSettledOwed | null },
): Promise<PaidTopUp[] | null> {
  const ref = input.settlesOwedByHand ? input.paysTopUp : undefined;
  const doorKey = ref ? topUpDoorKey(ref, paymentId) : null;
  if (!ref || !doorKey) return null;
  const paise = args.handPaise - (args.settled?.settledPaise ?? 0);
  if (paise <= 0) return null;
  const { settled } = args;
  const settledOfIt =
    settled && owedKeyBase(settled.key) === owedKeyBase(doorKey)
      ? settled.settledPaise
      : 0;
  const unpaid = await recordedTopUpUnpaidPaise(tx, paymentId, ref, doorKey);
  if (paise > unpaid - settledOfIt) {
    throw new RefundValidationError(
      "What this top-up still owes has changed. Open the refund again.",
      "REFUND_QUOTE_CHANGED",
    );
  }
  return [{ ref, paise }];
}

/**
 * The part of one class session's price an operator's hand refund pays,
 * recorded beside `settledOwed`: what is left of the refund after the owed
 * refund it settled first. Refused unless it leaves some of the session owed: a
 * refund that settles the session goes under the session's own key.
 */
export async function paysSessionTx(
  tx: Tx,
  paymentId: string,
  key: string | undefined,
  args: { handPaise: number; settled: HandSettledOwed | null },
): Promise<PaidSessionPart | null> {
  if (!key) return null;
  const paise = args.handPaise - (args.settled?.settledPaise ?? 0);
  if (paise <= 0) return null;
  const occurrence = await tx.appointmentOccurrence.findUnique({
    where: { id: sessionKeyOccurrence(key, paymentId) ?? "" },
    select: { appointmentId: true, ordinal: true },
  });
  const share =
    occurrence && (await readSessionShare(tx, { ...occurrence, paymentId }));
  // The share is read with no marker left, so what this refund settled of the same session still counts here.
  const settledOfIt =
    args.settled &&
    (await namesSameObligation(tx, paymentId, key, args.settled.key))
      ? args.settled.settledPaise
      : 0;
  if (!share || paise >= share.outstandingPaise - settledOfIt) {
    throw new RefundValidationError(
      "What this session still owes has changed. Open the refund again.",
      "SESSION_ALREADY_REFUNDED",
    );
  }
  return { key, paise };
}
