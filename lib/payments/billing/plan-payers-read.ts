/** Who paid for the extra sessions of a mentorship, read from its organisation's programme, its charges and its books. */
import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { mentorshipSessionPrice } from "@/lib/booking/allocation/commit/mentorship-cap";
import {
  holdsPlanWeek,
  sessionShareOf,
  sessionsTotalOf,
} from "@/lib/booking/entitlement";
import type { SessionReading } from "@/lib/booking/plan-cancel-quote";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import { ORG_CHARGE_OFF_BOOKING_KEY_PREFIX } from "@/lib/labels/money-labels";
import {
  type SplitCharge,
  splitChargeSelect,
} from "@/lib/payments/billing/charge-split";
import {
  givenBackAtClose,
  givenBackWhileRunning,
  type MeteredBooking,
  readMeteredBooking,
  unheldOf,
} from "@/lib/payments/billing/kept-sessions";
import {
  baseOffBooking,
  GIVEN_BACK_KEY_PREFIX,
} from "@/lib/payments/billing/overage-base-carve";
import {
  type ExtraCharge,
  payersShare,
  type PayersShare,
  type PlanPayers,
  returnedShares,
} from "@/lib/payments/operations/plan-payers";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import { WAIVED } from "@/lib/payments/billing/overage-transitions";
import { prorate, sumPaise } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";

