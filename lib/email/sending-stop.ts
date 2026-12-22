/**
 * The provider account's one row (`EmailSendingStop`): the sending stop and
 * the quota numbers. Every path that calls Resend passes {@link passSendingGate}
 * first and makes no call while the deadline is ahead or the message's tier is
 * past its reserve line. Two stops share the row, each with its own deadline:
 * a refusal's (`until`), recorded by one atomic upsert in the transaction that
 * settles the refused row ({@link stopSending}), and the quota limit's
 * (`limitUntil`), written at 100%. The later one holds ({@link stopOf}). Past it one sender claims the trial send (`trialUntil`); its
 * success ends the stop, and a refusal sets the next deadline. Credential mail
 * follows {@link credentialMailBlocked} instead, the same rule its request
 * endpoint answers by.
 */
import { Prisma, type EmailSendingStopReason } from "@prisma/client";
import { z } from "zod";
import { postOpsChat } from "@/lib/observability/ops-chat";
import { UNSETTLED } from "@/lib/retry/provider-window";
import type { StopClass } from "./classify";
import { HOLD_PIECE, lockQueuedPiece } from "./queue-lock";
import {
  READ_LIMIT_CURRENT_MS,
  heldTiers,
  HELD_TIER_WHERE,
  tierHold,
  tierReleaseAt,
  type MailTier,
  type QuotaUsage,
  type TierHold,
} from "./mail-tier";
import { stopReasonWords, type SendingStopView } from "./sending-stop-copy";

/** The one Resend account every sender shares. */
export const RESEND_ACCOUNT = "resend";

/** A claimed trial send owns the stop this long; a worker that dies mid-trial frees it then. */
export const TRIAL_LEASE_MS = 2 * 60_000;

/** Resend documents no monthly reset instant, so the account tries once an hour. */
export const MONTHLY_TRIAL_INTERVAL_MS = 60 * 60_000;

/** A 429 without a usable Retry-After pauses sending this long. */
export const RATE_LIMIT_PAUSE_MS = 5 * 60_000;

/**
 * A stop is actionable, and staff hear of it once, when its reason is a quota
 * or it has more than this long left to run. The recording upsert decides it.
 */
export const ACTIONABLE_STOP_MS = 15 * 60_000;

/**
 * A sign-up code or reset link waits out a stop with at most this long left,
 * well inside the auth send budget; a longer stop refuses the request instead.
 */
export const CREDENTIAL_WAIT_MS = 3_000;

/** `lastError` prefix of a row the stop held or, for credential mail, did not send. */
export const STOPPED_PREFIX = "stopped:";

export interface SendingStop {
  reason: EmailSendingStopReason;
  refusal: string;
  refusedAt: Date;
  until: Date;
}

/** The stop that holds: `trialUntil` is set while a claimed trial send owns it. */
export interface StoredStop extends SendingStop {
  trialUntil: Date | null;
  /** The quota limit's stop, not a refusal's, so a reading or a limit with room lifts it. */
  fromLimit?: boolean;
}

const STATE_SELECT = {
  reason: true,
  refusal: true,
  refusedAt: true,
  until: true,
  trialUntil: true,
  dailyUsed: true,
  dailyLimit: true,
  dailyResetsAt: true,
  monthlyUsed: true,
  monthlyLimit: true,
  monthlyResetsAt: true,
  dailyReadLimit: true,
  monthlyReadLimit: true,
  dailyPlanLimit: true,
  monthlyPlanLimit: true,
  usageReadAt: true,
  limitReason: true,
  limitUntil: true,
  monthlyCheckedAt: true,
} as const;

/** The account's row as read: a refusal's stop while `until` is set, the limit's while `limitUntil` is, and the quota numbers. */
export interface SendingState {
  reason: EmailSendingStopReason | null;
  refusal: string | null;
  refusedAt: Date | null;
  until: Date | null;
  trialUntil: Date | null;
  dailyUsed: number | null;
  dailyLimit: number | null;
  dailyResetsAt: Date | null;
  monthlyUsed: number | null;
  monthlyLimit: number | null;
  monthlyResetsAt: Date | null;
  dailyReadLimit: number | null;
  monthlyReadLimit: number | null;
  dailyPlanLimit: number | null;
  monthlyPlanLimit: number | null;
  usageReadAt: Date | null;
  limitReason: EmailSendingStopReason | null;
  limitUntil: Date | null;
  monthlyCheckedAt: Date | null;
}

