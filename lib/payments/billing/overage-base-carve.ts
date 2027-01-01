import { EarningStatus, EarningsHoldReason, type Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import type { Posting } from "@/lib/payments/ledger/post";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { prorate, sumPaise } from "@/lib/payments/utils/money";
import { readWalletDebt } from "@/lib/payments/ledger/wallet-debt";
import {
  placeEarningsHolds,
  releaseEarningsHolds,
  type EarningsHoldDb,
} from "@/lib/payments/payouts/earnings-holds";
/**
 * #812 §P0 / #775 / #782 — basePaise carve bookkeeping for CHARGE_MEMBER
 * overage side-charges.
 *
 * At booking time, overage-settlement carves the over-cap pass-through
 * (basePaise) OUT of the parent payment's INVOICE_ACCRUAL leg — the org pays
 * only the covered portion; the member's side-charge collects base +
 * surcharge. Until #812 the three abandon paths (gateway failure, abandoned
 * sweep, 14-day timeout) FAILed the side-charge without putting basePaise
 * back, silently under-billing the org for a session its member consumed.
 *
 * restore = FAILED: give the parent accrual its basePaise back so the next
 * invoice rollup bills the org correctly. recarve = the recovery edges
 * (FAILED→PENDING retry, FAILED→CHARGED late capture): take it out again so
 * the member's payment doesn't double-collect with the org's invoice.
 *
 * Both are gated by the caller's CAS transition (run ONLY when the claim
 * matched a row), which makes them exactly-once per edge. A restore gives back only
 * what the org still owes of the base. A parent already on an invoice, or partly
 * refunded, keeps its leg: the restore puts that part on a child accrual of its
 * own, billed by the next rollup, and a recarve takes it back off there until an
 * issued invoice bills it ("invoiced").
 *
 * Dependency-light (Prisma types only) so the sweep jobs can import it.
 */

/**
 * "receivable": a wallet parent's base the wallet could not fully cover, booked as ORG_RECEIVABLE.
 * "next-invoice": the parent was already invoiced or partly refunded, so a child accrual carries the base.
 */
export type RestoreOutcome =
  "restored" | "none" | "receivable" | "next-invoice";
export type RecarveOutcome = "recarved" | "none" | "invoiced";

/** Reads a base's charge, the payments that hold it and their books. */
type BaseReader = Pick<Tx, "overageEvent" | "payment" | "ledgerTransaction">;

type CarveRef = { overageEventId: string } | { sidePaymentId: string };

/** A member overage still owed: PENDING, or FAILED on a LICENSE parent, whose base was never restored to the org. */
export const UNPAID_MEMBER_OVERAGE = {
  overageBehavior: "CHARGE_MEMBER",
  OR: [
    { chargeStatus: "PENDING" },
    {
      chargeStatus: "FAILED",
      payment: { parentPayment: { legs: { some: { source: "LICENSE" } } } },
    },
  ],
} satisfies Prisma.OverageEventWhereInput;

/**
 * A parent payment with a member overage still owed: its earnings neither
 * release nor batch, whichever status they are parked in.
 */
export const MEMBER_OVERAGE_UNPAID_PAYMENT = {
  childPayments: { some: { overageEvents: { some: UNPAID_MEMBER_OVERAGE } } },
} satisfies Prisma.PaymentWhereInput;

/** {@link MEMBER_OVERAGE_UNPAID_PAYMENT} negated. */
export const NO_MEMBER_OVERAGE_UNPAID_PAYMENT = {
  childPayments: { none: { overageEvents: { some: UNPAID_MEMBER_OVERAGE } } },
} satisfies Prisma.PaymentWhereInput;

/**
 * Release the parent's OVERAGE holds once no other member overage on it is
 * unpaid. A FAILED one still holds on a LICENSE parent, whose base was never
 * restored to the org, until it is charged, settled to the org or reversed.
 * Other owners' holds on the same earnings stay.
 */
export async function releaseOverageHeldParentEarnings(
  tx: Pick<Tx, "overageEvent" | "paymentLeg"> & EarningsHoldDb,
  parentPaymentId: string,
  settledSidePaymentId?: string,
): Promise<void> {
  const overageHeld = {
    paymentId: parentPaymentId,
    holds: {
      some: {
        reason: EarningsHoldReason.OVERAGE,
        sourceRef: parentPaymentId,
        releasedAt: null,
      },
    },
  };
  const expertIds = (
    await tx.expertEarnings.findMany({
      where: overageHeld,
      select: { id: true },
    })
  ).map((r) => r.id);
  const orgIds = (
    await tx.organizationEarnings.findMany({
      where: overageHeld,
      select: { id: true },
    })
  ).map((r) => r.id);
  if (expertIds.length + orgIds.length === 0) return;
  // Lock the held rows before counting: a batch holding them concurrently is
  // then either committed and counted, or forces this transaction to retry.
  await lockHeldOverageEarnings(tx, expertIds, orgIds);
  const unpaidSiblings = await tx.overageEvent.count({
    where: unpaidMemberOverageWhere(parentPaymentId, settledSidePaymentId),
  });
  if (unpaidSiblings > 0) return;

  const match = {
    reasons: [EarningsHoldReason.OVERAGE],
    sourceRef: parentPaymentId,
  };
  await releaseEarningsHolds(tx, "expert", expertIds, match);
  await releaseEarningsHolds(tx, "org", orgIds, match);
}

/** The parent's member overages still owed, but for the side payment settling now. */
function unpaidMemberOverageWhere(
  parentPaymentId: string,
  settledSidePaymentId?: string,
): Prisma.OverageEventWhereInput {
  return {
    ...UNPAID_MEMBER_OVERAGE,
    ...(settledSidePaymentId && { paymentId: { not: settledSidePaymentId } }),
    payment: { parentPaymentId },
  };
}

/**
 * Places the parent's OVERAGE hold on its PENDING earnings; rows an earlier
 * batch already holds are written again, so a concurrent release waits for this one.
 */
export async function holdParentEarningsForMemberOverage(
  tx: EarningsHoldDb,
  parentPaymentId: string,
): Promise<void> {
  const holdable = {
    paymentId: parentPaymentId,
    OR: [
      { status: EarningStatus.PENDING },
      { status: EarningStatus.HELD, preHoldStatus: EarningStatus.PENDING },
    ],
  };
  const expertIds = (
    await tx.expertEarnings.findMany({
      where: holdable,
      select: { id: true },
    })
  ).map((r) => r.id);
  const orgIds = (
    await tx.organizationEarnings.findMany({
      where: holdable,
      select: { id: true },
    })
  ).map((r) => r.id);
  await lockHeldOverageEarnings(tx, expertIds, orgIds);
  const overageHold = {
    reason: EarningsHoldReason.OVERAGE,
    sourceRef: parentPaymentId,
  };
  await placeEarningsHolds(tx, "expert", expertIds, overageHold);
  await placeEarningsHolds(tx, "org", orgIds, overageHold);
}

/** Earnings written while a member overage on their payment is still owed start under its hold. */
export async function holdNewEarningsForUnpaidMemberOverage(
  tx: Pick<Tx, "overageEvent" | "paymentLeg"> & EarningsHoldDb,
  paymentId: string,
): Promise<void> {
  // A no-op write on the owed overages: every path that settles one moves its
  // row first, so it either commits before this read or waits for this hold.
  const owed = await tx.overageEvent.updateMany({
    where: unpaidMemberOverageWhere(paymentId),
    data: { basePaise: { increment: 0 } },
  });
  if (owed.count === 0) return;
  await holdParentEarningsForMemberOverage(tx, paymentId);
}

/** A no-op write on the parent's HELD earnings, taken by both the overage place and release. */
export async function lockHeldOverageEarnings(
  tx: EarningsHoldDb,
  expertIds: string[],
  orgIds: string[],
): Promise<void> {
  const held = { status: EarningStatus.HELD };
  if (expertIds.length > 0) {
    await tx.expertEarnings.updateMany({
      where: { id: { in: expertIds }, ...held },
      data: held,
    });
  }
  if (orgIds.length > 0) {
    await tx.organizationEarnings.updateMany({
      where: { id: { in: orgIds }, ...held },
      data: held,
    });
  }
}

async function loadCarveContext(
  tx: Pick<Tx, "overageEvent" | "payment">,
  ref: CarveRef,
) {
  const event = await tx.overageEvent.findFirst({
    where:
      "overageEventId" in ref
        ? { id: ref.overageEventId }
        : { paymentId: ref.sidePaymentId },
    select: {
      id: true,
      basePaise: true,
      overageBehavior: true,
      payment: { select: { id: true, parentPaymentId: true } },
    },
  });
  if (
    !event ||
    event.overageBehavior !== "CHARGE_MEMBER" ||
    !event.payment?.parentPaymentId
  ) {
    return null;
  }
  const parent = await tx.payment.findUnique({
    where: { id: event.payment.parentPaymentId },
    select: {
      id: true,
      amountPaise: true,
      organizationId: true,
      billableToOrgInvoiceId: true,
      billingAccountId: true,
    },
  });
  if (!parent) return null;
  return { event, parent, sidePaymentId: event.payment.id };
}
type CarveContext = NonNullable<Awaited<ReturnType<typeof loadCarveContext>>>;

/** A payment whose INVOICE_ACCRUAL leg holds a restored base. */
interface BaseHolder {
  id: string;
  amountPaise: number;
  billableToOrgInvoiceId: string | null;
}

/** The child accrual holding a base kept off its booking: its leg names the overage event. */
export async function baseAccrualOf(
  tx: Pick<Tx, "payment">,
  overageEventId: string,
  parentPaymentId: string,
): Promise<BaseHolder | null> {
  return tx.payment.findFirst({
    where: {
      parentPaymentId,
      amountPaise: { gt: 0 },
      legs: { some: { source: "INVOICE_ACCRUAL", sourceRef: overageEventId } },
    },
    select: { id: true, amountPaise: true, billableToOrgInvoiceId: true },
  });
}

/** The event of a part given back, split off the charge whose id comes next in the key. */
export const GIVEN_BACK_KEY_PREFIX = "removed:";

/** The last part split off a charge; from then on what is owed of it is all of its base. */
const lastSplitOf = (
  tx: Pick<Tx, "overageEvent">,
  overageEventId: string,
): Promise<{ id: string } | null> =>
  tx.overageEvent.findFirst({
    where: {
      batchKey: { startsWith: `${GIVEN_BACK_KEY_PREFIX}${overageEventId}:` },
    },
    orderBy: { id: "desc" },
    select: { id: true },
  });

/** A base's last cut from its booking: what it took, and an id that orders it among the refunds. */
async function lastBaseCut(
  tx: Pick<Tx, "overageEvent" | "ledgerTransaction">,
  event: { id: string; basePaise: number },
  parentPaymentId: string,
): Promise<{ id: string; paise: number }> {
  const recut = await tx.ledgerTransaction.findFirst({
    where: {
      paymentId: parentPaymentId,
      OR: [
        { idempotencyKey: { startsWith: `overage-base-off:${event.id}` } },
        { idempotencyKey: { startsWith: `overage-recarve:${event.id}` } },
      ],
    },
    orderBy: { id: "desc" },
    select: {
      id: true,
      entries: {
        where: { direction: "DEBIT", account: { kind: "DISCOUNT" } },
        select: { amountPaise: true },
      },
    },
  });
  const split = await lastSplitOf(tx, event.id);
  if (recut && recut.id > (split?.id ?? "")) {
    return { id: recut.id, paise: sumPaise(recut.entries[0]?.amountPaise) };
  }
  // The event is written with the first cut.
  return { id: split?.id ?? event.id, paise: event.basePaise };
}

/**
 * What the organisation still owes of a carved base: the part the booking's refunds
 * left. A refund made while the base was on the booking already took its share, so only
 * those since the last cut count, on what that cut took. Locks the booking's row.
 */
async function owedBasePaise(
  tx: BaseReader,
  event: { id: string; basePaise: number },
  parentPaymentId: string,
): Promise<{ owedPaise: number; bookingRefunded: boolean }> {
  const leftPaise = await unreturnedPaise(tx, parentPaymentId);
  const cut = await lastBaseCut(tx, event, parentPaymentId);
  const { amountPaise, sincePaise, bySession } = await returnedSince(
    tx,
    parentPaymentId,
    cut.id,
  );
  return {
    owedPaise:
      sincePaise > 0 && (!bySession || leftPaise === 0)
        ? prorate(cut.paise, leftPaise, leftPaise + sincePaise)
        : cut.paise,
    bookingRefunded: leftPaise < amountPaise,
  };
}

/** What refunds and lost disputes later than the row `sinceId` returned of a payment. */
async function returnedSince(
  tx: Pick<Tx, "payment">,
  paymentId: string,
  sinceId: string,
): Promise<{
  amountPaise: number;
  sincePaise: number;
  /** A mentorship refunds sessions, each with its own payers, so no refund of the booking takes a share of another's. */
  bySession: boolean;
}> {
  const later = { where: { id: { gt: sinceId } } };
  const { amountPaise, appointment, ...since } =
    await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: {
        amountPaise: true,
        appointment: { select: { mentorshipId: true } },
        refunds: { ...REFUNDABLE_BALANCE_SELECT.refunds, ...later },
        disputes: { ...REFUNDABLE_BALANCE_SELECT.disputes, ...later },
      },
    });
  return {
    amountPaise,
    sincePaise: amountPaise - refundableBalancePaise(amountPaise, since),
    bySession: !!appointment?.mentorshipId,
  };
}

