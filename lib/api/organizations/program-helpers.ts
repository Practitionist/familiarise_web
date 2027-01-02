import type { Tx, PrismaLike } from "@/lib/prisma";
/**
 * Program / ProgramAssignment helpers — replaces the old seat-helpers.ts
 * (acquireSeat / releasesSeat) with program-entitlement primitives.
 *
 * A `ProgramAssignment` is the per-member entitlement row — one per
 * (Program, OrgMembership, periodStart) tuple.
 *
 * LICENSED_SEAT programs:
 *   - An assignment represents one "seat" consumed in the current cycle.
 *   - `activeSeatCount` on LicensedSeatConfig tracks the aggregate across
 *     all non-completed assignments.
 *   - `coveredEngagementsPerCycle` is the cap per assignment in
 *     *engagement* units (one engagement = one Appointment row = one
 *     calendar occurrence). null = unlimited (was PREPAID_UNLIMITED).
 *     CONSULTATION/WEBINAR debit 1 at checkout; CLASS debits N at
 *     enrolment (one per class day); MENTORSHIP debits 1 per
 *     expert allocation. Per-engagement *price* is governed by
 *     `priceCapPerEngagementPaise` (separate concern).
 *
 * CREDIT_POOL programs:
 *   - An assignment represents access authorization; actual debits hit
 *     the wallet via `walletDebit` against the per-cycle credit cap
 *     (1 credit = ₹1 = 100 paise; see schema.prisma).
 *
 * Overage behaviour is driven by `LicensedSeatConfig.overageBehavior`:
 *   - BLOCK: checkout returns 402.
 *   - CHARGE_MEMBER: learner pays overage on own card.
 *   - CHARGE_ORG: overage added to the next invoice cycle.
 */

import type { Prisma, ProgramAssignment, ProgramType } from "@prisma/client";
import type { Kept } from "@/lib/payments/billing/kept-sessions";
import {
  type PeriodReturn,
  type PeriodUse,
  returnByPeriod,
  type UsageBatch,
} from "@/lib/api/organizations/usage-periods";
import { billsPerPerson } from "@/lib/api/organizations/seat-count";
import { istDayStart } from "@/lib/compliance/ist-period";
import {
  OFF_THE_COUNT,
  transitionOverage,
  WRITTEN_OFF,
} from "@/lib/payments/billing/overage-transitions";
import { voidReversedOverageAccruals } from "@/lib/payments/billing/overage-accrual-void";
import {
  lowerBaseAccrualsAfterRefund,
  releaseOverageHeldParentEarnings,
} from "@/lib/payments/billing/overage-base-carve";

// #780 — reads come through the extended client (money as number); the raw
// model type still says bigint.
type ProgramAssignmentRow = Omit<ProgramAssignment, "consumedPaise"> & {
  consumedPaise: number;
};

export class ProgramAssignmentLimitError extends Error {
  constructor(
    public programId: string,
    public orgMembershipId: string,
    /** False when only the price of one session is over the programme's cap, with enough of the limit left. */
    public limitUsedUp = true,
  ) {
    super(
      `Program assignment at overage cap for program=${programId} membership=${orgMembershipId}`,
    );
    this.name = "ProgramAssignmentLimitError";
  }
}

/**
 * A reversal asked for more than the counters hold.
 *
 * `reverseBookingUtilization` guards its decrement with `gte` predicates, so a
 * counter that has already drifted below zero (or below the amount being
 * returned) matches zero rows and this is raised instead of writing the row.
 * It is an OPERATOR signal, not a buyer-facing one: the meters are derived
 * caches over `UsageLedgerEntry`, and the only way they can be short is if some
 * earlier writer moved them without the ledger — so the message names the
 * assignment and the delta that would have driven it negative, which is what
 * `scripts/reconcile/reconcile-ledgers.ts` needs to find the offending trail.
 */
export class ProgramAssignmentUnderflowError extends Error {
  readonly httpStatus = 500;
  constructor(
    public programAssignmentId: string,
    public engagementsToReverse: number,
    public paiseToReverse: number,
  ) {
    super(
      `Program assignment ${programAssignmentId} cannot release ${engagementsToReverse} engagement(s) / ${paiseToReverse} paise: its counters are lower than the reversal (UsageLedgerEntry drift — run reconcile-ledgers).`,
    );
    this.name = "ProgramAssignmentUnderflowError";
  }
}

/**
 * Resolve the ACTIVE assignment for a membership against a program for a
 * given point in time. Returns null if no active assignment.
 */
export async function resolveActiveAssignment(
  prisma: PrismaLike,
  params: { programId: string; orgMembershipId: string; at?: Date },
): Promise<ProgramAssignmentRow | null> {
  const at = params.at ?? new Date();
  return prisma.programAssignment.findFirst({
    where: {
      programId: params.programId,
      orgMembershipId: params.orgMembershipId,
      periodStart: { lte: at },
      periodEnd: { gte: at },
    },
    // #750 — boundary instants (periodEnd == next periodStart) match two
    // rows; without an order the pick is arbitrary. Latest cycle wins,
    // consistent with checkout's resolver.
    orderBy: { periodEnd: "desc" },
  });
}