/** The reads and conditional writes outside a transaction; the Prisma client satisfies it. */
export interface SendingStopStore {
  emailSendingStop: {
    findUnique(args: {
      where: { provider: string };
      select: typeof STATE_SELECT;
    }): Promise<SendingState | null>;
    updateMany(args: {
      where: Prisma.EmailSendingStopWhereInput;
      data: Prisma.EmailSendingStopUpdateManyMutationInput;
    }): Promise<{ count: number }>;
  };
}

/** What {@link stopSending} writes in its transaction. */
export interface SendingStopTx {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): PromiseLike<unknown>;
  emailOutbox: {
    updateMany(
      args: Prisma.EmailOutboxUpdateManyArgs,
    ): Promise<Prisma.BatchPayload>;
  };
}

/** Runs a transaction; the Prisma client satisfies it, and a relay store with its own tx shape. */
export interface SendingStopWriter<Tx extends SendingStopTx = SendingStopTx> {
  $transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/** The one read of the stop; the Prisma client satisfies it. */
export interface SendingStopReader {
  emailSendingStop: Pick<SendingStopStore["emailSendingStop"], "findUnique">;
}

const where = { provider: RESEND_ACCOUNT };

export function readSendingState(
  db: SendingStopReader,
): Promise<SendingState | null> {
  return db.emailSendingStop.findUnique({ where, select: STATE_SELECT });
}

/** The refusal's stop in a state row; null when no refusal is recorded. */
function refusalStop(state: SendingState): StoredStop | null {
  if (!state.until || !state.reason) return null;
  return {
    reason: state.reason,
    refusal: state.refusal ?? "",
    refusedAt: state.refusedAt ?? state.until,
    until: state.until,
    trialUntil: state.trialUntil,
    fromLimit: false,
  };
}

/** The quota limit's stop; one still running holds only while a window is at the limit in force now. */
function limitStop(state: SendingState, now: Date): StoredStop | null {
  if (!state.limitUntil || !state.limitReason) return null;
  const usage = usageOf(state, now);
  if (state.limitUntil > now && !tierHold("SIGN_IN", usage, now)) return null;
  const window = state.limitReason === "MONTHLY_QUOTA" ? "monthly" : "daily";
  return {
    reason: state.limitReason,
    refusal: `${window} quota used: ${usage[window].used ?? "?"} of ${usage[window].limit ?? "?"}`,
    refusedAt: state.limitUntil,
    until: state.limitUntil,
    trialUntil: state.trialUntil,
    fromLimit: true,
  };
}

/** Whether the limit's stop still runs though no window is at the limit in force any more: the next recording lifts it. */
export function limitOutgrown(state: SendingState | null, now: Date): boolean {
  return Boolean(
    state?.limitUntil && state.limitUntil > now && !limitStop(state, now),
  );
}

/**
 * The stop in a state row at `now`; null while sending runs. Of the refusal's
 * and the limit's, the one with the later deadline holds: a refusal's stands
 * until its deadline whatever the numbers say.
 */
export function stopOf(
  state: SendingState | null,
  now: Date,
): StoredStop | null {
  if (!state) return null;
  const refused = refusalStop(state);
  const limited = limitStop(state, now);
  if (!refused || !limited) return refused ?? limited;
  return limited.until > refused.until ? limited : refused;
}

/**
 * The limit in force for one window, decided when the row is read: Resend's
 * read limit while the last successful read is under READ_LIMIT_CURRENT_MS
 * old, else the plan limit an admin set, else none. The recording statement
 * applies the same rule to the stop it writes at 100%.
 */
export function limitInForce(
  state: Pick<
    SendingState,
    | "usageReadAt"
    | "dailyReadLimit"
    | "monthlyReadLimit"
    | "dailyPlanLimit"
    | "monthlyPlanLimit"
  >,
  window: "daily" | "monthly",
  now: Date,
): { limit: number | null; fromRead: boolean } {
  const fromRead =
    state.usageReadAt !== null &&
    state.usageReadAt.getTime() > now.getTime() - READ_LIMIT_CURRENT_MS;
  const read =
    window === "daily" ? state.dailyReadLimit : state.monthlyReadLimit;
  const plan =
    window === "daily" ? state.dailyPlanLimit : state.monthlyPlanLimit;
  return { limit: fromRead ? read : plan, fromRead };
}

/** The quota numbers in a state row, with the limits in force at `now`; no row means no reading and so no reserve. */
export function usageOf(state: SendingState | null, now: Date): QuotaUsage {
  const window = (name: "daily" | "monthly") => ({
    used: (name === "daily" ? state?.dailyUsed : state?.monthlyUsed) ?? null,
    limit: state ? limitInForce(state, name, now).limit : null,
    resetsAt:
      (name === "daily" ? state?.dailyResetsAt : state?.monthlyResetsAt) ??
      null,
  });
  return { daily: window("daily"), monthly: window("monthly") };
}

export async function readSendingStop(
  db: SendingStopReader,
  now: Date = new Date(),
): Promise<StoredStop | null> {
  return stopOf(await readSendingState(db), now);
}

/** Why a run stopped sending, in the classifier's words. */
export type StoppedBy = "quota_daily" | "quota_monthly" | "rate_limited";

const STOPPED_BY: Record<EmailSendingStopReason, StoppedBy> = {
  DAILY_QUOTA: "quota_daily",
  MONTHLY_QUOTA: "quota_monthly",
  RATE_LIMIT: "rate_limited",
};

export function stoppedByOf(reason: EmailSendingStopReason): StoppedBy {
  return STOPPED_BY[reason];
}

export function stopActive(stop: SendingStop | null, now: Date): boolean {
  return stop !== null && stop.until > now;
}

/** When a refusal of `kind` at `refusedAt` lets sending resume. */
export function stopDeadline(
  kind: StopClass,
  refusedAt: Date,
  retryAfterMs: number | null,
): { reason: EmailSendingStopReason; until: Date } {
  const at = refusedAt.getTime();
  if (kind === "quota_daily") {
    // Resend resets the daily quota at 00:00 UTC.
    return {
      reason: "DAILY_QUOTA",
      until: new Date(
        Date.UTC(
          refusedAt.getUTCFullYear(),
          refusedAt.getUTCMonth(),
          refusedAt.getUTCDate() + 1,
        ),
      ),
    };
  }
  if (kind === "quota_monthly") {
    return {
      reason: "MONTHLY_QUOTA",
      until: new Date(at + MONTHLY_TRIAL_INTERVAL_MS),
    };
  }
  return {
    reason: "RATE_LIMIT",
    until: new Date(at + (retryAfterMs ?? RATE_LIMIT_PAUSE_MS)),
  };
}

/** Milliseconds from a `retry-after` header in seconds; null when absent or unreadable. */
export function retryAfterMs(
  headers: Record<string, string> | null | undefined,
): number | null {
  const raw = headers?.["retry-after"];
  if (raw === undefined || raw.trim() === "") return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : null;
}

export type SendingGate =
  /** `probe`: open past a reserve line, to learn whether a month whose reset is unknown has turned. */
  | { open: true; trialUntil: Date | null; probe?: boolean }
  | { open: false; stop: SendingStop }
  | { open: false; reserve: TierHold };

/** The one conditional write that makes this sender the trial: neither deadline moved since `state` was read, and no live claim exists. */
async function claimTrial(
  db: SendingStopStore,
  state: SendingState,
  now: Date,
): Promise<Date | null> {
  const trialUntil = new Date(now.getTime() + TRIAL_LEASE_MS);
  const { count } = await db.emailSendingStop.updateMany({
    where: {
      ...where,
      until: state.until,
      limitUntil: state.limitUntil,
      OR: [{ trialUntil: null }, { trialUntil: { lte: now } }],
    },
    data: { trialUntil },
  });
  return count === 1 ? trialUntil : null;
}

/** Whether a month whose reset is unknown may be asked again: its count is an hour old. */
export function mayProbeMonth(
  state: Pick<SendingState, "monthlyCheckedAt"> | null,
  now: Date,
): boolean {
  const checked = state?.monthlyCheckedAt ?? null;
  return (
    checked === null ||
    checked.getTime() <= now.getTime() - MONTHLY_TRIAL_INTERVAL_MS
  );
}

/** The one conditional write that makes this sender the account's probe for the hour. */
async function claimProbe(
  db: SendingStopStore,
  state: SendingState | null,
  now: Date,
): Promise<boolean> {
  if (!state || !mayProbeMonth(state, now)) return false;
  const { count } = await db.emailSendingStop.updateMany({
    where: { ...where, monthlyCheckedAt: state.monthlyCheckedAt },
    data: { monthlyCheckedAt: now },
  });
  return count === 1;
}

/**
 * Whether the reserve closes a send. A window whose reset is unknown can only
 * be seen to reset by a send, so it does not close a `probe`: a trial past the
 * stop's deadline, or the one message an hour that asks ({@link claimProbe}).
 */
export function reserveCloses(
  hold: TierHold | null,
  probe: boolean,
): hold is TierHold {
  return hold !== null && !(probe && hold.until === null);
}

/**
 * Read right before every provider call. Closed while the deadline is ahead,
 * or while `tier` is past its reserve line ({@link reserveCloses}); past the
 * deadline, the one sender whose conditional write claims the trial makes the
 * trial send, and every other sender stays closed until it ends or lapses.
 * With no stop, one message an hour passes a line whose only window has an
 * unknown reset. A batch passes with its size as `count`.
 */
export async function passSendingGate(
  db: SendingStopStore,
  now: Date,
  tier: MailTier,
  count = 1,
): Promise<SendingGate> {
  const state = await readSendingState(db);
  const stop = stopOf(state, now);
  if (stop && stopActive(stop, now)) return { open: false, stop };
  // A tier past its reserve line waits for its window and claims no trial.
  const reserve = tierHold(tier, usageOf(state, now), now, count);
  if (reserveCloses(reserve, true)) return { open: false, reserve };
  if (stop && state) {
    const trialUntil = await claimTrial(db, state, now);
    return trialUntil ? { open: true, trialUntil } : { open: false, stop };
  }
  if (!reserve) return { open: true, trialUntil: null };
  return (await claimProbe(db, state, now))
    ? { open: true, trialUntil: null, probe: true }
    : { open: false, reserve };
}

/**
 * A sign-up code or reset link is refused exactly while the stop has more than
 * {@link CREDENTIAL_WAIT_MS} left to run, or has run out while another sender
 * holds its one trial; its request endpoint and its send both use this.
 */
export function credentialMailBlocked(
  stop: (SendingStop & { trialUntil?: Date | null }) | null,
  now: Date,
): boolean {
  if (stop === null) return false;
  if (stop.until.getTime() > now.getTime() + CREDENTIAL_WAIT_MS) return true;
  return (
    stop.trialUntil !== undefined &&
    stop.trialUntil !== null &&
    stop.trialUntil > now
  );
}

/**
 * The gate for credential mail, by the same rule as its request: it waits out
 * a stop ending within {@link CREDENTIAL_WAIT_MS}, then decides on the row it
 * reads after the wait. A deadline moved on meanwhile keeps it closed, and
 * past the deadline it sends only as the one trial, like every other sender.
 */
export async function passCredentialGate(
  db: SendingStopStore,
  wait: (ms: number) => Promise<void>,
): Promise<SendingGate> {
  let state = await readSendingState(db);
  let stop = stopOf(state, new Date());
  if (!stop) return { open: true, trialUntil: null };
  if (credentialMailBlocked(stop, new Date())) return { open: false, stop };
  const left = stop.until.getTime() - Date.now();
  if (left > 0) {
    await wait(left);
    state = await readSendingState(db);
    stop = stopOf(state, new Date());
  }
  if (!stop || !state) return { open: true, trialUntil: null };
  const now = new Date();
  if (stopActive(stop, now)) return { open: false, stop };
  const trialUntil = await claimTrial(db, state, now);
  return trialUntil ? { open: true, trialUntil } : { open: false, stop };
}

/**
 * A trial Resend accepted ends the stop, keeping the quota numbers; a refusal
 * written meanwhile has cleared the claim and keeps it. Best-effort.
 */
export async function endSendingStop(
  db: SendingStopStore,
  trialUntil: Date,
): Promise<void> {
  try {
    await db.emailSendingStop.updateMany({
      where: { ...where, trialUntil },
      data: {
        reason: null,
        refusal: null,
        refusedAt: null,
        until: null,
        limitReason: null,
        limitUntil: null,
        trialUntil: null,
        alertedAt: null,
      },
    });
  } catch (error) {
    console.error("[email] sending stop could not be ended:", error);
  }
}

/** What a send is judged by at its last check: its tier, how many messages the call carries, and whether its gate opened as a probe. */
export interface JudgedMail {
  tier: MailTier;
  count: number;
  probe?: boolean;
}

const accountRowsSchema = z.array(
  z.object({
    now: z.date(),
    reason: z.enum(["DAILY_QUOTA", "MONTHLY_QUOTA", "RATE_LIMIT"]).nullable(),
    refusal: z.string().nullable(),
    refusedAt: z.date().nullable(),
    until: z.date().nullable(),
    trialUntil: z.date().nullable(),
    dailyUsed: z.number().nullable(),
    dailyLimit: z.number().nullable(),
    dailyResetsAt: z.date().nullable(),
    monthlyUsed: z.number().nullable(),
    monthlyLimit: z.number().nullable(),
    monthlyResetsAt: z.date().nullable(),
    dailyReadLimit: z.number().nullable(),
    monthlyReadLimit: z.number().nullable(),
    dailyPlanLimit: z.number().nullable(),
    monthlyPlanLimit: z.number().nullable(),
    usageReadAt: z.date().nullable(),
    limitReason: z
      .enum(["DAILY_QUOTA", "MONTHLY_QUOTA", "RATE_LIMIT"])
      .nullable(),
    limitUntil: z.date().nullable(),
    monthlyCheckedAt: z.date().nullable(),
  }),
);

/** Creates the account's row when it has none, so there is always a row to lock. */
export async function ensureAccountRow(
  db: Pick<SendingStopTx, "$queryRaw">,
): Promise<void> {
  await db.$queryRaw`
    INSERT INTO "EmailSendingStop" ("provider", "updatedAt")
    VALUES (${RESEND_ACCOUNT}, clock_timestamp())
    ON CONFLICT ("provider") DO NOTHING
    RETURNING "provider"`;
}

/** The account's row under a share lock, with the database clock as it reads now, not as the transaction began. */
async function lockAccount(tx: Pick<SendingStopTx, "$queryRaw">) {
  const read = async () =>
    accountRowsSchema.parse(
      await tx.$queryRaw`
        SELECT clock_timestamp() AS "now", "reason", "refusal", "refusedAt", "until", "trialUntil",
          "dailyUsed", "dailyLimit", "dailyResetsAt", "monthlyUsed", "monthlyLimit", "monthlyResetsAt",
          "dailyReadLimit", "monthlyReadLimit", "dailyPlanLimit", "monthlyPlanLimit", "usageReadAt",
          "limitReason", "limitUntil", "monthlyCheckedAt"
        FROM "EmailSendingStop" WHERE "provider" = ${RESEND_ACCOUNT} FOR SHARE`,
    )[0];
  const known = await read();
  if (known) return known;
  await ensureAccountRow(tx);
  const created = await read();
  if (!created) throw new Error("the email account's row could not be locked");
  return created;
}

/**
 * Whether the admission a send holds still stands, on the database clock: an
 * ordinary send still meets no stop; a trial send still owns a live lease past
 * an elapsed deadline; and all its messages still fit below their tier's line.
 * Read under a share lock, so a refusal, a quota stop or a new trial claim
 * waits until the caller's transaction ends.
 */
export async function admissionHolds(
  tx: Pick<SendingStopTx, "$queryRaw">,
  trialUntil: Date | null,
  mail: JudgedMail,
): Promise<boolean> {
  const { now, ...state } = await lockAccount(tx);
  // Sign-in mail has no line below the limit: only a stop closes it.
  if (
    mail.tier !== "SIGN_IN" &&
    reserveCloses(
      tierHold(mail.tier, usageOf(state, now), now, mail.count),
      mail.probe === true || trialUntil !== null,
    )
  ) {
    return false;
  }
  const stop = stopOf(state, now);
  if (trialUntil === null) return stop === null;
  return (
    stop?.trialUntil?.getTime() === trialUntil.getTime() &&
    trialUntil > now &&
    stop.until <= now
  );
}

/** What the last step before a provider call found. */
export type Dispatch = "go" | "closed" | "changed";

/** Rolls the claim back when the admission ran out while it waited for its row. */
class AdmissionLapsedError extends Error {}

/**
 * The last step before every provider call, one transaction: the admission
 * this send holds ({@link admissionHolds}), then `claim`, the conditional
 * write on the copy of the row this send holds, then the admission again,
 * since the claim may have waited for its row past a lease. `closed` (the
 * admission is gone; nothing is written) and `changed` (the row is not the
 * copy) make no call. A change that commits after it, once the call has
 * started, cannot recall the email. Lock order: `queue-lock.ts`.
 */
export async function confirmDispatch<Tx extends SendingStopTx>(
  db: SendingStopWriter<Tx>,
  trialUntil: Date | null,
  claim: (tx: Tx) => Promise<boolean>,
  mail: JudgedMail,
): Promise<Dispatch> {
  try {
    return await db.$transaction(async (tx) => {
      if (!(await admissionHolds(tx, trialUntil, mail))) return "closed";
      if (!(await claim(tx))) return "changed";
      if (!(await admissionHolds(tx, trialUntil, mail))) {
        throw new AdmissionLapsedError();
      }
      return "go";
    });
  } catch (error) {
    if (error instanceof AdmissionLapsedError) return "closed";
    throw error;
  }
}

/** A claimed trial that made no call frees the claim for the next sender, on every such exit. Best-effort. */
export async function releaseTrial(
  db: SendingStopStore,
  trialUntil: Date,
): Promise<void> {
  try {
    await db.emailSendingStop.updateMany({
      where: { ...where, trialUntil },
      data: { trialUntil: null },
    });
  } catch (error) {
    console.error("[email] sending stop trial could not be released:", error);
  }
}

/** The row the recording upsert returns, parsed: raw SQL answers are not typed. */
const recordedRowsSchema = z.array(
  z.object({
    reason: z.enum(["DAILY_QUOTA", "MONTHLY_QUOTA", "RATE_LIMIT"]),
    refusal: z.string(),
    refusedAt: z.date(),
    until: z.date(),
    trialUntil: z.date().nullable(),
    alert: z.boolean(),
  }),
);

/**
 * One atomic upsert: starts the refusal's stop, or keeps the later of two
 * refusals' deadlines with its reason, and always ends a trial in flight (a
 * refusal answered after it was claimed). The limit's own stop is not touched. `alert` is true for the one write that first makes the stop
 * actionable ({@link ACTIONABLE_STOP_MS}), decided on the row as this write
 * leaves it. Returns the row as written, never a substitute for it.
 */
export async function recordSendingStop(
  tx: Pick<SendingStopTx, "$queryRaw">,
  stop: SendingStop,
): Promise<{ alert: boolean; stop: StoredStop }> {
  const now = new Date();
  const actionableAfter = new Date(now.getTime() + ACTIONABLE_STOP_MS);
  const later = Prisma.sql`EXCLUDED."until" > COALESCE("EmailSendingStop"."until", '-infinity'::timestamptz)`;
  const keptReason = Prisma.sql`CASE WHEN ${later} THEN EXCLUDED."reason" ELSE "EmailSendingStop"."reason" END`;
  const keptUntil = Prisma.sql`GREATEST("EmailSendingStop"."until", EXCLUDED."until")`;
  const rows = await tx.$queryRaw`
    INSERT INTO "EmailSendingStop"
      ("provider", "reason", "refusal", "refusedAt", "until", "createdAt", "updatedAt", "alertedAt")
    VALUES (${RESEND_ACCOUNT}, ${stop.reason}::"EmailSendingStopReason", ${stop.refusal},
            ${stop.refusedAt}, ${stop.until}, ${now}, ${now},
            CASE WHEN ${stop.reason}::"EmailSendingStopReason" <> 'RATE_LIMIT'
                   OR ${stop.until}::timestamptz > ${actionableAfter}::timestamptz
                 THEN ${now}::timestamptz END)
    ON CONFLICT ("provider") DO UPDATE SET
      "reason" = ${keptReason},
      "refusal" = CASE WHEN ${later} THEN EXCLUDED."refusal" ELSE "EmailSendingStop"."refusal" END,
      "refusedAt" = CASE WHEN ${later} THEN EXCLUDED."refusedAt" ELSE "EmailSendingStop"."refusedAt" END,
      "until" = ${keptUntil},
      "trialUntil" = NULL,
      "alertedAt" = COALESCE("EmailSendingStop"."alertedAt",
        CASE WHEN ${keptReason} <> 'RATE_LIMIT' OR ${keptUntil} > ${actionableAfter}::timestamptz
             THEN ${now}::timestamptz END),
      "updatedAt" = EXCLUDED."updatedAt"
    RETURNING "reason", "refusal", "refusedAt", "until", "trialUntil",
      COALESCE("alertedAt" = ${now}::timestamptz, false) AS "alert"`;
  const [row] = recordedRowsSchema.parse(rows);
  if (!row) throw new Error("the sending stop upsert returned no row");
  const { alert, ...stored } = row;
  return { alert, stop: stored };
}

/** A hold gives up after this long; the gate holds whatever it did not reach. */
const HOLD_BUDGET_MS = 5_000;

/** Moves one piece's rows due before the deadline to it, each lower tier a moment later so the higher one goes first. */
async function movePiece(
  tx: Pick<SendingStopTx, "emailOutbox">,
  ids: string[],
  until: Date,
): Promise<number> {
  let held = 0;
  for (const tier of ["REQUIRED", "OPTIONAL", "CAMPAIGN"] as const) {
    const releaseAt = tierReleaseAt(tier, until);
    const { count } = await tx.emailOutbox.updateMany({
      where: {
        id: { in: ids },
        status: UNSETTLED,
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lt: releaseAt } }],
        AND: [HELD_TIER_WHERE[tier]],
      },
      data: { nextRetryAt: releaseAt },
    });
    held += count;
  }
  return held;
}