/** Whether the parent's `booking:<id>` journal has posted; until then it tallies the live legs itself. */
export async function hasBookingJournal(
  tx: Pick<Tx, "ledgerTransaction">,
  parentPaymentId: string,
): Promise<boolean> {
  const booking = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: `booking:${parentPaymentId}` },
    select: { id: true },
  });
  return booking !== null;
}

/** The journal key of an overage's next move of one kind: a charge can fail, be retried and fail again, so each later one is numbered. */
async function nextMoveKey(
  tx: Pick<Tx, "ledgerTransaction">,
  move:
    "overage-restore" | "overage-recarve" | "overage-base" | "overage-base-off",
  overageEventId: string,
  parentPaymentId: string,
): Promise<string> {
  const first = `${move}:${overageEventId}`;
  const earlier = await tx.ledgerTransaction.count({
    where: {
      paymentId: parentPaymentId,
      idempotencyKey: { startsWith: first },
    },
  });
  return earlier === 0 ? first : `${first}:${earlier + 1}`;
}

/** The booking journal funded a carved base from DISCOUNT, so billing it moves it onto the receivable, and taking it off moves it back. */
async function journalBaseAccrual(
  tx: Tx,
  args: {
    /** The payment whose accrual leg holds the base. */
    paymentId: string;
    organizationId: string;
    idempotencyKey: string;
    paise: number;
    billed: boolean;
  },
): Promise<void> {
  const { postLedgerTxn } = await import("@/lib/payments/ledger/post");
  await postLedgerTxn(tx, {
    idempotencyKey: args.idempotencyKey,
    kind: "OVERAGE_MEMBER",
    paymentId: args.paymentId,
    description: args.billed
      ? "Unpaid member overage base owed by the organisation"
      : "Member overage base no longer owed by the organisation",
    postings: [
      {
        account: {
          kind: "ORG_RECEIVABLE",
          organizationId: args.organizationId,
        },
        direction: args.billed ? "DEBIT" : "CREDIT",
        amountPaise: args.paise,
      },
      {
        account: { kind: "DISCOUNT" },
        direction: args.billed ? "CREDIT" : "DEBIT",
        amountPaise: args.paise,
      },
    ],
  });
}