/**
 * Create or upsert a ProgramAssignment. Used when:
 *   - An org admin assigns a Program to an OrgMembership.
 *   - A cycle rolls over (cron creates next-period rows).
 *
 * The unique constraint (programId, orgMembershipId, periodStart) enforces
 * idempotency.
 */
export class ProgramAssignmentOverlapError extends Error {
  readonly httpStatus = 409;
  constructor(
    public programId: string,
    public orgMembershipId: string,
  ) {
    super(
      `An assignment for this member already covers an overlapping period on program=${programId}`,
    );
    this.name = "ProgramAssignmentOverlapError";
  }
}

/** The member's seat from this start date exists and is neither active nor cancelled. */
export class ProgramSeatEndedError extends Error {
  readonly httpStatus = 409;
  constructor(public orgMembershipId: string) {
    super(
      "This member already had a seat from that start date, and it has ended or is paused. Choose another start date.",
    );
    this.name = "ProgramSeatEndedError";
  }
}

/**
 * Brings back these members' cancelled seats from the same start date, and returns who got
 * one. The usage stays on the row, so a cancel never resets the cap, and the new end is
 * never earlier than the day the seat was held until. On a per-person licence a started
 * seat cancelled before today stays ended: brought back, the days since would be billed.
 */
export async function reviveCancelledSeats(
  tx: Tx,
  params: {
    programId: string;
    orgMembershipIds: string[];
    periodStart: Date;
    periodEnd: Date;
  },
): Promise<Set<string>> {
  const today = istDayStart(new Date());
  const leavesGap =
    params.periodStart < today && (await billsPerPerson(tx, params.programId));
  const revived = await tx.programAssignment.updateManyAndReturn({
    where: {
      programId: params.programId,
      orgMembershipId: { in: params.orgMembershipIds },
      periodStart: params.periodStart,
      status: "CANCELLED",
      periodEnd: { lte: params.periodEnd, ...(leavesGap && { gte: today }) },
      rolledToAssignmentId: null,
    },
    data: { status: "ACTIVE", periodEnd: params.periodEnd },
    select: { orgMembershipId: true },
  });
  return new Set(revived.map((seat) => seat.orgMembershipId));
}

/** Throws for the first seat a new assignment cannot stand on. */
export function assertSeatsActive(
  seats: { status: string; orgMembershipId: string }[],
): void {
  const ended = seats.find((seat) => seat.status !== "ACTIVE");
  if (ended) throw new ProgramSeatEndedError(ended.orgMembershipId);
}

export async function claimProgramAssignment(
  tx: Tx,
  params: {
    programId: string;
    orgMembershipId: string;
    periodStart: Date;
    periodEnd: Date;
  },
): Promise<{ assignment: ProgramAssignmentRow; created: boolean }> {
  // #778 §B — the @@unique on (programId, orgMembershipId, periodStart) can't
  // stop two OVERLAPPING cycles with different starts, and Postgres exclusion
  // constraints aren't Prisma-expressible. Overlap double-counts caps/seats in
  // reconcile, so reject here; the exact-same-periodStart re-claim stays
  // idempotent via the createMany path below.
  const overlapping = await tx.programAssignment.findFirst({
    where: {
      programId: params.programId,
      orgMembershipId: params.orgMembershipId,
      status: "ACTIVE",
      periodStart: { lt: params.periodEnd, not: params.periodStart },
      periodEnd: { gt: params.periodStart },
    },
    select: { id: true },
  });
  if (overlapping) {
    throw new ProgramAssignmentOverlapError(
      params.programId,
      params.orgMembershipId,
    );
  }

  // #785 — report whether THIS call created the row so the caller can
  // increment activeSeatCount exactly once. `createMany({ skipDuplicates })`
  // is INSERT … ON CONFLICT DO NOTHING: it returns count===1 for the single
  // racer that wins the unique (programId, orgMembershipId, periodStart) and
  // count===0 for a re-claim/concurrent duplicate — and, unlike a caught
  // P2002, does NOT poison the surrounding transaction. Replaces the route's
  // racy preexisting-probe that let two concurrent POSTs both seat-count.
  const ins = await tx.programAssignment.createMany({
    data: [
      {
        programId: params.programId,
        orgMembershipId: params.orgMembershipId,
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
      },
    ],
    skipDuplicates: true,
  });
  const revived =
    ins.count === 0
      ? await reviveCancelledSeats(tx, {
          ...params,
          orgMembershipIds: [params.orgMembershipId],
        })
      : null;
  const assignment = await tx.programAssignment.findUniqueOrThrow({
    where: {
      programId_orgMembershipId_periodStart: {
        programId: params.programId,
        orgMembershipId: params.orgMembershipId,
        periodStart: params.periodStart,
      },
    },
  });
  if (revived) assertSeatsActive([assignment]);
  return { assignment, created: ins.count === 1 || revived?.size === 1 };
}

