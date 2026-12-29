/**
 * A pre-arbitration or arbitration fee the bank charges on a dispute, booked once per dispute and phase. When a
 * session this payment paid for was confirmed as the expert's absence, or cut short by them, whoever the booking pays
 * for that expert bears it: the expert, or the organisation of one who is salaried. Otherwise the platform does. A
 * fee of theirs is a debt their next payouts pay (`fee-debt.ts`). A ruling that comes later moves the fee once, and
 * a fee the bank gives back leaves whoever bore it.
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
  orgDisputeFeeChargedMessage,
} from "@/lib/dashboard/payout-failure-words";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import prisma, { type Tx } from "@/lib/prisma";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import type { AccountRef } from "@/lib/payments/ledger/post";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  clawbackBalancePaise,
  DISPUTE_FEE_KEY_FAMILY,
  type ClawbackPayee,
} from "@/lib/payments/payouts/clawback-recovery";
import {
  liftFeeDebt,
  postFeeJournal,
  raiseFeeDebt,
} from "@/lib/payments/payouts/fee-debt";
import { stageClawbackNotice } from "@/lib/payments/payouts/clawback-notifications";
import { gatewayCurrencySchema } from "@/schemas/webhooks/razorpay";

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
  organizationId: true,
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

const PLATFORM: AccountRef = { kind: "DISPUTE_COST" };

/** Who bears the fee; null is the platform. */
function bearerOf(fee: FeeRow): ClawbackPayee | null {
  const { expertProfileId, organizationId } = fee;
  if (expertProfileId) return { rail: "EXPERT", expertProfileId };
  return organizationId ? { rail: "ORG", organizationId } : null;
}

const bearerColumns = (payee: ClawbackPayee | null) => ({
  expertProfileId: payee?.rail === "EXPERT" ? payee.expertProfileId : null,
  organizationId: payee?.rail === "ORG" ? payee.organizationId : null,
});

const refOf = (fee: FeeRow) => `${fee.dispute.disputeId}:${fee.phase}`;

/** The key of the journal that put this fee where it is now. */
const standingKey = (fee: FeeRow) =>
  `${fee.movedAt ? MOVED_PREFIX : CHARGED_PREFIX}${refOf(fee)}`;

const factsOf = (fee: FeeRow, description: string) => ({
  amountPaise: fee.amountPaise,
  paymentId: fee.dispute.paymentId,
  description,
});

interface Fault {
  /** Whoever the booking pays for the expert's sessions. */
  payee: ClawbackPayee;
  /** The expert who missed the session or cut it short. */
  expertProfileId: string;
  outcome: OccurrenceOutcome;
}

/**
 * The sessions a member's extra charge paid for, of the booking it hangs from: those metered with it, or all of them
 * when the booking was metered once. Null when sessions given back since leave them unknown, so nobody is blamed.
 */
async function sessionsOfExtraCharge(
  tx: Tx,
  sidePaymentId: string,
): Promise<((occurrenceId: string) => boolean) | null> {
  const event = await tx.overageEvent.findFirst({
    relationLoadStrategy: "join",
    where: { paymentId: sidePaymentId },
    select: {
      batchKey: true,
      bookingUtilization: { select: { paymentId: true, appointmentIds: true } },
    },
  });
  if (!event) return null;
  const { paymentId, appointmentIds } = event.bookingUtilization;
  const batches = await tx.usageLedgerEntry.findMany({
    where: { paymentId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, engagementsConsumed: true },
  });
  if (batches.length <= 1) return () => true;
  const at = batches.findIndex((batch) => batch.id === event.batchKey);
  if (at < 0 || batches.some((batch) => batch.engagementsConsumed < 0)) {
    return null;
  }
  const start = batches
    .slice(0, at)
    .reduce((sum, batch) => sum + batch.engagementsConsumed, 0);
  const paidFor = new Set(
    appointmentIds.slice(start, start + batches[at].engagementsConsumed),
  );
  return (occurrenceId) => paidFor.has(occurrenceId);
}

/**
 * Who bears a fee on this payment, or null for the platform: the payee for the host of the first confirmed absence or
 * cut-short session its payer held. In a class or a webinar the payer held only the sessions their own seat covers, up
 * to the day it was released; a member's extra charge answers only for the sessions it paid for.
 */
