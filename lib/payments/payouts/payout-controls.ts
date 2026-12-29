/**
 * The administrator-set payout controls, one row read through the caller's transaction: a missing row
 * reads as the starting values, and a read error propagates, so no payout moves on an unread control.
 */
import { PayoutStatus, Prisma } from "@prisma/client";

import type { Db, Tx } from "@/lib/prisma";
import { Refusal } from "@/lib/errors/refusal";
import {
  isTransientTransactionAbort,
  withSerializableRetry,
} from "@/lib/db/serializable-retry";
import { istDayStart } from "@/lib/compliance/ist-period";
import { sumPaise } from "@/lib/payments/utils/money";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  PAYOUT_CAP_FLOOR_PAISE,
  PAYOUT_CONTROLS_START,
  PAYOUTS_PAUSED_MESSAGE,
  type PayoutControlValues,
} from "./constants";

export const PAYOUT_CONTROLS_ID = "singleton";

export interface PayoutControls extends PayoutControlValues {
  /** False while no row is stored and the starting values apply. */
  stored: boolean;
  updatedAt: Date | null;
}

export async function readPayoutControls(
  db: Pick<Tx, "platformPayoutConfig">,
): Promise<PayoutControls> {
  const row = await db.platformPayoutConfig.findUnique({
    where: { id: PAYOUT_CONTROLS_ID },
  });
  if (!row) return { ...PAYOUT_CONTROLS_START, stored: false, updatedAt: null };
  return {
    payoutsStopped: row.payoutsStopped,
    autoApproveLimitPaise: row.autoApproveLimitPaise,
    perPayoutCapPaise: row.perPayoutCapPaise,
    platformDailyCapPaise: row.platformDailyCapPaise,
    expertDailyCapPaise: row.expertDailyCapPaise,
    stored: true,
    updatedAt: row.updatedAt,
  };
}

/** Why a set of controls cannot be stored, as the administrator reads it; null when it can. Mirrors the table's CHECK. */
export function payoutControlsProblem(v: PayoutControlValues): string | null {
  const caps = [
    v.perPayoutCapPaise,
    v.platformDailyCapPaise,
    v.expertDailyCapPaise,
  ];
  if (v.autoApproveLimitPaise < 0) {
    return "The automatic-approval limit cannot be below zero.";
  }
  if (caps.some((cap) => cap !== null && cap < PAYOUT_CAP_FLOOR_PAISE)) {
    return "A cap cannot be below ₹250, the smallest payout.";
  }
  const perPayout = v.perPayoutCapPaise;
  if (perPayout === null) return null;
  if (v.autoApproveLimitPaise > perPayout) {
    return "The automatic-approval limit cannot be above the cap per payout.";
  }
  if (
    [v.platformDailyCapPaise, v.expertDailyCapPaise].some(
      (daily) => daily !== null && daily < perPayout,
    )
  ) {
    return "A daily cap cannot be below the cap per payout.";
  }
  return null;
}

/** The stop switch is on: no payout is minted on either rail. */
export class PayoutCreationStoppedError extends Refusal {
  constructor() {
    super({
      code: "PAYOUTS_STOPPED",
      httpStatus: 409,
      userMessage: PAYOUTS_PAUSED_MESSAGE,
    });
    this.name = "PayoutCreationStoppedError";
  }
}