/**
 * Atomically record a booking utilization against an assignment, for a booking
 * the organisation pays for (`recordMemberPaidBooking` takes the others).
 *
 * For LICENSED_SEAT programs, increments `engagementsUsed` (and
 * `overageCount` when over cap per overageBehavior).
 *
 * For CREDIT_POOL programs, just records the utilization row; the wallet
 * debit is done separately via `walletDebit` and the per-cycle credit
 * cap is enforced there (1 credit = ₹1).
 *
 * `engagementsConsumed` is in *engagement* units (one engagement = one
 * Appointment row = one calendar occurrence), NOT slots and NOT bookings.
 * Callers:
 *   - CONSULTATION/WEBINAR: pass at checkout, always 1 (one Appointment).
 *   - CLASS: pass at checkout, equal to the count of distinct
 *     Appointments the learner is being enrolled in (slots are
 *     pre-allocated by the expert; all appointments are known then).
 *   - MENTORSHIP: pass at slot-allocation time
 *     (`createAppointments` in lib/booking/allocation/commit), 1 per expert
 *     allocation — checkout creates only a placeholder appointment for
 *     MENTORSHIP and does NOT call this helper.
 *
 * Returns the utilization snapshot. Throws `ProgramAssignmentLimitError`
 * if cap hit and overageBehavior=BLOCK.
 */
