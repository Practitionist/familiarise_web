/**
 * Pay the bank already had for a session the platform's own problem voided: the refund leaves it with its payee and
 * the platform bears it. One journal per refund and share says so (`kept-pay:<refund>:<share>`), and every later
 * reversal and every date reads it, so the share is neither clawed back nor counted for another session.
 */
import {
  type AccountRef,
  type Posting,
  postLedgerTxn,
} from "@/lib/payments/ledger/post";
import { lostToPlatform } from "@/lib/payments/operations/platform-miss";
import { sumPaise } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";
import { isUnsentPayout } from "./unsent-payout";
import { allocateCycleClawback, type ClawbackRow } from "./earnings-reversal";

/** Every journal of pay left with its payee starts with this: the platform's own cost, never goodwill given to a learner. */
export const KEPT_PAY_FAMILY = "kept-pay";
const KEPT_PAY_KEY_PREFIX = "kept-pay:";
const RETURNED_KEY_PREFIX = "kept-pay-returned:";
/** A session's share taken back while the payout that had carried it stood failed; the bank may still confirm that payout. */
const FAILED_KEY_PREFIX = "kept-pay-failed:";
/** The bank confirmed the payout after all, so the platform bears the part again; then it handed that back too. */
const AGAIN_KEY_PREFIX = "kept-pay-again:";
const AGAIN_RETURNED_KEY_PREFIX = "kept-pay-again-returned:";
/** Staff ruled later that the expert was at fault, so the share is no longer kept: `corrected-fault.ts` takes it back. */
const CORRECTED_KEY_PREFIX = "kept-pay-corrected:";

export interface KeptPay {
  paymentId: string;
  /** What took it: the Refund row's id, or `goodwill:<key>` for the part of a refund that goodwill covered. */
  name: string;
  /** The expert's or the organisation's earning. */
  shareId: string;
  paise: number;
}

/** A journal key's `<name>:<share>` after its prefix. */
const partsOf = (named: string) => {
  const at = named.lastIndexOf(":");
  return { name: named.slice(0, at), shareId: named.slice(at + 1) };
};

/** What the platform bears of these payments' shares now; one the bank handed back, or a corrected ruling took, is no longer kept. */
export async function readKeptPay(
  tx: Pick<Tx, "ledgerTransaction">,
  paymentIds: readonly string[],
): Promise<KeptPay[]> {
  if (paymentIds.length === 0) return [];
  const rows = await tx.ledgerTransaction.findMany({
    where: {
      paymentId: { in: [...paymentIds] },
      OR: [
        { idempotencyKey: { startsWith: KEPT_PAY_KEY_PREFIX } },
        { idempotencyKey: { startsWith: RETURNED_KEY_PREFIX } },
        { idempotencyKey: { startsWith: CORRECTED_KEY_PREFIX } },
      ],
    },
    select: {
      idempotencyKey: true,
      paymentId: true,
      entries: { select: { direction: true, amountPaise: true } },
    },
  });
  const keys = new Set(rows.map((r) => r.idempotencyKey));
  return rows.flatMap((r) => {
    if (!r.idempotencyKey.startsWith(KEPT_PAY_KEY_PREFIX)) return [];
    const named = r.idempotencyKey.slice(KEPT_PAY_KEY_PREFIX.length);
    const ended = [RETURNED_KEY_PREFIX, CORRECTED_KEY_PREFIX].some((prefix) =>
      keys.has(`${prefix}${named}`),
    );
    if (!r.paymentId || ended) return [];
    const paise = r.entries
      .filter((e) => e.direction === "DEBIT")
      .reduce((sum, e) => sum + sumPaise(e.amountPaise), 0);
    return [{ paymentId: r.paymentId, ...partsOf(named), paise }];
  });
}

/**
 * Every share a refund ever left with its payee, handed back or not: a paisa rounding leaves on one pays for no session.
 * One a corrected ruling took back pays for a session again.
 */