/** An administrator paused this expert's payouts: none is minted or approved for them. */
export class PayoutExpertPausedError extends Refusal {
  constructor(expertProfileId: string) {
    super({
      code: "EXPERT_PAYOUTS_PAUSED",
      httpStatus: 409,
      userMessage:
        "This expert's payouts are paused. Resume them before approving a payout.",
      devMessage: `Payouts of expert ${expertProfileId} are paused`,
    });
    this.name = "PayoutExpertPausedError";
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The IST day holding `now`: 18:30 UTC the day before, to 18:30 UTC. */
export function istDayWindow(now: Date): { start: Date; end: Date } {
  const start = istDayStart(now);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

/** The payouts whose amount counts toward `now`'s IST day; see `sentTodayPaise`. */
function sentOnDayWhere(now: Date): Prisma.ExpertPayoutWhereInput {
  const { start, end } = istDayWindow(now);
  return {
    OR: [
      {
        status: { in: [PayoutStatus.PROCESSING, PayoutStatus.COMPLETED] },
        tdsDeductedAt: { gte: start, lt: end },
      },
      // A payout returned before it completed and then retried counts once, through its retry.
      {
        status: PayoutStatus.REVERSED,
        retriedBy: null,
        tdsDeductedAt: { gte: start, lt: end },
      },
      {
        status: PayoutStatus.PROCESSING,
        tdsDeductedAt: null,
        dailyCapAdmittedAt: { gte: start, lt: end },
      },
    ],
  };
}

/**
 * Money first sent on the expert rail in `now`'s IST day, by the first-submission date a retry never
 * moves, plus payouts claimed that day and not yet staged; a failed submission sent nothing and does not count.
 */
export async function sentTodayPaise(
  db: Pick<Tx, "expertPayout">,
  now: Date,
  expertProfileId?: string,
): Promise<number> {
  const agg = await db.expertPayout.aggregate({
    where: {
      ...(expertProfileId ? { expertProfileId } : {}),
      ...sentOnDayWhere(now),
    },
    _sum: { amountPaise: true },
  });
  return sumPaise(agg._sum.amountPaise);
}

export type DailyPayoutCap = "PLATFORM_DAILY_CAP" | "EXPERT_DAILY_CAP";

/** A daily cap a payout would cross, with its amount and what the day has already sent toward it. */
export interface CrossedDailyCap {
  cap: DailyPayoutCap;
  limitPaise: number;
  sentTodayPaise: number;
}

/** The daily caps this first send would cross, platform first; empty when it may go. */
export async function dailyCapsCrossed(
  db: Pick<Tx, "expertPayout">,
  input: {
    expertProfileId: string;
    amountPaise: number;
    controls: PayoutControlValues;
    now: Date;
  },
): Promise<CrossedDailyCap[]> {
  const { controls, amountPaise, now } = input;
  const crossed: CrossedDailyCap[] = [];
  const check = async (
    cap: DailyPayoutCap,
    limitPaise: number | null,
    expertProfileId?: string,
  ) => {
    if (limitPaise === null) return;
    const sent = await sentTodayPaise(db, now, expertProfileId);
    if (sent + amountPaise > limitPaise) {
      crossed.push({ cap, limitPaise, sentTodayPaise: sent });
    }
  };
  await check("PLATFORM_DAILY_CAP", controls.platformDailyCapPaise);
  await check(
    "EXPERT_DAILY_CAP",
    controls.expertDailyCapPaise,
    input.expertProfileId,
  );
  return crossed;
}

/** A payout a run may send, in the order the run takes them. */
export interface CapCandidate {
  id: string;
  expertProfileId: string;
  amountPaise: number;
  /** An administrator let it go over the day's caps. */
  dailyCapBypassed: boolean;
}

/**
 * The candidates the daily caps will hold, from one read of the day's totals, admitting the others in
 * order as the claim gate would; a run passes them without a start or a balance share, and the claim gate still decides each send.
 */
export async function plannedDailyCapWaits(
  db: Pick<Tx, "expertPayout">,
  candidates: readonly CapCandidate[],
  controls: PayoutControlValues,
  now: Date,
): Promise<Map<string, DailyPayoutCap[]>> {
  const waits = new Map<string, DailyPayoutCap[]>();
  const platformCap = controls.platformDailyCapPaise;
  const expertCap = controls.expertDailyCapPaise;
  if (candidates.length === 0 || (platformCap === null && expertCap === null)) {
    return waits;
  }
  let platformSent = platformCap === null ? 0 : await sentTodayPaise(db, now);
  const expertSent = new Map<string, number>();
  if (expertCap !== null) {
    const rows = await db.expertPayout.groupBy({
      by: ["expertProfileId"],
      where: {
        expertProfileId: {
          in: [...new Set(candidates.map((c) => c.expertProfileId))],
        },
        ...sentOnDayWhere(now),
      },
      _sum: { amountPaise: true },
    });
    for (const row of rows) {
      expertSent.set(row.expertProfileId, sumPaise(row._sum.amountPaise));
    }
  }
  for (const c of candidates) {
    const sentToExpert = expertSent.get(c.expertProfileId) ?? 0;
    const caps: DailyPayoutCap[] = [];
    if (!c.dailyCapBypassed) {
      if (platformCap !== null && platformSent + c.amountPaise > platformCap) {
        caps.push("PLATFORM_DAILY_CAP");
      }
      if (expertCap !== null && sentToExpert + c.amountPaise > expertCap) {
        caps.push("EXPERT_DAILY_CAP");
      }
    }
    if (caps.length > 0) {
      waits.set(c.id, caps);
      continue;
    }
    platformSent += c.amountPaise;
    expertSent.set(c.expertProfileId, sentToExpert + c.amountPaise);
  }
  return waits;
}

const refuse = (code: string, userMessage: string, httpStatus = 409) =>
  new Refusal({ code, userMessage, httpStatus });

/** The stored row for a set of values, written whole so a missing row never mixes with database defaults. */
const rowOf = (v: PayoutControlValues) => ({
  payoutsStopped: v.payoutsStopped,
  autoApproveLimitPaise: v.autoApproveLimitPaise,
  perPayoutCapPaise: v.perPayoutCapPaise,
  platformDailyCapPaise: v.platformDailyCapPaise,
  expertDailyCapPaise: v.expertDailyCapPaise,
});

const valuesOf = (c: PayoutControls): PayoutControlValues => rowOf(c);

/** Writes the controls an administrator changed, refusing a set the bounds forbid; returns them before and after. */
export async function updatePayoutControls(
  tx: Pick<Tx, "platformPayoutConfig">,
  patch: Partial<Omit<PayoutControlValues, "payoutsStopped">>,
): Promise<{ before: PayoutControlValues; after: PayoutControlValues }> {
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as Partial<PayoutControlValues>;
  if (Object.keys(changed).length === 0) {
    throw refuse("EMPTY_PATCH", "Change at least one value.", 400);
  }
  const before = valuesOf(await readPayoutControls(tx));
  const after = { ...before, ...changed };
  const problem = payoutControlsProblem(after);
  if (problem) throw refuse("CONTROLS_INVALID", problem);
  await tx.platformPayoutConfig.upsert({
    where: { id: PAYOUT_CONTROLS_ID },
    create: { id: PAYOUT_CONTROLS_ID, ...rowOf(after) },
    update: changed,
  });
  return { before, after };
}

/**
 * Orders Stop against every gateway request and every mint: a request starts only after marking its payout in
 * a short transaction that holds this lock shared and reads the brakes, a mint holds it shared for its own
 * transaction, and Stop holds it exclusively. No lock is held across a gateway call.
 *
 * Every payout transaction that takes two or more of these takes them in this order: this lock, the settings
 * row, the expert row, the expert's account rows, the payments a mint pays for, the payout row; on the
 * organisation rail this lock, the settings row, the organisation's account row, those payments, the payout row.
 */
const SEND_START_LOCK = "payouts:send-start";

/**
 * The controls a mint reads, ordered against Stop: the lock above shared, then the settings row under a share
 * lock, so a stop committed after this Serializable transaction's snapshot aborts it for a retry that sees it.
 */
export async function readPayoutControlsForMint(
  tx: Pick<Tx, "$executeRaw" | "platformPayoutConfig">,
): Promise<PayoutControls> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${SEND_START_LOCK}, 42))`;
  await tx.$executeRaw`SELECT 1 FROM "PlatformPayoutConfig" WHERE "id" = ${PAYOUT_CONTROLS_ID} FOR SHARE`;
  return readPayoutControls(tx);
}

/** The database's clock now, not the process's: a claim's admission instant, read in the claim's own transaction. */
export async function databaseNow(db: Pick<Tx, "$queryRaw">): Promise<Date> {
  const [row] = await db.$queryRaw<
    Array<{ now: Date }>
  >`SELECT clock_timestamp() AS now`;
  return row.now;
}

/** The expert row's share lock, which a pause's write and an account change's lock wait for; third in the order above. */
export async function lockExpertRowForShare(
  tx: Pick<Tx, "$executeRaw">,
  expertProfileId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "ExpertProfile" WHERE "id" = ${expertProfileId} FOR SHARE`;
}