const chargeSelect = {
  ...splitChargeSelect,
  batchKey: true,
  chargeFailureReason: true,
  payment: { select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT } },
  programAssignment: {
    select: {
      program: {
        select: {
          licensedSeatConfig: {
            select: {
              priceCapPerEngagementPaise: true,
              overageSurchargeBps: true,
            },
          },
          creditPoolConfig: {
            select: {
              priceCapPerEngagementPaise: true,
              overageSurchargeBps: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.OverageEventSelect;
type Charge = Prisma.Result<
  Tx["overageEvent"],
  { select: typeof chargeSelect },
  "findFirstOrThrow"
>;

/** What one session costs past this charge's limit, and what each session costs past it whatever the limit holds. */
function pricesPastLimit(
  { programAssignment: { program } }: Charge,
  sessionPricePaise: number,
): { sessionPaise: number; alwaysPaise: number; surchargeBps: number } {
  const pool = program.creditPoolConfig;
  const terms = pool ?? program.licensedSeatConfig;
  const priceCap = terms?.priceCapPerEngagementPaise ?? null;
  const cappedPaise =
    priceCap === null
      ? sessionPricePaise
      : Math.min(sessionPricePaise, Number(priceCap));
  return {
    sessionPaise: pool ? sessionPricePaise : cappedPaise,
    // A pool covers a session up to its price limit, so the rest of each session is past it.
    alwaysPaise: pool ? sessionPricePaise - cappedPaise : 0,
    surchargeBps: terms?.overageSurchargeBps ?? 0,
  };
}

/** What each extra session of a charge costs past the limit: whole ones first, then the rest of each session past a pool's price limit. */
function slotsOf(
  pricePaise: number,
  sessions: number,
  { sessionPaise, alwaysPaise }: ReturnType<typeof pricesPastLimit>,
): number[] {
  const slots: number[] = [];
  const pastLimitPaise = sessionPaise - alwaysPaise;
  let over = pricePaise - sessions * alwaysPaise;
  if (over < 0 || pastLimitPaise <= 0) return [pricePaise];
  for (let n = 0; n < sessions || over > sessions; n += 1) {
    const past = Math.min(over, pastLimitPaise);
    over -= past;
    const slot = past + (n < sessions ? alwaysPaise : 0);
    if (slot > 0) slots.push(slot);
  }
  // The paise a session's price was rounded by are no session of their own.
  if (over > 0) slots[slots.length - 1] += over;
  return slots;
}

/** Given back with its session. One our team waived is not: the platform pays the member's part, and the session stays sold. */
const isGivenBack = (charge: Charge): boolean =>
  charge.chargeStatus === "REVERSED" && charge.chargeFailureReason !== WAIVED;

/** How a charge divides over its extra sessions, and how much of it was given back. */
function dividedCharge(
  charge: Charge,
  parts: readonly Charge[],
  prices: ReturnType<typeof pricesPastLimit>,
  sessions: number,
): Pick<ExtraCharge, "slots" | "returnedPaise"> {
  const total = (of: (e: SplitCharge) => number) =>
    sum([charge, ...parts].map(of));
  const givenBack = (whole: number, of: (e: SplitCharge) => number) =>
    isGivenBack(charge) ? whole : sum(parts.map(of));
  const basePaise = total((e) => e.basePaise);
  if (basePaise > 0) {
    return {
      slots: slotsOf(basePaise, sessions, prices),
      returnedPaise: givenBack(basePaise, (e) => e.basePaise),
    };
  }
  // A booking billed before its session was set charges the surcharge alone, worked out on the session's price.
  const surchargePaise = total((e) => e.surchargePaise);
  const pricePaise =
    surchargePaise > 0 && prices.surchargeBps > 0
      ? Math.ceil((surchargePaise * 10_000) / prices.surchargeBps)
      : Math.max(1, sessions * prices.sessionPaise);
  let pricedPaise = 0;
  let givenPaise = 0;
  return {
    slots: slotsOf(pricePaise, sessions, prices).map((slot) => {
      pricedPaise += slot;
      const upTo = prorate(surchargePaise, pricedPaise, pricePaise);
      const own = upTo - givenPaise;
      givenPaise = upTo;
      return own;
    }),
    returnedPaise: givenBack(surchargePaise, (e) => e.surchargePaise),
  };
}

/** A charge, what it is made of, and what it costs of the booking's own payment. */
export interface PlanCharge {
  charge: Charge;
  extra: ExtraCharge;
  /** Its base the organisation's books still fund from the discount, because its member is to pay it. */
  onDiscountPaise: number;
  /** The GST of what it adds to the booking's own payment. */
  onTopTaxPaise: { returned: number; left: number };
}
interface BookingPayers {
  salePaise: number;
  charges: PlanCharge[];
}

/** The journal of a member's part that left the booking's price, by the charge it was part of. */
export const memberBaseReturnedKey = (chargeId: string, removal = "") =>
  `overage-base-returned:${chargeId}:${removal}`;
const MEMBER_BASE_RETURNED = "overage-base-returned:";

/** Null for a booking with no extra session charged: its own payment is the whole price. */
export async function readPayers(
  tx: Tx,
  booking: MeteredBooking,
): Promise<BookingPayers | null> {
  const { payment } = booking;
  const plan = payment.appointment?.mentorship;
  if (!plan || !payment.organizationId) return null;
  const events = await tx.overageEvent.findMany({
    relationLoadStrategy: "join",
    where: { bookingUtilizationId: booking.id },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: chargeSelect,
  });
  if (events.length === 0) return null;
  const journals = await tx.ledgerTransaction.findMany({
    where: {
      paymentId: payment.id,
      OR: [
        { idempotencyKey: { startsWith: MEMBER_BASE_RETURNED } },
        { idempotencyKey: { startsWith: ORG_CHARGE_OFF_BOOKING_KEY_PREFIX } },
      ],
    },
    select: {
      idempotencyKey: true,
      entries: {
        where: { direction: "CREDIT" },
        select: { amountPaise: true },
      },
    },
  });
  const sessionPaise = mentorshipSessionPrice(plan, payment).unitPaise;
  const settledToOrg = new Set(
    events.flatMap((e) => SETTLED_TO_ORG.exec(e.batchKey ?? "")?.[1] ?? []),
  );
  const charges: PlanCharge[] = [];
  for (const charge of events) {
    if (charge.batchKey?.startsWith(GIVEN_BACK_KEY_PREFIX)) continue;
    if (settledToOrg.has(charge.id)) continue;
    const parts = events.filter((e) =>
      e.batchKey?.startsWith(`${GIVEN_BACK_KEY_PREFIX}${charge.id}:`),
    );
    const prices = pricesPastLimit(charge, sessionPaise);
    // One settled to the organisation stands for the member's charge it replaced.
    const settledFrom = SETTLED_TO_ORG.exec(charge.batchKey ?? "")?.[1];
    const batchKey =
      events.find((e) => e.id === settledFrom)?.batchKey ?? charge.batchKey;
    charges.push(
      await planCharge(tx, payment, {
        charge,
        parts,
        prices,
        journals,
        sessions: await sessionsOfBatch(tx, batchKey),
      }),
    );
  }
  // A charge whose sessions went back already answers for them first; then the newest comes off first.
  const givenBack = ({ extra }: PlanCharge) =>
    extra.returnedPaise / Math.max(1, sum(extra.slots));
  charges.sort((a, b) => givenBack(b) - givenBack(a));
  const onBooking = charges.reduce(
    (total, { extra }) =>
      total +
      extra.offBooking.returned +
      sum(extra.offBooking.left) -
      extra.onTop.returned -
      sum(extra.onTop.left),
    0,
  );
  return { salePaise: payment.amountPaise + onBooking, charges };
}

const sum = (amounts: readonly number[]): number =>
  amounts.reduce((total, amount) => total + amount, 0);

const taxOf = (e: SplitCharge): number =>
  e.marginalPaise - e.basePaise - e.surchargePaise;

const SETTLED_TO_ORG = /^org-settled:(.+)$/;

/** How many sessions were counted together under a charge's batch, the usage entry it was charged for. */
async function sessionsOfBatch(
  tx: Tx,
  batchKey: string | null,
): Promise<number> {
  const batch = z.string().uuid().safeParse(batchKey);
  const entry = batch.success
    ? await tx.usageLedgerEntry.findUnique({
        where: { id: batch.data },
        select: { engagementsConsumed: true },
      })
    : null;
  return Math.max(1, entry?.engagementsConsumed ?? 1);
}

async function planCharge(
  tx: Tx,
  payment: MeteredBooking["payment"],
  {
    charge,
    parts,
    prices,
    journals,
    sessions,
  }: {
    charge: Charge;
    parts: Charge[];
    prices: ReturnType<typeof pricesPastLimit>;
    journals: {
      idempotencyKey: string;
      entries: { amountPaise: bigint | number }[];
    }[];
    /** The sessions counted together when it was charged. */
    sessions: number;
  },
): Promise<PlanCharge> {
  const given = isGivenBack(charge) ? [charge, ...parts] : parts;
  const live = isGivenBack(charge) ? [] : [charge];
  const isMembers = charge.overageBehavior === "CHARGE_MEMBER";
  const onBooking =
    !isMembers &&
    (charge.paymentId === null || charge.paymentId === payment.id);
  const booked = (prefix: string) =>
    journals.filter((j) => j.idempotencyKey.startsWith(prefix));
  // One credited on the booking before its refund carried it is off that payment already.
  const addsToBooking = (e: Charge) =>
    onBooking &&
    booked(`${ORG_CHARGE_OFF_BOOKING_KEY_PREFIX}${e.id}`).length === 0;
  const onTop = given.filter(addsToBooking);
  const off =
    isMembers && live.length > 0
      ? await baseOffBooking(tx, charge, payment)
      : { offPaise: 0, onDiscountPaise: 0 };
  const paid = isMembers && charge.chargeStatus === "CHARGED" && charge.payment;
  const components = (e: Charge) => [e.basePaise, e.surchargePaise, taxOf(e)];
  const member = {
    returned: sum(given.map((e) => e.marginalPaise)),
    left: components(charge),
  };
  return {
    charge,
    onDiscountPaise: off.onDiscountPaise,
    onTopTaxPaise: {
      returned: sum(onTop.map(taxOf)),
      left: onBooking ? sum(live.map(taxOf)) : 0,
    },
    extra: {
      ...dividedCharge(charge, parts, prices, sessions),
      offBooking: {
        returned: sum(
          booked(memberBaseReturnedKey(charge.id)).flatMap((j) =>
            j.entries.map((e) => sumPaise(e.amountPaise)),
          ),
        ),
        left: [off.offPaise],
      },
      onTop: {
        returned: sum(onTop.map((e) => e.surchargePaise + taxOf(e))),
        left: onBooking
          ? live.flatMap((e) => [e.surchargePaise, taxOf(e)])
          : [],
      },
      memberPaid: paid
        ? {
            ...member,
            refundablePaise: owedBalancePaise(paid.amountPaise, paid),
          }
        : null,
      memberUnpaid:
        isMembers && charge.chargeStatus !== "REVERSED" && !paid
          ? member
          : null,
    },
  };
}

/** The payers as a quote reads them, before the booking closes; undefined when one payer paid it all. */
export async function quotePayers(
  tx: Tx,
  paymentId: string,
): Promise<PlanPayers | undefined> {
  const booking = await readMeteredBooking(tx, { id: paymentId });
  const payers = booking && (await readPayers(tx, booking));
  if (!payers) return undefined;
  const { unheld, owedInFull } = unheldOf(booking);
  return {
    salePaise: payers.salePaise,
    unheld: unheld.length,
    owedInFull,
    charges: payers.charges.map((c) => c.extra),
  };
}

/** How a door prices sessions of a plan by itself. */
export interface PlanPricing {
  /** The price of every session sold, whoever pays it. */
  salePaise: number;
  /** What the payers get back once it closed, with some sessions read otherwise than their rows say. */
  atClose: (
    readAs?: ReadonlyMap<string, SessionReading>,
  ) => Promise<PayersShare>;
  /** What taking `sessions` off a running plan for good adds for each of them, `lostId` being one of those. */
  takingOff: (sessions: number, lostId?: string) => PriceBeside;
  /** What `voids` lost sessions of a running plan add at its end, beside those already gone from it; `lostId` is not counted. */
  lostAtEnd: (voids: number, lostId?: string) => PriceBeside;
  /** All that goes back to members once `sessions` more are off a running plan for good, or once it has closed. */
  memberOnceOff: (sessions: number) => Promise<MemberReturn[]>;
  /** Each member payment that gets money back, and how much. */
  memberReturns: (parts: readonly number[]) => MemberReturn[];
}
/** What a payer's own part adds to the plain price of some sessions, and what goes back to the member beside it. */
interface PriceBeside {
  adjustPaise: number;
  memberParts: number[];
}
export interface MemberReturn {
  paymentId: string;
  paise: number;
}

const beside = (after: PayersShare, before: PayersShare): PriceBeside => ({
  adjustPaise: after.adjustPaise - before.adjustPaise,
  memberParts: after.memberParts.map(
    (paise, i) => paise - before.memberParts[i],
  ),
});
const NO_EXTRAS = payersShare([], []);

/** With no extra session charged, the payment is the whole price and nothing is added to a session's share of it. */
export async function planPricing(
  tx: Tx,
  payment: { id: string; amountPaise: number; organizationId: string | null },
): Promise<PlanPricing> {
  const booking = payment.organizationId
    ? await readMeteredBooking(tx, { id: payment.id })
    : null;
  const payers = booking && (await readPayers(tx, booking));
  if (!booking || !payers) {
    const none = () => beside(NO_EXTRAS, NO_EXTRAS);
    return {
      salePaise: payment.amountPaise,
      atClose: async () => NO_EXTRAS,
      takingOff: none,
      lostAtEnd: none,
      memberOnceOff: async () => [],
      memberReturns: () => [],
    };
  }
  const charges = payers.charges.map((c) => c.extra);
  const shareOf = (bps: readonly number[]) => payersShare(charges, bps);
  const standing = (exceptId?: string) =>
    new Set(
      (booking.payment.appointment?.occurrences ?? [])
        .filter((s) => s.id !== exceptId && holdsPlanWeek(s))
        .map((s) => s.id),
    );
  const memberReturns = (parts: readonly number[]) =>
    payers.charges.flatMap(({ charge }, i) =>
      charge.paymentId && parts[i] > 0
        ? [{ paymentId: charge.paymentId, paise: parts[i] }]
        : [],
    );
  const status = booking.payment.appointment?.mentorship?.status;
  const runs = !!status && LIVE_MENTORSHIP_STATUSES.includes(status);
  return {
    salePaise: payers.salePaise,
    memberOnceOff: async (sessions) => {
      const { returnedBps } = runs
        ? givenBackWhileRunning(booking, sessions)
        : await givenBackAtClose(tx, booking);
      return memberReturns(shareOf(returnedBps).memberParts);
    },
    atClose: async (readAs) =>
      shareOf((await givenBackAtClose(tx, booking, readAs)).returnedBps),
    takingOff: (sessions, lostId) =>
      beside(
        shareOf(givenBackWhileRunning(booking, sessions, lostId).returnedBps),
        shareOf(givenBackWhileRunning(booking).returnedBps),
      ),
    lostAtEnd: (voids, lostId) => {
      const stand = standing(lostId);
      const gone = booking.appointmentIds.filter((id) => !stand.has(id)).length;
      const other = Math.max(0, gone - voids);
      return beside(
        shareOf(returnedShares(other + voids, [])),
        shareOf(returnedShares(other, [])),
      );
    },
    memberReturns,
  };
}

/** What refunding one session of the plan comes to, then two, up to all that can come off it: to its payment, and to a member who paid for an extra one. */
export async function sessionCountShares(
  tx: Tx,
  payment: { id: string; amountPaise: number; organizationId: string | null },
  { sessionsTotal, removable }: { sessionsTotal: number; removable: number },
): Promise<{ paise: number; memberPaise: number }[]> {
  const pricing = await planPricing(tx, payment);
  return Array.from({ length: removable }, (_, i) => {
    const beside = pricing.takingOff(i + 1);
    return {
      paise:
        sessionShareOf(pricing.salePaise, i + 1, sessionsTotal) +
        beside.adjustPaise,
      memberPaise: beside.memberParts.reduce((sum, part) => sum + part, 0),
    };
  });
}

/** How a sale with extra sessions is measured on the shares, the GST and the discount: by its sessions, not by one payer's part. */
export interface SaleByValue {
  salePaise: number;
  /** The sale reversed once the booking's own payment has given back `reversedPaise`. */
  valueOf: (reversedPaise: number) => number;
  /** The GST of that, out of the payment's `taxPaise`. */
  gstOf: (reversedPaise: number, taxPaise: number) => number;
  /** The discount that stands in for what members pay: all the booking's journals took, and what they still hold. */
  forMembers: { bookedPaise: number; leftPaise: number };
  /** The sale's GST that no member's charge carries, out of the payment's `taxPaise`: a mentorship's organisation pays it for every session. */
  taxBesideMembers: (taxPaise: number) => number;
}

/** Null where one payer paid it all, and once that payment is all back: the payment itself is then the measure. */
export async function saleByValue(
  tx: Tx,
  payment: { id: string; amountPaise: number; organizationId: string | null },
): Promise<SaleByValue | null> {
  if (!payment.organizationId) return null;
  const booking = await readMeteredBooking(tx, { id: payment.id });
  const payers = booking && (await readPayers(tx, booking));
  const plan = booking?.payment.appointment?.mentorship;
  if (!payers || !plan) return null;
  const { salePaise, charges } = payers;
  const total = (of: (c: PlanCharge) => number) => sum(charges.map(of));
  const baseReturned = total((c) => c.extra.offBooking.returned);
  const onTopReturned = total((c) => c.extra.onTop.returned);
  const onTopTax = total(
    (c) => c.onTopTaxPaise.returned + c.onTopTaxPaise.left,
  );
  // Once it closed, the shares give back no more than its sessions were worth, whatever the payers got.
  let closedAt: number | null = null;
  if (!LIVE_MENTORSHIP_STATUSES.includes(plan.status)) {
    const { soldReturned } = await givenBackAtClose(tx, booking);
    closedAt = Math.ceil(
      (salePaise * Math.max(0, soldReturned ?? 0)) / sessionsTotalOf(plan),
    );
  }
  const valueOf = (reversedPaise: number) => {
    if (reversedPaise >= payment.amountPaise) return salePaise;
    const own = Math.max(0, reversedPaise - onTopReturned);
    const value = own + baseReturned;
    return Math.min(
      salePaise,
      closedAt === null ? value : Math.max(own, Math.min(value, closedAt)),
    );
  };
  return {
    salePaise,
    valueOf,
    gstOf: (reversedPaise, taxPaise) =>
      reversedPaise >= payment.amountPaise
        ? taxPaise
        : prorate(taxPaise - onTopTax, valueOf(reversedPaise), salePaise) +
          total((c) => c.onTopTaxPaise.returned),
    taxBesideMembers: (taxPaise) => taxPaise - onTopTax,
    forMembers: {
      bookedPaise: baseReturned + total((c) => c.onDiscountPaise),
      leftPaise: total((c) => c.onDiscountPaise),
    },
  };
}