export async function shareIdsEverKept(
  tx: Pick<Tx, "ledgerTransaction">,
  paymentIds: readonly string[],
): Promise<Set<string>> {
  const rows = await tx.ledgerTransaction.findMany({
    where: {
      paymentId: { in: [...paymentIds] },
      OR: [KEPT_PAY_KEY_PREFIX, CORRECTED_KEY_PREFIX].map((prefix) => ({
        idempotencyKey: { startsWith: prefix },
      })),
    },
    select: { idempotencyKey: true },
  });
  const keys = new Set(rows.map((r) => r.idempotencyKey));
  return new Set(
    [...keys].flatMap((key) => {
      if (!key.startsWith(KEPT_PAY_KEY_PREFIX)) return [];
      const named = key.slice(KEPT_PAY_KEY_PREFIX.length);
      return keys.has(`${CORRECTED_KEY_PREFIX}${named}`)
        ? []
        : [partsOf(named).shareId];
    }),
  );
}

/** What the platform bears of these shares together. */
export const keptPaiseOf = (
  kept: readonly KeptPay[],
  shares: readonly { id: string }[],
): number =>
  kept
    .filter((k) => shares.some((s) => s.id === k.shareId))
    .reduce((sum, k) => sum + k.paise, 0);

/** The rows as a reversal may still draw on them: what the platform bears of each counts as given back. */
export const lessKept = <T extends { id: string; refundedSharePaise: number }>(
  rows: readonly T[],
  kept: readonly KeptPay[],
): T[] =>
  rows.map((r) => ({
    ...r,
    refundedSharePaise: r.refundedSharePaise + keptPaiseOf(kept, [r]),
  }));

/** The platform's cost of a share it leaves with its payee; the refund's own journal had put it on the platform's fee. */
export async function postKeptPay(tx: Tx, kept: KeptPay): Promise<void> {
  await postLedgerTxn(tx, {
    idempotencyKey: `${KEPT_PAY_KEY_PREFIX}${kept.name}:${kept.shareId}`,
    kind: "REFUND",
    paymentId: kept.paymentId,
    description: `Pay already sent for a session lost to a platform problem stays with its payee: ${kept.paise} paise`,
    postings: [
      {
        account: { kind: "PLATFORM_GOODWILL" },
        direction: "DEBIT",
        amountPaise: kept.paise,
      },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: kept.paise,
      },
    ],
  });
}

/** The platform no longer bears a share it had left with its payee: its cost goes back to the fee the refund had put it on. */
export async function postKeptPayCorrected(
  tx: Tx,
  kept: KeptPay,
): Promise<void> {
  await postLedgerTxn(tx, {
    idempotencyKey: `${CORRECTED_KEY_PREFIX}${kept.name}:${kept.shareId}`,
    kind: "REFUND",
    paymentId: kept.paymentId,
    description: `A corrected ruling blames the expert, so the platform no longer bears ${kept.paise} paise`,
    postings: [
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "DEBIT",
        amountPaise: kept.paise,
      },
      {
        account: { kind: "PLATFORM_GOODWILL" },
        direction: "CREDIT",
        amountPaise: kept.paise,
      },
    ],
  });
}

export type Payable =
  | { kind: "EXPERT_PAYABLE"; expertProfileId: string }
  | { kind: "ORG_PAYABLE"; organizationId: string };

/**
 * A session's share taken back after payout `payoutId`, which had carried it, was marked failed. Booked apart from the
 * refund's own journal, which leaves this part on the platform's fee, so a late confirmation finds what it must bear.
 */
export async function postTakenAfterFailure(
  tx: Tx,
  taken: KeptPay,
  payee: Payable,
  payoutId: string,
): Promise<void> {
  await postLedgerTxn(tx, {
    idempotencyKey: `${FAILED_KEY_PREFIX}${taken.name}:${taken.shareId}`,
    kind: "REFUND",
    paymentId: taken.paymentId,
    payoutId,
    description: `Share of a session not held, taken back while the payout that had carried it stood failed: ${taken.paise} paise`,
    postings: [
      { account: payee, direction: "DEBIT", amountPaise: taken.paise },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: taken.paise,
      },
    ],
  });
}