/**
 * A mint's lock on the payments whose pay it picked, in id order, before it claims that pay. Every door that stops a
 * payment's payout locks its row for update or writes its unique owed-refund key, so the two wait for each other: the
 * mint then aborts and picks again, or the door reads the payout and cancels it.
 */
export async function lockPaymentsForMint(
  tx: Pick<Tx, "$queryRaw">,
  paymentIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(paymentIds)];
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ANY(${ids}) ORDER BY id FOR KEY SHARE`;
}

/** Stores the starting values when no row exists, before Stop's transaction, so Stop always updates a row a mint locks. */
export async function ensurePayoutControlsRow(
  db: Pick<Db, "platformPayoutConfig">,
): Promise<void> {
  await db.platformPayoutConfig.createMany({
    data: [{ id: PAYOUT_CONTROLS_ID, ...rowOf(PAYOUT_CONTROLS_START) }],
    skipDuplicates: true,
  });
}

/** Stop waits here for the marks in progress; once it commits, no payout it did not list starts a request. */
async function lockOutSendStarts(tx: Pick<Tx, "$executeRaw">): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${SEND_START_LOCK}, 42))`;
}

/** Why a gateway request did not start; the payout stays where it was and a later pass sends it. */
export type SendStartRefusal =
  "STOPPED" | "PAUSED" | "DESTINATION" | "CONFLICT" | "UNREADABLE" | "MOVED";