export async function recordBookingUtilization(
  tx: Tx,
  params: {
    programAssignmentId: string;
    paymentId: string;
    engagementsConsumed: number;
    priceAtBookingPaise: number;
    /**
     * PR-1e (G3): identifiers of the appointments this call is counting.
     * When provided, the helper compares against the BookingUtilization's
     * `appointmentIds` set and only counts the *new* members of `incoming
     * - alreadyTracked`. Re-allocation (delete + recreate) flows that pass
     *  the same appointment id twice become idempotent.
     *
     * For CONSULTATION/WEBINAR/CLASS the caller knows all appointments
     * up front, so passing them here turns the upsert into a true
     * idempotent operation. For MENTORSHIP the caller passes whatever
     * appointment ids are being added in this allocation batch.
     *
     * If omitted (legacy callers), behavior is unchanged: every call
     * unconditionally increments by `engagementsConsumed`.
     */
    appointmentIds?: string[];
  },
): Promise<{
  wasOverage: boolean;
  engagementsConsumedDelta: number;
  // #768 #22 — post-increment cap state so the caller can detect the
  // <80% → >=80% cap-near transition. `cap` null = unlimited (no warning).
  engagementsUsedAfter: number;
  cap: number | null;
  // #775/#753 — CREDIT_POOL money-meter. `programType` lets the caller pick
  // the right computeOverage() shape; `consumedPaiseAfter`/`creditBudgetPaise`
  // drive the meter + cap-near for CREDIT_POOL (both null/0 for LICENSED_SEAT).
  programType: ProgramType;
  consumedPaiseAfter: number;
  creditBudgetPaise: number | null;
  /** The ledger row this call wrote; it keys an over-cap batch's OverageEvent. */
  usageLedgerEntryId: string | null;
}> {
  if (params.engagementsConsumed < 0) {
    throw new Error(
      `recordBookingUtilization: engagementsConsumed must be non-negative; got ${params.engagementsConsumed}`,
    );
  }

  // Read the program config once — the cap + behavior values aren't racy
  // (schema-side config is stable across the transaction). The racy part
  // is the engagementsUsed increment, which we perform via a conditional
  // UPDATE so two concurrent bookings can't both pass the cap check.
  const assignment = await tx.programAssignment.findUniqueOrThrow({
    where: { id: params.programAssignmentId },
    select: {
      programId: true,
      orgMembershipId: true,
      // #768 #22 — pre-increment count. The BLOCK / unlimited branches use a
      // bare conditional UPDATE (no RETURNING) so we derive engagementsUsedAfter
      // as preCount + delta; the CHARGE_* branch reads the post value directly.
      engagementsUsed: true,
      // #775/#753 — CREDIT_POOL money-meter pre-increment value.
      consumedPaise: true,
      program: {
        select: {
          type: true,
          licensedSeatConfig: {
            select: {
              coveredEngagementsPerCycle: true,
              overageBehavior: true,
            },
          },
          creditPoolConfig: {
            select: {
              creditBudgetPaise: true,
              priceCapPerEngagementPaise: true,
              overageBehavior: true,
            },
          },
        },
      },
    },
  });

  // PR-1e (G3): if the caller provided appointmentIds, dedup against
  // any already counted on this BookingUtilization row. The new delta
  // is the count of incoming ids NOT yet tracked. Skip the helper
  // entirely if nothing new to count.
  let actualDelta = params.engagementsConsumed;
  let newAppointmentIds: string[] | undefined;
  if (params.appointmentIds !== undefined) {
    const existing = await tx.bookingUtilization.findUnique({
      where: { paymentId: params.paymentId },
      select: { appointmentIds: true },
    });
    const alreadyTracked = new Set(existing?.appointmentIds ?? []);
    newAppointmentIds = params.appointmentIds.filter(
      (id) => !alreadyTracked.has(id),
    );
    actualDelta = newAppointmentIds.length;
    if (actualDelta === 0) {
      return {
        wasOverage: false,
        engagementsConsumedDelta: 0,
        engagementsUsedAfter: assignment.engagementsUsed ?? 0,
        cap: null,
        programType: assignment.program.type ?? "LICENSED_SEAT",
        consumedPaiseAfter: assignment.consumedPaise ?? 0,
        creditBudgetPaise: null,
        usageLedgerEntryId: null,
      };
    }
  } else if (params.engagementsConsumed === 0) {
    // No appointmentIds + zero delta = nothing to do (legacy callers).
    return {
      wasOverage: false,
      engagementsConsumedDelta: 0,
      engagementsUsedAfter: assignment.engagementsUsed ?? 0,
      cap: null,
      programType: assignment.program.type ?? "LICENSED_SEAT",
      consumedPaiseAfter: assignment.consumedPaise ?? 0,
      creditBudgetPaise: null,
      usageLedgerEntryId: null,
    };
  }

  // LICENSED_SEAT meters by engagement COUNT against
  // `coveredEngagementsPerCycle`; CREDIT_POOL meters by PAISE against
  // `creditBudgetPaise`. Pick the unit + behavior source.
  const programType: ProgramType = assignment.program.type ?? "LICENSED_SEAT";
  const isCredit = programType === "CREDIT_POOL";
  const cap = isCredit
    ? null
    : (assignment.program.licensedSeatConfig?.coveredEngagementsPerCycle ??
      null);
  const creditBudgetPaise = isCredit
    ? (assignment.program.creditPoolConfig?.creditBudgetPaise ?? 0)
    : null;
  const behavior = isCredit
    ? (assignment.program.creditPoolConfig?.overageBehavior ?? "BLOCK")
    : (assignment.program.licensedSeatConfig?.overageBehavior ?? "BLOCK");
  const pricePaise = Math.max(0, Math.floor(params.priceAtBookingPaise));

  // Atomic conditional increment — mirrors the walletDebit pattern, but via
  // Prisma's typed API. A numeric guard in `updateMany.where` compiles to a
  // single `UPDATE … WHERE meter <= cap - delta`, so it's exactly as atomic as
  // raw SQL (two concurrent bookings can't both pass) while staying type-safe:
  //   - No cap: unconditional increment.
  //   - Cap with BLOCK: guarded increment; count===0 ⇒ cap exceeded → throw.
  //   - Cap with CHARGE_*: unconditional increment (post value from `update`),
  //     flag overage when it crossed the cap; bump overageCount only then.
  let wasOverage = false;
  // Post-increment count so the caller can compute the cap-near
  // transition. BLOCK / unlimited derive it as preCount + delta; CHARGE_* read
  // the authoritative post value from the `update` return.
  const preCount = assignment.engagementsUsed ?? 0;
  let engagementsUsedAfter = preCount + actualDelta;
  // CREDIT_POOL money-meter post value (always advances engagementsUsed too so
  // the reconcile invariant on engagementsUsed still holds for credit pools).
  let consumedPaiseAfter =
    (assignment.consumedPaise ?? 0) + (isCredit ? pricePaise : 0);

  if (isCredit) {
    const budget = creditBudgetPaise ?? 0;
    const rawCreditPriceCap =
      assignment.program.creditPoolConfig?.priceCapPerEngagementPaise ?? null;
    const creditPriceCap =
      rawCreditPriceCap !== null ? Number(rawCreditPriceCap) : null;
    const exceedsEngagementCap =
      creditPriceCap !== null && pricePaise > actualDelta * creditPriceCap;
    if (behavior === "BLOCK") {
      if (exceedsEngagementCap) {
        throw new ProgramAssignmentLimitError(
          assignment.programId,
          assignment.orgMembershipId,
          consumedPaiseAfter > budget,
        );
      }
      const res = await tx.programAssignment.updateMany({
        where: {
          id: params.programAssignmentId,
          consumedPaise: { lte: budget - pricePaise },
        },
        data: {
          engagementsUsed: { increment: actualDelta },
          consumedPaise: { increment: pricePaise },
        },
      });
      if (res.count === 0) {
        throw new ProgramAssignmentLimitError(
          assignment.programId,
          assignment.orgMembershipId,
        );
      }
    } else {
      const updated = await tx.programAssignment.update({
        where: { id: params.programAssignmentId },
        data: {
          engagementsUsed: { increment: actualDelta },
          consumedPaise: { increment: pricePaise },
        },
        select: { engagementsUsed: true, consumedPaise: true },
      });
      engagementsUsedAfter = updated.engagementsUsed;
      consumedPaiseAfter = updated.consumedPaise;
      wasOverage = consumedPaiseAfter > budget || exceedsEngagementCap;
      if (wasOverage) {
        await tx.programAssignment.update({
          where: { id: params.programAssignmentId },
          data: { overageCount: { increment: 1 } },
        });
      }
    }
  } else if (cap === null) {
    await tx.programAssignment.update({
      where: { id: params.programAssignmentId },
      data: { engagementsUsed: { increment: actualDelta } },
    });
  } else if (behavior === "BLOCK") {
    const res = await tx.programAssignment.updateMany({
      where: {
        id: params.programAssignmentId,
        engagementsUsed: { lte: cap - actualDelta },
      },
      data: { engagementsUsed: { increment: actualDelta } },
    });
    if (res.count === 0) {
      throw new ProgramAssignmentLimitError(
        assignment.programId,
        assignment.orgMembershipId,
      );
    }
  } else {
    // CHARGE_MEMBER / CHARGE_ORG: unconditional increment; `update` returns the
    // post value (no follow-up SELECT). overageCount bumps only when this
    // booking actually crossed the cap.
    const updated = await tx.programAssignment.update({
      where: { id: params.programAssignmentId },
      data: { engagementsUsed: { increment: actualDelta } },
      select: { engagementsUsed: true },
    });
    engagementsUsedAfter = updated.engagementsUsed;
    wasOverage = engagementsUsedAfter > cap;
    if (wasOverage) {
      await tx.programAssignment.update({
        where: { id: params.programAssignmentId },
        data: { overageCount: { increment: 1 } },
      });
    }
  }

  await addToBookingRow(tx, {
    programAssignmentId: params.programAssignmentId,
    paymentId: params.paymentId,
    engagements: actualDelta,
    priceAtBookingPaise: params.priceAtBookingPaise,
    newAppointmentIds,
    wasOverage,
  });

  // The ledger is append-only. Every call writes a fresh row, so the
  // sum across rows for this paymentId equals the BookingUtilization's
  // engagementsConsumed (after upsert).
  const ledgerEntry = await tx.usageLedgerEntry.create({
    data: {
      programAssignmentId: params.programAssignmentId,
      orgMembershipId: assignment.orgMembershipId,
      paymentId: params.paymentId,
      engagementsConsumed: actualDelta,
      priceAtBookingPaise: params.priceAtBookingPaise,
      wasOverage,
    },
  });

  return {
    wasOverage,
    engagementsConsumedDelta: actualDelta,
    engagementsUsedAfter,
    cap,
    programType,
    consumedPaiseAfter,
    creditBudgetPaise,
    usageLedgerEntryId: ledgerEntry.id,
  };
}