/** What the refunds `names` accepts already left with each share's payee or took from it, handed back or not. */
export async function sessionPartsOf(
  tx: Pick<Tx, "ledgerTransaction">,
  paymentId: string,
  names: (name: string) => boolean,
): Promise<Map<string, number>> {
  const rows = await tx.ledgerTransaction.findMany({
    where: {
      paymentId,
      OR: [KEPT_PAY_KEY_PREFIX, FAILED_KEY_PREFIX].map((prefix) => ({
        idempotencyKey: { startsWith: prefix },
      })),
    },
    select: {
      idempotencyKey: true,
      entries: { where: { direction: "DEBIT" }, select: { amountPaise: true } },
    },
  });
  const parts = new Map<string, number>();
  for (const row of rows) {
    const key = row.idempotencyKey;
    const { name, shareId } = partsOf(key.slice(key.indexOf(":") + 1));
    if (!names(name)) continue;
    const paise = row.entries.reduce((s, e) => s + sumPaise(e.amountPaise), 0);
    parts.set(shareId, (parts.get(shareId) ?? 0) + paise);
  }
  return parts;
}

/** Payout `payoutId` paid nobody, so a share it carried is no longer kept: `applied` of it leaves the payee's payable, and the platform's cost ends. */
export async function postKeptPayReturned(
  tx: Tx,
  kept: KeptPay,
  payee: Payable,
  applied: number,
  payoutId: string,
): Promise<void> {
  if (applied <= 0) return;
  await postLedgerTxn(tx, {
    idempotencyKey: `${RETURNED_KEY_PREFIX}${kept.name}:${kept.shareId}`,
    kind: "REFUND",
    paymentId: kept.paymentId,
    payoutId,
    postings: [
      { account: payee, direction: "DEBIT", amountPaise: applied },
      {
        account: { kind: "PLATFORM_GOODWILL" },
        direction: "CREDIT",
        amountPaise: applied,
      },
    ],
  });
}

/** The payout's journals under any of `prefixes`, each with what it moved on its payee's payable. */
async function payoutJournals(
  tx: Tx,
  payoutId: string,
  prefixes: readonly string[],
) {
  const rows = await tx.ledgerTransaction.findMany({
    relationLoadStrategy: "join",
    where: { payoutId, idempotencyKey: { startsWith: KEPT_PAY_FAMILY } },
    orderBy: { idempotencyKey: "asc" },
    select: {
      idempotencyKey: true,
      paymentId: true,
      entries: {
        select: {
          amountPaise: true,
          account: {
            select: { kind: true, expertProfileId: true, organizationId: true },
          },
        },
      },
    },
  });
  return rows.flatMap((row) => {
    const own = row.entries.find(
      (e) =>
        e.account.kind === "EXPERT_PAYABLE" || e.account.kind === "ORG_PAYABLE",
    );
    const wanted = prefixes.some((p) => row.idempotencyKey.startsWith(p));
    if (!wanted || !own || !row.paymentId) return [];
    const named = row.idempotencyKey.slice(row.idempotencyKey.indexOf(":") + 1);
    return [
      {
        ...partsOf(named),
        paymentId: row.paymentId,
        payable: own.account,
        paise: sumPaise(own.amountPaise),
      },
    ];
  });
}

/** A session's part of a payout that failed: whether the platform bore it when the bank confirmed that payout. */
export interface LateSessionPay {
  name: string;
  shareId: string;
  payoutId: string;
  payable: AccountRef;
  paise: number;
  bornePaise: number;
}