export type SendStart =
  { kind: "start"; at: Date } | { kind: "refused"; why: SendStartRefusal };

/** What the server log and the run reports say about a request that did not start. */
export const SEND_START_REASONS: Record<SendStartRefusal, string> = {
  STOPPED: "payouts are stopped",
  PAUSED: "this expert's payouts are paused",
  DESTINATION: "its destination account can no longer be paid",
  CONFLICT: "its start kept conflicting with another transaction",
  UNREADABLE:
    "the stop switch or the pause could not be read just before the request",
  MOVED: "it moved or was held before its gateway request started",
};

/** A bank request refused just before it was sent: nothing left, so the payout is released or its attempt handed back. */
export class SendRefusedBeforeRequest extends Error {
  constructor(
    readonly why: Extract<
      SendStartRefusal,
      "STOPPED" | "PAUSED" | "UNREADABLE"
    >,
    cause?: unknown,
  ) {
    super(SEND_START_REASONS[why], cause === undefined ? undefined : { cause });
    this.name = "SendRefusedBeforeRequest";
  }
}

/**
 * The brakes read once more immediately before a bank request, without a lock: stopped, paused (expert rail) or
 * unreadable throws, so nothing is sent.
 */
export function lastBrakeCheck(
  db: Pick<Db, "platformPayoutConfig" | "expertProfile">,
  expertProfileId: string | null,
): () => Promise<void> {
  return async () => {
    let refusal: "STOPPED" | "PAUSED" | null = null;
    try {
      if ((await readPayoutControls(db)).payoutsStopped) {
        refusal = "STOPPED";
      } else if (expertProfileId !== null) {
        const expert = await db.expertProfile.findUnique({
          where: { id: expertProfileId },
          select: { payoutsPausedAt: true },
        });
        if (expert?.payoutsPausedAt) refusal = "PAUSED";
      }
    } catch (err) {
      throw new SendRefusedBeforeRequest("UNREADABLE", err);
    }
    if (refusal) throw new SendRefusedBeforeRequest(refusal);
  };
}

/** A start whose short transaction kept aborting started no request: it is refused, so the payout stays retryable. */
export async function sendStartOrConflict(
  start: () => Promise<SendStart>,
): Promise<SendStart> {
  try {
    return await start();
  } catch (err) {
    if (isTransientTransactionAbort(err)) {
      return { kind: "refused", why: "CONFLICT" };
    }
    throw err;
  }
}

/** Read committed, so each read after the lock sees a brake committed while the mark waited for it. */
const SEND_START_TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

/**
 * Marks an expert payout's gateway request as starting, under the send-start lock, the expert row's share lock
 * (a pause's write takes it too) and the expert's account rows' share lock (every freeze, unverify, change or
 * removal writes one); refused when payouts are stopped, the expert is paused, the destination can no longer
 * be paid or the row moved.
 */