/** Adds a sale to its payment's one BookingUtilization row, which the organisation's reports read. */
async function addToBookingRow(
  tx: Tx,
  sale: {
    programAssignmentId: string;
    paymentId: string;
    engagements: number;
    priceAtBookingPaise: number;
    newAppointmentIds?: string[];
    wasOverage: boolean;
  },
): Promise<void> {
  const {
    engagements,
    newAppointmentIds,
    programAssignmentId,
    paymentId,
    priceAtBookingPaise,
    wasOverage,
  } = sale;
  await tx.bookingUtilization.upsert({
    where: { paymentId },
    create: {
      programAssignmentId,
      paymentId,
      engagementsConsumed: engagements,
      priceAtBookingPaise,
      wasOverage,
      appointmentIds: newAppointmentIds ?? [],
    },
    update: {
      engagementsConsumed: { increment: engagements },
      priceAtBookingPaise: { increment: priceAtBookingPaise },
      // Sticky once true: any allocation that crossed the cap marks the row.
      wasOverage: wasOverage ? true : undefined,
      appointmentIds: newAppointmentIds
        ? { push: newAppointmentIds }
        : undefined,
    },
  });
}

/**
 * Records a booking the member paid for under a programme. It uses none of the limit, so it writes no ledger
 * row and moves no meter; the row keeps it in the organisation's reports and on the programme's contract.
 */
export async function recordMemberPaidBooking(
  tx: Tx,
  params: {
    programAssignmentId: string;
    paymentId: string;
    engagements: number;
    priceAtBookingPaise: number;
    appointmentIds: string[];
  },
): Promise<void> {
  const existing = await tx.bookingUtilization.findUnique({
    where: { paymentId: params.paymentId },
    select: { appointmentIds: true },
  });
  const known = new Set(existing?.appointmentIds);
  const newAppointmentIds = params.appointmentIds.filter(
    (id) => !known.has(id),
  );
  if (newAppointmentIds.length === 0) return;
  await addToBookingRow(tx, {
    ...params,
    newAppointmentIds,
    wasOverage: false,
  });
}

/** One sale's metered and reversed totals, read from the usage ledger. */
interface SaleLedger {
  consumed: number;
  pricePaise: number;
  overCapBatches: number;
  reversed: number;
  reversedPaise: number;
  /** Uses counted again for sessions set in place of returned ones, and their price. */
  takenAgain: number;
  takenAgainPaise: number;
  since: Date;
  batches: UsageBatch[];
  periods: Map<string, PeriodUse>;
}

/**
 * The current sale of a payment: its ledger rows since the previous sale was
 * fully reversed, engagements and paise alike. A re-minted seat reuses the
 * payment id, so a metering that follows a full reversal opens a new sale.
 */