/** The parts of these payments' shares a failed payout had carried; they are a cost or a debt only once the bank confirms it. */
export async function readLateSessionPay(
  tx: Pick<Tx, "ledgerTransaction">,
  paymentId: string,
): Promise<LateSessionPay[]> {
  const read = (prefix: string) => ({
    idempotencyKey: { startsWith: prefix },
  });
  const rows = await tx.ledgerTransaction.findMany({
    relationLoadStrategy: "join",
    where: {
      paymentId,
      OR: [RETURNED_KEY_PREFIX, FAILED_KEY_PREFIX, AGAIN_KEY_PREFIX].map(read),
    },
    orderBy: { idempotencyKey: "asc" },
    select: {
      idempotencyKey: true,
      payoutId: true,
      entries: {
        select: {
          amountPaise: true,
          account: {
            select: { kind: true, expertProfileId: true, organizationId: true },
          },
        },
      },
    },
  });
  const borne = new Map<string, number>();
  const parts = rows.flatMap((row) => {
    const own = row.entries.find(
      (e) =>
        e.account.kind === "EXPERT_PAYABLE" || e.account.kind === "ORG_PAYABLE",
    );
    if (!own || !row.payoutId) return [];
    const key = row.idempotencyKey;
    const named = key.slice(key.indexOf(":") + 1);
    const paise = sumPaise(own.amountPaise);
    if (key.startsWith(AGAIN_KEY_PREFIX)) {
      borne.set(named, paise);
      return [];
    }
    const { payoutId } = row;
    return [{ named, payoutId, payable: own.account, paise }];
  });
  return parts.map(({ named, ...part }) => ({
    ...partsOf(named),
    ...part,
    bornePaise: borne.get(named) ?? 0,
  }));
}

/** Pays each part into its payee's payable at the platform's cost, or takes it out again; answers their paise. */
async function moveBorne(
  tx: Tx,
  payoutId: string,
  prefix: string,
  parts: readonly (KeptPay & { payable: AccountRef })[],
  to: "payee" | "platform",
): Promise<number> {
  for (const part of parts) {
    const line = (account: AccountRef, debit: boolean): Posting => ({
      account,
      direction: debit ? "DEBIT" : "CREDIT",
      amountPaise: part.paise,
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `${prefix}${part.name}:${part.shareId}`,
      kind: "REFUND",
      paymentId: part.paymentId,
      payoutId,
      postings: [
        line({ kind: "PLATFORM_GOODWILL" }, to === "payee"),
        line(part.payable, to === "platform"),
      ],
    });
  }
  return parts.reduce((sum, part) => sum + part.paise, 0);
}

/**
 * The bank confirmed a payout already marked failed. The shares taken back since stay reversed, so the platform pays the
 * part its own problem lost into the payee's payable; answers that part, which is no debt of theirs. The cause is the
 * session's as it is ruled now.
 */
export async function bearKeptPayAgain(
  tx: Tx,
  payoutId: string,
): Promise<number> {
  const parts = await payoutJournals(tx, payoutId, [
    RETURNED_KEY_PREFIX,
    FAILED_KEY_PREFIX,
  ]);
  if (parts.length === 0) return 0;
  const platforms = await lostToPlatform(
    tx,
    parts.map((p) => p.name),
  );
  return moveBorne(
    tx,
    payoutId,
    AGAIN_KEY_PREFIX,
    parts.filter((p) => platforms.has(p.name)),
    "payee",
  );
}

/** What {@link bearKeptPayAgain} had the platform bear of each payout, as its late confirmation settled it. */
export async function readBorneAgain(
  db: Pick<Tx, "ledgerTransaction">,
  payoutIds: readonly string[],
): Promise<Map<string, number>> {
  const rows = await db.ledgerTransaction.findMany({
    relationLoadStrategy: "join",
    where: {
      payoutId: { in: [...payoutIds] },
      idempotencyKey: { startsWith: AGAIN_KEY_PREFIX },
    },
    select: {
      payoutId: true,
      entries: {
        where: { direction: "CREDIT" },
        select: { amountPaise: true },
      },
    },
  });
  const borne = new Map<string, number>();
  for (const { payoutId, entries } of rows) {
    if (!payoutId) continue;
    const paise = entries.reduce((sum, e) => sum + sumPaise(e.amountPaise), 0);
    borne.set(payoutId, (borne.get(payoutId) ?? 0) + paise);
  }
  return borne;
}

