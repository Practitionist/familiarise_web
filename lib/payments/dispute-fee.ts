/**
 * A pre-arbitration or arbitration fee the bank charges on a dispute, booked once per dispute and phase. The expert
 * pays it when a session this payment paid for was ruled their absence, or cut short by them, and that was
 * confirmed; otherwise the platform does. An expert's fee is a debt their next payouts pay (`clawback-recovery.ts`).
 * A ruling that comes later moves the fee once, and a fee the bank gives back leaves whoever bore it.
 */
import {
  DisputeFeePhase,
  Prisma,
  type OccurrenceOutcome,
} from "@prisma/client";
import { z } from "zod";

import {
  seatHeldSession,
  SEAT_HELD_SESSION_SELECT,
} from "@/lib/booking/seat-session";
import { seatReleasedAt } from "@/lib/booking/seat-history";
import { HOST_ATTRIBUTED_OUTCOMES } from "@/lib/booking/session-outcome";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  disputeFeeChargedMessage,
  disputeFeeLiftedMessage,
} from "@/lib/dashboard/payout-failure-words";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import prisma, { type Tx } from "@/lib/prisma";
import { DISPUTE_FIGURE_MISMATCH_PREFIX } from "@/lib/payments/dispute-status";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import {
  ledgerAccountId,
  postLedgerTxn,
  type AccountRef,
} from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  CLAWBACK_VOID_KEY_PREFIX,
  DISPUTE_FEE_KEY_FAMILY,
} from "@/lib/payments/payouts/clawback-recovery";
import { stageClawbackNotice } from "@/lib/payments/payouts/clawback-notifications";
import { gatewayCurrencySchema } from "@/schemas/webhooks/razorpay";
import { formatCurrencyAmount } from "@/utils/formatting";

/** Razorpay's `fee` on a dispute, there only once a fee is charged; `reversed` turns true when it is credited back. */
const disputeFeeSchema = z.object({
  phase: z
    .string()
    .transform((phase) => phase.toUpperCase())
    .pipe(z.nativeEnum(DisputeFeePhase)),
  amount: z.number().int().nonnegative().safe(),
  currency: gatewayCurrencySchema.optional(),
  reversed: z.boolean().nullish(),
});

const CHARGED_PREFIX = `${DISPUTE_FEE_KEY_FAMILY}:`;
const MOVED_PREFIX = `${DISPUTE_FEE_KEY_FAMILY}-moved:`;
const REVERSED_PREFIX = `${DISPUTE_FEE_KEY_FAMILY}-reversed:`;

const SERIALIZABLE_TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 15_000,
} as const;

const FEE_SELECT = {
  id: true,
  phase: true,
  amountPaise: true,
  expertProfileId: true,
  movedAt: true,
  reversedAt: true,
  dispute: { select: { disputeId: true, paymentId: true } },
} as const satisfies Prisma.DisputeFeeSelect;
type FeeRow = NonNullable<Awaited<ReturnType<typeof readFee>>>;

const readFee = (tx: Tx, id: string) =>
  tx.disputeFee.findUnique({
    relationLoadStrategy: "join",
    where: { id },
    select: FEE_SELECT,
  });

const bearerAccount = (expertProfileId: string | null): AccountRef =>
  expertProfileId
    ? { kind: "EXPERT_RECEIVABLE", expertProfileId }
    : { kind: "DISPUTE_COST" };

const refOf = (fee: FeeRow) => `${fee.dispute.disputeId}:${fee.phase}`;

/** The key of the journal that put this fee where it is now. */
const standingKey = (fee: FeeRow) =>
  `${fee.movedAt ? MOVED_PREFIX : CHARGED_PREFIX}${refOf(fee)}`;

/** One balanced fee journal; answers its id when this call posted it. */
async function postFee(
  tx: Tx,
  fee: FeeRow,
  journal: {
    key: string;
    description: string;
    debit: AccountRef;
    credit: AccountRef;
  },
): Promise<string | null> {
  const posted = await postLedgerTxn(tx, {
    idempotencyKey: journal.key,
    kind: "DISPUTE_FEE",
    paymentId: fee.dispute.paymentId,
    description: journal.description,
    postings: [
      {
        account: journal.debit,
        direction: "DEBIT",
        amountPaise: fee.amountPaise,
      },
      {
        account: journal.credit,
        direction: "CREDIT",
        amountPaise: fee.amountPaise,
      },
    ],
  });
  return posted.created ? posted.transactionId : null;
}

interface ExpertFault {
  expertProfileId: string;
  outcome: OccurrenceOutcome;
}