async function currentSaleLedger(
  tx: Tx,
  paymentId: string,
  /** The booking's own period, for a row that names none. */
  ownPeriodId = "",
): Promise<SaleLedger> {
  const rows = await tx.usageLedgerEntry.findMany({
    where: { paymentId },
    // One allocation writes its reversal before its metering, so a timestamp tie sorts negatives first.
    orderBy: [{ createdAt: "asc" }, { engagementsConsumed: "asc" }],
    select: {
      programAssignmentId: true,
      engagementsConsumed: true,
      priceAtBookingPaise: true,
      wasOverage: true,
      createdAt: true,
    },
  });
  const empty = (since: Date): SaleLedger => ({
    consumed: 0,
    pricePaise: 0,
    overCapBatches: 0,
    reversed: 0,
    reversedPaise: 0,
    takenAgain: 0,
    takenAgainPaise: 0,
    since,
    batches: [],
    periods: new Map(),
  });
  let sale = empty(rows[0]?.createdAt ?? new Date());
  let firstSession = 0;
  const periodOf = (programAssignmentId: string): PeriodUse => {
    const use = sale.periods.get(programAssignmentId) ?? {
      consumed: 0,
      pricePaise: 0,
      overCapBatches: 0,
      reversed: 0,
      reversedPaise: 0,
    };
    sale.periods.set(programAssignmentId, use);
    return use;
  };
  for (const row of rows) {
    const programAssignmentId = row.programAssignmentId ?? ownPeriodId;
    if (row.engagementsConsumed > 0) {
      const closed =
        sale.consumed > 0 &&
        sale.reversed >= sale.consumed &&
        sale.reversedPaise >= sale.pricePaise;
      if (closed) sale = empty(row.createdAt);
      const again = Math.min(
        row.engagementsConsumed,
        sale.reversed - sale.takenAgain,
      );
      sale.takenAgain += again;
      sale.takenAgainPaise += Math.round(
        (row.priceAtBookingPaise * again) / row.engagementsConsumed,
      );
      sale.consumed += row.engagementsConsumed;
      sale.pricePaise += row.priceAtBookingPaise;
      if (row.wasOverage) sale.overCapBatches += 1;
      sale.batches.push({
        programAssignmentId,
        uses: row.engagementsConsumed,
        pricePaise: row.priceAtBookingPaise,
        wasOverage: row.wasOverage,
        firstSession,
      });
      firstSession += row.engagementsConsumed;
      const period = periodOf(programAssignmentId);
      period.consumed += row.engagementsConsumed;
      period.pricePaise += row.priceAtBookingPaise;
      if (row.wasOverage) period.overCapBatches += 1;
    } else {
      sale.reversed -= row.engagementsConsumed;
      sale.reversedPaise -= row.priceAtBookingPaise;
      const period = periodOf(programAssignmentId);
      period.reversed -= row.engagementsConsumed;
      period.reversedPaise -= row.priceAtBookingPaise;
    }
  }
  return sale;
}

/** The uses of a payment's current sale that no refund has given back. */
export async function standingUses(tx: Tx, paymentId: string): Promise<number> {
  const { consumed, reversed } = await currentSaleLedger(tx, paymentId);
  return Math.max(0, consumed - reversed);
}

type Reversal = Parameters<typeof reverseBookingUtilization>[1];

/** How many of `sold` uses `refundedPaise` pays back whole; each session's share rounds to a paisa, so each may lack one. */
const wholeUsesIn = (
  sold: number,
  refundedPaise: number,
  paymentAmountPaise: number,
): number =>
  Math.min(
    sold,
    Number(
      (BigInt(refundedPaise + (refundedPaise > 0 ? sold : 0)) * BigInt(sold)) /
        BigInt(paymentAmountPaise),
    ),
  );

/** How many of a sale's uses this call returns: the whole ones all its refunds pay back, less those returned already, else all. */
function engagementsToReturn(sale: SaleLedger, refund: Reversal): number {
  const { refundRatio } = refund;
  if (!refundRatio || isWholeReversal(refund)) return sale.consumed;
  const { refundAmountPaise, refundedBeforePaise, paymentAmountPaise } =
    refundRatio;
  const paidBack = wholeUsesIn(
    sale.consumed - sale.takenAgain,
    refundedBeforePaise + refundAmountPaise,
    paymentAmountPaise,
  );
  return Math.max(0, paidBack - sale.reversed);
}

/** A reversal of the whole sale: no refund, or one that gives the whole price back. */
const isWholeReversal = ({ refundRatio, completesRefund }: Reversal): boolean =>
  completesRefund === true ||
  !refundRatio ||
  refundRatio.paymentAmountPaise <= 0 ||
  refundRatio.refundAmountPaise >= refundRatio.paymentAmountPaise;

/** Marks a payment's row returned, so the reports drop the booking. */
const closeBookingRow = (tx: Tx, { paymentId, reason }: Reversal) =>
  tx.bookingUtilization.update({
    where: { paymentId },
    data: { reversedAt: new Date(), reversalReason: reason ?? "Refund" },
  });

/** The over-cap batches still counted, by period: each bumped its count once, and one given back by itself is off it already. */
async function overCapBatchesLeft(
  tx: Tx,
  bookingUtilizationId: string,
  sale: SaleLedger,
): Promise<Map<string, number>> {
  const left = new Map(
    [...sale.periods].map(([id, period]) => [id, period.overCapBatches]),
  );
  if (sale.overCapBatches === 0) return left;
  const removed = await tx.overageEvent.findMany({
    where: {
      bookingUtilizationId,
      chargeStatus: "REVERSED",
      chargeFailureReason: { in: OFF_THE_COUNT },
      createdAt: { gte: sale.since },
    },
    select: { programAssignmentId: true },
  });
  for (const { programAssignmentId: id } of removed) {
    left.set(id, (left.get(id) ?? 0) - 1);
  }
  return left;
}