/** {@link journalBaseAccrual} for a base on its booking's own leg. */
async function journalBookingBase(
  tx: Tx,
  { event, parent }: CarveContext,
  billed: boolean,
): Promise<void> {
  if (!parent.organizationId || !(await hasBookingJournal(tx, parent.id))) {
    return;
  }
  await journalBaseAccrual(tx, {
    paymentId: parent.id,
    organizationId: parent.organizationId,
    idempotencyKey: await nextMoveKey(
      tx,
      billed ? "overage-base" : "overage-base-off",
      event.id,
      parent.id,
    ),
    paise: event.basePaise,
    billed,
  });
}

/**
 * Puts what is still owed of the base on a child accrual for the next rollup. It
 * carries no GST: the booking's own line already bills the tax of the full price.
 */
async function accrueBaseToNextInvoice(
  tx: Tx,
  { event, parent }: CarveContext,
  paise: number,
): Promise<"next-invoice" | "none"> {
  if (paise <= 0) return "none";
  const booking = await tx.payment.findUniqueOrThrow({
    where: { id: parent.id },
    select: { userId: true, paymentGateway: true, gstRegime: true },
  });
  if (!parent.organizationId) {
    throw new Error(
      `Payment ${parent.id} has no organisation to bill its overage base to`,
    );
  }
  const accrual = await tx.payment.create({
    data: {
      amountPaise: paise,
      originalAmountPaise: paise,
      gstRegime: booking.gstRegime,
      paymentMethod: "NONE",
      // Random v4, not newId(): a unique placeholder for the gateway reference.
      paymentIntent: `overage_base_${globalThis.crypto.randomUUID()}`,
      paymentGateway: booking.paymentGateway,
      paymentStatus: "SUCCEEDED",
      userId: booking.userId,
      organizationId: parent.organizationId,
      parentPaymentId: parent.id,
      legs: {
        create: {
          source: "INVOICE_ACCRUAL",
          amountPaise: paise,
          sourceRef: event.id,
        },
      },
    },
    select: { id: true },
  });
  await journalBaseAccrual(tx, {
    paymentId: accrual.id,
    organizationId: parent.organizationId,
    idempotencyKey: `overage-base:${accrual.id}`,
    paise,
    billed: true,
  });
  return "next-invoice";
}

/** Lowers a base's own accrual and its receivable; "invoiced" once an issued invoice bills it. */
async function lowerBaseAccrual(
  tx: Tx,
  accrual: BaseHolder,
  paise: number,
): Promise<"recarved" | "invoiced"> {
  const outcome = await takeBaseOff(tx, accrual, paise);
  if (outcome === "invoiced") return outcome;
  const { organizationId } = await tx.payment.findUniqueOrThrow({
    where: { id: accrual.id },
    select: { organizationId: true },
  });
  if (organizationId) {
    await journalBaseAccrual(tx, {
      paymentId: accrual.id,
      organizationId,
      idempotencyKey: baseCutKey(accrual.id, accrual.amountPaise),
      paise,
      billed: false,
    });
  }
  return outcome;
}

/** The bases of a booking that an invoice bills on their own line, for a refund to credit. */
export async function billedBasesOf(
  tx: BaseReader,
  parentPaymentId: string,
): Promise<BilledBase[]> {
  const bases: BilledBase[] = [];
  for (const event of await unpaidBaseEvents(tx, parentPaymentId)) {
    const accrual = await baseAccrualOf(tx, event.id, parentPaymentId);
    if (!accrual?.billableToOrgInvoiceId) continue;
    const { owedPaise } = await owedBasePaise(tx, event, parentPaymentId);
    bases.push({
      overageEventId: event.id,
      supplyPaymentId: accrual.id,
      invoiceId: accrual.billableToOrgInvoiceId,
      paise: accrual.amountPaise,
      returnablePaise: Math.max(0, accrual.amountPaise - owedPaise),
    });
  }
  return bases;
}
export interface BilledBase {
  overageEventId: string;
  supplyPaymentId: string;
  invoiceId: string;
  paise: number;
  /** What the booking's refunds leave the organisation not owing; a refund counted when it was billed adds nothing. */
  returnablePaise: number;
}