/**
 * Moves the queued non-credential mail due before the refusal's deadline to
 * it, so System health does not list mail that only waits. Runs after the stop
 * is committed, in pieces of their own transactions: each takes the account
 * row first and moves nothing once this stop no longer stands. A failure or an
 * unreached row costs nothing, because the gate holds every send meanwhile.
 */
export async function holdQueuedMail<Tx extends SendingStopTx>(
  db: SendingStopWriter<Tx>,
  until: Date,
): Promise<number> {
  const giveUpAt = Date.now() + HOLD_BUDGET_MS;
  let held = 0;
  let afterId: string | null = null;
  try {
    for (;;) {
      const piece: { ids: string[]; moved: number } = await db.$transaction(
        async (tx) => {
          const { until: standing } = await lockAccount(tx);
          if (standing?.getTime() !== until.getTime()) {
            return { ids: [], moved: 0 };
          }
          const ids = await lockQueuedPiece(tx, until, afterId);
          if (ids.length === 0) return { ids, moved: 0 };
          return { ids, moved: await movePiece(tx, ids, until) };
        },
      );
      held += piece.moved;
      afterId = piece.ids.at(-1) ?? null;
      if (piece.ids.length < HOLD_PIECE || Date.now() > giveUpAt) return held;
    }
  } catch (error) {
    console.error("[email] queued mail not moved to the deadline:", error);
    return held;
  }
}

