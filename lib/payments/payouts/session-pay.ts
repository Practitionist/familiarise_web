/**
 * A session's pay that the bank already had, once staff rule again on who lost the session. The earning rows never move
 * back: each part is moved by its own journals between the payee's debt and the platform's cost, as often as the ruling
 * changes. See docs/booking/30-pay-for-a-session-not-held.md.
 */
import { z } from "zod";

import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { moveWithheldTax } from "@/lib/payments/tax/tds-service";
import { sumPaise } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";
import {
  CLAWBACK_VOID_KEY_PREFIX,
  type ClawbackPayee,
  ORG_CLAWBACK_KEY_PREFIX,
  payableAccount,
  receivableAccount,
} from "./clawback-recovery";
import { KEPT_PAY_FAMILY, type Payable, readLateSessionPay } from "./kept-pay";
import {
  GIVEN_SESSION_PAY_KEY_PREFIX,
  OWED_SESSION_PAY_KEY_PREFIX,
  SESSION_PAY_PREFIX,
} from "./session-pay-keys";

/** A part the platform bore ended, because the bank handed back the payout that had carried it. */
const ENDED_KEY_PREFIX = "kept-pay-ended-";

const partSchema = z.object({
  rail: z.enum(["EXPERT", "ORG"]),
  payeeId: z.string(),
  /** The sent share a platform ruling would have left this on, and the payout the bank had it in. */
  shareId: z.string(),
  payoutId: z.string(),
  paise: z.number().int().positive(),
  /** Of `paise`, what came off that share itself; the rest came off shares not sent yet. */
  ownPaise: z.number().int().nonnegative(),
  /** The tax given back with `ownPaise`; null while an organisation's payout was still on its way. */
  taxPaise: z.number().int().nonnegative().nullable(),
});
const takenSchema = z.object({ parts: z.array(partSchema) });
export type TakenSessionPay = z.infer<typeof partSchema>;

/** Records, in the refund's own transaction, what a corrected ruling would give back. */
export async function recordTakenSessionPay(
  tx: Tx,
  taken: { paymentId: string; name: string; parts: readonly TakenSessionPay[] },
): Promise<void> {
  if (taken.parts.length === 0) return;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "INFO",
    message: "Pay taken back for a session the bank had already paid for",
    context: { paymentId: taken.paymentId, parts: taken.parts },
    correlationId: `${SESSION_PAY_PREFIX}${taken.name}`,
  });
}

/**
 * `own`: taken off the sent share itself. `other`: off shares not sent yet, so the sent one still pays a session.
 * `late`: a failed payout had carried it, and the bank confirmed that payout.
 */
type Kind = "own" | "other" | "late";

export interface SessionPayPart {
  paymentId: string;
  name: string;
  kind: Kind;
  payee: ClawbackPayee;
  shareId: string;
  payoutId: string;
  paise: number;
  taxPaise: number | null;
  /** The platform bears it now; else its payee does. */
  borne: boolean;
  /** How often a corrected ruling has moved it. */
  moves: number;
}

const payeeOf = (rail: "EXPERT" | "ORG", id: string): ClawbackPayee =>
  rail === "EXPERT"
    ? { rail, expertProfileId: id }
    : { rail, organizationId: id };

export const payableOf = (payee: ClawbackPayee): Payable =>
  payee.rail === "EXPERT"
    ? { kind: "EXPERT_PAYABLE", expertProfileId: payee.expertProfileId }
    : { kind: "ORG_PAYABLE", organizationId: payee.organizationId };

const refOf = (part: Pick<SessionPayPart, "kind" | "name" | "shareId">) =>
  `${part.kind}:${part.name}:${part.shareId}`;

/** A journal of a moved part: `<prefix><kind>-<n>:<name>:<share>`. */
const MOVE_KEY = new RegExp(
  `^(${GIVEN_SESSION_PAY_KEY_PREFIX}|${OWED_SESSION_PAY_KEY_PREFIX}|${ENDED_KEY_PREFIX})(own|other|late)-(\\d+):(.+)$`,
);