/** Takes what a note credited of a billed base off its accrual and the receivable. */
export async function lowerCreditedBase(
  tx: Tx,
  base: BilledBase,
  organizationId: string,
  creditedPaise: number,
): Promise<void> {
  await takeCreditedBaseOff(tx, base, creditedPaise);
  await journalBaseAccrual(tx, {
    paymentId: base.supplyPaymentId,
    organizationId,
    idempotencyKey: baseCutKey(base.supplyPaymentId, base.paise),
    paise: creditedPaise,
    billed: false,
  });
}

/** The amount before a cut of a base's own accrual only ever falls, so it names the cut. */
const baseCutKey = (accrualId: string, beforePaise: number) =>
  `overage-base-off:${accrualId}:${beforePaise}`;

/**
 * After a refund of the booking, run in its transaction: each base on its own
 * accrual keeps only what the organisation still owes, nothing once the booking is
 * reversed. What an issued invoice still bills beyond that stays billed and is named for a person.
 */
export async function lowerBaseAccrualsAfterRefund(
  tx: Tx,
  parentPaymentId: string,
): Promise<void> {
  const events = await unpaidBaseEvents(tx, parentPaymentId);
  const billed: string[] = [];
  for (const event of events) {
    const accrual = await baseAccrualOf(tx, event.id, parentPaymentId);
    if (!accrual) continue;
    const owed =
      event.chargeStatus === "REVERSED"
        ? 0
        : (await owedBasePaise(tx, event, parentPaymentId)).owedPaise;
    const excess = accrual.amountPaise - owed;
    if (excess <= 0) continue;
    if ((await lowerBaseAccrual(tx, accrual, excess)) === "invoiced") {
      billed.push(accrual.id);
    }
  }
  if (billed.length === 0) return;
  await recordSystemEventSafe({
    db: tx,
    category: "PAYMENT",
    severity: "WARN",
    message: `OVERAGE_BASE_INVOICED: ${billed.length} unpaid overage base(s) of refunded payment ${parentPaymentId} are already invoiced and need a credit note`,
    context: { parentPaymentId, accrualPaymentIds: billed },
  });
}

/**
 * The restore journal for a wallet-funded parent. The parent's booking journal
 * funded the carved base from its DISCOUNT plug, so the restore moves it off
 * DISCOUNT: Dr WALLET for what the wallet covered, Dr ORG_RECEIVABLE for the
 * rest. A parent whose booking journal has not posted
 * yet tallies the WALLET leg itself, so only the receivable posts here.
 */
async function journalWalletBaseRestore(
  tx: Tx,
  args: {
    parentPaymentId: string;
    ownerOrgId: string;
    overageEventId: string;
    walletPaise: number;
    receivablePaise: number;
  },
): Promise<void> {
  const walletPaise = (await hasBookingJournal(tx, args.parentPaymentId))
    ? args.walletPaise
    : 0;
  if (walletPaise + args.receivablePaise === 0) return;
  const { postLedgerTxn } = await import("@/lib/payments/ledger/post");
  const debits: Posting[] = [
    {
      account: { kind: "WALLET", organizationId: args.ownerOrgId },
      direction: "DEBIT",
      amountPaise: walletPaise,
    },
    {
      account: { kind: "ORG_RECEIVABLE", organizationId: args.ownerOrgId },
      direction: "DEBIT",
      amountPaise: args.receivablePaise,
    },
  ];
  const posted = await postLedgerTxn(tx, {
    idempotencyKey: await nextMoveKey(
      tx,
      "overage-restore",
      args.overageEventId,
      args.parentPaymentId,
    ),
    kind: "OVERAGE_MEMBER",
    paymentId: args.parentPaymentId,
    description:
      args.receivablePaise > 0
        ? `Abandoned member overage ${args.overageEventId}: base restored, ${args.receivablePaise} paise the org wallet could not cover booked as receivable`
        : `Abandoned member overage ${args.overageEventId}: base restored onto the org wallet`,
    postings: [
      ...debits.filter((d) => d.amountPaise > 0),
      {
        account: { kind: "DISCOUNT" },
        direction: "CREDIT",
        amountPaise: walletPaise + args.receivablePaise,
      },
    ],
  });
  // The wallet was just debited again; without a fresh journal line that is drift.
  if (!posted.created) {
    throw new Error(
      `restoreOverageBaseCarve: overage ${args.overageEventId} was already restored onto the wallet; refusing an unjournaled second debit`,
    );
  }
}

/** Debits up to `amountPaise` from the wallet, never below zero; returns what it took. */
async function debitWalletUpTo(
  tx: Tx,
  billingAccountId: string,
  amountPaise: number,
  paymentId: string,
): Promise<{ ownerOrgId: string; debitedPaise: number }> {
  const { walletDebit, WalletInsufficientFundsError } =
    await import("@/lib/api/organizations/wallet");
  const tryDebit = async (paise: number) => {
    try {
      const { ownerOrgId } = await walletDebit(tx, {
        billingAccountId,
        amountPaise: paise,
        reason: "BOOKING",
        paymentId,
      });
      return ownerOrgId;
    } catch (err) {
      if (err instanceof WalletInsufficientFundsError) return null;
      throw err;
    }
  };
  const fullOwner = await tryDebit(amountPaise);
  if (fullOwner) return { ownerOrgId: fullOwner, debitedPaise: amountPaise };

  const acct = await tx.billingAccount.findUniqueOrThrow({
    where: { id: billingAccountId },
    select: { walletBalancePaise: true, ownerOrgId: true },
  });
  const available = Math.min(
    Math.max(Number(acct.walletBalancePaise ?? 0), 0),
    amountPaise,
  );
  const debited = available > 0 && (await tryDebit(available)) ? available : 0;
  return { ownerOrgId: acct.ownerOrgId, debitedPaise: debited };
}

/**
 * FAILED edge: return what the org still owes of the carved basePaise to the
 * parent's INVOICE_ACCRUAL or WALLET leg + amount, or to a child accrual when the
 * parent is already invoiced or partly refunded, and release any overage-held
 * earnings on the parent payment. For LICENSE parents (whose booking leg is ₹0
 * and cannot absorb the uncollected over-cap base), leave parent earnings held so
 * uncollected base is never disbursed. A wallet short of the base gives what it holds and the
 * rest books as ORG_RECEIVABLE ("receivable"). Call ONLY after a successful
 * PENDING→FAILED CAS, in the same tx.
 */