/**
 * The expert at fault for this payment, or null: the host of the first confirmed absence or cut-short session its
 * payer held, when this payment pays them. In a class or a webinar the payer held only the sessions their own seat
 * covers, up to the day it was released.
 */
export async function expertAtFault(
  tx: Tx,
  paymentId: string,
): Promise<ExpertFault | null> {
  const payment = await tx.payment.findUnique({
    relationLoadStrategy: "join",
    where: { id: paymentId },
    select: {
      userId: true,
      // A salaried expert's row carries no share: their organisation is paid, so no payout of theirs could pay a fee.
      earnings: {
        where: { expertSharePaise: { gt: 0 } },
        select: { expertProfileId: true },
      },
      appointment: {
        select: {
          id: true,
          classId: true,
          webinarId: true,
          occurrences: {
            where: {
              outcome: { in: [...HOST_ATTRIBUTED_OUTCOMES] },
              outcomeConfirmedAt: { not: null },
            },
            orderBy: [{ outcomeConfirmedAt: "asc" }, { id: "asc" }],
            select: {
              ordinal: true,
              startsAt: true,
              outcome: true,
              expertProfileId: true,
            },
          },
        },
      },
    },
  });
  const appointment = payment?.appointment;
  if (!payment || !appointment || appointment.occurrences.length === 0) {
    return null;
  }
  const paid = new Set(payment.earnings.map((e) => e.expertProfileId));
  const missed = appointment.occurrences.flatMap((o) =>
    o.outcome && o.expertProfileId && paid.has(o.expertProfileId)
      ? [{ ...o, outcome: o.outcome, expertProfileId: o.expertProfileId }]
      : [],
  );
  if (missed.length === 0) return null;
  const { classId, webinarId } = appointment;
  if (!classId && !webinarId) return missed[0];
  const seat = await tx.appointmentParticipant.findFirst({
    where: {
      appointmentId: appointment.id,
      userId: payment.userId,
      OR: [{ paymentId }, { paymentId: null }],
    },
    select: { id: true, ...SEAT_HELD_SESSION_SELECT },
  });
  if (!seat) return null;
  const releasedAt = (await seatReleasedAt(tx, [seat.id])).get(seat.id);
  return (
    missed.find(
      (session) =>
        seatHeldSession(seat, { ...session, isClass: classId !== null }) &&
        (!releasedAt || session.startsAt < releasedAt),
    ) ?? null
  );
}

/** Records once that a fee was not booked, for a person: it changed, or it came in a shape or currency the books refuse. */
async function reportUnbookedFee(
  disputeId: string,
  why: string,
  fee: unknown,
): Promise<void> {
  const correlationId = `dispute-fee-unbooked:${disputeId}`;
  const reported = await prisma.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (reported) return;
  await recordSystemEvent({
    strict: true,
    category: "PAYMENT",
    severity: "ERROR",
    message: `Dispute ${disputeId}: a fee the gateway reported was not booked, because ${why}. Check it in Razorpay.`,
    context: { disputeId, fee: JSON.stringify(fee) ?? null },
    correlationId,
  });
}

/**
 * Books the fee a gateway dispute carries, and gives it back once the gateway says it was reversed. Every reader of a
 * dispute calls it after recording the dispute; a repeat, or a dispute not recorded yet, changes nothing.
 */
export async function recordDisputeFee(
  disputeId: string,
  reported: unknown,
): Promise<void> {
  if (reported === null || reported === undefined) return;
  const parsed = disputeFeeSchema.safeParse(reported);
  if (!parsed.success) {
    return reportUnbookedFee(disputeId, "we could not read it", reported);
  }
  const { phase, amount, currency, reversed } = parsed.data;
  if (amount === 0) return;
  if ((currency ?? SETTLEMENT_CURRENCY).toUpperCase() !== SETTLEMENT_CURRENCY) {
    return reportUnbookedFee(disputeId, "it is not in rupees", reported);
  }
  const outcome = await withSerializableRetry(() =>
    prisma.$transaction(async (tx) => {
      const dispute = await tx.dispute.findUnique({
        where: { disputeId },
        select: { id: true, paymentId: true },
      });
      if (!dispute) return "no-dispute" as const;
      const stored = await tx.disputeFee.findUnique({
        where: { disputeRowId_phase: { disputeRowId: dispute.id, phase } },
        select: { id: true, amountPaise: true },
      });
      if (stored && stored.amountPaise !== amount) return "changed" as const;
      const id =
        stored?.id ??
        (await chargeFee(tx, dispute, { phase, amountPaise: amount }));
      if (reversed) await reverseFee(tx, id);
      return "booked" as const;
    }, SERIALIZABLE_TX),
  );
  if (outcome === "changed") {
    await reportUnbookedFee(
      disputeId,
      "its amount differs from the one already booked for that stage",
      reported,
    );
  }
}