/** The `lastError` of a row the stop held or did not send. */
export function stoppedError(
  reason: EmailSendingStopReason,
  text: string,
): string {
  return `${STOPPED_PREFIX}${reason.toLowerCase()}: ${text}`;
}

/** Returned by `attempt()` in place of a send while the provider account's sending is stopped. */
export class EmailSendingStoppedError extends Error {
  constructor(readonly stop: SendingStop) {
    super(`sending is stopped until ${stop.until.toISOString()}`);
    this.name = "EmailSendingStoppedError";
  }
}

/** The stop with the refused row's outcome; failing that, the stop alone; null when neither was written. */
async function recordRefused<Tx extends SendingStopTx>(
  db: SendingStopWriter<Tx>,
  refused: SendingStop,
  settle: (tx: Tx, stop: SendingStop) => Promise<number>,
): Promise<StopOutcome | null> {
  const record = (own: (tx: Tx, stop: SendingStop) => Promise<number>) =>
    db.$transaction(async (tx) => {
      const { alert, stop } = await recordSendingStop(tx, refused);
      return { stop, alert, held: await own(tx, stop) };
    });
  try {
    return await record(settle);
  } catch (error) {
    console.error("[email] a refused message was not settled:", error);
  }
  try {
    return await record(async () => 0);
  } catch (error) {
    console.error("[email] sending stop could not be recorded:", error);
    return null;
  }
}