export async function restoreOverageBaseCarve(
  tx: Tx,
  ref: CarveRef,
): Promise<RestoreOutcome> {
  const ctx = await loadCarveContext(tx, ref);
  if (!ctx) return "none";

  if (ctx.event.basePaise <= 0) {
    await releaseOverageHeldParentEarnings(
      tx,
      ctx.parent.id,
      ctx.sidePaymentId,
    );
    return "none";
  }

  const licenseLeg = await tx.paymentLeg.findUnique({
    where: {
      paymentId_source: { paymentId: ctx.parent.id, source: "LICENSE" },
    },
    select: { amountPaise: true },
  });
  if (licenseLeg) {
    // LICENSE booking legs carry ₹0 (prepaid at contract level), so an
    // abandoned member side-charge has no parent accrual or wallet leg to
    // restore basePaise onto; keep parent earnings held until resolved.
    return "none";
  }

  const walletLeg = await tx.paymentLeg.findUnique({
    where: {
      paymentId_source: { paymentId: ctx.parent.id, source: "WALLET" },
    },
    select: { amountPaise: true },
  });
  if (walletLeg) {
    const { billingAccountId } = ctx.parent;
    if (billingAccountId) {
      // The account before the booking, the order a refund to the wallet locks them in.
      await tx.billingAccount.updateMany({
        where: { id: billingAccountId },
        data: { walletBalancePaise: { increment: 0 } },
      });
    }
    const { owedPaise } = await owedBasePaise(tx, ctx.event, ctx.parent.id);
    let walletPaise = owedPaise;
    if (billingAccountId && owedPaise > 0) {
      const { ownerOrgId, debitedPaise } = await debitWalletUpTo(
        tx,
        billingAccountId,
        owedPaise,
        ctx.parent.id,
      );
      walletPaise = debitedPaise;
      await journalWalletBaseRestore(tx, {
        parentPaymentId: ctx.parent.id,
        ownerOrgId,
        overageEventId: ctx.event.id,
        walletPaise,
        receivablePaise: owedPaise - walletPaise,
      });
    }
    // Only the wallet-covered part joins the WALLET leg; the rest lives on ORG_RECEIVABLE.
    if (walletPaise > 0) {
      await tx.payment.updateMany({
        where: { id: ctx.parent.id },
        data: { amountPaise: { increment: walletPaise } },
      });
      await tx.paymentLeg.update({
        where: {
          paymentId_source: { paymentId: ctx.parent.id, source: "WALLET" },
        },
        data: { amountPaise: { increment: walletPaise } },
      });
    }
    await releaseOverageHeldParentEarnings(
      tx,
      ctx.parent.id,
      ctx.sidePaymentId,
    );
    if (owedPaise <= 0) return "none";
    return walletPaise < owedPaise ? "receivable" : "restored";
  }

  const { owedPaise, bookingRefunded } = await owedBasePaise(
    tx,
    ctx.event,
    ctx.parent.id,
  );
  // Guarded parent-first write: the invoiced check rides the UPDATE's WHERE
  // (re-evaluated under the row lock), so a rollup stamping
  // billableToOrgInvoiceId between our read and this write yields count 0
  // instead of silently diverging the leg from the issued document. A refunded
  // booking keeps its leg too: a part of the base on it could not be told apart.
  const onBooking =
    !bookingRefunded &&
    (
      await tx.payment.updateMany({
        where: { id: ctx.parent.id, billableToOrgInvoiceId: null },
        data: { amountPaise: { increment: ctx.event.basePaise } },
      })
    ).count > 0;
  if (!onBooking) {
    const outcome = await accrueBaseToNextInvoice(tx, ctx, owedPaise);
    await releaseOverageHeldParentEarnings(
      tx,
      ctx.parent.id,
      ctx.sidePaymentId,
    );
    return outcome;
  }

  await tx.paymentLeg.update({
    where: {
      paymentId_source: { paymentId: ctx.parent.id, source: "INVOICE_ACCRUAL" },
    },
    data: { amountPaise: { increment: ctx.event.basePaise } },
  });
  await journalBookingBase(tx, ctx, true);
  await releaseOverageHeldParentEarnings(tx, ctx.parent.id, ctx.sidePaymentId);
  return "restored";
}

/**
 * Takes a base off the payment that holds it, unbilled or on a draft; "invoiced"
 * once an issued invoice bills it. The draft keeps the old amount, so it can only
 * be cancelled and billed again (`assertDraftEqualsBookings`).
 */
async function takeBaseOff(
  tx: Tx,
  holder: BaseHolder,
  paise: number,
): Promise<"recarved" | "invoiced"> {
  // Guarded parent-first write — same TOCTOU shape as the restore above.
  const cut = await tx.payment.updateMany({
    where: { id: holder.id, billableToOrgInvoiceId: null },
    data: { amountPaise: { decrement: paise } },
  });
  if (cut.count > 0) {
    await carveAccrualLeg(tx, holder.id, paise);
    return "recarved";
  }
  // Read again where the holder showed none: a rollup has billed it since.
  const invoiceId =
    holder.billableToOrgInvoiceId ?? (await invoiceBilling(tx, holder.id));
  // A no-op write on the draft: a concurrent issue either committed first, so
  // nothing matches, or conflicts on this row and re-reads the bookings.
  const draft = await tx.organizationInvoice.updateMany({
    where: { id: invoiceId, status: "DRAFT" },
    data: { totalPaise: { increment: 0 } },
  });
  if (draft.count === 0) return "invoiced";
  await tx.payment.update({
    where: { id: holder.id },
    data: { amountPaise: { decrement: paise } },
  });
  await carveAccrualLeg(tx, holder.id, paise);
  return "recarved";
}

/** The invoice that bills a payment no longer waiting for one. */
async function invoiceBilling(
  tx: Pick<Tx, "payment">,
  paymentId: string,
): Promise<string> {
  const { billableToOrgInvoiceId } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { billableToOrgInvoiceId: true },
  });
  if (!billableToOrgInvoiceId) {
    throw new Error(
      `Payment ${paymentId} changed while its base was taken off`,
    );
  }
  return billableToOrgInvoiceId;
}

/**
 * Takes a base credited by a note off the payment its invoice bills, so what a later
 * refund returns to the organisation is measured on what it still bears.
 */
export async function takeCreditedBaseOff(
  tx: Pick<Tx, "payment" | "paymentLeg">,
  billed: { supplyPaymentId: string; invoiceId: string },
  paise: number,
): Promise<void> {
  const cut = await tx.payment.updateMany({
    where: {
      id: billed.supplyPaymentId,
      billableToOrgInvoiceId: billed.invoiceId,
      amountPaise: { gte: paise },
    },
    data: { amountPaise: { decrement: paise } },
  });
  if (cut.count === 0) {
    throw new Error(
      `takeCreditedBaseOff: payment ${billed.supplyPaymentId} no longer holds the ${paise} paise credited on invoice ${billed.invoiceId}`,
    );
  }
  await carveAccrualLeg(tx, billed.supplyPaymentId, paise);
}