/** Those of a sale's periods whose programme is a budget in rupees: a plan can outlive one programme and go on under another. */
async function poolPeriods(
  tx: Tx,
  programAssignmentIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const pools = await tx.programAssignment.findMany({
    where: {
      id: { in: [...programAssignmentIds] },
      program: { type: "CREDIT_POOL" },
    },
    select: { id: true },
  });
  return new Set(pools.map((p) => p.id));
}

/** Each counter is guarded where it falls, so one that drifted below what goes back rolls the whole reversal back instead of going negative. */
async function lowerCounters(
  tx: Tx,
  programAssignmentId: string,
  by: { uses: number; pricePaise: number; overCap: number },
): Promise<void> {
  const { uses, pricePaise, overCap } = by;
  if (uses <= 0 && pricePaise <= 0 && overCap <= 0) return;
  const { count } = await tx.programAssignment.updateMany({
    where: {
      id: programAssignmentId,
      ...(uses > 0 && { engagementsUsed: { gte: uses } }),
      ...(pricePaise > 0 && { consumedPaise: { gte: pricePaise } }),
      ...(overCap > 0 && { overageCount: { gte: overCap } }),
    },
    data: {
      engagementsUsed: uses > 0 ? { decrement: uses } : undefined,
      consumedPaise: pricePaise > 0 ? { decrement: pricePaise } : undefined,
      overageCount: overCap > 0 ? { decrement: overCap } : undefined,
    },
  });
  if (count === 0) {
    throw new ProgramAssignmentUnderflowError(
      programAssignmentId,
      uses,
      pricePaise,
    );
  }
}

/** Gives one period back what it counted, with the row that says so. */
async function giveBackToPeriod(
  tx: Tx,
  { programAssignmentId, uses, paise }: PeriodReturn,
  by: {
    /** A pool meters in paise; a seat's price is only recorded. */
    isCreditPool: boolean;
    overCapBatches: number;
    row: Pick<
      Prisma.UsageLedgerEntryUncheckedCreateInput,
      "orgMembershipId" | "paymentId" | "wasOverage" | "notes"
    >;
  },
): Promise<void> {
  await lowerCounters(tx, programAssignmentId, {
    uses,
    pricePaise: by.isCreditPool ? paise : 0,
    overCap: Math.max(0, by.overCapBatches),
  });
  if (uses <= 0 && paise <= 0) return;
  await tx.usageLedgerEntry.create({
    data: {
      ...by.row,
      programAssignmentId,
      engagementsConsumed: -uses,
      priceAtBookingPaise: -paise,
    },
  });
}

/**
 * Reverse a utilization on refund. Decrements the assignment's meters and
 * appends a negative UsageLedgerEntry; the utilization row is never deleted.
 *
 * Everything is measured against the payment's current sale (see
 * `currentSaleLedger`), so a re-minted seat never returns an earlier sale's
 * credit. The call reverses the whole sale. With `refundRatio` it returns only
 * the uses the refund pays back whole, and never one that is `kept`;
 * repeated partial calls accumulate and clamp to what the sale still holds.
 * `reversedAt` is stamped when the sale is fully reversed.
 *
 * A booking the member paid for metered nothing, so nothing is returned: only its row is closed.
 *
 * Each period a session was counted in gets its own back (`returnByPeriod`), under a guarded CAS, so a meter that has
 * drifted below it raises `ProgramAssignmentUnderflowError` (rolling the reversal back) instead of going negative.
 */