export interface StopOutcome {
  stop: SendingStop;
  /** This refusal first made the stop actionable: staff hear of it once, here. */
  alert: boolean;
  held: number;
}

/**
 * The refusal's stop and the refused row's own outcome (`settle`), in one short
 * transaction that touches no other queued row; then the queue behind it
 * ({@link holdQueuedMail}). When the row's outcome cannot be written, the stop
 * is still recorded alone, and the row keeps its anchor: it closes as
 * unconfirmed rather than being sent twice. Posts the one ops-chat line when
 * the stop starts and pages staff. Null when not even the stop was written.
 */
export async function stopSending<Tx extends SendingStopTx>(
  db: SendingStopWriter<Tx>,
  refused: SendingStop,
  settle: (tx: Tx, stop: SendingStop) => Promise<number>,
): Promise<StopOutcome | null> {
  const outcome = await recordRefused(db, refused, settle);
  if (!outcome) return null;
  outcome.held += await holdQueuedMail(db, outcome.stop.until);
  console.warn(
    `[email] sending stopped until ${outcome.stop.until.toISOString()} (${stopReasonWords(outcome.stop.reason)})`,
  );
  if (outcome.alert) {
    await postOpsChat(
      `:hourglass: [email] Sending stopped until ${outcome.stop.until.toISOString()} (${stopReasonWords(outcome.stop.reason)}); ${outcome.held} email(s) waiting. ${outcome.stop.refusal}`,
    );
  }
  return outcome;
}