export async function markExpertSendStarting(
  db: Pick<Db, "$transaction">,
  payout: { id: string; expertProfileId: string },
  where: Prisma.ExpertPayoutWhereInput,
  destinationPayable: (tx: Tx) => Promise<boolean>,
): Promise<SendStart> {
  const mark = () =>
    db.$transaction(async (tx): Promise<SendStart> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${SEND_START_LOCK}, 42))`;
      if ((await readPayoutControls(tx)).payoutsStopped) {
        return { kind: "refused", why: "STOPPED" };
      }
      const [expert] = await tx.$queryRaw<
        Array<{ payoutsPausedAt: Date | null }>
      >`SELECT "payoutsPausedAt" FROM "ExpertProfile" WHERE "id" = ${payout.expertProfileId} FOR SHARE`;
      if (expert?.payoutsPausedAt) return { kind: "refused", why: "PAUSED" };
      await tx.$executeRaw`SELECT 1 FROM "PayoutAccount" WHERE "expertProfileId" = ${payout.expertProfileId} FOR SHARE`;
      if (!(await destinationPayable(tx))) {
        return { kind: "refused", why: "DESTINATION" };
      }
      const at = new Date();
      const marked = await tx.expertPayout.updateMany({
        where: { ...where, id: payout.id },
        data: { sendStartedAt: at },
      });
      return marked.count === 1
        ? { kind: "start", at }
        : { kind: "refused", why: "MOVED" };
    }, SEND_START_TX);
  // A deadlock or serialization abort before any request is retried; one that outlasts the retries is the caller's.
  return withSerializableRetry(mark);
}

/**
 * The organisation rail's mark: the stop switch under the send-start lock, the organisation's account row under
 * a share lock its freeze, change and verification writes wait for, and no administrator hold on the row.
 */
export async function markOrgSendStarting(
  db: Pick<Db, "$transaction">,
  payoutId: string,
  where: Prisma.OrganizationPayoutWhereInput,
  destinationPayable: (tx: Tx) => Promise<boolean>,
): Promise<SendStart> {
  const mark = () =>
    db.$transaction(async (tx): Promise<SendStart> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${SEND_START_LOCK}, 42))`;
      if ((await readPayoutControls(tx)).payoutsStopped) {
        return { kind: "refused", why: "STOPPED" };
      }
      await tx.$executeRaw`SELECT 1 FROM "OrganizationPayoutAccount" WHERE "organizationId" = (SELECT "organizationId" FROM "OrganizationPayout" WHERE "id" = ${payoutId}) FOR SHARE`;
      if (!(await destinationPayable(tx))) {
        return { kind: "refused", why: "DESTINATION" };
      }
      const at = new Date();
      const marked = await tx.organizationPayout.updateMany({
        where: { ...where, id: payoutId, platformHeldAt: null },
        data: { sendStartedAt: at },
      });
      return marked.count === 1
        ? { kind: "start", at }
        : { kind: "refused", why: "MOVED" };
    }, SEND_START_TX);
  return withSerializableRetry(mark);
}

/** Payouts whose gateway request has started and that have not settled: they cannot be recalled. */
export interface PayoutsOnTheirWay {
  count: number;
  totalPaise: number;
  expertPayoutIds: string[];
  orgPayoutIds: string[];
  /** For the administrator; null when there are none. */
  notice: string | null;
}

/** The payouts already on their way when a brake commits: both rails, or one expert's. */
export async function payoutsOnTheirWay(
  tx: Pick<Tx, "expertPayout" | "organizationPayout">,
  expertProfileId?: string,
): Promise<PayoutsOnTheirWay> {
  const started = {
    status: PayoutStatus.PROCESSING,
    sendStartedAt: { not: null },
  } as const;
  const experts = await tx.expertPayout.findMany({
    where: { ...started, ...(expertProfileId ? { expertProfileId } : {}) },
    select: { id: true, amountPaise: true },
    orderBy: { id: "asc" },
  });
  const orgs = expertProfileId
    ? []
    : await tx.organizationPayout.findMany({
        where: started,
        select: { id: true, amountPaise: true },
        orderBy: { id: "asc" },
      });
  const count = experts.length + orgs.length;
  const totalPaise = [...experts, ...orgs].reduce(
    (sum, p) => sum + p.amountPaise,
    0,
  );
  return {
    count,
    totalPaise,
    expertPayoutIds: experts.map((p) => p.id),
    orgPayoutIds: orgs.map((p) => p.id),
    notice: onTheirWayNotice(count, totalPaise),
  };
}

/** The administrator's sentence for payouts already on their way; null when there are none. */
function onTheirWayNotice(count: number, totalPaise: number): string | null {
  if (count === 0) return null;
  const total = formatCurrencyAmount(totalPaise, "INR");
  if (count === 1)
    return `1 payout was already on its way to the bank: ${total}.`;
  return `${count} payouts were already on their way to the bank: ${total}.`;
}