export async function reverseBookingUtilization(
  tx: Tx,
  params: {
    paymentId: string;
    reason?: string;
    /** The refund's share of the sale, beside what earlier refunds took of it, whoever paid for each part. */
    refundRatio?: {
      refundAmountPaise: number;
      paymentAmountPaise: number;
      refundedBeforePaise: number;
    };
    /** What a refund of part of the price leaves in the limit: sessions held, or cancelled too late (`usesKept`). */
    kept?: Kept;
    /** Uses to return whatever was refunded: a closed plan's sessions never held. */
    uses?: number;
    /** The refund decided what of the organisation's extra charges goes back, so none is voided here. */
    orgChargesReturned?: boolean;
    /** With this refund the whole price is back, so a booking that metered nothing is closed too. */
    completesRefund?: boolean;
  },
): Promise<{
  reversed: boolean;
  engagementsReversed: number;
  fullyReversed: boolean;
}> {
  const util = await tx.bookingUtilization.findUnique({
    where: { paymentId: params.paymentId },
    include: {
      programAssignment: {
        include: { program: { select: { type: true } } },
      },
    },
  });
  if (!util) {
    return { reversed: false, engagementsReversed: 0, fullyReversed: false };
  }

  const sale = await currentSaleLedger(
    tx,
    params.paymentId,
    util.programAssignmentId,
  );
  if (sale.consumed === 0) {
    const closes = isWholeReversal(params);
    if (closes && !util.reversedAt) await closeBookingRow(tx, params);
    return { reversed: false, engagementsReversed: 0, fullyReversed: closes };
  }
  const whole = params.uses === undefined && isWholeReversal(params);
  const isCreditPool = util.programAssignment.program?.type === "CREDIT_POOL";
  const kept = whole ? undefined : params.kept;
  const keptUses = Math.min(kept?.uses ?? 0, sale.consumed);
  const remainingReversible = Math.max(
    0,
    sale.consumed - sale.reversed - keptUses,
  );
  // A budget in rupees keeps what is still paid for the sessions that stay used.
  const keptPricePaise = Math.round(
    (sale.pricePaise *
      (isCreditPool ? Math.min(kept?.paidFor ?? 0, keptUses) : keptUses)) /
      sale.consumed,
  );
  const remainingPrice = Math.max(
    0,
    sale.pricePaise - sale.reversedPaise - keptPricePaise,
  );
  const actualReversal = Math.min(
    params.uses ?? engagementsToReturn(sale, params),
    remainingReversible,
  );
  const willBeFullyReversed =
    actualReversal > 0 && sale.reversed + actualReversal >= sale.consumed;

  // The price follows the uses; a pool, which counts in paise, follows all the money refunded so far, less what it
  // already gave back. The last use takes the rest.
  const ratio = whole ? null : params.refundRatio;
  let priceReversal = Math.round(
    (sale.pricePaise * actualReversal) / sale.consumed,
  );
  if (ratio && isCreditPool) {
    priceReversal = Math.max(
      0,
      Math.floor(
        ((sale.pricePaise - sale.takenAgainPaise) *
          (ratio.refundedBeforePaise + ratio.refundAmountPaise)) /
          ratio.paymentAmountPaise,
      ) - sale.reversedPaise,
    );
  }
  priceReversal =
    whole || willBeFullyReversed || params.uses !== undefined
      ? remainingPrice
      : Math.min(priceReversal, remainingPrice);
  if (actualReversal <= 0 && !(isCreditPool && priceReversal > 0)) {
    return {
      reversed: false,
      engagementsReversed: 0,
      fullyReversed: sale.reversed >= sale.consumed,
    };
  }

  // One period takes it all; a sale given back whole empties each of them.
  const named = sale.periods.size > 1 && !willBeFullyReversed && kept?.sessions;
  const returns = returnByPeriod(
    { uses: actualReversal, paise: priceReversal },
    sale,
    named ? { ids: util.appointmentIds, kept: named } : null,
  );
  const periods = [...sale.periods.keys()];
  // A booking in one period needs no read: its own programme says what it counts.
  const onePeriod = new Set(isCreditPool ? periods : []);
  const pools = periods.length > 1 ? await poolPeriods(tx, periods) : onePeriod;
  const overCapLeft = willBeFullyReversed
    ? await overCapBatchesLeft(tx, util.id, sale)
    : new Map<string, number>();
  // One lock order for every writer that touches two periods.
  returns.sort((a, b) =>
    a.programAssignmentId.localeCompare(b.programAssignmentId),
  );
  for (const back of returns) {
    await giveBackToPeriod(tx, back, {
      isCreditPool: pools.has(back.programAssignmentId),
      overCapBatches: overCapLeft.get(back.programAssignmentId) ?? 0,
      row: {
        orgMembershipId: util.programAssignment.orgMembershipId,
        paymentId: params.paymentId,
        wasOverage: util.wasOverage,
        notes: params.reason ?? "Reversal on refund",
      },
    });
  }
  if (willBeFullyReversed) {
    await closeBookingRow(tx, params);
    // Every still-uncollected batch overage is no longer owed, and its
    // un-invoiced child accrual is voided; a refund returns its own part of
    // each, and credits a CHARGED one back.
    if (sale.overCapBatches > 0 && !params.orgChargesReturned) {
      await voidReversedOverageAccruals(tx, {
        bookingUtilizationId: util.id,
        parentPaymentId: params.paymentId,
      });
    }
    const reverse = (
      where: Prisma.OverageEventWhereInput,
      data?: Parameters<typeof transitionOverage>[3],
    ) =>
      transitionOverage(
        tx,
        { ...where, bookingUtilizationId: util.id },
        "REVERSED",
        data,
        { fromIn: ["PENDING", "ACCRUED", "FAILED"] },
      );
    const writtenOff = await reverse(
      { overageBehavior: "CHARGE_MEMBER" },
      { reversedAt: new Date(), chargeFailureReason: WRITTEN_OFF },
    );
    const reversed = writtenOff + (await reverse({}));
    // A reversed member overage no longer owes the base its parent's hold guards,
    // nor the organisation the base put on its next invoice.
    if (reversed > 0) {
      await lowerBaseAccrualsAfterRefund(tx, params.paymentId);
      await releaseOverageHeldParentEarnings(tx, params.paymentId);
    }
  }

  return {
    reversed: true,
    engagementsReversed: actualReversal,
    fullyReversed: sale.reversed + actualReversal >= sale.consumed,
  };
}
