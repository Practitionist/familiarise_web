import type { UnpaidCharge } from "@/lib/appointments/payment-display";
import { clearedMemberCashEvent } from "./cleared-member-cash";
import { quoteSeatShares } from "@/lib/payments/billing/member-charge-return";
import { refundPricePaise } from "@/lib/payments/billing/member-paid-record";
import {
  atSessionPrice,
  type MemberPart,
  memberPartOfPrice,
  oneAtSessionPrice,
  readPaidByMember,
  unpaidChargeAfter,
} from "@/lib/payments/billing/paid-by-member";
import { seatJoinedAt } from "@/lib/booking/seat-session";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { recordPartialCreditTx } from "./partial-credit";
import {
  recordSystemEventsTx,
  recordSystemErrorSafe,
} from "@/lib/enterprise/system-events";
import {
  REFUNDABLE_BALANCE_SELECT,
  disputeAwaitsFigure,
  disputeReturnedPaise,
  owedBalancePaise,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { getAppUrl } from "@/lib/url";
import { notifyRefundProcessed } from "@/lib/novu";
import { seatRemovalRefundReason } from "./refund-cause";
import { notificationScope } from "@/lib/novu/workflows";
import { goHref } from "@/lib/dashboard/go";
import { EMAIL_BUDGET_MS, sendRefundProcessedEmail } from "@/lib/email";
import { refundBookingPayment } from "./booking-refund";
import { RefundValidationError } from "./refund";
import {
  driveRefundOwed,
  heldMarkerRefusal,
  markerFromRow,
  REFUND_OWED_SELECT,
  stampRefundsOwed,
  type RefundOwedMarker,
} from "./refund-owed";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import {
  isFreeCreditIntent,
  isPriceFreePayment,
  type FundingRail,
} from "@/lib/payments/funding-rail";
import { computeRefundPct } from "./cancellation-policy";
import {
  POLICY_TERMS_INCLUDE,
  termsFromPolicyRow,
} from "./cancellation-policy-store";
import { findLiveEventSlot } from "@/lib/appointments/live-event-slot";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import {
  seatLedgerFrom,
  seatSessionsByAppointment,
  releasedSeatOwedPaise,
  leftToVerdict,
  releasedSeatRefundPaise,
  refundPaidForPaise,
  sessionsOwedPaiseFrom,
  unsentSessionsOwedPaiseFrom,
  incidentReturnsUndeliveredPaise,
  sessionReturnsBeyondSharePaise,
  sessionPrices,
  CLASS_END_REFUND_KEY_PREFIX,
  ADMIN_EVENT_REFUND_KEY_PREFIX,
  storedSessionsSold,
  deliveredOccurrenceIds,
  type OwedMarker,
  type SeatLedger,
  type SessionRefund,
} from "@/lib/booking/class-series";
import {
  settleTopUpsIntoSeatSharesTx,
  type HeldTopUp,
  type SettlingSeat,
} from "@/lib/backoffice/top-up-hold";
import {
  holdForPersonsAnswer,
  lockPaymentsTx,
  type PaymentHold,
} from "@/lib/payments/payouts/payment-hold";
import { purposeRecorded } from "./refund-purpose";
import {
  LIVE_REFUND_STATUSES,
  PERSON_SIZES_NOTE,
  recordSeatShareRowsTx,
  classEndRowKey,
  classEndRowMessage,
  type ClassEndRow,
  type RowRefund,
} from "./seat-share-row";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/**
 * Whole-event refund: every attendee of a cancelled class or
 * webinar is refunded through the booking front door, one keyed refund per
 * seat, so each rail (gateway, in-ledger org funding, credits) settles exactly
 * as a single booking would.
 *
 * The seats are stamped owed in the cancelling commit
 * ({@link stampWholeEventRefundsOwed}), which owns every seat's marker or
 * refuses with nothing committed, and this drives a bounded bite of them
 * inline; the retry-auto-refunds sweep drains the rest, so a large roster never
 * outlives the request.
 */

export type WholeEventRefundSummary = {
  refundsIssued: number;
  refundedPaise: number;
  /** What the plan owed in cash when it ran: the most the run and the sweep after it can send. */
  plannedPaise: number;
  /** The part of `plannedPaise` this action newly owes: a seat already owed under this door's key was committed before. */
  committedPaise: number;
  /** The part of `committedPaise` still owed or in flight at the gateway when the run ended. */
  committedPendingPaise: number;
  childRefundIds: string[];
  /** `waitsForDispute`: the seat's refund is owed and waits for its payment dispute. */
  failures: { paymentId: string; error: string; waitsForDispute?: true }[];
  /** Seats whose balance was already fully refunded — a re-run, not an error. */
  skippedAlreadyRefunded: number;
  /** Seats stamped owed but left for the retry sweep once the inline bite was spent. */
  deferred: number;
  /** Seats nobody paid for: settled with nothing owed, never "already refunded". */
  freeSeats: number;
  /** Every seat was a skip and at least one had been refunded: nothing issued, deferred or failed. */
  alreadyRefunded: boolean;
  /** Every seat was free, so there was nothing to refund. */
  nothingToRefund: boolean;
};

/** The stamp's own transaction: its reads are a fixed number whatever the roster. */
const STAMP_TX_TIMEOUT_MS = 30_000;

/** Seats refunded inline before the rest is left to the retry sweep. */
const INLINE_SEAT_LIMIT = 10;
const INLINE_BUDGET_MS = 10_000;

function isPriceFreeSeat(p: {
  paymentIntent: string;
  amountPaise: number | bigint;
  originalAmountPaise: number | bigint;
}): boolean {
  return isPriceFreePayment({
    paymentIntent: p.paymentIntent,
    amountPaise: Number(p.amountPaise),
    listPricePaise: Number(p.originalAmountPaise),
  });
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type EventSeatPlan =
  /** `alreadyOwed`: an earlier run of this door stamped the seat and its refund has not settled. */
  | {
      kind: "owe";
      marker: RefundOwedMarker;
      alreadyOwed?: true;
      /** The seat's member pays it whole: what goes back to them, where the marker is of the price. */
      member?: MemberPart & UnpaidCharge;
    }
  | { kind: "settled"; free?: true }
  | { kind: "escalate"; delivered: number; partlyReturned: boolean }
  /** A refund on the payment does not record what it paid for: nothing is stamped and a person sizes the seat. */
  | { kind: "parked" };

type EventRefundArgs = {
  kind: "class" | "webinar";
  eventId: string;
  reason: string;
  /**
   * #1780 D-5 — per-seat class ledgers read BEFORE the cancel tombstoned the
   * sessions (classSeriesLedgers); each seat then refunds only what was not
   * delivered. Absent (a webinar, a moderation sweep) → every seat in full.
   */
  ledgers?: ReadonlyMap<string, SeatLedger>;
  /** Scopes the seat keys to the calling door, so two doors never share one refund. */
  dedupeKeyPrefix?: string;
} & (EventReleaseArgs | { basis: "unplaced" });

/**
 * A door that releases every seat at `releasedAt`: each class money seat with a
 * ledger is sized as a released seat ({@link releasedSeatSharesTx}); a webinar
 * seat keeps its refundable balance, which already nets every refund.
 */
type EventReleaseArgs = { basis?: undefined; releasedAt: Date };

/** A paid seat's payment as the plan reads it. */
type EventSeatPayment = {
  id: string;
  userId: string;
  appointmentId: string | null;
  createdAt: Date;
  amountPaise: number | bigint;
  paymentIntent: string;
} & Pick<ReleasedSeatArgs["payment"], "refunds" | "disputes">;

/** Sizes every money seat the door releases, all at once, by payment id. */
type ReleasedSeatsSizer = (
  seats: ReleasedSeatArgs[],
) => Promise<Map<string, ReleasedSeatShare>>;

/** A class-end seat with sessions it was sold but no row ever placed. */
type UnplacedSeat = {
  payment: EventSeatPayment;
  ledger: SeatLedger;
};

/** Sizes every class-end seat at once, by payment id. */
type UnplacedSeatsSizer = (
  seats: UnplacedSeat[],
) => Promise<Map<string, ReleasedSeatShare>>;

/**
 * What each SUCCEEDED seat of the event is owed, read on `db`: the undelivered
 * share clamped to the remaining balance, a whole credit restoration, a skip
 * when nothing is left, or an escalation the credits rail cannot pay. A seat
 * already released settled its money on the way out, so it is owed nothing.
 * With `releasedAt`, `sizeReleased` sizes the class money seats in one call; at
 * class end, `sizeUnplaced` sizes them, or leaves them to a person, in one call.
 */
async function planEventSeats(
  db: PrismaLike,
  args: EventRefundArgs,
  hooks: {
    sizeReleased: ReleasedSeatsSizer;
    sizeUnplaced: UnplacedSeatsSizer;
  },
): Promise<{
  plans: Map<string, EventSeatPlan>;
  currency: string;
  /** What each organisation's payment still holds, by its id, where its member does not pay it whole. */
  orgBalances: ReadonlyMap<string, number>;
}> {
  const prefix = args.dedupeKeyPrefix ?? "event-cancel";
  const eventFilter =
    args.kind === "webinar"
      ? { webinarId: args.eventId }
      : { classId: args.eventId };
  const seatPayments = await db.payment.findMany({
    where: {
      appointment: eventFilter,
      paymentStatus: "SUCCEEDED",
      // Retired rows stay out: the front door refuses them.
      deletedAt: null,
    },
    orderBy: { id: "asc" },
    select: {
      id: true,
      userId: true,
      appointmentId: true,
      createdAt: true,
      amountPaise: true,
      originalAmountPaise: true,
      organizationId: true,
      paymentIntent: true,
      refundOwedKey: true,
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  const payments = await atSessionPrice(db, seatPayments);
  const liveSeats = await liveSeatPayments(db, eventFilter, payments);
  const creditStates = await creditSeatStates(
    db,
    payments
      .filter((p) => isFreeCreditIntent(p.paymentIntent))
      .map((p) => p.id),
  );
  const unplacedBasis = args.basis === "unplaced";
  const releasedAt = args.basis === "unplaced" ? null : args.releasedAt;
  const plans = new Map<string, EventSeatPlan>();
  const owe = (
    paymentId: string,
    amountPaise: number | null,
  ): EventSeatPlan => ({
    kind: "owe",
    marker: {
      paymentId,
      amountPaise,
      key: `${prefix}:${args.eventId}:pay:${paymentId}`,
      reason: args.reason,
    },
  });
  const { sizeReleased, sizeUnplaced } = hooks;
  const released: ReleasedSeatArgs[] = [];
  const unplaced: UnplacedSeat[] = [];
  for (const p of payments) {
    // A free seat owes nothing and writes no refund record.
    if (isPriceFreeSeat(p)) {
      plans.set(p.id, { kind: "settled", free: true });
      continue;
    }
    if (!liveSeats.has(p.id)) {
      plans.set(p.id, { kind: "settled" });
      continue;
    }
    const ledger = args.ledgers?.get(p.id);
    // Class-end settlement owes only a seat whose ledger shows unplaced sessions.
    if (unplacedBasis && !(ledger && ledger.unplaced > 0)) {
      plans.set(p.id, { kind: "settled" });
      continue;
    }
    const key = `${prefix}:${args.eventId}:pay:${p.id}`;
    const credit = creditStates.get(p.id);
    if (credit) {
      // The credits rail restores whole or not at all, so a seat delivered part
      // of the series, or already partly returned, is escalated to a human.
      const partOwed =
        unplacedBasis && !!ledger && ledger.unplaced < ledger.heldCount;
      if (credit.claimed && credit.stillUsedPaise <= 0) {
        plans.set(p.id, { kind: "settled" });
      } else if (
        (ledger && ledger.deliveredHeld > 0) ||
        credit.claimed ||
        partOwed
      ) {
        plans.set(p.id, {
          kind: "escalate",
          delivered: ledger?.deliveredHeld ?? 0,
          partlyReturned: credit.claimed,
        });
      } else {
        plans.set(p.id, {
          kind: "owe",
          marker: {
            paymentId: p.id,
            amountPaise: null,
            key,
            reason: args.reason,
          },
        });
      }
      continue;
    }
    if (releasedAt && args.kind === "class" && ledger && p.appointmentId) {
      released.push({
        appointmentId: p.appointmentId,
        userId: p.userId,
        payment: p,
        releasedAt,
        cause: prefix,
        ownKey: `${prefix}:${args.eventId}:pay:${p.id}`,
      });
      // Decided below with the other released seats; the entry keeps the seat's place.
      plans.set(p.id, { kind: "settled" });
      continue;
    }
    if (unplacedBasis && ledger) {
      unplaced.push({ payment: p, ledger });
      plans.set(p.id, { kind: "settled" });
      continue;
    }
    const owed = owedBalancePaise(Number(p.amountPaise), p);
    plans.set(
      p.id,
      owed > 0
        ? {
            kind: "owe",
            marker: {
              paymentId: p.id,
              amountPaise: owed,
              key,
              reason: args.reason,
            },
          }
        : { kind: "settled" },
    );
  }
  if (released.length > 0) {
    const shares = await sizeReleased(released);
    for (const { payment } of released) {
      const share = shares.get(payment.id);
      if (share?.kind === "owe")
        plans.set(payment.id, owe(payment.id, share.amountPaise));
      else if (share?.kind === "parked")
        plans.set(payment.id, { kind: "parked" });
    }
  }
  if (unplaced.length > 0) {
    const shares = await sizeUnplaced(unplaced);
    for (const { payment } of unplaced) {
      const share = shares.get(payment.id);
      if (share?.kind === "owe")
        plans.set(payment.id, owe(payment.id, share.amountPaise));
      else if (share?.kind === "parked")
        plans.set(payment.id, { kind: "parked" });
    }
  }
  for (const { id, refundOwedKey, paidByMember } of payments) {
    const plan = plans.get(id);
    if (plan?.kind !== "owe") continue;
    const { key, amountPaise } = plan.marker;
    plans.set(id, {
      ...plan,
      ...(refundOwedKey === key && { alreadyOwed: true }),
      ...(paidByMember && {
        member: {
          ...memberPartOfPrice(
            paidByMember,
            amountPaise ?? paidByMember.leftPaise,
          ),
          ...unpaidChargeAfter(
            paidByMember,
            amountPaise ?? paidByMember.leftPaise,
          ),
        },
      }),
    });
  }
  const orgBalances = new Map(
    payments.flatMap((p) =>
      p.organizationId && !p.paidByMember
        ? [[p.id, owedBalancePaise(Number(p.amountPaise), p)] as const]
        : [],
    ),
  );
  // Settlement is INR-only by design, so the seats of one event share a currency.
  return { plans, currency: SETTLEMENT_CURRENCY, orgBalances };
}

/** The cash one owed seat sends back; a credit restoration carries none. */
export const seatCashPaise = (
  plan: Extract<EventSeatPlan, { kind: "owe" }>,
): number => plan.member?.refundPaise ?? plan.marker.amountPaise ?? 0;

/** The cash a plan owes. */
function plannedCashPaise(plans: ReadonlyMap<string, EventSeatPlan>): number {
  let total = 0;
  for (const plan of plans.values()) {
    if (plan.kind === "owe") total += seatCashPaise(plan);
  }
  return total;
}

/** The seats a plan newly owes. */
const newlyOwed = (plans: ReadonlyMap<string, EventSeatPlan>) =>
  new Map(
    [...plans].filter(([, plan]) => plan.kind === "owe" && !plan.alreadyOwed),
  );

/** The plan a cancel of the event would stamp if it ran now, read-only. */
export function previewEventSeats(
  kind: "class" | "webinar",
  eventId: string,
  ledgers: ReadonlyMap<string, SeatLedger> | null,
  opts: { dedupeKeyPrefix?: string; releasedAt?: Date } = {},
) {
  return planEventSeats(
    prisma,
    {
      kind,
      eventId,
      reason: "preview",
      ledgers: ledgers ?? undefined,
      dedupeKeyPrefix: opts.dedupeKeyPrefix,
      releasedAt: opts.releasedAt ?? new Date(),
    },
    {
      // The preview sizes a cancel, never class end.
      sizeUnplaced: async () => new Map(),
      sizeReleased: async (seats) => {
        const facts = await loadReleasedSeatFacts(prisma, seats);
        return new Map(
          seats.map((seat): [string, ReleasedSeatShare] => {
            const sized = sizeReleasedSeatFrom(seat, facts);
            if (sized.kind === "unrecorded") {
              return [seat.payment.id, { kind: "parked" }];
            }
            return [
              seat.payment.id,
              sized.kind === "money" && sized.amountPaise > 0
                ? { kind: "owe", amountPaise: sized.amountPaise }
                : { kind: "none" },
            ];
          }),
        );
      },
    },
  );
}

/**
 * The cancel preview's answer, from the same plan the cancel stamps, read-only:
 * the cash it would pay back, how many seats are refunded, and how many a
 * person decides: a refund on their payment records no purpose, or their
 * credits go back only in part.
 */
export async function quoteWholeEventRefunds(
  kind: "class" | "webinar",
  eventId: string,
  ledgers: ReadonlyMap<string, SeatLedger> | null,
  /** The door whose seat keys the run uses, so its own earlier refunds replay as they will when it runs. */
  dedupeKeyPrefix?: string,
): Promise<{
  owedPaise: number;
  seats: number;
  parkedSeats: number;
  currency: string;
  /** Each refunded seat's payment and its cash; null for a seat whose credit comes back whole. */
  owedSeats: { paymentId: string; amountPaise: number | null }[];
  /** What members get back beside it for what they paid past their limit, and what they no longer owe. */
  members: { refundPaise: number; cancelledPaise: number };
}> {
  const { plans, currency, orgBalances } = await previewEventSeats(
    kind,
    eventId,
    ledgers,
    { dedupeKeyPrefix },
  );
  const owedSeats: { paymentId: string; amountPaise: number | null }[] = [];
  let parkedSeats = 0;
  let unpaidPaise = 0;
  for (const plan of plans.values()) {
    if (plan.kind === "settled") continue;
    if (plan.kind === "parked" || plan.kind === "escalate") parkedSeats += 1;
    else {
      owedSeats.push({
        paymentId: plan.marker.paymentId,
        amountPaise: plan.marker.amountPaise ?? null,
      });
      unpaidPaise += plan.member?.cancelledPaise ?? 0;
    }
  }
  const refunds = owedSeats.flatMap(({ paymentId, amountPaise }) => {
    const beforePaise = orgBalances.get(paymentId);
    return beforePaise === undefined || amountPaise === null
      ? []
      : [
          [
            paymentId,
            { beforePaise, afterPaise: beforePaise - amountPaise },
          ] as const,
        ];
  });
  const beside = await quoteSeatShares(prisma, new Map(refunds));
  return {
    owedPaise: plannedCashPaise(plans),
    members: { ...beside, cancelledPaise: beside.cancelledPaise + unpaidPaise },
    seats: owedSeats.length,
    parkedSeats,
    currency,
    owedSeats,
  };
}

/**
 * The payments that still fund a live seat on the event: the seat row linked
 * to the payment, or a legacy unlinked seat of the same buyer.
 */
async function liveSeatPayments(
  db: PrismaLike,
  eventFilter: { webinarId: string } | { classId: string },
  payments: readonly { id: string; userId: string }[],
): Promise<Set<string>> {
  if (payments.length === 0) return new Set();
  const seats = await db.appointmentParticipant.findMany({
    where: {
      appointment: eventFilter,
      ...liveParticipant(),
      ...NOT_COLLABORATOR_ROW,
      OR: [
        { paymentId: { in: payments.map((p) => p.id) } },
        { paymentId: null, userId: { in: payments.map((p) => p.userId) } },
      ],
    },
    select: { userId: true, paymentId: true },
  });
  return new Set(
    payments
      .filter((p) =>
        seats.some(
          (s) =>
            s.paymentId === p.id ||
            (s.paymentId === null && s.userId === p.userId),
        ),
      )
      .map((p) => p.id),
  );
}

/**
 * Stamps every owed seat of the event on the caller's transaction, in one
 * statement, so the commit that cancels the event also records what it owes.
 * Every seat's marker must be this door's: a seat whose payment already owes
 * another door's refund refuses the whole cancel, so the caller commits nothing.
 */
export async function stampWholeEventRefundsOwed(
  tx: Tx,
  args: EventRefundArgs,
  /** Checks the plan's cash before anything is stamped; a throw rolls the caller's commit back. */
  assertPlanned?: (plannedPaise: number) => void,
): Promise<Map<string, EventSeatPlan>> {
  const { plans } = await planEventSeats(tx, args, {
    sizeReleased: (seats) => releasedSeatSharesTx(tx, seats),
    sizeUnplaced: (seats) => classEndSharesTx(tx, args.eventId, seats),
  });
  assertPlanned?.(plannedCashPaise(plans));
  await recordClearedMemberCashTx(tx, plans);
  const markers = [...plans.values()].flatMap((plan) =>
    plan.kind === "owe" ? [plan.marker] : [],
  );
  const stamped = await stampRefundsOwed(tx, markers);
  if (stamped < markers.length) {
    await assertOwnsEveryMarker(tx, markers, args);
  }
  // An overlapping run of this door stamped every seat after this one read them.
  if (stamped === 0) {
    for (const [id, plan] of plans) {
      if (plan.kind === "owe") plans.set(id, { ...plan, alreadyOwed: true });
    }
  }
  return plans;
}

/** An admin clears the cash of an event's refund, so each seat whose member pays it whole keeps what was planned for them. */
async function recordClearedMemberCashTx(
  tx: Tx,
  plans: ReadonlyMap<string, EventSeatPlan>,
): Promise<void> {
  const cleared = [...plans.values()].flatMap((plan) =>
    plan.kind === "owe" &&
    plan.member &&
    plan.marker.key.startsWith(ADMIN_EVENT_REFUND_KEY_PREFIX)
      ? [clearedMemberCashEvent(plan.marker, plan.member.refundPaise)]
      : [],
  );
  if (cleared.length > 0) await recordSystemEventsTx(tx, cleared);
}

/**
 * After a short batch stamp: a replay of this door's own key is owned; any
 * other marker (or none) on an owed seat refuses with the held-marker answer.
 */
async function assertOwnsEveryMarker(
  tx: Tx,
  markers: readonly RefundOwedMarker[],
  args: EventRefundArgs,
): Promise<void> {
  const rows = await tx.payment.findMany({
    where: { id: { in: markers.map((m) => m.paymentId) } },
    select: { id: true, refundOwedKey: true },
  });
  const held = new Map(rows.map((r) => [r.id, r.refundOwedKey]));
  const lost = markers.find((m) => held.get(m.paymentId) !== m.key);
  if (!lost) return;
  throw await heldMarkerRefusal(
    tx,
    lost.paymentId,
    { eventId: args.eventId, kind: args.kind, key: lost.key },
    args.kind,
  );
}

export async function refundWholeEventPayments(
  kind: "class" | "webinar",
  eventId: string,
  reason: string,
  initiatedByUserId: string | null,
  opts:
    | {
        /**
         * The plans the cancelling commit stamped. That commit released every
         * seat, so a fresh plan would read them all as already settled.
         */
        plans: ReadonlyMap<string, EventSeatPlan>;
        /** When the caller's request budget ends (ms epoch): no seat is driven inline past it. */
        until?: number;
      }
    | ({
        ledgers?: ReadonlyMap<string, SeatLedger>;
        dedupeKeyPrefix?: string;
        /** Checks the plan's cash before anything is stamped; a throw stamps nothing and is the run's answer. */
        assertPlanned?: (plannedPaise: number) => void;
      } & EventReleaseArgs),
): Promise<WholeEventRefundSummary> {
  const summary: WholeEventRefundSummary = {
    refundsIssued: 0,
    refundedPaise: 0,
    plannedPaise: 0,
    committedPaise: 0,
    committedPendingPaise: 0,
    childRefundIds: [],
    failures: [],
    skippedAlreadyRefunded: 0,
    deferred: 0,
    freeSeats: 0,
    alreadyRefunded: false,
    nothingToRefund: false,
  };
  const plans =
    "plans" in opts
      ? opts.plans
      : await prisma.$transaction(
          (tx) => {
            const { assertPlanned, ...release } = opts;
            return stampWholeEventRefundsOwed(
              tx,
              { kind, eventId, reason, ...release },
              assertPlanned,
            );
          },
          { timeout: STAMP_TX_TIMEOUT_MS },
        );
  summary.plannedPaise = plannedCashPaise(plans);
  // Every new seat is pending until its refund settles; the drive below takes the settled ones out.
  const pending = newlyOwed(plans);
  summary.committedPaise = plannedCashPaise(pending);
  if (plans.size === 0) return summary;

  const owing: string[] = [];
  for (const [paymentId, plan] of plans) {
    if (plan.kind === "settled" && plan.free) {
      summary.freeSeats += 1;
    } else if (plan.kind === "settled") {
      summary.skippedAlreadyRefunded += 1;
    } else if (plan.kind === "parked") {
      summary.failures.push({
        paymentId,
        error: `Payment ${paymentId}: a refund on it does not record what it paid for, so nothing was refunded for this seat; it waits in the Refunds queue for a person`,
      });
    } else if (plan.kind === "escalate") {
      summary.failures.push({
        paymentId,
        error:
          "partial credit restoration after delivered sessions needs a human",
      });
      await escalatePartialCredit({
        paymentId,
        eventId,
        kind,
        delivered: plan.delivered,
        partlyReturned: plan.partlyReturned,
        cause: reason,
      });
    } else {
      owing.push(paymentId);
    }
  }

  const ownKeys = owing.flatMap((paymentId) => {
    const plan = plans.get(paymentId);
    return plan?.kind === "owe" ? [plan.marker.key] : [];
  });
  const [rows, disputes] = await Promise.all([
    // Only this door's own markers: another door's later marker is that door's to drive.
    prisma.payment.findMany({
      where: { id: { in: owing }, refundOwedKey: { in: ownKeys } },
      orderBy: { refundOwedAt: "asc" },
      select: REFUND_OWED_SELECT,
    }),
    prisma.dispute.findMany({
      where: {
        paymentId: { in: owing },
        status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
      },
      select: { paymentId: true, status: true },
    }),
  ]);
  const disputed = new Map(disputes.map((d) => [d.paymentId, d.status]));
  const markers = rows.flatMap((row) => markerFromRow(row) ?? []);
  // A seat planned owed whose own marker is already gone was settled by a racing drive.
  summary.skippedAlreadyRefunded += owing.length - markers.length;
  const stillOwed = new Set(markers.map((marker) => marker.paymentId));
  for (const paymentId of owing) {
    if (!stillOwed.has(paymentId)) pending.delete(paymentId);
  }

  const inlineUntil = Date.now() + INLINE_BUDGET_MS;
  const deadline =
    "until" in opts && opts.until !== undefined
      ? Math.min(inlineUntil, opts.until)
      : inlineUntil;
  let driven = 0;
  let firstError: unknown;
  for (const marker of markers) {
    const dispute = disputed.get(marker.paymentId);
    if (dispute) {
      // The marker waits for the dispute; the sweep skips it until it resolves.
      summary.failures.push({
        paymentId: marker.paymentId,
        error: `Payment ${marker.paymentId} has an open dispute (${dispute}); resolve it before refunding`,
        waitsForDispute: true,
      });
      continue;
    }
    if (driven >= INLINE_SEAT_LIMIT || Date.now() >= deadline) {
      summary.deferred += 1;
      continue;
    }
    driven += 1;
    const outcome = await driveRefundOwed(marker, { initiatedByUserId });
    if (
      outcome.kind === "settled" ||
      ("refund" in outcome && outcome.refund.status !== "PENDING")
    ) {
      pending.delete(marker.paymentId);
    }
    switch (outcome.kind) {
      case "refunded":
        summary.refundsIssued += 1;
        summary.refundedPaise += outcome.refund.amountRefundedPaise;
        summary.childRefundIds.push(outcome.refund.refundId);
        break;
      case "replayed":
      case "settled":
        summary.skippedAlreadyRefunded += 1;
        break;
      case "blocked":
        summary.failures.push(
          outcome.by === "dispute"
            ? {
                paymentId: marker.paymentId,
                error: `Payment ${marker.paymentId} has an open dispute; resolve it before refunding`,
                waitsForDispute: true,
              }
            : outcome.by === "dispute-figure"
              ? {
                  paymentId: marker.paymentId,
                  error: `Payment ${marker.paymentId}: a closed dispute has not reported what the bank took; the refund sweep sends what is left once it does`,
                  waitsForDispute: true,
                }
              : {
                  paymentId: marker.paymentId,
                  error: `Payment ${marker.paymentId}: the owed refund changed while it was being sent; the refund sweep sends what is left`,
                },
        );
        break;
      case "failed":
        firstError ??= outcome.error;
        summary.failures.push({
          paymentId: marker.paymentId,
          error: errMsg(outcome.error),
        });
        break;
    }
  }
  summary.committedPendingPaise = plannedCashPaise(pending);
  // One Sentry event per call, never per seat.
  if (firstError !== undefined) {
    reportSentryError(firstError, {
      subsystem: "payments",
      tags: { feature: "whole-event-refund" },
      extra: { eventId, kind, failed: summary.failures.length },
    });
  }

  const allSkipped =
    summary.refundsIssued === 0 &&
    summary.failures.length === 0 &&
    summary.deferred === 0 &&
    summary.skippedAlreadyRefunded + summary.freeSeats === plans.size;
  summary.nothingToRefund = allSkipped && summary.freeSeats === plans.size;
  summary.alreadyRefunded = allSkipped && summary.skippedAlreadyRefunded > 0;

  return summary;
}

/**
 * Each paid class seat's ledger by payment id, joined at the later of its
 * participant row and its payment (a re-bought seat reuses the row). At most
 * four reads on `db` whatever the roster, so a door's transaction stays short.
 */
export async function classSeriesLedgers(
  classId: string,
  db: PrismaLike = prisma,
  now: Date = new Date(),
): Promise<Map<string, SeatLedger>> {
  const orders = await db.payment.findMany({
    where: {
      appointment: { classId },
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: {
      id: true,
      amountPaise: true,
      paymentIntent: true,
      userId: true,
      createdAt: true,
      appointmentId: true,
    },
  });
  const payments = await atSessionPrice(db, orders);
  const ledgers = new Map<string, SeatLedger>();
  if (payments.length === 0) return ledgers;
  const seats = await db.appointmentParticipant.findMany({
    where: {
      appointment: { classId },
      userId: { in: payments.map((p) => p.userId) },
    },
    select: {
      id: true,
      userId: true,
      createdAt: true,
      holdStartedAt: true,
      sessionsSold: true,
    },
  });
  const placed = payments.flatMap((p) =>
    p.appointmentId ? [{ ...p, appointmentId: p.appointmentId }] : [],
  );
  const sessions = await seatSessionsByAppointment(
    db,
    placed.map((p) => p.appointmentId),
  );
  for (const p of placed) {
    const seat = seats.find((s) => s.userId === p.userId);
    const { N, occurrences } = sessions.get(p.appointmentId) ?? {
      N: 0,
      isClass: true,
      occurrences: [],
    };
    ledgers.set(
      p.id,
      seatLedgerFrom({
        N,
        amountPaise: p.amountPaise,
        joinedAt: seat ? seatJoinedAt(seat, p) : p.createdAt,
        occurrences,
        now,
        // A paid class seat is sized only from the sessions it stores.
        sessionsSold: storedSessionsSold(seat ?? {}),
      }),
    );
  }
  return ledgers;
}

/**
 * What a seat released at `releasedAt` with nothing refunded is owed for what
 * it was not delivered: every session it holds that had not ended by then,
 * less what is owed or paid for any of them under its own key or recorded as
 * paying a top-up held for one, capped at the balance; what it includes of a held top-up
 * is settled inside it, and the rest stays owed under the top-up. A null amount is a
 * whole credit restoration. A credit seat delivered part of its sessions is
 * queued for a person in the caller's commit, because the credits rail cannot
 * split, and owes no marker; so does a seat with nothing left to return.
 */
export async function releasedSeatOwedTx(
  tx: Tx,
  args: ReleasedSeatArgs,
): Promise<{ amountPaise: number | null } | null> {
  const share = await releasedSeatShareTx(tx, args);
  return share.kind === "owe" ? { amountPaise: share.amountPaise } : null;
}

type ReleasedSeatArgs = {
  appointmentId: string;
  userId: string;
  payment: {
    id: string;
    amountPaise: bigint | number;
    paymentIntent: string;
    createdAt: Date;
    refunds: { amountPaise: number; status: string }[];
    disputes: {
      amountPaise: number;
      status: string;
      deductedAmountPaise: number | null;
    }[];
  };
  releasedAt: Date;
  /** Why the seat was released, for the operator's queue row. */
  cause: string;
  /** What a lost dispute's return already took off another obligation's owed marker in the caller's transaction. */
  returnAbsorbedPaise?: number;
  /** The door's own refund key: a re-run replays its own refund instead of counting it against itself. */
  ownKey?: string;
  /** The door's own price of the sessions not delivered (a learner's leave prices them at notice); absent, each session not ended by `releasedAt` at its full price. */
  undeliveredPaise?: number;
  /** The door's own count of sessions delivered, given with `undeliveredPaise`; absent, the sessions ended by `releasedAt`. */
  deliveredHeld?: number;
  /** With `undeliveredPaise`, what each session number it pays under its price is paid. */
  sessionPrices?: ReadonlyMap<number, number>;
  /** The seat leaves a class that goes on: a void nobody confirmed is not refunded here, but once its verdict is (`oweReleasedSeats`). */
  openVoidsWait?: true;
  /** The caller already holds the payment row `FOR UPDATE`, so the share does not lock it again. */
  paymentLocked?: true;
};

/** A released seat's answer: a marker to stamp (null amount: a whole credit restoration), parked for a person, or nothing owed. */
export type ReleasedSeatShare =
  | { kind: "owe"; amountPaise: number | null }
  | { kind: "parked" }
  | { kind: "none" };

/**
 * {@link releasedSeatShareTx}'s answer for a quote: the same facts and sizing,
 * with no row locked and nothing written.
 */
export async function previewReleasedSeatShare(
  db: PrismaLike,
  args: ReleasedSeatArgs,
): Promise<ReleasedSeatShare> {
  const sized = sizeReleasedSeatFrom(
    args,
    await loadReleasedSeatFacts(db, [args]),
  );
  if (sized.kind === "credit") {
    return sized.deliveredHeld === 0
      ? { kind: "owe", amountPaise: null }
      : { kind: "none" };
  }
  if (sized.kind === "unrecorded") return { kind: "parked" };
  return sized.amountPaise > 0
    ? { kind: "owe", amountPaise: sized.amountPaise }
    : { kind: "none" };
}

/** {@link releasedSeatOwedTx}'s answer, with a seat parked for a person told apart from one owed nothing. */
export async function releasedSeatShareTx(
  tx: Tx,
  args: ReleasedSeatArgs,
): Promise<ReleasedSeatShare> {
  const shares = await releasedSeatSharesTx(tx, [args]);
  return shares.get(args.payment.id) ?? { kind: "none" };
}

/**
 * {@link releasedSeatShareTx} for every seat a door releases in one commit, by
 * payment id: one lock statement and a fixed number of reads whatever the
 * roster, then writes only for the seats that need one.
 */
export async function releasedSeatSharesTx(
  tx: Tx,
  seats: readonly ReleasedSeatArgs[],
): Promise<Map<string, ReleasedSeatShare>> {
  const shares = new Map<string, ReleasedSeatShare>();
  if (seats.length === 0) return shares;
  // A refund row's foreign-key KEY SHARE waits on this FOR UPDATE; a refund reserved before it
  // retries on this commit (Serializable), so the share and every refund see each other.
  await lockPaymentsTx(
    tx,
    seats.filter((s) => !s.paymentLocked).map((s) => s.payment.id),
  );
  const facts = await loadReleasedSeatFacts(tx, seats);
  const unrecorded: Parameters<typeof recordSeatShareRowsTx>[1][number][] = [];
  const settling: SettlingSeat[] = [];
  for (const seat of seats) {
    const paymentId = seat.payment.id;
    const sized = sizeReleasedSeatFrom(seat, facts);
    if (sized.kind === "credit") {
      if (sized.deliveredHeld === 0) {
        shares.set(paymentId, { kind: "owe", amountPaise: null });
        continue;
      }
      await recordPartialCreditTx(tx, {
        paymentId,
        appointmentId: seat.appointmentId,
        delivered: sized.deliveredHeld,
        cause: seat.cause,
      });
      shares.set(paymentId, { kind: "none" });
      continue;
    }
    settling.push({ paymentId, cause: seat.cause, includes: sized.includes });
    if (sized.kind === "unrecorded") {
      unrecorded.push({
        row: {
          paymentId,
          appointmentId: seat.appointmentId,
          cause: seat.cause,
          undeliveredPaise: sized.undeliveredPaise,
          returnedPaise: sized.returnedPaise,
          deliveredOccurrenceIds: sized.deliveredOccurrenceIds,
          bankFigurePaise: sized.bankFigurePaise,
          balancePaise: sized.balancePaise,
        },
        refunds: sized.refunds,
      });
      shares.set(paymentId, { kind: "parked" });
    } else {
      shares.set(
        paymentId,
        sized.amountPaise > 0
          ? { kind: "owe", amountPaise: sized.amountPaise }
          : { kind: "none" },
      );
    }
  }
  await recordSeatShareRowsTx(tx, unrecorded);
  // One unit, one obligation: what a seat's figure, sent or left to a person, includes of a held top-up is settled inside it.
  await settleTopUpsIntoSeatSharesTx(tx, settling);
  return shares;
}

/** What a released seat's share is read from, for one payment. */
type ReleasedSeatFacts = {
  /** The price of a seat its member paid whole; null where the payment is the price. */
  pricePaise: number | null;
  /** Every refund of the payment, oldest first. */
  refunds: {
    id: string;
    dedupeKey: string | null;
    amountPaise: number;
    status: string;
    metadata: unknown;
  }[];
  disputes: {
    amountPaise: number;
    status: string;
    deductedAmountPaise: number | null;
  }[];
  marker: { refundOwedKey: string | null; refundOwedPaise: number | null };
};

type ReleasedSeatsFacts = {
  byPayment: Map<string, ReleasedSeatFacts>;
  seats: {
    id: string;
    appointmentId: string;
    userId: string;
    createdAt: Date;
    holdStartedAt: Date | null;
    sessionsPurchased: number | null;
    sessionsSold: number[];
  }[];
  sessions: Awaited<ReturnType<typeof seatSessionsByAppointment>>;
};

/** Everything the shares of `seats` are sized from, in a fixed number of reads on `db` whatever their count. */
async function loadReleasedSeatFacts(
  db: PrismaLike,
  seats: readonly Pick<
    ReleasedSeatArgs,
    "appointmentId" | "userId" | "payment"
  >[],
): Promise<ReleasedSeatsFacts> {
  const ids = [...new Set(seats.map((s) => s.payment.id))];
  const appointmentIds = [...new Set(seats.map((s) => s.appointmentId))];
  // Sequential: the caller's transaction runs one statement at a time.
  const refunds = await db.refund.findMany({
    where: { paymentId: { in: ids } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      paymentId: true,
      dedupeKey: true,
      amountPaise: true,
      status: true,
      metadata: true,
    },
  });
  const disputes = await db.dispute.findMany({
    where: { paymentId: { in: ids } },
    select: {
      paymentId: true,
      amountPaise: true,
      status: true,
      deductedAmountPaise: true,
    },
  });
  const markers = await db.payment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      amountPaise: true,
      paymentIntent: true,
      refundOwedKey: true,
      refundOwedPaise: true,
    },
  });
  const paidByMember = await readPaidByMember(db, markers);
  const participants = await db.appointmentParticipant.findMany({
    where: {
      appointmentId: { in: appointmentIds },
      userId: { in: [...new Set(seats.map((s) => s.userId))] },
    },
    select: {
      id: true,
      appointmentId: true,
      userId: true,
      createdAt: true,
      holdStartedAt: true,
      sessionsPurchased: true,
      sessionsSold: true,
    },
  });
  const sessions = await seatSessionsByAppointment(db, appointmentIds);
  const byPayment = new Map<string, ReleasedSeatFacts>();
  for (const id of ids) {
    const marker = markers.find((m) => m.id === id);
    if (!marker) throw new Error(`Payment ${id} not found`);
    byPayment.set(id, {
      pricePaise: paidByMember.get(id)?.pricePaise ?? null,
      refunds: refunds
        .filter((r) => r.paymentId === id)
        .map((r) => ({ ...r, amountPaise: refundPricePaise(r) })),
      disputes: disputes
        .filter((d) => d.paymentId === id)
        .map((d) => ({
          amountPaise: Number(d.amountPaise),
          status: d.status,
          deductedAmountPaise:
            d.deductedAmountPaise === null
              ? null
              : Number(d.deductedAmountPaise),
        })),
      marker: {
        refundOwedKey: marker.refundOwedKey,
        refundOwedPaise:
          marker.refundOwedPaise === null
            ? null
            : Number(marker.refundOwedPaise),
      },
    });
  }
  return { byPayment, seats: participants, sessions };
}

type SeatSizing =
  | { kind: "credit"; deliveredHeld: number }
  | {
      kind: "unrecorded";
      refunds: RowRefund[];
      undeliveredPaise: number;
      returnedPaise: number;
      deliveredOccurrenceIds: string[];
      bankFigurePaise: number;
      balancePaise: number;
      includes: SettlingSeat["includes"];
    }
  | {
      kind: "money";
      amountPaise: number;
      includes: SettlingSeat["includes"];
    };

/** One released seat's share from its facts, with nothing read or written: the one sizing every release door and the cancel preview share. */
function sizeReleasedSeatFrom(
  args: ReleasedSeatArgs,
  facts: ReleasedSeatsFacts,
): SeatSizing {
  const own = facts.byPayment.get(args.payment.id);
  if (!own) throw new Error(`Payment ${args.payment.id} was not read`);
  const payment = {
    ...args.payment,
    amountPaise: own.pricePaise ?? args.payment.amountPaise,
    refunds: own.refunds.map((r) => ({
      amountPaise: r.amountPaise,
      status: r.status,
    })),
    disputes: own.disputes,
  };
  const seat = facts.seats.find(
    (s) => s.appointmentId === args.appointmentId && s.userId === args.userId,
  );
  const read = facts.sessions.get(args.appointmentId) ?? {
    N: 0,
    isClass: false,
    occurrences: [],
  };
  const sessions =
    args.openVoidsWait && read.isClass
      ? { ...read, occurrences: read.occurrences.map(leftToVerdict) }
      : read;
  const joinedAt = seat ? seatJoinedAt(seat, payment) : payment.createdAt;
  const { refundPaise: heldPaise, deliveredHeld } = releasedSeatRefundPaise({
    ...sessions,
    amountPaise: payment.amountPaise,
    joinedAt,
    id: seat?.id,
    sessionsSold: seat?.sessionsSold,
    releasedAt: args.releasedAt,
  });
  const refundPaise = args.undeliveredPaise ?? heldPaise;
  const delivered = args.deliveredHeld ?? deliveredHeld;
  if (isFreeCreditIntent(payment.paymentIntent)) {
    return { kind: "credit", deliveredHeld: delivered };
  }
  const bankFigurePaise = payment.disputes
    .filter((d) => !disputeAwaitsFigure(d))
    .reduce((sum, d) => sum + disputeReturnedPaise(d), 0);
  // A refund on the payment that does not say what it paid for leaves the share to a person: nothing is stamped or held.
  const refunds: RowRefund[] = own.refunds
    .filter((r) => LIVE_REFUND_STATUSES.has(r.status))
    .map(({ id, dedupeKey, amountPaise, metadata, status }) => ({
      id,
      dedupeKey,
      amountPaise,
      metadata,
      status,
    }));
  const balancePaise = refundableBalancePaise(
    Number(payment.amountPaise),
    payment,
  );
  // With nothing delivered the share is the balance, whatever an earlier refund paid for.
  const nothingDelivered = delivered === 0;
  // A re-run of the door replays its own refund under its key, so only other doors' money counts against the share.
  const ofOtherDoors = (key: string | null) =>
    !args.ownKey || key?.split(":restored:")[0] !== args.ownKey;
  const sessionRefunds = refunds.filter((r) => ofOtherDoors(r.dedupeKey));
  const sessionMarker = ofOtherDoors(own.marker.refundOwedKey)
    ? own.marker
    : null;
  const sold = sessions.isClass ? storedSessionsSold(seat ?? {}) : null;
  /** What `sent` refunds and the marker already returned of the sessions this release counts as undelivered. */
  const alreadyReturned = (
    sent: readonly SessionRefund[],
    marker: OwedMarker | null = sessionMarker,
  ) => {
    // A session the learner took back was not given to them, so its refund never pays for another session.
    const beyondShare = sold
      ? sessionReturnsBeyondSharePaise({
          paymentId: payment.id,
          refunds: sent,
          marker,
          occurrences: sessions.occurrences,
          prices: sessionPrices(payment.amountPaise, sold),
          releasedAt: args.releasedAt,
          forfeitsInProgress: args.deliveredHeld !== undefined,
          sessionPrices: args.sessionPrices,
        })
      : 0;
    // An incident's refund is a separate obligation, but a session it already returned is not returned again.
    const incident = incidentReturnsUndeliveredPaise({
      paymentId: payment.id,
      refunds: sent,
      marker,
      occurrences: sessions.occurrences,
      joinedAt,
      sessionsSold: sold,
      releasedAt: args.releasedAt,
    });
    return {
      paise:
        sessionsOwedPaiseFrom(payment.id, sent, marker) -
        beyondShare +
        incident.paise,
      incidentUnsentPaise: incident.unsentMarkerPaise,
    };
  };
  const returned = alreadyReturned(sessionRefunds);
  // A held top-up is inside the figure by what the figure would lose had the top-up been sent; oldest first.
  const includes = (held: readonly HeldTopUp[]) => {
    let sent: readonly SessionRefund[] = sessionRefunds;
    let counted = returned.paise;
    let left = Math.max(0, refundPaise - counted);
    return held.map(({ doorKey, unpaidPaise }) => {
      sent = [
        ...sent,
        { dedupeKey: doorKey, amountPaise: unpaidPaise, metadata: null },
      ];
      const next = alreadyReturned(sent).paise;
      const inside = Math.min(left, Math.max(0, next - counted));
      counted = next;
      left -= inside;
      return inside;
    });
  };
  // The same balance the share is stamped on, so a dispute still waiting for its figure does not hide the question.
  if (
    owedBalancePaise(Number(payment.amountPaise), payment) > 0 &&
    !nothingDelivered &&
    !refunds.every(purposeRecorded)
  ) {
    return {
      kind: "unrecorded",
      refunds,
      undeliveredPaise: refundPaise,
      // The owed refund still unsent comes off once it is sent.
      returnedPaise: alreadyReturned(sessionRefunds, null).paise,
      deliveredOccurrenceIds: deliveredOccurrenceIds(
        sessions.occurrences,
        sold ?? [],
        args.releasedAt,
      ),
      bankFigurePaise,
      balancePaise,
      includes,
    };
  }
  // Every door that releases a seat computes its share here.
  return {
    kind: "money",
    includes,
    amountPaise: releasedSeatOwedPaise({
      undeliveredPaise: refundPaise,
      sessionsOwedPaise: returned.paise,
      payment,
      // The bank's figure nets the share once, whichever door releases the seat.
      lessReturnedPaise: Math.max(
        0,
        bankFigurePaise - (args.returnAbsorbedPaise ?? 0),
      ),
      ...(nothingDelivered
        ? {
            unsentOwedPaise:
              unsentSessionsOwedPaiseFrom(
                payment.id,
                sessionRefunds,
                sessionMarker,
              ) + returned.incidentUnsentPaise,
          }
        : {}),
    }),
  };
}

/**
 * Class end for every seat sold sessions no row ever placed, from one refund
 * snapshot read under the payment rows' lock: each is owed its never-scheduled
 * share less what this class already paid back for undelivered sessions (its
 * class-end and admin whole-event refunds, keyed or recorded on a hand refund),
 * capped at the balance. A seat still owed something whose payment carries a
 * refund that does not record what it paid for is owed nothing automatically,
 * and one ops item gives a person the facts.
 */
async function classEndSharesTx(
  tx: Tx,
  classId: string,
  seats: readonly UnplacedSeat[],
): Promise<Map<string, ReleasedSeatShare>> {
  const shares = new Map<string, ReleasedSeatShare>();
  if (seats.length === 0) return shares;
  const ids = seats.map((s) => s.payment.id);
  await lockPaymentsTx(tx, ids);
  const refunds = await tx.refund.findMany({
    where: { paymentId: { in: ids } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      paymentId: true,
      dedupeKey: true,
      amountPaise: true,
      status: true,
      metadata: true,
    },
  });
  const ofThisClass = (key: string) =>
    [CLASS_END_REFUND_KEY_PREFIX, ADMIN_EVENT_REFUND_KEY_PREFIX].some(
      (prefix) => key.split(":restored:")[0].startsWith(`${prefix}${classId}:`),
    );
  const unrecorded: (UnplacedSeat & {
    owedPaise: number;
    live: typeof refunds;
    balancePaise: number;
  })[] = [];
  for (const seat of seats) {
    const { payment, ledger } = seat;
    const own = refunds.flatMap((r) =>
      r.paymentId === payment.id
        ? [{ ...r, amountPaise: refundPricePaise(r) }]
        : [],
    );
    const live = own.filter((r) => LIVE_REFUND_STATUSES.has(r.status));
    const balances = {
      refunds: own,
      disputes: payment.disputes,
    };
    const paid = live.reduce(
      (sum, r) => sum + refundPaidForPaise(r, payment.id, ofThisClass),
      0,
    );
    const owedPaise = Math.min(
      ledger.unplacedPaise - paid,
      owedBalancePaise(Number(payment.amountPaise), balances),
    );
    if (owedPaise <= 0) {
      shares.set(payment.id, { kind: "none" });
    } else if (!live.every(purposeRecorded)) {
      shares.set(payment.id, { kind: "parked" });
      unrecorded.push({
        ...seat,
        owedPaise,
        live,
        balancePaise: refundableBalancePaise(
          Number(payment.amountPaise),
          balances,
        ),
      });
    } else {
      shares.set(payment.id, { kind: "owe", amountPaise: owedPaise });
    }
  }
  if (unrecorded.length === 0) return shares;
  const correlationIdOf = (paymentId: string) =>
    classEndRowKey(classId, paymentId);
  const seen = await tx.systemEvent.findMany({
    where: {
      correlationId: {
        in: unrecorded.map((s) => correlationIdOf(s.payment.id)),
      },
    },
    select: { correlationId: true },
  });
  const events: Parameters<typeof recordSystemEventsTx>[1][number][] = [];
  const holds: PaymentHold[] = [];
  for (const { payment, owedPaise, ledger, live, balancePaise } of unrecorded) {
    const correlationId = correlationIdOf(payment.id);
    if (seen.some((e) => e.correlationId === correlationId)) continue;
    const row: ClassEndRow = {
      paymentId: payment.id,
      classId,
      sessionsSold: ledger.heldCount,
      sessionsUnplaced: ledger.unplaced,
      unplacedPaise: owedPaise,
      balancePaise,
      refundIds: live.map((r) => r.id),
    };
    events.push({
      category: "PAYMENT",
      severity: "WARN",
      message: classEndRowMessage(row, { refunds: live, balancePaise }),
      context: row,
      correlationId,
    });
    holds.push({
      paymentId: payment.id,
      sourceRef: correlationId,
      note: PERSON_SIZES_NOTE,
    });
  }
  await recordSystemEventsTx(tx, events);
  await holdForPersonsAnswer(tx, holds);
  return shares;
}

/** The dedupe prefix of class-end settlement; each seat's key is `class-end:<classId>:pay:<paymentId>`. */
const CLASS_END_DEDUPE_PREFIX = CLASS_END_REFUND_KEY_PREFIX.slice(0, -1);

/** What class-end settlement stamped: seats owed a refund, and credit seats queued for a human. */
export type ClassEndSettlement = {
  owed: number;
  owedPaise: number;
  escalated: number;
};

/**
 * Class-end settlement, on the completing transaction: every live paid seat is
 * stamped owed what the sessions it was sold but no row ever placed are worth,
 * net of any class-end refund already paid, and a credit seat owed part of its value is queued for a human in the same commit.
 * Nothing is driven here: the retry-auto-refunds sweep drives the markers, and
 * each marker holds its payment's earnings until the refund settles. A seat
 * whose payment owes another door's refund refuses, so the completion commits nothing;
 * one whose payment carries a refund with no recorded purpose is left to a person.
 */
export async function stampClassEndRefundsOwed(
  tx: Tx,
  classId: string,
): Promise<ClassEndSettlement> {
  const plans = await stampWholeEventRefundsOwed(tx, {
    kind: "class",
    eventId: classId,
    reason: "class ended with sessions that were never scheduled",
    ledgers: await classSeriesLedgers(classId, tx),
    dedupeKeyPrefix: CLASS_END_DEDUPE_PREFIX,
    basis: "unplaced",
  });
  const settlement: ClassEndSettlement = {
    owed: 0,
    owedPaise: 0,
    escalated: 0,
  };
  for (const [paymentId, plan] of plans) {
    if (plan.kind === "owe") {
      settlement.owed += 1;
      settlement.owedPaise += seatCashPaise(plan);
    } else if (plan.kind === "escalate") {
      settlement.escalated += 1;
      await recordPartialCreditTx(tx, {
        paymentId,
        eventId: classId,
        kind: "class",
        delivered: plan.delivered,
        partlyReturned: plan.partlyReturned,
        cause: "class-end",
      });
    }
  }
  return settlement;
}

/**
 * What a class its host ended early owes, on the ending transaction and before it releases the sessions ahead: every
 * live paid seat's share of what it was not given, sized as the whole-class cancel sizes it, under the class-end key.
 */
export async function stampClassEndedEarlyRefundsOwed(
  tx: Tx,
  args: {
    classId: string;
    reason: string;
    endedAt: Date;
    /** Checks the cash before anything is stamped; a throw rolls the caller's commit back. */
    assertPlanned: (plannedPaise: number) => void;
  },
): Promise<Map<string, EventSeatPlan>> {
  return stampWholeEventRefundsOwed(
    tx,
    {
      kind: "class",
      eventId: args.classId,
      reason: args.reason,
      ledgers: await classSeriesLedgers(args.classId, tx, args.endedAt),
      dedupeKeyPrefix: CLASS_END_DEDUPE_PREFIX,
      releasedAt: args.endedAt,
    },
    args.assertPlanned,
  );
}

/**
 * Refund ONE attendee's seat when the organiser removes them from a live
 * class/webinar (#1003).
 *
 * The participant-removal endpoints moved the roster and left the money alone:
 * an expert could pull a paying attendee out of an event and keep the fee,
 * with no refund, no earnings reversal and no notice to the attendee. The
 * moderation bulk-cancel has always refunded a removed attendee in full; the
 * interactive endpoints were the outlier.
 *
 * ## Who initiated the removal matters for the % (#1005)
 *
 * Historically only organisers hit this helper, so it always passed
 * `isExpertInitiated: true` into `computeRefundPct` (full
 * `expertInitiatedPct`, clock ignored). Self-leave reused that path and
 * paid out organiser-fault money even after the session had started — the
 * dialog copy promised "under the event's cancellation policy", which is the
 * attendee notice tiers.
 *
 * Default remains `"organiser"` so existing roster/moderation callers keep the
 * full-refund behaviour without an explicit flag. Self-leave must pass
 * `"attendee"` and we resolve `hoursUntilStart` from the next future live slot
 * (`startsAt >= now`) so a mid-program class leave uses the upcoming session,
 * not a past COMPLETED/UNVERIFIED row that would force 0%.
 *
 * Never throws: the roster change has already committed.
 */
export async function refundRemovedAttendeeSeat(args: {
  kind: "class" | "webinar";
  eventId: string;
  attendeeUserId: string;
  initiatedByUserId: string | null;
  /**
   * Defaults to organiser (full tier). Pass `"attendee"` for learner
   * self-leave so notice-window tiers apply.
   */
  initiatedBy?: "organiser" | "attendee";
  /**
   * #1780 — the seat-leave rule's answer (lib/booking/seat-leave.ts): `full`
   * refunds 100 % with no ladder; a class quote arrives as `amountPaise`.
   */
  mode?: "full";
  amountPaise?: number;
  /** #1780 — the seat's key; the payment id is appended (a re-bought seat is a new sale). */
  dedupeKey?: string;
  /**
   * The sale this refund is for, when the caller already knows it.
   *
   * Absent, the payment is re-derived below — which is the right answer for the
   * roster doors, where the actor names a SEAT and the rule is deliberately
   * "the one they bought first". It is the wrong answer for a capture that has
   * already landed on a known Payment: the capture's own seat is the NEWEST
   * participant row (pre-#1319 data holds one row per session appointment, so
   * `confirmSeatAfterCapture` re-reads newest-first), and on a class whose
   * legacy rows still carry a session payment apiece the re-derivation answers
   * with a DIFFERENT payment — refunding money the capture never took and
   * leaving the captured money with the buyer, on a seat that is not there.
   *
   * Addressing the payment by id keeps every rail decision below intact (credit
   * restoration, the org wallet/invoice/licence reversal, the gateway phases and
   * the attendee notice) — only the SELECT changes. It is still scoped to the
   * event and the buyer, so a payment for some other seat cannot be reached
   * through it.
   */
  paymentId?: string;
}): Promise<{
  amountRefundedPaise: number;
  refundPct: number;
  /**
   * Which rail returned the seat fee, or null when nothing moved. The
   * organiser's toast has to say where the money went, and only the gateway
   * rail reaches the attendee — an org-funded seat returns to the sponsor's
   * wallet, accrual or licence, which the attendee never held.
   */
  rail: FundingRail | null;
  /** Set when the seat was free: nothing was paid, so nothing is refunded. */
  freeBooking?: true;
  /** The gateway is still settling the refund. */
  pending?: boolean;
} | null> {
  const eventFilter =
    args.kind === "webinar"
      ? { webinarId: args.eventId }
      : { classId: args.eventId };
  // Missing flag = legacy organiser path; do not flip the money default.
  const isOrganiserInitiated =
    (args.initiatedBy ?? "organiser") === "organiser";

  // Hoisted so the catch can scope its ops event to the funding organisation;
  // a failure reported against `null` never reaches the org that is owed it.
  let organizationId: string | null = null;

  try {
    const paid = await prisma.payment.findFirst({
      // Deterministic: the seat they bought first is the one being released —
      // unless the caller named the sale, which is the only way this door can
      // be sure it is refunding the payment in front of it.
      ...(args.paymentId ? {} : { orderBy: { createdAt: "asc" } }),
      // One joined statement where "query" loads the refunds, disputes and
      // policy tiers separately; every caller, free seat included, reaches it.
      relationLoadStrategy: "join",
      where: {
        ...(args.paymentId ? { id: args.paymentId } : {}),
        userId: args.attendeeUserId,
        appointment: eventFilter,
        paymentStatus: "SUCCEEDED",
        // #1780 decision 11 — credit-funded (free_, amount 0) seats are in:
        // they restore credits under the same rule (see creditSeatRefund).
        deletedAt: null,
      },
      select: {
        id: true,
        amountPaise: true,
        originalAmountPaise: true,
        paymentIntent: true,
        organizationId: true,
        ...REFUNDABLE_BALANCE_SELECT,
        appointment: { select: { cancellationPolicy: POLICY_TERMS_INCLUDE } },
      },
    });
    const payment = await oneAtSessionPrice(prisma, paid);
    if (!payment) return null;
    // Free and credit-funded seats are told apart only here: a price-free seat
    // owes nothing, while a ₹0 credit-funded seat must reach creditSeatRefund.
    if (isPriceFreeSeat(payment)) {
      return {
        amountRefundedPaise: 0,
        refundPct: 100,
        rail: null,
        freeBooking: true,
      };
    }
    organizationId = payment.organizationId;
    const dedupeKey = args.dedupeKey
      ? `${args.dedupeKey}:pay:${payment.id}`
      : undefined;
    if (isFreeCreditIntent(payment.paymentIntent)) {
      return await creditSeatRefund(args, payment.id, dedupeKey);
    }

    // Organiser branch ignores the clock inside computeRefundPct; skip the
    // slot lookup. Attendee branch needs a real hoursUntilStart — negative
    // means already started → 0% under the tiers (and the DELETE route should
    // have 400'd before we got here for self-leave).
    let hoursUntilStart = -1;
    if (!isOrganiserInitiated && args.mode === undefined) {
      hoursUntilStart = await hoursUntilNextLive(eventFilter);
    }

    const grossPaise = Number(payment.amountPaise);
    const quotedPct = seatRefundPct(args, grossPaise, () =>
      computeRefundPct(
        termsFromPolicyRow(payment.appointment?.cancellationPolicy),
        hoursUntilStart,
        isOrganiserInitiated,
      ),
    );
    // #1396 — `refundPct` may carry two decimals (a policy can say 12.5%), so
    // multiplying paise by the float first put a binary rounding error inside a
    // money amount before the floor ever ran. Scale to integer basis points and
    // divide once, exactly as `computeBookingRefundQuote` in cancellation-policy
    // does; BigInt because the intermediate product leaves the safe-integer
    // range long before the amounts stop being real money.
    const policyRefundPaise =
      args.amountPaise ??
      Number(
        (BigInt(grossPaise) * BigInt(Math.round(quotedPct * 100))) /
          BigInt(10_000),
      );
    // Clamp to the remaining balance, exactly as the cancel route does. A seat
    // carrying an earlier partial refund would otherwise ask for more than is
    // left, `refundPayment` would reject the whole request, and the attendee
    // would receive nothing of the remainder they are owed.
    const amountPaise = Math.min(
      policyRefundPaise,
      refundableBalancePaise(grossPaise, payment),
    );
    if (amountPaise <= 0)
      return { amountRefundedPaise: 0, refundPct: quotedPct, rail: null };
    // An earlier refund leaves less than the terms owe; the percentage told is what this refund really is.
    const refundPct =
      amountPaise < policyRefundPaise
        ? pctOfPrice(amountPaise, grossPaise)
        : quotedPct;

    const result = await refundBookingPayment({
      paymentId: payment.id,
      amountPaise,
      reason: seatRemovalRefundReason(
        args.kind,
        args.eventId,
        isOrganiserInitiated,
        refundPct,
      ),
      ...(isOrganiserInitiated
        ? { customerReason: `You were removed from this ${args.kind}.` }
        : {}),
      initiatedByUserId: args.initiatedByUserId,
      dedupeKey,
    });

    // Gateway refunds with status SUCCEEDED stage notices inside refundPayment
    // Phase 3b, and PENDING refunds wait for the settlement webhook.
    if (result.rail === "GATEWAY" && !result.status) {
      await Promise.allSettled([
        notifyRefundProcessed(
          args.attendeeUserId,
          {
            ...notificationScope(payment.organizationId),
            refundRowId: result.refundId,
            amount: amountPaise,
            currency: SETTLEMENT_CURRENCY,
            reason: isOrganiserInitiated
              ? `You were removed from this ${args.kind}.`
              : `You left this ${args.kind}.`,
            dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
          },
          isOrganiserInitiated
            ? {
                required: {
                  kind: "SEAT_RELEASED",
                  recipients: [args.attendeeUserId],
                },
              }
            : undefined,
        ),
        sendRefundProcessedEmail(
          {
            userId: args.attendeeUserId,
            paymentId: payment.id,
            amountPaise,
            currency: SETTLEMENT_CURRENCY,
          },
          { budgetMs: EMAIL_BUDGET_MS.REQUEST },
        ),
      ]);
    }

    return {
      amountRefundedPaise: result.amountRefundedPaise,
      refundPct,
      rail: result.rail,
      // Still settling at the gateway: the removal notice says the refund started.
      ...(result.status === "PENDING" ? { pending: true } : {}),
    };
  } catch (err) {
    // Benign idempotent re-drives — a seat already refunded, or a payment that
    // never captured. Paging ops for these turns every repeat click into an
    // incident. Mirrors the overage credit-back exemption above.
    // AMOUNT_EXCEEDS_REFUNDABLE is unreachable through the clamp above, but a
    // concurrent refund settling between the read and the write can still
    // produce it, and that race is the benign case too.
    if (isBenignSeatRefundError(err))
      return { amountRefundedPaise: 0, refundPct: 0, rail: null };

    reportSentryError(err, {
      subsystem: "payments",
      tags: { feature: "attendee-removal-refund" },
      extra: { ...args },
    });
    void recordSystemErrorSafe({
      organizationId,
      category: "PAYMENT",
      summary: `Seat refund failed for attendee removed from ${args.kind} ${args.eventId}`,
      err,
      context: { ...args },
    });
    return { amountRefundedPaise: 0, refundPct: 0, rail: null };
  }
}

type SeatRefundArgs = Parameters<typeof refundRemovedAttendeeSeat>[0];

/** Hours to the next live session from now, or -1 when none is upcoming. */
async function hoursUntilNextLive(
  eventFilter: Parameters<typeof findLiveEventSlot>[0],
): Promise<number> {
  const now = new Date();
  // Next upcoming session — not the earliest historical live row.
  // Past class sessions stay SCHEDULED/COMPLETED/UNVERIFIED and would
  // otherwise pin hoursUntilStart negative → permanent 0% refund.
  const nextLive = await findLiveEventSlot(eventFilter, {
    order: "asc",
    startsAtGte: now,
  });
  if (!nextLive) return -1;
  return (nextLive.startsAt.getTime() - now.getTime()) / (1000 * 60 * 60);
}

/** The idempotent re-drive refusals a seat refund swallows without paging. */
function isBenignSeatRefundError(err: unknown): boolean {
  return (
    err instanceof RefundValidationError &&
    (err.code === "ALREADY_FULLY_REFUNDED" ||
      err.code === "PAYMENT_NOT_SUCCEEDED" ||
      err.code === "AMOUNT_EXCEEDS_REFUNDABLE")
  );
}

function pctOfPrice(paise: number, grossPaise: number): number {
  return grossPaise > 0 ? Math.round((paise * 10_000) / grossPaise) / 100 : 0;
}

/** The percentage a seat refund reports: the rule's answer, else the ladder. */
function seatRefundPct(
  args: SeatRefundArgs,
  grossPaise: number,
  ladder: () => number,
): number {
  if (args.amountPaise !== undefined) {
    return pctOfPrice(args.amountPaise, grossPaise);
  }
  return args.mode === "full" ? 100 : ladder();
}

/**
 * #1780 decision 11 — a credit-funded seat returns credits, not cash. The
 * credits rail restores whole or not at all (#1161), so a full answer (an
 * organiser removal, a leave outside the window, a host move) restores it
 * and a per-session answer is escalated to ops rather than over-restored.
 */
/** What the credits rail keys on: a restoration row, and credit still consumed. */
/** Whether each credit seat already has a restoration row, and how much credit it still holds. */
async function creditSeatStates(
  db: PrismaLike,
  paymentIds: string[],
): Promise<Map<string, { claimed: boolean; stillUsedPaise: number }>> {
  if (paymentIds.length === 0) return new Map();
  // Sequential: the cancel's transaction runs one statement at a time.
  const claims = await db.refund.findMany({
    where: {
      paymentId: { in: paymentIds },
      status: { in: ["SUCCEEDED", "PENDING"] },
    },
    select: { paymentId: true },
  });
  const usages = await db.referralCreditUsage.findMany({
    where: { paymentId: { in: paymentIds } },
    select: { paymentId: true, amountPaise: true },
  });
  const claimed = new Set(claims.map((c) => c.paymentId));
  return new Map(
    paymentIds.map((id) => [
      id,
      {
        claimed: claimed.has(id),
        stillUsedPaise: usages
          .filter((u) => u.paymentId === id)
          .reduce((sum, u) => sum + Number(u.amountPaise), 0),
      },
    ]),
  );
}

/**
 * Whether a credit seat already has a live refund (credit returned whole or in
 * part), and how much credit it still holds: a claimed seat cannot be restored
 * whole again. The refund door's credit branch and the seat leave's quote and
 * commit read this one check.
 */
export async function creditSeatState(db: PrismaLike, paymentId: string) {
  const states = await creditSeatStates(db, [paymentId]);
  return states.get(paymentId) ?? { claimed: false, stillUsedPaise: 0 };
}

/** The credit door's row for a seat a run after the commit leaves to a person, with its hold in one transaction. */
const escalatePartialCredit = (
  context: Parameters<typeof recordPartialCreditTx>[1],
): Promise<void> =>
  prisma.$transaction((tx) => recordPartialCreditTx(tx, context));

async function creditSeatRefund(
  args: SeatRefundArgs,
  paymentId: string,
  dedupeKey: string | undefined,
): Promise<{
  amountRefundedPaise: number;
  refundPct: number;
  rail: FundingRail | null;
}> {
  const whole =
    (args.initiatedBy ?? "organiser") === "organiser" || args.mode === "full";
  // After an ops partial return the rail would refuse as "already refunded"
  // and the rest would be lost silently; queue it for the credit door instead.
  const state = await creditSeatState(prisma, paymentId);
  if (whole && state.claimed) {
    if (state.stillUsedPaise > 0) {
      await escalatePartialCredit({
        paymentId,
        eventId: args.eventId,
        kind: args.kind,
        partlyReturned: true,
        cause: "seat removed",
      });
    }
    return { amountRefundedPaise: 0, refundPct: 0, rail: "CREDITS" };
  }
  if (!whole) {
    await recordSystemErrorSafe({
      organizationId: null,
      category: "PAYMENT",
      summary: `Credit seat left ${args.kind} ${args.eventId} mid-series — per-session credit restoration needs a human`,
      err: new Error("CREDIT_SEAT_PARTIAL_RESTORE"),
      context: { ...args, paymentId },
    });
    return { amountRefundedPaise: 0, refundPct: 0, rail: null };
  }
  const organiser = (args.initiatedBy ?? "organiser") === "organiser";
  const r = await refundBookingPayment({
    paymentId,
    // The organiser's removal keeps its cause, so its credit notice is required.
    reason: organiser
      ? seatRemovalRefundReason(args.kind, args.eventId, true, 100)
      : `left ${args.kind} ${args.eventId} — credits restored in full`,
    initiatedByUserId: args.initiatedByUserId,
    dedupeKey,
  });
  return {
    amountRefundedPaise: r.amountRefundedPaise,
    refundPct: 100,
    rail: r.rail,
  };
}
