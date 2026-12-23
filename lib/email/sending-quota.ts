/**
 * The Resend quota as the account's `EmailSendingStop` row records it: used and
 * limit per window, from every send response's quota headers and one usage read
 * per relay run. One atomic statement records a reading, announces a window's
 * first reserve line once, and at 100% writes the account-wide stop itself, so
 * a sign-up or reset request is refused before it is promised.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { postOpsChat } from "@/lib/observability/ops-chat";
import { UNSETTLED } from "@/lib/retry/provider-window";
import {
  FIRST_LINE_PERCENT,
  READ_LIMIT_CURRENT_MS,
  heldTiers,
  HELD_TIER_WHERE,
  tierHold,
  tierReleaseAt,
  type MailTier,
  type QuotaUsage,
  type QuotaWindowName,
  type TierHold,
} from "./mail-tier";
import { lockHeldMail } from "./queue-lock";
import { createRunReport, type RunReport } from "./send-report";
import {
  MONTHLY_TRIAL_INTERVAL_MS,
  RESEND_ACCOUNT,
  STOPPED_PREFIX,
  ensureAccountRow,
  stopOf,
  type SendingStopTx,
  type StoredStop,
} from "./sending-stop";
import { stopReasonWords } from "./sending-stop-copy";

/** `lastError` prefix of a row its tier's reserve line holds until the window resets or room appears. */
export const RESERVED_PREFIX = "reserved:";

export function reservedError(hold: TierHold): string {
  return `${RESERVED_PREFIX}${hold.tier.toLowerCase()}: ${hold.window} quota ${hold.used} of ${hold.limit} used`;
}

/** Returned by `attempt()` in place of a send while the message's tier is past its reserve line. */
export class EmailReservedError extends Error {
  constructor(readonly hold: TierHold) {
    super(
      `${hold.tier.toLowerCase()} mail held: ${hold.window} quota ${hold.used} of ${hold.limit} used`,
    );
    this.name = "EmailReservedError";
  }
}

/** When mail held by `hold` is due again; an unknown reset is tried after the monthly trial interval. */
export function reserveReleaseAt(hold: TierHold, now: Date): Date {
  return tierReleaseAt(
    hold.tier,
    hold.until ?? new Date(now.getTime() + MONTHLY_TRIAL_INTERVAL_MS),
  );
}

/** One window as read: a field left undefined is not known by this reading and keeps its stored value. */
export interface WindowReading {
  used: number;
  limit?: number | null;
  resetsAt?: Date | null;
}

export interface QuotaReading {
  daily?: WindowReading;
  monthly?: WindowReading;
  /** The usage endpoint's answer: the only source of the read limits. */
  read: boolean;
  /** Messages Resend accepted in this answer: added to a window whose own count it did not carry. */
  accepted?: number;
  /** The trial claim the accepted send held: it ends the refusal that claim was for. */
  trialUntil?: Date | null;
  /** The plan limits an admin set on System health, with the audit row that names who; null clears a window's. */
  plan?: { daily: number | null; monthly: number | null; opsActionId: string };
}