/** `Dr EXPERT_RECEIVABLE or DISPUTE_COST / Cr GATEWAY_CLEARING`. */
async function chargeFee(
  tx: Tx,
  dispute: { id: string; paymentId: string | null },
  fee: { phase: DisputeFeePhase; amountPaise: number },
): Promise<string> {
  const fault = dispute.paymentId
    ? await expertAtFault(tx, dispute.paymentId)
    : null;
  const { id } = await tx.disputeFee.create({
    data: {
      disputeRowId: dispute.id,
      phase: fee.phase,
      amountPaise: fee.amountPaise,
      expertProfileId: fault?.expertProfileId ?? null,
    },
    select: { id: true },
  });
  const row = await tx.disputeFee.findUniqueOrThrow({
    where: { id },
    select: FEE_SELECT,
  });
  const journalId = await postFee(tx, row, {
    key: standingKey(row),
    description: `Bank fee on dispute ${row.dispute.disputeId}`,
    debit: bearerAccount(row.expertProfileId),
    credit: gatewayCashAccount(),
  });
  if (fault && journalId) await tellExpertCharged(tx, row, fault, journalId);
  return id;
}

/** The bank gave the fee back: `Dr GATEWAY_CLEARING`, against whoever bears it now. */
async function reverseFee(tx: Tx, id: string): Promise<void> {
  const fee = await readFee(tx, id);
  if (!fee || fee.reversedAt) return;
  const claimed = await tx.disputeFee.updateMany({
    where: { id, reversedAt: null },
    data: { reversedAt: new Date() },
  });
  if (claimed.count !== 1) return;
  const description = `Bank fee on dispute ${fee.dispute.disputeId} given back`;
  if (fee.expertProfileId) {
    await liftExpertFee(tx, fee, fee.expertProfileId, {
      description,
      debit: gatewayCashAccount(),
      because: "GIVEN_BACK",
    });
    return;
  }
  await postFee(tx, fee, {
    key: `${REVERSED_PREFIX}${refOf(fee)}`,
    description,
    debit: gatewayCashAccount(),
    credit: bearerAccount(null),
  });
}

/**
 * Takes the fee off the expert who bears it, voided under the key of the journal that raised it, as any debt that no
 * longer stands is, so the age of what they still owe reads right.
 */
async function liftExpertFee(
  tx: Tx,
  fee: FeeRow,
  expertProfileId: string,
  journal: {
    description: string;
    debit: AccountRef;
    because: "GIVEN_BACK" | "NOT_AT_FAULT";
  },
): Promise<void> {
  const journalId = await postFee(tx, fee, {
    key: `${CLAWBACK_VOID_KEY_PREFIX}${standingKey(fee)}`,
    description: journal.description,
    debit: journal.debit,
    credit: bearerAccount(expertProfileId),
  });
  if (!journalId) return;
  await stageClawbackNotice(tx, {
    payee: { rail: "EXPERT", expertProfileId },
    journalId,
    event: "VOIDED",
    amountPaise: fee.amountPaise,
    message: disputeFeeLiftedMessage(fee.amountPaise, journal.because),
  });
  await raiseExpertCredit(tx, fee, expertProfileId);
}

/** An expert who had already paid the fee is left in credit: listed once for a person to send it. */
async function raiseExpertCredit(
  tx: Tx,
  fee: FeeRow,
  expertProfileId: string,
): Promise<void> {
  const rows = await tx.ledgerEntry.groupBy({
    by: ["direction"],
    where: {
      accountId: ledgerAccountId({
        kind: "EXPERT_RECEIVABLE",
        expertProfileId,
      }),
    },
    _sum: { amountPaise: true },
  });
  const owed = rows.reduce(
    (sum, r) =>
      sum + (r.direction === "DEBIT" ? 1 : -1) * sumPaise(r._sum.amountPaise),
    0,
  );
  if (owed >= 0) return;
  const expert = await tx.expertProfile.findUniqueOrThrow({
    where: { id: expertProfileId },
    select: { user: { select: { name: true } } },
  });
  const inr = (paise: number) =>
    formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);
  const creditPaise = Math.min(-owed, fee.amountPaise);
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "WARN",
    message: `${expert.user.name ?? "An expert"} no longer owes the ${inr(fee.amountPaise)} bank fee on dispute ${fee.dispute.disputeId}, but had already paid ${inr(creditPaise)} of it from a payout. Send them ${inr(creditPaise)}; until then it comes off anything they owe us next.`,
    context: {
      ...(fee.dispute.paymentId ? { paymentId: fee.dispute.paymentId } : {}),
      expertProfileId,
      disputeId: fee.dispute.disputeId,
      creditPaise,
    },
    correlationId: `${DISPUTE_FIGURE_MISMATCH_PREFIX}fee-paid:${fee.id}`,
  });
}

