/**
 * Which held top-ups an operator's hand refund paid, recorded on its Refund row
 * when it is written, and read back by a released seat's share.
 */
import { RefundStatus } from "@prisma/client";
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import { OWED_ALREADY_HELD_PREFIX } from "@/lib/payments/payouts/earnings-holds";
import {
  handSettledOwedSchema,
  type HandSettledOwed,
} from "./owed-refund-failure";
import type { OwedMarkerInput } from "./refund-owed";

/** The event that settles a held top-up inside a released seat's share, keyed `top-up-settled:<the top-up's event key>`. */
export const TOP_UP_SETTLED_PREFIX = "top-up-settled:";

/** The event that takes a dispute's return off a held top-up, keyed `top-up-netted:<the top-up's event key>:<the dispute's row id>`. */
export const TOP_UP_NETTED_PREFIX = "top-up-netted:";

/** What a door that lost the owed-marker stamp recorded: the top-up it could not add. */
export const owedHeldContextSchema = z.object({
  paymentId: z.string(),
  heldKey: z.string(),
  owedPaise: z.number().positive(),
});

/** What a netting event recorded: the top-up it came off, and by how much. */
export const topUpNettedContextSchema = z.object({
  ref: z.string(),
  nettedPaise: z.number().positive(),
});

const paidTopUpSchema = z.object({
  ref: z.string().min(1),
  paise: z.number().int().positive(),
});
export type PaidTopUp = z.infer<typeof paidTopUpSchema>;

/** A hand refund's metadata as recorded: the owed refund it settled first, and the held top-ups it paid. */
export const handRefundPaidSchema = z.object({
  settledOwed: handSettledOwedSchema
    .pick({ key: true, settledPaise: true })
    .optional(),
  paysTopUps: z.array(paidTopUpSchema).optional(),
});

/** The door key a top-up was held for: the key of the refund that lost the owed marker. */
export const topUpDoorKey = (ref: string, paymentId: string): string | null => {
  const prefix = `${OWED_ALREADY_HELD_PREFIX}${paymentId}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
};

/** What a held top-up still owes by recorded payments only: refunds under its door key and hand refunds that named it, less settlements and netting. */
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
  const settled = await tx.systemEvent.findFirst({
    where: {
      category: "PAYMENT",
      correlationId: `${TOP_UP_SETTLED_PREFIX}${ref}`,
    },
    select: { id: true },
  });
  if (settled) return 0;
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
  let paid = 0;
  for (const r of refunds) {
    if (r.dedupeKey === doorKey) {
      paid += Number(r.amountPaise);
      continue;
    }
    const meta = handRefundPaidSchema.safeParse(r.metadata);
    for (const t of meta.success ? (meta.data.paysTopUps ?? []) : []) {
      if (t.ref === ref) paid += t.paise;
    }
  }
  const nettedPaise = [...netted.values()].reduce((a, b) => a + b, 0);
  return Math.max(0, held.data.owedPaise - nettedPaise - paid);
}

/**
 * The top-up an operator's hand refund pays, written beside `settledOwed`: what
 * is left of the refund after the owed refund it settled first, at most what
 * the named top-up still owes. Nothing when it names no top-up of this payment.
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
  const left = args.handPaise - (args.settled?.settledPaise ?? 0);
  if (left <= 0) return null;
  const paise = Math.min(
    left,
    await recordedTopUpUnpaidPaise(tx, paymentId, ref, doorKey),
  );
  return paise > 0 ? [{ ref, paise }] : null;
}