/** Each part's last move, its number, and the tax that went with it. */
async function readMoves(tx: Pick<Tx, "ledgerTransaction">, paymentId: string) {
  const own = [
    GIVEN_SESSION_PAY_KEY_PREFIX,
    OWED_SESSION_PAY_KEY_PREFIX,
    ENDED_KEY_PREFIX,
  ];
  const rows = await tx.ledgerTransaction.findMany({
    where: {
      paymentId,
      OR: ["", CLAWBACK_VOID_KEY_PREFIX, ORG_CLAWBACK_KEY_PREFIX].flatMap(
        (twin) =>
          own.map((prefix) => ({
            idempotencyKey: { startsWith: `${twin}${prefix}` },
          })),
      ),
    },
    select: {
      idempotencyKey: true,
      entries: { where: { direction: "DEBIT" }, select: { amountPaise: true } },
    },
  });
  const paiseOf = new Map(
    rows.map((r) => [
      r.idempotencyKey,
      r.entries.reduce((sum, e) => sum + sumPaise(e.amountPaise), 0),
    ]),
  );
  const last = new Map<
    string,
    { to: "platform" | "payee" | "ended"; n: number; taxPaise: number }
  >();
  for (const [key, paise] of paiseOf) {
    const [, prefix, kind, number, named] = MOVE_KEY.exec(key) ?? [];
    if (!named) continue;
    const ref = `${kind}:${named}`;
    const n = Number(number);
    const known = last.get(ref);
    if (known && known.n > n) continue;
    const given = prefix === GIVEN_SESSION_PAY_KEY_PREFIX;
    const twin = given ? CLAWBACK_VOID_KEY_PREFIX : ORG_CLAWBACK_KEY_PREFIX;
    last.set(ref, {
      to: prefix === ENDED_KEY_PREFIX ? "ended" : given ? "platform" : "payee",
      n,
      taxPaise: paise - (paiseOf.get(`${twin}${key}`) ?? 0),
    });
  }
  return last;
}

/** Whoever reads the parts names the refunds and goodwill covers of the payment. */
async function namesOf(
  tx: Pick<Tx, "refund" | "ledgerTransaction">,
  paymentId: string,
): Promise<string[]> {
  const refunds = await tx.refund.findMany({
    where: { paymentId },
    select: { id: true },
  });
  const covers = await tx.ledgerTransaction.findMany({
    where: { paymentId, idempotencyKey: { startsWith: "goodwill-covered:" } },
    select: { idempotencyKey: true },
  });
  return [
    ...refunds.map((r) => r.id),
    ...covers.map((c) =>
      c.idempotencyKey.replace("goodwill-covered", "goodwill"),
    ),
  ];
}

/** Every part of the payment that a corrected ruling can move, as it stands now. */
export async function readSessionPay(
  tx: Pick<Tx, "refund" | "ledgerTransaction" | "systemEvent">,
  paymentId: string,
): Promise<SessionPayPart[]> {
  const names = await namesOf(tx, paymentId);
  if (names.length === 0) return [];
  const events = await tx.systemEvent.findMany({
    where: {
      correlationId: { in: names.map((n) => `${SESSION_PAY_PREFIX}${n}`) },
    },
    orderBy: { id: "asc" },
    select: { correlationId: true, context: true },
  });
  const taken = events.flatMap((event) => {
    const name = (event.correlationId ?? "").slice(SESSION_PAY_PREFIX.length);
    return takenSchema.parse(event.context).parts.flatMap((part) => {
      const { shareId, payoutId } = part;
      const of = {
        name,
        payee: payeeOf(part.rail, part.payeeId),
        shareId,
        payoutId,
        bornePaise: 0,
      };
      return [
        {
          ...of,
          kind: "own" as const,
          paise: part.ownPaise,
          taxPaise: part.taxPaise,
        },
        {
          ...of,
          kind: "other" as const,
          paise: part.paise - part.ownPaise,
          taxPaise: 0,
        },
      ].filter((p) => p.paise > 0);
    });
  });
  const late = (await readLateSessionPay(tx, paymentId)).flatMap((part) => {
    const { payable } = part;
    const payeeId = payable.expertProfileId ?? payable.organizationId;
    if (!payeeId) return [];
    const rail = payable.kind === "EXPERT_PAYABLE" ? "EXPERT" : "ORG";
    return [
      {
        ...part,
        kind: "late" as const,
        payee: payeeOf(rail, payeeId),
        // The completion took an expert's shortfall gross and an organisation's net of its tax.
        taxPaise: rail === "EXPERT" ? 0 : null,
      },
    ];
  });
  const parts = [...taken, ...late];
  if (parts.length === 0) return [];
  const moves = await readMoves(tx, paymentId);
  return parts.flatMap(({ bornePaise, ...part }) => {
    const last = moves.get(refOf(part));
    if (last?.to === "ended") return [];
    return [
      {
        ...part,
        paymentId,
        taxPaise: last ? last.taxPaise : part.taxPaise,
        borne: last ? last.to === "platform" : bornePaise > 0,
        moves: last?.n ?? 0,
      },
    ];
  });
}

/**
 * Sent shares whose own session a corrected ruling gave back while a share not sent yet had paid for it, by paise: the
 * sent one pays for that session, never for a later one.
 */
export async function sharesGivenBackApart(
  tx: Pick<Tx, "refund" | "ledgerTransaction" | "systemEvent">,
  paymentIds: readonly string[],
  /** Leaves out the refunds of one session. */
  except: (name: string) => boolean = () => false,
): Promise<Map<string, number>> {
  const moved = await tx.ledgerTransaction.findMany({
    where: {
      paymentId: { in: [...paymentIds] },
      idempotencyKey: { startsWith: `${GIVEN_SESSION_PAY_KEY_PREFIX}other-` },
    },
    distinct: ["paymentId"],
    select: { paymentId: true },
  });
  const apart = new Map<string, number>();
  for (const { paymentId } of moved) {
    if (!paymentId) continue;
    for (const part of await readSessionPay(tx, paymentId)) {
      if (part.kind !== "other" || !part.borne || except(part.name)) continue;
      apart.set(part.shareId, (apart.get(part.shareId) ?? 0) + part.paise);
    }
  }
  return apart;
}