/** Turns the stop switch on or off; refuses a switch already in that position. Stopping waits for marks in progress. */
export async function setPayoutsStopped(
  tx: Pick<Tx, "platformPayoutConfig" | "$executeRaw">,
  stopped: boolean,
): Promise<{ before: PayoutControlValues; after: PayoutControlValues }> {
  if (stopped) await lockOutSendStarts(tx);
  const current = await readPayoutControls(tx);
  if (current.payoutsStopped === stopped) {
    throw stopped
      ? refuse("ALREADY_STOPPED", "Payouts are already stopped.")
      : refuse("NOT_STOPPED", "Payouts are not stopped.");
  }
  const before = valuesOf(current);
  const after = { ...before, payoutsStopped: stopped };
  if (current.stored) {
    const moved = await tx.platformPayoutConfig.updateMany({
      where: { id: PAYOUT_CONTROLS_ID, payoutsStopped: !stopped },
      data: { payoutsStopped: stopped },
    });
    if (moved.count === 0) {
      throw refuse(
        "CONTROLS_CHANGED",
        "The stop switch just changed. Reload and try again.",
      );
    }
  } else {
    await tx.platformPayoutConfig.create({
      data: { id: PAYOUT_CONTROLS_ID, ...rowOf(after) },
    });
  }
  return { before, after };
}

/** Pauses one expert's payouts; their open payouts stay where they are and wait at approval and at sending. */
export async function pauseExpertPayouts(
  tx: Pick<Tx, "expertProfile" | "expertPayout">,
  expertProfileId: string,
  now: Date,
): Promise<{ pendingPayouts: number; approvedPayouts: number }> {
  const paused = await tx.expertProfile.updateMany({
    where: { id: expertProfileId, payoutsPausedAt: null },
    data: { payoutsPausedAt: now },
  });
  if (paused.count === 0) {
    const exists = await tx.expertProfile.findUnique({
      where: { id: expertProfileId },
      select: { id: true },
    });
    throw exists
      ? refuse("ALREADY_PAUSED", "This expert's payouts are already paused.")
      : refuse("EXPERT_NOT_FOUND", "Expert not found.", 404);
  }
  const [pendingPayouts, approvedPayouts] = [
    await tx.expertPayout.count({
      where: { expertProfileId, status: PayoutStatus.PENDING },
    }),
    await tx.expertPayout.count({
      where: { expertProfileId, status: PayoutStatus.APPROVED },
    }),
  ];
  return { pendingPayouts, approvedPayouts };
}

/** Lifts an expert's pause: what accrued is paid by the next batch or their next "Get paid now". */
export async function resumeExpertPayouts(
  tx: Pick<Tx, "expertProfile">,
  expertProfileId: string,
): Promise<{ pausedAt: Date }> {
  const current = await tx.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { payoutsPausedAt: true },
  });
  if (!current) throw refuse("EXPERT_NOT_FOUND", "Expert not found.", 404);
  const pausedAt = current.payoutsPausedAt;
  const resumed = pausedAt
    ? await tx.expertProfile.updateMany({
        where: { id: expertProfileId, payoutsPausedAt: pausedAt },
        data: { payoutsPausedAt: null },
      })
    : { count: 0 };
  if (!pausedAt || resumed.count === 0) {
    throw refuse("NOT_PAUSED", "This expert's payouts are not paused.");
  }
  return { pausedAt };
}

/**
 * Lets one approved, unsent expert payout go over both daily caps, recording who and when; the stop
 * switch, a pause and the live flag still hold it, and its amount still counts toward the day.
 */
export async function bypassDailyPayoutCaps(
  tx: Pick<Tx, "expertPayout">,
  payoutId: string,
  adminUserId: string,
  now: Date,
): Promise<{ expertProfileId: string; amountPaise: number }> {
  const bypassed = await tx.expertPayout.updateMany({
    where: {
      id: payoutId,
      status: PayoutStatus.APPROVED,
      dailyCapBypassedAt: null,
    },
    data: { dailyCapBypassedAt: now, dailyCapBypassedBy: adminUserId },
  });
  const row = await tx.expertPayout.findUnique({
    where: { id: payoutId },
    select: {
      status: true,
      expertProfileId: true,
      amountPaise: true,
      dailyCapBypassedBy: true,
    },
  });
  if (!row) throw refuse("PAYOUT_NOT_FOUND", "Payout not found.", 404);
  if (bypassed.count === 0) {
    throw row.status === PayoutStatus.APPROVED && row.dailyCapBypassedBy
      ? refuse(
          "ALREADY_BYPASSED",
          "This payout may already go over the daily caps.",
        )
      : refuse(
          "PAYOUT_NOT_APPROVED",
          "Only an approved payout that has not been sent can go over the daily caps.",
        );
  }
  return { expertProfileId: row.expertProfileId, amountPaise: row.amountPaise };
}