/** Takes the restored base off the accrual leg, or throws so the caller's transaction rolls back. */
async function carveAccrualLeg(
  tx: Pick<Tx, "paymentLeg">,
  parentId: string,
  basePaise: number,
): Promise<void> {
  const carved = await tx.paymentLeg.updateMany({
    where: {
      paymentId: parentId,
      source: "INVOICE_ACCRUAL",
      amountPaise: { gte: basePaise },
    },
    data: { amountPaise: { decrement: basePaise } },
  });
  if (carved.count === 0) {
    throw new Error(
      `recarveOverageBase: INVOICE_ACCRUAL leg on payment ${parentId} is missing the restored basePaise=${basePaise} — rolling back`,
    );
  }
}

/** The key of what one refund of the booking took off a restored base's ORG_RECEIVABLE part. */
const debtRefundKey = (overageEventId: string, refundId = "") =>
  `overage-refund:${overageEventId}:${refundId}`;

/**
 * What a wallet parent's last restore put back: on its WALLET leg, and on ORG_RECEIVABLE for what the wallet could
 * not cover, less what the booking's refunds since took off that part, and less what went back for sessions never
 * held. A recarve cleared the restores before it.
 */
async function restoredOnWallet(
  tx: Pick<Tx, "ledgerTransaction">,
  event: { id: string; basePaise: number },
  parentPaymentId: string,
): Promise<{ id?: string; legPaise: number; receivablePaise: number }> {
  const last = await tx.ledgerTransaction.findFirst({
    where: {
      paymentId: parentPaymentId,
      OR: [
        { idempotencyKey: { startsWith: `overage-restore:${event.id}` } },
        { idempotencyKey: { startsWith: `overage-recarve:${event.id}` } },
      ],
    },
    // The id is minted at the insert, after the event's row was won; `postedAt` is the transaction's start.
    orderBy: { id: "desc" },
    select: {
      id: true,
      entries: {
        where: {
          direction: "DEBIT",
          account: { kind: { in: ["WALLET", "ORG_RECEIVABLE"] } },
        },
        select: { amountPaise: true, account: { select: { kind: true } } },
      },
    },
  });
  const debited = (kind: "WALLET" | "ORG_RECEIVABLE") =>
    sumPaise(last?.entries.find((e) => e.account.kind === kind)?.amountPaise);
  const bookedPaise = debited("ORG_RECEIVABLE");
  // Until the booking journal posts, a restore writes no WALLET line: all but the receivable is on the leg.
  const legPaise = (await hasBookingJournal(tx, parentPaymentId))
    ? debited("WALLET")
    : event.basePaise - bookedPaise;
  if (!last) return { legPaise, receivablePaise: 0 };
  const offDebt = await tx.ledgerTransaction.findMany({
    where: {
      id: { gt: last.id },
      paymentId: parentPaymentId,
      idempotencyKey: { startsWith: debtRefundKey(event.id) },
    },
    select: {
      entries: { where: { direction: "DEBIT" }, select: { amountPaise: true } },
    },
  });
  const receivablePaise = offDebt
    .flatMap((txn) => txn.entries)
    .reduce((left, entry) => left - sumPaise(entry.amountPaise), bookedPaise);
  return {
    id: last.id,
    // The event's base falls with every session never held, and the leg holds no more than what is left of it.
    legPaise: Math.min(legPaise, event.basePaise - receivablePaise),
    receivablePaise,
  };
}

/**
 * What refunds and lost disputes leave of a payment's amount. The no-op write locks
 * the row first, so a refund committing meanwhile is counted or waits for this one.
 */
export async function unreturnedPaise(
  tx: Pick<Tx, "payment">,
  paymentId: string,
): Promise<number> {
  await tx.payment.updateMany({
    where: { id: paymentId },
    data: { amountPaise: { increment: 0 } },
  });
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
  });
  return refundableBalancePaise(payment.amountPaise, payment);
}

/**
 * True when refunds and lost disputes already exceed what the parent would be
 * carved to, so the base can no longer come off it: a retry is then refused, and a
 * payment that arrives anyway goes back whole.
 */
export async function restoredBaseWasRefunded(
  tx: Pick<Tx, "overageEvent" | "payment" | "paymentLeg" | "ledgerTransaction">,
  ref: CarveRef,
): Promise<boolean> {
  const ctx = await loadCarveContext(tx, ref);
  if (!ctx || ctx.event.basePaise <= 0) return false;
  const legs = await tx.paymentLeg.findMany({
    where: {
      paymentId: ctx.parent.id,
      source: { in: ["LICENSE", "WALLET"] },
    },
    select: { source: true },
  });
  // A LICENSE parent never took the base back.
  if (legs.some((leg) => leg.source === "LICENSE")) return false;
  // On its own accrual the base was already lowered to what the refunds left of it.
  if (await baseAccrualOf(tx, ctx.event.id, ctx.parent.id)) return false;
  let cutPaise = ctx.event.basePaise;
  if (legs.some((leg) => leg.source === "WALLET")) {
    const back = await restoredOnWallet(tx, ctx.event, ctx.parent.id);
    // Nothing went back when the refunds had left nothing of the base.
    if (back.legPaise + back.receivablePaise > 0) cutPaise = back.legPaise;
  }
  return cutPaise > 0 && cutPaise > (await unreturnedPaise(tx, ctx.parent.id));
}

/** How much of a base's receivable the organisation still owes, and how much a top-up already paid. */
async function splitReceivable(
  tx: Tx,
  billingAccountId: string,
  receivablePaise: number,
): Promise<{ ownerOrgId: string; openPaise: number; settledPaise: number }> {
  // A no-op write row-locks the account, as confirmTopUp does, so a racing top-up settles first or after.
  const { ownerOrgId } = await tx.billingAccount.update({
    where: { id: billingAccountId },
    data: { walletBalancePaise: { increment: 0 } },
    select: { ownerOrgId: true },
  });
  const { totalPaise } = await readWalletDebt(tx, ownerOrgId);
  const openPaise = Math.min(receivablePaise, totalPaise);
  return { ownerOrgId, openPaise, settledPaise: receivablePaise - openPaise };
}

/** One refund of a booking, and what it left of the sale: `afterPaise` of the `beforePaise` it found. */
export interface BookingRefundShare {
  refundId: string;
  beforePaise: number;
  afterPaise: number;
}

