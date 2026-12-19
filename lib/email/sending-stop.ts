/**
 * The provider account's one sending stop (`EmailSendingStop`). Every path
 * that calls Resend passes {@link passSendingGate} first and makes no call
 * while the deadline is ahead. A quota or rate refusal is recorded by one
 * atomic upsert, in the transaction that settles the refused row
 * ({@link stopSending}). Past the deadline one sender claims the trial send
 * (`trialUntil`); its success ends the stop, and a refusal sets the next deadline.
 * Credential mail follows {@link credentialMailBlocked} instead, the same
 * rule its request endpoint answers by.
 */
import { Prisma, type EmailSendingStopReason } from "@prisma/client";
import { z } from "zod";
import { postOpsChat } from "@/lib/observability/ops-chat";
import { UNSETTLED } from "@/lib/retry/provider-window";
import { CREDENTIAL_EMAIL_TYPES, type StopClass } from "./classify";
import { stopReasonWords } from "./sending-stop-copy";

/** The one Resend account every sender shares. */
export const RESEND_ACCOUNT = "resend";

/** A claimed trial send owns the stop this long; a worker that dies mid-trial frees it then. */
export const TRIAL_LEASE_MS = 2 * 60_000;

/** Resend documents no monthly reset instant, so the account tries once an hour. */
export const MONTHLY_TRIAL_INTERVAL_MS = 60 * 60_000;

/** A 429 without a usable Retry-After pauses sending this long. */
export const RATE_LIMIT_PAUSE_MS = 5 * 60_000;

/** A rate-limit pause up to this long pages no one. */
export const SHORT_PAUSE_MS = 60_000;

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

/** The stop as stored: `trialUntil` is set while a claimed trial send owns it. */
export interface StoredStop extends SendingStop {
  trialUntil: Date | null;
}

const STOP_SELECT = {
  reason: true,
  refusal: true,
  refusedAt: true,
  until: true,
  trialUntil: true,
} as const;