/**
 * Moves one part: to the platform it leaves the payee's debt, below zero when they had already paid it; to the payee it
 * is their debt again. The tax the payout withheld on it moves with it. Answers what moved on their debt.
 */
export async function moveSessionPay(
  tx: Tx,
  part: SessionPayPart,
  to: "platform" | "payee",
): Promise<{ journalId: string; debtPaise: number }> {
  const given = to === "platform";
  const { payee, payoutId, paymentId, paise } = part;
  const tax = await moveWithheldTax(tx, {
    payee,
    payoutId,
    payPaise: paise,
    paise: part.taxPaise,
    to: given ? "withheld" : "given back",
  });
  const debtPaise = paise - tax;
  const key = `${given ? GIVEN_SESSION_PAY_KEY_PREFIX : OWED_SESSION_PAY_KEY_PREFIX}${part.kind}-${part.moves + 1}:${part.name}:${part.shareId}`;
  const payable = payableAccount(payee);
  const line = (debit: boolean, amountPaise: number) => ({
    direction: debit ? ("DEBIT" as const) : ("CREDIT" as const),
    amountPaise,
  });
  const moved = await postLedgerTxn(tx, {
    idempotencyKey: key,
    kind: "REFUND",
    paymentId,
    payoutId,
    description: given
      ? `A corrected ruling blames the platform, so it bears ${paise} paise of a session's pay`
      : `A corrected ruling blames the expert, so their side bears ${paise} paise of a session's pay again`,
    postings: [
      { account: { kind: "PLATFORM_GOODWILL" }, ...line(given, paise) },
      { account: payable, ...line(!given, paise) },
    ],
  });
  if (debtPaise > 0) {
    await postLedgerTxn(tx, {
      idempotencyKey: `${given ? CLAWBACK_VOID_KEY_PREFIX : ORG_CLAWBACK_KEY_PREFIX}${key}`,
      kind: payee.rail === "EXPERT" ? "PAYOUT" : "ORG_PAYOUT",
      paymentId,
      // Pay taken off another share stays owed when the bank hands this payout back, so its debt never names it.
      payoutId: part.kind === "other" ? null : payoutId,
      postings: [
        { account: receivableAccount(payee), ...line(!given, debtPaise) },
        { account: payable, ...line(given, debtPaise) },
      ],
    });
  }
  return { journalId: moved.transactionId, debtPaise };
}

/**
 * The bank handed the payout back, so the platform bears none of the pay it carried. A part taken off its own share is
 * already gone from the shares that wait again; one taken off another share leaves its payee's credit too, because the
 * share itself waits again. Answers the late parts a ruling had moved, which {@link SessionPayPart} counts from there.
 */
export async function endSessionPay(
  tx: Tx,
  payoutId: string,
): Promise<Set<string>> {
  const rows = await tx.ledgerTransaction.findMany({
    where: { payoutId, idempotencyKey: { startsWith: KEPT_PAY_FAMILY } },
    select: { idempotencyKey: true, paymentId: true },
  });
  const payments = new Set(
    rows.flatMap((r) =>
      r.paymentId && MOVE_KEY.test(r.idempotencyKey) ? [r.paymentId] : [],
    ),
  );
  const moved = new Set<string>();
  for (const paymentId of payments) {
    for (const part of await readSessionPay(tx, paymentId)) {
      if (part.payoutId !== payoutId || part.moves === 0) continue;
      if (part.kind === "late") moved.add(`${part.name}:${part.shareId}`);
      if (!part.borne) continue;
      const key = `${ENDED_KEY_PREFIX}${part.kind}-${part.moves + 1}:${part.name}:${part.shareId}`;
      const { payee, paise } = part;
      const payable = payableAccount(payee);
      await postLedgerTxn(tx, {
        idempotencyKey: key,
        kind: "REFUND",
        paymentId,
        payoutId,
        postings: [
          { account: payable, direction: "DEBIT", amountPaise: paise },
          {
            account: { kind: "PLATFORM_GOODWILL" },
            direction: "CREDIT",
            amountPaise: paise,
          },
        ],
      });
      if (part.kind !== "other") continue;
      await postLedgerTxn(tx, {
        idempotencyKey: `${ORG_CLAWBACK_KEY_PREFIX}${key}`,
        kind: payee.rail === "EXPERT" ? "PAYOUT" : "ORG_PAYOUT",
        paymentId,
        postings: [
          {
            account: receivableAccount(payee),
            direction: "DEBIT",
            amountPaise: paise,
          },
          { account: payable, direction: "CREDIT", amountPaise: paise },
        ],
      });
    }
  }
  return moved;
}