/** The bank handed that confirmed payout back too: the platform's cost ends, but for the parts a corrected ruling has moved since. */
export const endKeptPayAgain = async (
  tx: Tx,
  payoutId: string,
  moved: ReadonlySet<string>,
): Promise<number> =>
  moveBorne(
    tx,
    payoutId,
    AGAIN_RETURNED_KEY_PREFIX,
    (await payoutJournals(tx, payoutId, [AGAIN_KEY_PREFIX])).filter(
      (part) => !moved.has(`${part.name}:${part.shareId}`),
    ),
    "platform",
  );

/** The voided session a refund pays for. */
export interface SessionMiss {
  /** Lost to the platform's own problem, not to the expert. */
  byPlatform: boolean;
  voidedAt: Date;
  /** Sessions the shares were divided over. */
  sessionsSold: number;
  /** Sessions still standing as held that ended before it: their pay came first. */
  heldBefore: number;
  /** Whether a {@link KeptPay} name is a refund of this same session. */
  names: (name: string) => boolean;
}

/** One earning as the split reads it; `payee` groups the rows of one person. */
export interface ReversibleShare extends ClawbackRow {
  payee: string;
  /** When its payout's request to the bank started; null while nothing was sent. */
  sentAt: Date | null;
  /** The payout that last carried it stands failed, and the bank may still confirm it. */
  failedPayout?: { id: string; sentAt: Date } | null;
}

type PayoutFacts = Parameters<typeof isUnsentPayout>[0] & {
  processedAt?: Date | null;
  createdAt?: Date | null;
};

/** When a share's pay left for the bank; null while it has not. */
export function sentAtOf(
  status: string,
  payout: PayoutFacts | null | undefined,
): Date | null {
  if (status !== "PAID" && status !== "BATCHED") return null;
  if (status === "BATCHED" && (!payout || isUnsentPayout(payout))) return null;
  return (
    payout?.sendStartedAt ??
    payout?.processedAt ??
    payout?.createdAt ??
    new Date(0)
  );
}

/**
 * Splits what a refund asks of the shares into what they give back and what the platform bears. Unless a platform
 * problem lost the session, the shares bear all of it, unsent first and paid last. With one, pay the bank already had
 * for that session is kept whole, and otherwise only unsent shares give anything back. When a failed payout had carried
 * that pay, its shares give first whoever is at fault, so a late confirmation finds them. `spared` is what of the taken
 * pay a platform ruling would have left, by the sent share it would have stayed on: a corrected ruling gives that back. Pure.
 */