async function tellExpertCharged(
  tx: Tx,
  fee: FeeRow,
  fault: ExpertFault,
  journalId: string,
): Promise<void> {
  await stageClawbackNotice(tx, {
    payee: { rail: "EXPERT", expertProfileId: fault.expertProfileId },
    journalId,
    event: "RAISED",
    amountPaise: fee.amountPaise,
    message: disputeFeeChargedMessage(
      fee.amountPaise,
      fault.outcome === "CUT_SHORT",
    ),
  });
}

/** Moves one fee to where the rulings now put it, once in its life. True when it moved. */
async function followFault(tx: Tx, id: string): Promise<boolean> {
  const fee = await readFee(tx, id);
  if (!fee?.dispute.paymentId || fee.movedAt || fee.reversedAt) return false;
  const fault = await expertAtFault(tx, fee.dispute.paymentId);
  const bearer = fault?.expertProfileId ?? null;
  if (bearer === fee.expertProfileId) {
    // Read, so the next run takes the others first.
    await tx.disputeFee.updateMany({
      where: { id, movedAt: null },
      data: { updatedAt: new Date() },
    });
    return false;
  }
  const moved = await tx.disputeFee.updateMany({
    where: { id, movedAt: null, reversedAt: null },
    data: { movedAt: new Date(), expertProfileId: bearer },
  });
  if (moved.count !== 1) return false;
  const description = `Bank fee on dispute ${fee.dispute.disputeId} moved after a ruling`;
  const after = { ...fee, movedAt: new Date(), expertProfileId: bearer };
  if (fee.expertProfileId) {
    await liftExpertFee(tx, fee, fee.expertProfileId, {
      description,
      debit: bearerAccount(null),
      because: "NOT_AT_FAULT",
    });
  }
  if (fault) {
    const journalId = await postFee(tx, after, {
      key: standingKey(after),
      description,
      debit: bearerAccount(bearer),
      credit: bearerAccount(null),
    });
    if (journalId) await tellExpertCharged(tx, after, fault, journalId);
  }
  return true;
}

/**
 * Follows the rulings on a bounded slice of the fees that may still move, least recently read first. A failure is
 * answered, never thrown, so one fee cannot stop the others.
 */
export async function followDisputeFeeFaults(
  outOfTime: () => boolean,
  limit = 50,
): Promise<{ moved: number; errors: string[] }> {
  const fees = await prisma.disputeFee.findMany({
    where: {
      movedAt: null,
      reversedAt: null,
      dispute: { paymentId: { not: null } },
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: limit,
    select: { id: true },
  });
  let moved = 0;
  const errors: string[] = [];
  for (const { id } of fees) {
    if (outOfTime()) break;
    try {
      const didMove = await withSerializableRetry(() =>
        prisma.$transaction((tx) => followFault(tx, id), SERIALIZABLE_TX),
      );
      if (didMove) moved += 1;
    } catch (error) {
      errors.push(
        `Dispute fee ${id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { moved, errors };
}

/** Which of these gateway fees the books do not hold yet, as the discovery walk meets them. */
export async function unbookedDisputeFees(
  listed: { id: string; fee?: unknown }[],
): Promise<Set<string>> {
  const withFee = listed.flatMap((d) => {
    const fee = disputeFeeSchema.safeParse(d.fee);
    return fee.success && fee.data.amount > 0
      ? [{ id: d.id, ...fee.data }]
      : [];
  });
  if (withFee.length === 0) return new Set();
  const rows = await prisma.disputeFee.findMany({
    where: { dispute: { disputeId: { in: withFee.map((d) => d.id) } } },
    select: {
      phase: true,
      reversedAt: true,
      dispute: { select: { disputeId: true } },
    },
  });
  return new Set(
    withFee
      .filter(
        (d) =>
          !rows.some(
            (r) =>
              r.dispute.disputeId === d.id &&
              r.phase === d.phase &&
              (r.reversedAt !== null || !d.reversed),
          ),
      )
      .map((d) => d.id),
  );
}