export async function expertAtFault(
  tx: Tx,
  paymentId: string,
): Promise<Fault | null> {
  const disputed = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { parentPaymentId: true },
  });
  const bookingPaymentId = disputed?.parentPaymentId ?? paymentId;
  const payment = await tx.payment.findUnique({
    relationLoadStrategy: "join",
    where: { id: bookingPaymentId },
    select: {
      userId: true,
      earnings: {
        where: { expertSharePaise: { gt: 0 } },
        select: { expertProfileId: true },
      },
      // A salaried expert earns no share: the organisation's row carries all of it.
      organizationEarnings: {
        where: { expertSharePaise: 0, orgSharePaise: { gt: 0 } },
        select: { expertProfileId: true, organizationId: true },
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
              id: true,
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
  const payees = new Map<string, ClawbackPayee>();
  for (const {
    expertProfileId,
    organizationId,
  } of payment.organizationEarnings) {
    if (expertProfileId) {
      payees.set(expertProfileId, { rail: "ORG", organizationId });
    }
  }
  for (const { expertProfileId } of payment.earnings) {
    payees.set(expertProfileId, { rail: "EXPERT", expertProfileId });
  }
  const paidFor =
    bookingPaymentId === paymentId
      ? () => true
      : await sessionsOfExtraCharge(tx, paymentId);
  if (!paidFor) return null;
  const missed = appointment.occurrences.flatMap((session) => {
    const { outcome, expertProfileId } = session;
    const payee = expertProfileId && payees.get(expertProfileId);
    return outcome && payee && paidFor(session.id)
      ? [
          {
            ordinal: session.ordinal,
            startsAt: session.startsAt,
            fault: {
              payee,
              expertProfileId,
              outcome,
            },
          },
        ]
      : [];
  });
  if (missed.length === 0) return null;
  const { classId, webinarId } = appointment;
  if (!classId && !webinarId) return missed[0].fault;
  const seat = await tx.appointmentParticipant.findFirst({
    where: {
      appointmentId: appointment.id,
      userId: payment.userId,
      OR: [{ paymentId: bookingPaymentId }, { paymentId: null }],
    },
    select: { id: true, ...SEAT_HELD_SESSION_SELECT },
  });
  if (!seat) return null;
  const releasedAt = (await seatReleasedAt(tx, [seat.id])).get(seat.id);
  const held = missed.find(
    (session) =>
      seatHeldSession(seat, { ...session, isClass: classId !== null }) &&
      (!releasedAt || session.startsAt < releasedAt),
  );
  return held?.fault ?? null;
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

/** `Dr` whoever bears it `/ Cr GATEWAY_CLEARING`. */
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
      ...bearerColumns(fault?.payee ?? null),
    },
    select: { id: true },
  });
  const row = await tx.disputeFee.findUniqueOrThrow({
    where: { id },
    select: FEE_SELECT,
  });
  const facts = factsOf(row, `Bank fee on dispute ${row.dispute.disputeId}`);
  if (fault) {
    await chargePayee(tx, row, fault, {
      ...facts,
      other: gatewayCashAccount(),
    });
  } else {
    await postFeeJournal(tx, {
      ...facts,
      key: standingKey(row),
      debit: PLATFORM,
      credit: gatewayCashAccount(),
    });
  }
  return id;
}

type FeeFacts = ReturnType<typeof factsOf> & { other: AccountRef };

/** The fee becomes the payee's debt, and they are told why. */
async function chargePayee(
  tx: Tx,
  fee: FeeRow,
  { payee, outcome, expertProfileId }: Fault,
  facts: FeeFacts,
): Promise<void> {
  const journalId = await raiseFeeDebt(tx, {
    ...facts,
    payee,
    key: standingKey(fee),
  });
  if (!journalId) return;
  const cutShort = outcome === "CUT_SHORT";
  const expert = await tx.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { user: { select: { name: true } } },
  });
  await stageClawbackNotice(tx, {
    payee,
    journalId,
    event: "RAISED",
    amountPaise: fee.amountPaise,
    message:
      payee.rail === "EXPERT"
        ? disputeFeeChargedMessage(fee.amountPaise, cutShort)
        : orgDisputeFeeChargedMessage(
            fee.amountPaise,
            expert?.user.name ?? null,
            cutShort,
          ),
  });
}

/** The fee leaves the payee who bears it. What they had already paid of it is theirs, for staff to send (`fee-debt.ts`). */
async function liftFromPayee(
  tx: Tx,
  fee: FeeRow,
  payee: ClawbackPayee,
  because: "GIVEN_BACK" | "NOT_AT_FAULT",
  facts: FeeFacts,
): Promise<void> {
  const journalId = await liftFeeDebt(tx, {
    ...facts,
    payee,
    key: standingKey(fee),
  });
  if (!journalId) return;
  const balancePaise = await clawbackBalancePaise(tx, payee);
  await stageClawbackNotice(tx, {
    payee,
    journalId,
    event: "VOIDED",
    amountPaise: fee.amountPaise,
    message: disputeFeeLiftedMessage(fee.amountPaise, because, {
      organisation: payee.rail === "ORG",
      paidPaise: Math.min(fee.amountPaise, Math.max(0, -balancePaise)),
    }),
  });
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
  const facts = factsOf(
    fee,
    `Bank fee on dispute ${fee.dispute.disputeId} given back`,
  );
  const payee = bearerOf(fee);
  if (payee) {
    await liftFromPayee(tx, fee, payee, "GIVEN_BACK", {
      ...facts,
      other: gatewayCashAccount(),
    });
    return;
  }
  await postFeeJournal(tx, {
    ...facts,
    key: `${REVERSED_PREFIX}${refOf(fee)}`,
    debit: gatewayCashAccount(),
    credit: PLATFORM,
  });
}

/** Moves one fee to where the rulings now put it, once in its life. True when it moved. */
async function followFault(tx: Tx, id: string): Promise<boolean> {
  const fee = await readFee(tx, id);
  if (!fee?.dispute.paymentId || fee.movedAt || fee.reversedAt) return false;
  const fault = await expertAtFault(tx, fee.dispute.paymentId);
  const now = bearerColumns(fault?.payee ?? null);
  if (
    now.expertProfileId === fee.expertProfileId &&
    now.organizationId === fee.organizationId
  ) {
    // Read, so the next run takes the others first.
    await tx.disputeFee.updateMany({
      where: { id, movedAt: null },
      data: { updatedAt: new Date() },
    });
    return false;
  }
  const movedAt = new Date();
  const moved = await tx.disputeFee.updateMany({
    where: { id, movedAt: null, reversedAt: null },
    data: { movedAt, ...now },
  });
  if (moved.count !== 1) return false;
  const facts = {
    ...factsOf(
      fee,
      `Bank fee on dispute ${fee.dispute.disputeId} moved after a ruling`,
    ),
    other: PLATFORM,
  };
  const before = bearerOf(fee);
  if (before) await liftFromPayee(tx, fee, before, "NOT_AT_FAULT", facts);
  if (fault) await chargePayee(tx, { ...fee, movedAt, ...now }, fault, facts);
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