const VIEW_SELECT = {
  ...STATE_SELECT,
  dailyReadLimit: true,
  monthlyReadLimit: true,
  dailyPlanLimit: true,
  monthlyPlanLimit: true,
  limitsFromRead: true,
  usageReadAt: true,
  planLimitSetAt: true,
  planLimitOpsActionId: true,
} as const;

type ViewState = SendingState & {
  dailyReadLimit: number | null;
  monthlyReadLimit: number | null;
  dailyPlanLimit: number | null;
  monthlyPlanLimit: number | null;
  limitsFromRead: boolean;
  usageReadAt: Date | null;
  planLimitSetAt: Date | null;
  planLimitOpsActionId: string | null;
};

/** The reads System health makes for sending; the Prisma client satisfies it. */
export interface SendingStopViewReader {
  emailSendingStop: {
    findUnique(args: {
      where: { provider: string };
      select: typeof VIEW_SELECT;
    }): Promise<ViewState | null>;
  };
  emailOutbox: { count(args: Prisma.EmailOutboxCountArgs): Promise<number> };
  opsActionLog: {
    findUnique(args: {
      where: { id: string };
      select: { actor: { select: { name: true } } };
    }): Promise<{ actor: { name: string | null } | null } | null>;
  };
}

/**
 * System health's view of sending: the stop, the quota with the tiers it
 * holds, both limit sources with the one in force, and whether the reserve is
 * off because no monthly limit is known while a real sender is configured.
 */