/** The reads and conditional writes outside a transaction; the Prisma client satisfies it. */
export interface SendingStopStore {
  emailSendingStop: {
    findUnique(args: {
      where: { provider: string };
      select: typeof STOP_SELECT;
    }): Promise<StoredStop | null>;
    updateMany(args: {
      where: Prisma.EmailSendingStopWhereInput;
      data: { trialUntil: Date | null };
    }): Promise<{ count: number }>;
    deleteMany(args: {
      where: Prisma.EmailSendingStopWhereInput;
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

export function readSendingStop(
  db: SendingStopReader,
): Promise<StoredStop | null> {
  return db.emailSendingStop.findUnique({ where, select: STOP_SELECT });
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
  { open: true; trialUntil: Date | null } | { open: false; stop: SendingStop };

/** The one conditional write that makes this sender the trial: the deadline has passed and no live claim exists. */
async function claimTrial(
  db: SendingStopStore,
  now: Date,
): Promise<Date | null> {
  const trialUntil = new Date(now.getTime() + TRIAL_LEASE_MS);
  const { count } = await db.emailSendingStop.updateMany({
    where: {
      ...where,
      until: { lte: now },
      OR: [{ trialUntil: null }, { trialUntil: { lte: now } }],
    },
    data: { trialUntil },
  });
  return count === 1 ? trialUntil : null;
}

/**
 * Read right before every provider call. Closed while the deadline is ahead;
 * past it, the one sender whose conditional write claims the trial makes the
 * trial send, and every other sender stays closed until it ends or lapses.
 */
export async function passSendingGate(
  db: SendingStopStore,
  now: Date,
): Promise<SendingGate> {
  const stop = await readSendingStop(db);
  if (!stop) return { open: true, trialUntil: null };
  if (stopActive(stop, now)) return { open: false, stop };
  const trialUntil = await claimTrial(db, now);
  return trialUntil ? { open: true, trialUntil } : { open: false, stop };
}

/**
 * A sign-up code or reset link is refused exactly while the stop has more than
 * {@link CREDENTIAL_WAIT_MS} left to run; its request endpoint and its send both use this.
 */
export function credentialMailBlocked(
  stop: SendingStop | null,
  now: Date,
): boolean {
  return (
    stop !== null && stop.until.getTime() > now.getTime() + CREDENTIAL_WAIT_MS
  );
}

/**
 * The gate for credential mail, by the same rule as its request: it waits out
 * a stop ending within {@link CREDENTIAL_WAIT_MS}, and past the deadline it
 * sends whether or not another sender holds the trial (claiming it when free),
 * so a request the endpoint answered is never dropped by a trial in flight.
 */
export async function passCredentialGate(
  db: SendingStopStore,
  wait: (ms: number) => Promise<void>,
): Promise<SendingGate> {
  let stop = await readSendingStop(db);
  if (!stop) return { open: true, trialUntil: null };
  if (credentialMailBlocked(stop, new Date())) return { open: false, stop };
  const left = stop.until.getTime() - Date.now();
  if (left > 0) await wait(left);
  const now = new Date();
  const trialUntil = await claimTrial(db, now);
  if (trialUntil) return { open: true, trialUntil };
  // No claim: another sender holds the trial, or a refusal moved the deadline meanwhile.
  stop = await readSendingStop(db);
  if (stop && credentialMailBlocked(stop, now)) return { open: false, stop };
  return { open: true, trialUntil: null };
}

/** A trial Resend accepted ends the stop; a refusal written meanwhile has cleared the claim and keeps it. Best-effort. */
export async function endSendingStop(
  db: SendingStopStore,
  trialUntil: Date,
): Promise<void> {
  try {
    await db.emailSendingStop.deleteMany({ where: { ...where, trialUntil } });
  } catch (error) {
    console.error("[email] sending stop could not be ended:", error);
  }
}

/** A claimed trial that made no call (its lease was lost) frees the claim for the next sender. Best-effort. */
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
    started: z.boolean(),
  }),
);

/**
 * One atomic upsert: starts the stop, or keeps the later of the two deadlines
 * with its reason, and always ends a trial in flight (a refusal answered after
 * it was claimed). Returns the row as written, never a substitute for it.
 */
export async function recordSendingStop(
  tx: Pick<SendingStopTx, "$queryRaw">,
  stop: SendingStop,
): Promise<{ started: boolean; stop: StoredStop }> {
  const now = new Date();
  const later = Prisma.sql`EXCLUDED."until" > "EmailSendingStop"."until"`;
  const rows = await tx.$queryRaw`
    INSERT INTO "EmailSendingStop"
      ("provider", "reason", "refusal", "refusedAt", "until", "createdAt", "updatedAt")
    VALUES (${RESEND_ACCOUNT}, ${stop.reason}::"EmailSendingStopReason", ${stop.refusal},
            ${stop.refusedAt}, ${stop.until}, ${now}, ${now})
    ON CONFLICT ("provider") DO UPDATE SET
      "reason" = CASE WHEN ${later} THEN EXCLUDED."reason" ELSE "EmailSendingStop"."reason" END,
      "refusal" = CASE WHEN ${later} THEN EXCLUDED."refusal" ELSE "EmailSendingStop"."refusal" END,
      "refusedAt" = CASE WHEN ${later} THEN EXCLUDED."refusedAt" ELSE "EmailSendingStop"."refusedAt" END,
      "until" = GREATEST("EmailSendingStop"."until", EXCLUDED."until"),
      "trialUntil" = NULL,
      "updatedAt" = EXCLUDED."updatedAt"
    RETURNING "reason", "refusal", "refusedAt", "until", "trialUntil", (xmax = 0) AS "started"`;
  const [row] = recordedRowsSchema.parse(rows);
  if (!row) throw new Error("the sending stop upsert returned no row");
  const { started, ...stored } = row;
  return { started, stop: stored };
}

/**
 * Moves every queued non-credential message due before the deadline to it, so
 * System health does not list mail that only waits. Credential mail is never replayed.
 */
export async function holdQueuedMail(
  tx: Pick<SendingStopTx, "emailOutbox">,
  until: Date,
): Promise<number> {
  const { count } = await tx.emailOutbox.updateMany({
    where: {
      status: UNSETTLED,
      emailType: { notIn: [...CREDENTIAL_EMAIL_TYPES] },
      OR: [{ nextRetryAt: null }, { nextRetryAt: { lt: until } }],
    },
    data: { nextRetryAt: until },
  });
  return count;
}

/** The `lastError` of a row the stop held or did not send. */
export function stoppedError(
  reason: EmailSendingStopReason,
  text: string,
): string {
  return `${STOPPED_PREFIX}${reason.toLowerCase()}: ${text}`;
}

/** Whether staff hear of this stop: a quota, or a rate-limit pause longer than a minute. */
export function stopPagesStaff(stop: SendingStop): boolean {
  return (
    stop.reason !== "RATE_LIMIT" ||
    stop.until.getTime() - stop.refusedAt.getTime() > SHORT_PAUSE_MS
  );
}

/** Returned by `attempt()` in place of a send while the provider account's sending is stopped. */
export class EmailSendingStoppedError extends Error {
  constructor(readonly stop: SendingStop) {
    super(`sending is stopped until ${stop.until.toISOString()}`);
    this.name = "EmailSendingStoppedError";
  }
}

export interface StopOutcome {
  stop: SendingStop;
  /** This refusal started a stop staff must hear of: a quota, or an unknown 429's long pause. */
  alert: boolean;
  held: number;
}

/**
 * One transaction: the stop (started, or moved later), the refused row's own
 * outcome (`settle`) and the hold on the queue behind it, so a refusal is never
 * recorded without its stop. Posts the one ops-chat line when the stop starts and pages staff.
 * Null when the transaction failed: nothing was written and the row is as it was.
 */
export async function stopSending<Tx extends SendingStopTx>(
  db: SendingStopWriter<Tx>,
  kind: StopClass,
  refused: SendingStop,
  settle: (tx: Tx, stop: SendingStop) => Promise<number>,
): Promise<StopOutcome | null> {
  let outcome: StopOutcome;
  try {
    outcome = await db.$transaction(async (tx) => {
      const { started, stop } = await recordSendingStop(tx, refused);
      const own = await settle(tx, stop);
      const held = own + (await holdQueuedMail(tx, stop.until));
      // A named rate limit is Resend's ordinary pacing answer: it pauses sending and pages no one.
      const alert = started && kind !== "rate_limited" && stopPagesStaff(stop);
      return { stop, alert, held };
    });
  } catch (error) {
    console.error("[email] sending stop could not be recorded:", error);
    return null;
  }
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

/** System health's one line about the stop; null while nothing is stopped. */
export interface SendingStopView {
  reason: EmailSendingStopReason;
  until: string;
  waiting: number;
}

export async function readSendingStopView(
  db: SendingStopReader & {
    emailOutbox: { count(args: Prisma.EmailOutboxCountArgs): Promise<number> };
  },
  now: Date,
): Promise<SendingStopView | null> {
  const stop = await readSendingStop(db);
  if (!stop || !stopActive(stop, now)) return null;
  const waiting = await db.emailOutbox.count({ where: { status: UNSETTLED } });
  return { reason: stop.reason, until: stop.until.toISOString(), waiting };
}