/** The next 00:00 UTC, when Resend resets the daily quota. */
function nextUtcMidnight(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

function headerCount(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/** The used counts a send response carries; null when it carries neither header. */
export function quotaFromHeaders(
  headers: Record<string, string> | null | undefined,
  now: Date,
): QuotaReading | null {
  const daily = headerCount(headers?.["x-resend-daily-quota"]);
  const monthly = headerCount(headers?.["x-resend-monthly-quota"]);
  if (daily === null && monthly === null) return null;
  return {
    read: false,
    ...(daily !== null
      ? { daily: { used: daily, resetsAt: nextUtcMidnight(now) } }
      : {}),
    ...(monthly !== null ? { monthly: { used: monthly } } : {}),
  };
}

const usageWindowSchema = z.object({
  used: z.number().int().nonnegative(),
  limit: z.number().int().positive().nullable(),
  resets_at: z.string().datetime({ offset: true }),
});

/** The email part of Resend's usage answer. */
export const usageResponseSchema = z.object({
  emails: z.object({ daily: usageWindowSchema, monthly: usageWindowSchema }),
});

export function quotaFromUsage(
  usage: z.infer<typeof usageResponseSchema>,
): QuotaReading {
  const windowOf = (w: z.infer<typeof usageWindowSchema>): WindowReading => ({
    used: w.used,
    limit: w.limit,
    resetsAt: new Date(w.resets_at),
  });
  return {
    read: true,
    daily: windowOf(usage.emails.daily),
    monthly: windowOf(usage.emails.monthly),
  };
}

const recordedSchema = z.array(
  z.object({
    dailyUsed: z.number().nullable(),
    dailyLimit: z.number().nullable(),
    dailyResetsAt: z.date().nullable(),
    monthlyUsed: z.number().nullable(),
    monthlyLimit: z.number().nullable(),
    monthlyResetsAt: z.date().nullable(),
    reason: z.enum(["DAILY_QUOTA", "MONTHLY_QUOTA", "RATE_LIMIT"]).nullable(),
    refusal: z.string().nullable(),
    refusedAt: z.date().nullable(),
    until: z.date().nullable(),
    limitReason: z
      .enum(["DAILY_QUOTA", "MONTHLY_QUOTA", "RATE_LIMIT"])
      .nullable(),
    limitUntil: z.date().nullable(),
    trialUntil: z.date().nullable(),
    dailyReadLimit: z.number().nullable(),
    monthlyReadLimit: z.number().nullable(),
    dailyPlanLimit: z.number().nullable(),
    monthlyPlanLimit: z.number().nullable(),
    usageReadAt: z.date().nullable(),
    monthlyCheckedAt: z.date().nullable(),
    dailyCrossed: z.boolean(),
    monthlyCrossed: z.boolean(),
    stopAlert: z.boolean(),
  }),
);

export interface QuotaRecord {
  usage: QuotaUsage;
  stop: StoredStop | null;
  /** The windows whose first reserve line this write was the first to see crossed. */
  crossed: QuotaWindowName[];
  /** This write started the quota stop: staff hear of it once, here. */
  stopAlert: boolean;
}

/**
 * One window's columns as this reading leaves them. The limit in force is the
 * read limit while a usage read is under READ_LIMIT_CURRENT_MS old, else the
 * plan limit an admin set; the gate, the 100% stop and System health all read it.
 */
function windowSql(
  prefix: "daily" | "monthly",
  reading: QuotaReading,
  now: Date,
) {
  const read = reading.read;
  const win = reading[prefix];
  const used = Prisma.raw(`cur."${prefix}Used"`);
  const resets = Prisma.raw(`cur."${prefix}ResetsAt"`);
  const readLimit =
    read && win && win.limit !== undefined
      ? Prisma.sql`${win.limit}::int`
      : Prisma.raw(`cur."${prefix}ReadLimit"`);
  const planLimit = reading.plan
    ? Prisma.sql`${reading.plan[prefix]}::int`
    : Prisma.raw(`cur."${prefix}PlanLimit"`);
  return {
    ...usedSql(used, resets, win, read, reading.accepted ?? 0, now),
    readLimit,
    planLimit,
  };
}

/** Whether the read limits are in force after this reading. */
function readCurrentSql(reading: QuotaReading, now: Date) {
  const readAt = reading.read
    ? Prisma.sql`${now}::timestamptz`
    : Prisma.sql`cur."usageReadAt"`;
  const since = new Date(now.getTime() - READ_LIMIT_CURRENT_MS);
  return Prisma.sql`COALESCE(${readAt} > ${since}::timestamptz, false)`;
}

function usedSql(
  used: Prisma.Sql,
  resets: Prisma.Sql,
  reading: WindowReading | undefined,
  /** A usage read is the account's own count, so it also corrects one recorded too high. */
  authoritative: boolean,
  accepted: number,
  now: Date,
) {
  const newUsed = reading ? reading.used : null;
  // The reading's window: its own reset instant, else the stored one while it is still current.
  const window = Prisma.sql`COALESCE(${reading?.resetsAt ?? null}::timestamptz,
    CASE WHEN ${resets} > ${now}::timestamptz THEN ${resets} END)`;
  const sameWindow = Prisma.sql`(${resets} > ${now}::timestamptz AND ${resets} = ${window})`;
  return {
    used: Prisma.sql`CASE
      WHEN ${newUsed}::int IS NULL AND ${resets} <= ${now}::timestamptz THEN ${used}
      WHEN ${newUsed}::int IS NULL THEN ${used} + ${accepted}::int
      WHEN ${authoritative}::boolean THEN ${newUsed}::int
      WHEN ${sameWindow} THEN GREATEST(${used}, ${newUsed}::int)
      ELSE ${newUsed}::int END`,
    resetsAt: Prisma.sql`CASE WHEN ${newUsed}::int IS NULL THEN ${resets} ELSE ${window} END`,
  };
}

/**
 * Records a reading in one statement on the locked row: within a window only a
 * usage read lowers "used" (answers of concurrent sends arrive out of order), an
 * accepted send whose answer carried no count adds itself to a known one, a read
 * limit changes only on a usage read and a plan limit only when an admin sets
 * it, the limit in force follows, a window's first line is announced by the one
 * write that first sees it crossed, and a window used up writes the limit's own
 * stop until its reset, which lifts here and only here, once no window is at its
 * limit. A month still full past that stop's deadline whose reset is unknown is
 * forgotten when Resend takes a message without naming a count: the old count is
 * stale, and an unknown one holds nothing. An accepted trial ends the refusal it
 * was claimed for while it still holds the claim.
 */
export async function recordQuotaUsage(
  db: Pick<SendingStopTx, "$queryRaw">,
  reading: QuotaReading,
  now: Date,
): Promise<QuotaRecord> {
  const d = windowSql("daily", reading, now);
  const m = windowSql("monthly", reading, now);
  const readCurrent = readCurrentSql(reading, now);
  const fallback = new Date(now.getTime() + MONTHLY_TRIAL_INTERVAL_MS);
  const accepted = (reading.accepted ?? 0) > 0;
  const counted = reading.monthly !== undefined || accepted;
  const uncounted = accepted && reading.monthly === undefined;
  const record = () => db.$queryRaw`
    WITH cur AS (
      SELECT * FROM "EmailSendingStop" WHERE "provider" = ${RESEND_ACCOUNT} FOR UPDATE
    ), lims AS (
      SELECT cur."provider", ${readCurrent} AS from_read,
        ${d.used} AS d_used, ${d.resetsAt} AS d_reset,
        ${d.readLimit} AS d_read_limit, ${d.planLimit} AS d_plan_limit,
        ${m.used} AS m_counted, ${m.resetsAt} AS m_reset,
        cur."monthlyUsed" AS m_before,
        ${uncounted}::boolean AND cur."monthlyResetsAt" IS NULL AND cur."limitUntil" <= ${now}::timestamptz AS m_asked,
        ${m.readLimit} AS m_read_limit, ${m.planLimit} AS m_plan_limit
      FROM cur
    ), limits AS (
      SELECT lims.*,
        CASE WHEN from_read THEN d_read_limit ELSE d_plan_limit END AS d_limit,
        CASE WHEN from_read THEN m_read_limit ELSE m_plan_limit END AS m_limit
      FROM lims
    ), nums AS (
      SELECT limits.*, CASE WHEN m_asked AND m_before >= m_limit THEN NULL ELSE m_counted END AS m_used
      FROM limits
    ), flags AS (
      SELECT nums.*,
        COALESCE(d_used::bigint * 100 >= ${FIRST_LINE_PERCENT}::int * d_limit::bigint
          AND (d_reset IS NULL OR d_reset > ${now}::timestamptz), false) AS d_line,
        COALESCE(m_used::bigint * 100 >= ${FIRST_LINE_PERCENT}::int * m_limit::bigint
          AND (m_reset IS NULL OR m_reset > ${now}::timestamptz), false) AS m_line,
        CASE WHEN d_used >= d_limit AND (d_reset IS NULL OR d_reset > ${now}::timestamptz)
          THEN COALESCE(d_reset, ${fallback}::timestamptz) END AS d_until,
        CASE WHEN m_used >= m_limit AND (m_reset IS NULL OR m_reset > ${now}::timestamptz)
          THEN COALESCE(m_reset, ${fallback}::timestamptz) END AS m_until
      FROM nums
    ), quota AS (
      SELECT flags.*,
        GREATEST(d_until, m_until) AS q_until,
        CASE WHEN m_until IS NOT NULL AND m_until >= COALESCE(d_until, '-infinity'::timestamptz)
             THEN 'MONTHLY_QUOTA' WHEN d_until IS NOT NULL THEN 'DAILY_QUOTA' END AS q_reason
      FROM flags
    ), nxt AS (
      SELECT quota.*,
        COALESCE(q_until > COALESCE(cur."limitUntil", '-infinity'::timestamptz), false) AS extended,
        cur."limitUntil" IS NOT NULL AND q_until IS NULL AS lifted,
        COALESCE(${accepted}::boolean AND cur."trialUntil" = ${reading.trialUntil ?? null}::timestamptz, false) AS ended,
        COALESCE(cur."until" > ${now}::timestamptz, false) AS refused,
        d_line AND cur."dailyLineAlertedFor" IS DISTINCT FROM COALESCE(d_reset, 'infinity'::timestamptz) AS d_cross,
        m_line AND cur."monthlyLineAlertedFor" IS DISTINCT FROM COALESCE(m_reset, 'infinity'::timestamptz) AS m_cross
      FROM quota JOIN cur USING ("provider")
    )
    UPDATE "EmailSendingStop" AS s SET
      "dailyUsed" = nxt.d_used, "dailyLimit" = nxt.d_limit, "dailyResetsAt" = nxt.d_reset,
      "monthlyUsed" = nxt.m_used, "monthlyLimit" = nxt.m_limit, "monthlyResetsAt" = nxt.m_reset,
      "dailyReadLimit" = nxt.d_read_limit, "monthlyReadLimit" = nxt.m_read_limit,
      "dailyPlanLimit" = nxt.d_plan_limit, "monthlyPlanLimit" = nxt.m_plan_limit,
      "limitsFromRead" = nxt.from_read,
      "planLimitSetAt" = CASE WHEN ${reading.plan !== undefined}::boolean THEN ${now}::timestamptz ELSE s."planLimitSetAt" END,
      "planLimitOpsActionId" = CASE WHEN ${reading.plan !== undefined}::boolean THEN ${reading.plan?.opsActionId ?? null}::uuid ELSE s."planLimitOpsActionId" END,
      "usageReadAt" = CASE WHEN ${reading.read}::boolean THEN ${now}::timestamptz ELSE s."usageReadAt" END,
      "dailyLineAlertedFor" = CASE WHEN nxt.d_cross THEN COALESCE(nxt.d_reset, 'infinity'::timestamptz) ELSE s."dailyLineAlertedFor" END,
      "monthlyLineAlertedFor" = CASE WHEN nxt.m_cross THEN COALESCE(nxt.m_reset, 'infinity'::timestamptz) ELSE s."monthlyLineAlertedFor" END,
      "reserveAlertedAt" = CASE WHEN nxt.d_cross OR nxt.m_cross THEN ${now}::timestamptz ELSE s."reserveAlertedAt" END,
      "limitReason" = CASE WHEN nxt.extended THEN nxt.q_reason::"EmailSendingStopReason" WHEN nxt.lifted THEN NULL ELSE s."limitReason" END,
      "limitUntil" = CASE WHEN nxt.extended THEN nxt.q_until WHEN nxt.lifted THEN NULL ELSE s."limitUntil" END,
      "reason" = CASE WHEN nxt.ended THEN NULL ELSE s."reason" END,
      "refusal" = CASE WHEN nxt.ended THEN NULL ELSE s."refusal" END,
      "refusedAt" = CASE WHEN nxt.ended THEN NULL ELSE s."refusedAt" END,
      "until" = CASE WHEN nxt.ended THEN NULL ELSE s."until" END,
      "trialUntil" = CASE WHEN nxt.ended THEN NULL ELSE s."trialUntil" END,
      "alertedAt" = CASE
        WHEN nxt.extended THEN COALESCE(s."alertedAt", ${now}::timestamptz)
        WHEN nxt.q_until IS NULL AND (nxt.ended OR nxt.lifted AND NOT nxt.refused) THEN NULL
        ELSE s."alertedAt" END,
      "monthlyCheckedAt" = CASE WHEN ${counted}::boolean THEN ${now}::timestamptz ELSE s."monthlyCheckedAt" END,
      "updatedAt" = ${now}::timestamptz
    FROM nxt
    WHERE s."provider" = nxt."provider"
    RETURNING s."dailyUsed", s."dailyLimit", s."dailyResetsAt",
      s."monthlyUsed", s."monthlyLimit", s."monthlyResetsAt",
      s."dailyReadLimit", s."monthlyReadLimit", s."dailyPlanLimit", s."monthlyPlanLimit", s."usageReadAt",
      s."reason", s."refusal", s."refusedAt", s."until", s."limitReason", s."limitUntil", s."trialUntil", s."monthlyCheckedAt",
      nxt.d_cross AS "dailyCrossed", nxt.m_cross AS "monthlyCrossed",
      (nxt.extended AND s."alertedAt" = ${now}::timestamptz) AS "stopAlert"`;
  let [row] = recordedSchema.parse(await record());
  if (!row) {
    // The account's first reading creates its row; every later one is the single statement above.
    await ensureAccountRow(db);
    [row] = recordedSchema.parse(await record());
  }
  if (!row) throw new Error("the quota reading updated no row");
  return {
    usage: {
      daily: {
        used: row.dailyUsed,
        limit: row.dailyLimit,
        resetsAt: row.dailyResetsAt,
      },
      monthly: {
        used: row.monthlyUsed,
        limit: row.monthlyLimit,
        resetsAt: row.monthlyResetsAt,
      },
    },
    stop: stopOf(row, now),
    crossed: [
      ...(row.dailyCrossed ? (["daily"] as const) : []),
      ...(row.monthlyCrossed ? (["monthly"] as const) : []),
    ],
    stopAlert: row.stopAlert,
  };
}

/**
 * Makes mail of every tier that has room again due now, in tier order: after
 * a usage read shows a raised limit, or a window that reset early. With no
 * stop left (`record.stop`), mail a stop held is released the same way. Mail
 * held to a reset that has come is already due. Runs in a transaction: the
 * rows are taken in the order `queue-lock.ts` states.
 */
export async function releaseReservedMail(
  tx: SendingStopTx,
  record: Pick<QuotaRecord, "usage" | "stop">,
  now: Date,
): Promise<number> {
  const { usage } = record;
  const stopped = record.stop !== null && record.stop.until > now;
  const prefixes = stopped
    ? [RESERVED_PREFIX]
    : [RESERVED_PREFIX, STOPPED_PREFIX];
  await lockHeldMail(tx, now);
  let released = 0;
  for (const tier of ["REQUIRED", "OPTIONAL", "CAMPAIGN"] as const) {
    if (tierHold(tier, usage, now)) continue;
    const releaseAt = tierReleaseAt(tier, now);
    const { count } = await tx.emailOutbox.updateMany({
      where: {
        status: UNSETTLED,
        nextRetryAt: { gt: releaseAt },
        AND: [
          HELD_TIER_WHERE[tier],
          {
            OR: prefixes.map((prefix) => ({
              lastError: { startsWith: prefix },
            })),
          },
        ],
      },
      data: { nextRetryAt: releaseAt },
    });
    released += count;
  }
  return released;
}

/** The words for a window's quota, used and limit, as stored. */
function usageWords(usage: QuotaUsage, window: QuotaWindowName): string {
  const { used, limit } = usage[window];
  return `${window} quota ${used ?? "?"} of ${limit ?? "?"} used`;
}

/** The one line staff read when a reserve line or the quota stop is first crossed: the tiers held and until when. */
export function quotaAlertText(record: QuotaRecord, now: Date): string | null {
  if (record.crossed.length === 0 && !record.stopAlert) return null;
  const windows: QuotaWindowName[] =
    record.crossed.length > 0 ? record.crossed : ["daily", "monthly"];
  const parts = windows
    .filter((w) => record.usage[w].limit !== null)
    .map((w) => usageWords(record.usage, w));
  const held = heldTiers(record.usage, now).map((tier: MailTier) => {
    const until = tierHold(tier, record.usage, now)?.until;
    return `${tier.toLowerCase()} until ${until ? until.toISOString() : "the next reading"}`;
  });
  const stop =
    record.stopAlert && record.stop
      ? `; sending stopped until ${record.stop.until.toISOString()} (${stopReasonWords(record.stop.reason)})`
      : "";
  return `Resend ${parts.join(", ")}; held: ${held.length > 0 ? held.join(", ") : "none"}${stop}`;
}

/**
 * Announces a crossing once: the ops-chat line and one alert, added to the
 * run's report when there is one, else sent as its own event.
 */
export async function announceQuota(
  record: QuotaRecord,
  now: Date,
  report?: Pick<RunReport, "add">,
): Promise<void> {
  const text = quotaAlertText(record, now);
  if (!text) return;
  const own = createRunReport();
  (report ?? own).add({
    message: text,
    fingerprint: record.stopAlert
      ? [
          "email-quota",
          record.stop?.reason === "DAILY_QUOTA" ? "daily" : "monthly",
        ]
      : ["email-quota", "reserve"],
    emailType: "QUOTA",
    rank: record.stopAlert ? 2 : 7,
    extra: { crossed: record.crossed },
  });
  own.flush();
  await postOpsChat(`:hourglass: [email] ${text}`);
}

/**
 * Records what a send response says of the quota, ends the refusal an accepted
 * trial was for, and announces a crossing; never throws, since the send it
 * follows has already happened. `accepted` is how many messages Resend took:
 * they count even when its answer carried no quota headers. An answer with
 * neither changes nothing.
 */
export async function noteSendQuota(
  db: Pick<SendingStopTx, "$queryRaw">,
  headers: Record<string, string> | null | undefined,
  { accepted, trialUntil }: { accepted: number; trialUntil: Date | null },
  report?: Pick<RunReport, "add">,
): Promise<void> {
  const now = new Date();
  const read = quotaFromHeaders(headers, now);
  if (!read && accepted === 0) return;
  const reading = { ...(read ?? { read: false }), accepted, trialUntil };
  try {
    await announceQuota(await recordQuotaUsage(db, reading, now), now, report);
  } catch (error) {
    console.error("[email] quota headers not recorded:", error);
  }
}