/** The part of `paise` a refund returns, so that the refunds together return all of it once nothing is left. */
export const refundedPartPaise = (
  paise: number,
  {
    beforePaise,
    afterPaise,
  }: Pick<BookingRefundShare, "beforePaise" | "afterPaise">,
): number => paise - prorate(paise, afterPaise, beforePaise);

/** The unpaid member overages of a booking whose base went back to the organisation. */
const unpaidBaseEvents = (
  tx: Pick<Tx, "overageEvent">,
  parentPaymentId: string,
) =>
  tx.overageEvent.findMany({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: ["FAILED", "REVERSED"] },
      payment: { parentPaymentId },
    },
    select: { id: true, basePaise: true, chargeStatus: true },
  });

/**
 * A refund of a wallet booking also returns its part of each base the wallet could not cover: the organisation
 * stops owing it, or the wallet gets it back where a top-up already paid it. Run in the refund's transaction.
 */
export async function returnWalletBaseDebt(
  tx: Tx,
  booking: { id: string; billingAccountId: string },
  refund: BookingRefundShare,
  /** The account that bears the refund: the fee, or goodwill. */
  borneBy: "PLATFORM_FEE" | "PLATFORM_GOODWILL",
): Promise<void> {
  for (const event of await unpaidBaseEvents(tx, booking.id)) {
    const { id: restoreId, receivablePaise } = await restoredOnWallet(
      tx,
      event,
      booking.id,
    );
    // Ids order by time: a refund that began before the restore was already taken off what it restored.
    if (!restoreId || refund.refundId < restoreId) continue;
    const returnedPaise = refundedPartPaise(receivablePaise, refund);
    if (returnedPaise <= 0) continue;
    const { ownerOrgId, openPaise, settledPaise } = await splitReceivable(
      tx,
      booking.billingAccountId,
      returnedPaise,
    );
    if (settledPaise > 0) {
      const { walletCredit } = await import("@/lib/api/organizations/wallet");
      await walletCredit(tx, {
        billingAccountId: booking.billingAccountId,
        amountPaise: settledPaise,
        reason: "REFUND",
        paymentId: booking.id,
      });
    }
    const { postLedgerTxn } = await import("@/lib/payments/ledger/post");
    const credits: Posting[] = [
      {
        account: { kind: "ORG_RECEIVABLE", organizationId: ownerOrgId },
        direction: "CREDIT",
        amountPaise: openPaise,
      },
      {
        account: { kind: "WALLET", organizationId: ownerOrgId },
        direction: "CREDIT",
        amountPaise: settledPaise,
      },
    ];
    // The restore moved this part off DISCOUNT, so the refund's own journal, which returns the legs, leaves it to this one.
    const posted = await postLedgerTxn(tx, {
      idempotencyKey: debtRefundKey(event.id, refund.refundId),
      kind: "REFUND",
      paymentId: booking.id,
      description: `Booking refunded: its part of the unpaid base of overage ${event.id} is no longer the organisation's`,
      postings: [
        {
          account: { kind: borneBy },
          direction: "DEBIT",
          amountPaise: returnedPaise,
        },
        ...credits.filter((c) => c.amountPaise > 0),
      ],
    });
    if (!posted.created) {
      throw new Error(
        `returnWalletBaseDebt: refund ${refund.refundId} already returned its part of overage ${event.id}`,
      );
    }
  }
}

/**
 * Undoes a wallet restore: the base the restore put on the WALLET leg goes back
 * to the wallet, and its ORG_RECEIVABLE part is cancelled, or refunded to the
 * wallet where a top-up already settled it. Mirrors `journalCarveCredit`.
 */
async function recarveWalletBase(
  tx: Tx,
  ctx: CarveContext,
): Promise<RecarveOutcome> {
  const { event, parent } = ctx;
  await takeWalletBaseOff(
    tx,
    parent,
    await restoredOnWallet(tx, event, parent.id),
    {
      idempotencyKey: await nextMoveKey(
        tx,
        "overage-recarve",
        event.id,
        parent.id,
      ),
      description: `Member overage ${event.id} paid late: restored base carved back onto the org wallet`,
    },
  );
  return "recarved";
}

/** Gives a base back to the wallet: its part on the WALLET leg, and its debt, or the money a top-up settled that with. */
async function takeWalletBaseOff(
  tx: Tx,
  parent: CarveContext["parent"],
  { legPaise, receivablePaise }: { legPaise: number; receivablePaise: number },
  journal: { idempotencyKey: string; description: string },
): Promise<void> {
  if (legPaise > 0) {
    const carved = await tx.paymentLeg.updateMany({
      where: {
        paymentId: parent.id,
        source: "WALLET",
        amountPaise: { gte: legPaise },
      },
      data: { amountPaise: { decrement: legPaise } },
    });
    if (carved.count === 0) {
      throw new Error(
        `recarveOverageBase: WALLET leg on payment ${parent.id} is missing the restored ${legPaise} paise — rolling back`,
      );
    }
    await tx.payment.updateMany({
      where: { id: parent.id },
      data: { amountPaise: { decrement: legPaise } },
    });
  }
  if (!parent.billingAccountId) return;

  const { walletCredit } = await import("@/lib/api/organizations/wallet");
  const {
    ownerOrgId,
    openPaise: receivableBackPaise,
    settledPaise: settledBackPaise,
  } = await splitReceivable(tx, parent.billingAccountId, receivablePaise);
  if (legPaise + settledBackPaise > 0) {
    await walletCredit(tx, {
      billingAccountId: parent.billingAccountId,
      amountPaise: legPaise + settledBackPaise,
      reason: "REFUND",
      paymentId: parent.id,
    });
  }

  // Until the parent's booking journal posts, it tallies the WALLET leg itself.
  const walletPaise =
    ((await hasBookingJournal(tx, parent.id)) ? legPaise : 0) +
    settledBackPaise;
  if (walletPaise + receivableBackPaise === 0) return;
  const { postLedgerTxn } = await import("@/lib/payments/ledger/post");
  const credits: Posting[] = [
    {
      account: { kind: "WALLET", organizationId: ownerOrgId },
      direction: "CREDIT",
      amountPaise: walletPaise,
    },
    {
      account: { kind: "ORG_RECEIVABLE", organizationId: ownerOrgId },
      direction: "CREDIT",
      amountPaise: receivableBackPaise,
    },
  ];
  const posted = await postLedgerTxn(tx, {
    ...journal,
    kind: "OVERAGE_MEMBER",
    paymentId: parent.id,
    postings: [
      {
        account: { kind: "DISCOUNT" },
        direction: "DEBIT",
        amountPaise: walletPaise + receivableBackPaise,
      },
      ...credits.filter((c) => c.amountPaise > 0),
    ],
  });
  // The wallet was just credited again; without a fresh journal line that is drift.
  if (!posted.created) {
    throw new Error(
      `takeWalletBaseOff: ${journal.idempotencyKey} already gave its base back to the wallet; refusing an unjournaled second credit`,
    );
  }
}

