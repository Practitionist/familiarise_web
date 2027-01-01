/**
 * Money the bank took twice: the gateway owes it back until a person records that it came back or gives it up.
 * The journal is the only record of what is open; `ref` is the key of the operator item raised with it.
 */
import type { PrismaLike, Tx } from "@/lib/prisma";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import {
  LedgerReplayConflictError,
  ledgerAccountId,
  postLedgerTxn,
  type AccountRef,
} from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";

const OPENED_PREFIX = "gateway-receivable:";
const SETTLED_PREFIX = "gateway-receivable-settled:";
const RECEIVABLE: AccountRef = { kind: "GATEWAY_RECEIVABLE" };

export const gatewayReceivableKey = (ref: string) => `${OPENED_PREFIX}${ref}`;

export type GatewayReceivableOutcome = "RECOVERED" | "WRITTEN_OFF";

/** Books cash that left the gateway and no sale, refund or loss accounts for: `Dr GATEWAY_RECEIVABLE / Cr GATEWAY_CLEARING`. */
export async function openGatewayReceivable(
  tx: Tx,
  item: { ref: string; amountPaise: number; paymentId?: string | null },
): Promise<void> {
  if (item.amountPaise <= 0) return;
  await postLedgerTxn(tx, {
    idempotencyKey: gatewayReceivableKey(item.ref),
    kind: "GATEWAY_RECEIVABLE",
    paymentId: item.paymentId ?? null,
    description: "Taken twice by the bank: owed back by the gateway",
    postings: [
      {
        account: RECEIVABLE,
        direction: "DEBIT",
        amountPaise: item.amountPaise,
      },
      {
        account: gatewayCashAccount(),
        direction: "CREDIT",
        amountPaise: item.amountPaise,
      },
    ],
  });
}

/** What the gateway owes back, by `ref`: paise still open, 0 once settled. A ref never booked is absent. */
export async function gatewayReceivables(
  db: PrismaLike,
): Promise<Map<string, number>> {
  const entries = await db.ledgerEntry.findMany({
    where: { accountId: ledgerAccountId(RECEIVABLE) },
    select: {
      direction: true,
      amountPaise: true,
      transaction: { select: { idempotencyKey: true } },
    },
  });
  const open = new Map<string, number>();
  for (const e of entries) {
    const key = e.transaction.idempotencyKey;
    const ref = key.startsWith(SETTLED_PREFIX)
      ? key.slice(SETTLED_PREFIX.length)
      : key.slice(OPENED_PREFIX.length);
    const paise = sumPaise(e.amountPaise);
    open.set(
      ref,
      (open.get(ref) ?? 0) + (e.direction === "DEBIT" ? paise : -paise),
    );
  }
  return open;
}

/**
 * Closes one receivable in full, once: the money came back (`Dr GATEWAY_CLEARING`) or the platform bears it
 * (`Dr DISPUTE_COST`), against `Cr GATEWAY_RECEIVABLE`. Null when nothing was booked under `ref`; `replayed` for
 * the same answer again, `conflict` for the other one.
 */
export async function settleGatewayReceivable(
  tx: Tx,
  item: { ref: string; outcome: GatewayReceivableOutcome },
): Promise<{
  amountPaise: number;
  status: "settled" | "replayed" | "conflict";
} | null> {
  const opened = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: gatewayReceivableKey(item.ref) },
    select: {
      paymentId: true,
      entries: { where: { direction: "DEBIT" }, select: { amountPaise: true } },
    },
  });
  if (!opened) return null;
  const amountPaise = opened.entries.reduce(
    (sum, e) => sum + sumPaise(e.amountPaise),
    0,
  );
  const recovered = item.outcome === "RECOVERED";
  try {
    const posted = await postLedgerTxn(
      tx,
      {
        idempotencyKey: `${SETTLED_PREFIX}${item.ref}`,
        kind: "GATEWAY_RECEIVABLE",
        paymentId: opened.paymentId,
        description: recovered
          ? "Money the bank took twice came back"
          : "Money the bank took twice was written off",
        postings: [
          {
            account: recovered
              ? gatewayCashAccount()
              : { kind: "DISPUTE_COST" },
            direction: "DEBIT",
            amountPaise,
          },
          { account: RECEIVABLE, direction: "CREDIT", amountPaise },
        ],
      },
      { replayConflictExpected: true },
    );
    return { amountPaise, status: posted.created ? "settled" : "replayed" };
  } catch (err) {
    if (err instanceof LedgerReplayConflictError)
      return { amountPaise, status: "conflict" };
    throw err;
  }
}