export function splitReversal(
  rows: readonly ReversibleShare[],
  targetOf: (rows: readonly ReversibleShare[]) => number,
  miss: Omit<SessionMiss, "names"> | null,
  kept: readonly KeptPay[],
  /** What other refunds of this same session already left with each share's payee or took from it. */
  own: ReadonlyMap<string, number> = new Map(),
  /** Sent shares whose lost session a corrected ruling gave back apart from them, so they pay for no other. */
  givenBack: ReadonlyMap<string, number> = new Map(),
): {
  take: Map<string, number>;
  keep: Map<string, number>;
  spared: Map<string, number>;
} {
  const take = new Map<string, number>();
  const keep = new Map<string, number>();
  const spared = new Map<string, number>();
  const groups = new Map<string, ReversibleShare[]>();
  for (const row of rows) {
    const key =
      typeof row.cycleOrdinal === "number" ? `payee:${row.payee}` : row.id;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  /** Allocates `paise` over the lists in order, a share of this session's own first; answers what is left. */
  const allocate = (
    into: Map<string, number>,
    lists: readonly (readonly ReversibleShare[])[],
    paise: number,
  ) => {
    let left = paise;
    for (const list of lists) {
      const mine = list.filter((r) => own.has(r.id));
      for (const from of [mine, list.filter((r) => !own.has(r.id))]) {
        if (left <= 0) return 0;
        for (const a of allocateCycleClawback(lessKept(from, kept), left)) {
          into.set(a.id, a.absorbPaise);
          left -= a.absorbPaise;
        }
      }
    }
    return left;
  };
  const alreadyKept = new Set(
    kept.flatMap((k) => (own.has(k.shareId) ? [] : k.shareId)),
  );
  const paiseIn = (
    group: readonly ReversibleShare[],
    of: ReadonlyMap<string, number>,
  ) => group.reduce((sum, r) => sum + (of.get(r.id) ?? 0), 0);
  for (const group of groups.values()) {
    const keptPaise = keptPaiseOf(kept, group);
    const target = Math.max(0, targetOf(group) - keptPaise);
    if (target <= 0) continue;
    if (!miss) {
      allocate(take, [group], target);
      continue;
    }
    const forOthers =
      keptPaise + paiseIn(group, givenBack) - paiseIn(group, own);
    const sent = group.filter((r) => r.sentAt !== null);
    const failed = group.filter((r) => r.sentAt === null && r.failedPayout);
    const never = group.filter((r) => r.sentAt === null && !r.failedPayout);
    const sentInOrder = [
      sent.filter((r) => !alreadyKept.has(r.id)),
      sent.filter((r) => alreadyKept.has(r.id)),
    ];
    const paid = paidWhenVoided(group, miss, forOthers);
    const failedHadPaid =
      !paid &&
      paidWhenVoided(
        group.map((r) => ({
          ...r,
          sentAt: r.sentAt ?? r.failedPayout?.sentAt ?? null,
        })),
        miss,
        forOthers,
      );
    const fromUnsent = new Map<string, number>();
    const borne = paid
      ? target
      : allocate(
          fromUnsent,
          failedHadPaid ? [failed, never] : [never, failed],
          target,
        );
    if (miss.byPlatform) {
      for (const [id, paise] of fromUnsent) take.set(id, paise);
      allocate(keep, sentInOrder, borne);
      continue;
    }
    const taken = new Map<string, number>();
    allocate(
      taken,
      failedHadPaid
        ? [failed, group.filter((r) => !failed.includes(r))]
        : [group],
      target,
    );
    for (const [id, paise] of taken) take.set(id, paise);
    // What came off a sent share would have stayed on that share; the rest, on the next ones a platform ruling keeps.
    let left = borne;
    for (const { id } of sent) {
      const paise = Math.min(left, taken.get(id) ?? 0);
      if (paise > 0) spared.set(id, paise);
      left -= paise;
    }
    const rest = new Map<string, number>();
    allocate(
      rest,
      sentInOrder.map((list) =>
        list.map((r) => ({
          ...r,
          refundedSharePaise: r.refundedSharePaise + (taken.get(r.id) ?? 0),
        })),
      ),
      left,
    );
    for (const [id, paise] of rest) {
      spared.set(id, (spared.get(id) ?? 0) + paise);
    }
  }
  return { take, keep, spared };
}

/** Whether the bank already had this session's pay when it was voided: shares pay the standing sessions in the order they ended. */
function paidWhenVoided(
  group: readonly ReversibleShare[],
  miss: Omit<SessionMiss, "names">,
  /** What the platform bears of these shares for other sessions, less what this one already took from them. */
  forOthersPaise: number,
): boolean {
  if (group.every((r) => typeof r.cycleOrdinal !== "number")) {
    return group.some((r) => r.sentAt !== null);
  }
  const unit = Math.floor(
    group.reduce((sum, r) => sum + r.expertSharePaise, 0) /
      Math.max(1, miss.sessionsSold),
  );
  const sentPaise = group
    .filter((r) => r.sentAt !== null && r.sentAt <= miss.voidedAt)
    .reduce((sum, r) => sum + r.expertSharePaise - r.refundedSharePaise, 0);
  return sentPaise - forOthersPaise >= (miss.heldBefore + 1) * unit;
}