/** A base on an issued invoice, for a note to credit. */
export interface InvoicedPart {
  invoiceId: string;
  supplyPaymentId: string;
  paise: number;
}

/**
 * The part of a member's charge that is not on its booking's own payment: all of its base while the member is to pay
 * it, and once they did not, what the organisation is billed on another line or owes. `onDiscountPaise` is what the
 * booking's journal still funds from the discount of that.
 */
export async function baseOffBooking(
  tx: Tx,
  event: { id: string; basePaise: number; chargeStatus: string },
  booking: { id: string; legs: { source: string }[] },
): Promise<{ offPaise: number; onDiscountPaise: number }> {
  const { basePaise } = event;
  const paidFrom = (source: string) =>
    booking.legs.some((leg) => leg.source === source);
  if (basePaise <= 0 || paidFrom("LICENSE")) {
    return { offPaise: 0, onDiscountPaise: 0 };
  }
  if (event.chargeStatus !== "FAILED") {
    return { offPaise: basePaise, onDiscountPaise: basePaise };
  }
  if (paidFrom("WALLET")) {
    const { legPaise } = await restoredOnWallet(tx, event, booking.id);
    return { offPaise: basePaise - legPaise, onDiscountPaise: 0 };
  }
  const offPaise = (await baseAccrualOf(tx, event.id, booking.id))
    ? basePaise
    : 0;
  return { offPaise, onDiscountPaise: offPaise };
}

/**
 * Takes back off the organisation `partPaise` of the base of a charge its member never paid, for sessions given back:
 * what it is billed on a line of its own, or what its wallet still owes. What went back onto the booking itself
 * returns with the booking's refund, and a licence never took it. `credit` answers how much a note took off an
 * issued invoice.
 */
export async function returnRestoredBase(
  tx: Tx,
  event: { id: string; basePaise: number },
  args: {
    partPaise: number;
    /** Names this return among the others of the same charge. */
    removal: string;
    credit: (billed: InvoicedPart) => Promise<number>;
  },
): Promise<void> {
  const ctx = await loadCarveContext(tx, { overageEventId: event.id });
  if (!ctx || event.basePaise <= 0) return;
  const { parent } = ctx;
  const partOf = (leftPaise: number) =>
    prorate(leftPaise, args.partPaise, event.basePaise);
  const wallet = await tx.paymentLeg.count({
    where: { paymentId: parent.id, source: "WALLET" },
  });
  if (wallet > 0) {
    const { receivablePaise } = await restoredOnWallet(tx, event, parent.id);
    const debtPaise = partOf(receivablePaise);
    if (debtPaise <= 0) return;
    await takeWalletBaseOff(
      tx,
      parent,
      { legPaise: 0, receivablePaise: debtPaise },
      {
        idempotencyKey: debtRefundKey(event.id, args.removal),
        description: `Member overage ${event.id}: base of sessions given back, no longer the organisation's`,
      },
    );
    return;
  }
  const accrual = await baseAccrualOf(tx, event.id, parent.id);
  const duePaise = accrual ? partOf(accrual.amountPaise) : 0;
  if (!accrual || duePaise <= 0) return;
  let offPaise = duePaise;
  if ((await takeBaseOff(tx, accrual, duePaise)) === "invoiced") {
    const billed = {
      invoiceId: await invoiceBilling(tx, accrual.id),
      supplyPaymentId: accrual.id,
    };
    offPaise = await args.credit({ ...billed, paise: duePaise });
    if (offPaise > 0) await takeCreditedBaseOff(tx, billed, offPaise);
  }
  if (offPaise <= 0 || !parent.organizationId) return;
  await journalBaseAccrual(tx, {
    paymentId: accrual.id,
    organizationId: parent.organizationId,
    idempotencyKey: `overage-never-held:${event.id}:${args.removal}`,
    paise: offPaise,
    billed: false,
  });
}

/**
 * Recovery edges (FAILED→PENDING retry, FAILED→CHARGED late capture): carve
 * basePaise back out of the leg the restore put it on. Call ONLY after
 * `restoredBaseWasRefunded` answered false and a successful CAS from FAILED, in the
 * same tx. "invoiced" = an issued invoice bills the base, on the booking's line or
 * on its own — the caller must refuse the retry / credit the invoice, because the
 * member paying now would double-collect it.
 */
export async function recarveOverageBase(
  tx: Tx,
  ref: CarveRef,
): Promise<RecarveOutcome> {
  const ctx = await loadCarveContext(tx, ref);
  if (!ctx || ctx.event.basePaise <= 0) return "none";

  // The restore leaves a LICENSE parent untouched, so there is nothing to take back.
  const parentLeg = (source: "LICENSE" | "WALLET") =>
    tx.paymentLeg.findUnique({
      where: { paymentId_source: { paymentId: ctx.parent.id, source } },
      select: { amountPaise: true },
    });
  if (await parentLeg("LICENSE")) return "none";
  if (await parentLeg("WALLET")) return recarveWalletBase(tx, ctx);

  const accrual = await baseAccrualOf(tx, ctx.event.id, ctx.parent.id);
  if (accrual) return lowerBaseAccrual(tx, accrual, accrual.amountPaise);
  const outcome = await takeBaseOff(tx, ctx.parent, ctx.event.basePaise);
  if (outcome === "recarved") await journalBookingBase(tx, ctx, false);
  return outcome;
}

/**
 * Which invoiced payment bills a restored base, and how much of it: its own accrual, else
 * the booking it went back onto. `journalled` is false while no journal carries it yet.
 */
export async function invoicedBaseOf(
  tx: BaseReader,
  ref: CarveRef,
): Promise<{
  basePaise: number;
  invoiceId: string;
  overageEventId: string;
  supplyPaymentId: string;
  journalled: boolean;
} | null> {
  const ctx = await loadCarveContext(tx, ref);
  if (!ctx || ctx.event.basePaise <= 0) return null;
  const accrual = await baseAccrualOf(tx, ctx.event.id, ctx.parent.id);
  const holder = accrual ?? ctx.parent;
  if (!holder.billableToOrgInvoiceId) return null;
  return {
    basePaise: accrual?.amountPaise ?? ctx.event.basePaise,
    invoiceId: holder.billableToOrgInvoiceId,
    overageEventId: ctx.event.id,
    supplyPaymentId: holder.id,
    journalled: accrual !== null || (await hasBookingJournal(tx, holder.id)),
  };
}