export async function readSendingStopView(
  db: SendingStopViewReader,
  now: Date,
  senderConfigured = Boolean(process.env.RESEND_API_KEY),
): Promise<SendingStopView> {
  const state = await db.emailSendingStop.findUnique({
    where,
    select: VIEW_SELECT,
  });
  const stop = stopOf(state, now);
  const active = stop && stopActive(stop, now) ? stop : null;
  const usage = usageOf(state, now);
  const waiting = await db.emailOutbox.count({ where: { status: UNSETTLED } });
  const setBy = state?.planLimitOpsActionId
    ? await db.opsActionLog.findUnique({
        where: { id: state.planLimitOpsActionId },
        select: { actor: { select: { name: true } } },
      })
    : null;
  return {
    stop: active
      ? {
          reason: active.reason,
          until: active.until.toISOString(),
          fromLimit: active.fromLimit === true,
        }
      : null,
    usage: (["daily", "monthly"] as const).flatMap((window) => {
      const { used, limit } = usage[window];
      return used !== null && limit !== null ? [{ window, used, limit }] : [];
    }),
    heldTiers: heldTiers(usage, now),
    waiting,
    limits: (["daily", "monthly"] as const).map((window) => ({
      window,
      inForce: usage[window].limit,
      read:
        (window === "daily"
          ? state?.dailyReadLimit
          : state?.monthlyReadLimit) ?? null,
      plan:
        (window === "daily"
          ? state?.dailyPlanLimit
          : state?.monthlyPlanLimit) ?? null,
    })),
    limitsFrom:
      state && limitInForce(state, "monthly", now).fromRead
        ? "resend"
        : "admin",
    usageReadAt: state?.usageReadAt?.toISOString() ?? null,
    planSetBy: state?.planLimitSetAt
      ? {
          name: setBy?.actor?.name ?? null,
          at: state.planLimitSetAt.toISOString(),
        }
      : null,
    reserveOff: senderConfigured && usage.monthly.limit === null,
  };
}
