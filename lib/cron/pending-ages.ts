import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Db, Tx } from "@/lib/prisma";
import { epochOf, epochParam } from "@/lib/db/sql-instants";
import {
  PARKED_CAPTURE_WHERE,
  parkedCaptureOrder,
  parkedCaptureSince,
} from "@/lib/backoffice/queue-predicates";
import {
  pendingAgesSchema,
  type PendingAges,
  type SchedulingAges,
} from "@/lib/observability/betterstack-telemetry";
import {
  DUNNABLE_ORG_STATUSES,
  MAX_REMINDERS,
  REMINDER_INTERVAL_MS,
} from "@/lib/payments/billing/dunning-policy";

const HOUR_MS = 60 * 60 * 1000;

/** Alert and inbox limit per gauge, past its due point; the cadence behind each is in the Better Stack setup doc. */
export const PENDING_AGE_LIMITS_MS: Readonly<
  Record<keyof PendingAges, number>
> = {
  refundsOwed: HOUR_MS,
  payoutsStuck: 4 * HOUR_MS,
  dunningNotices: 26 * HOUR_MS,
  disputesDue: 0,
  webhookEvents: HOUR_MS,
  emailRetries: HOUR_MS,
  notificationRetries: HOUR_MS,
  // No sweep clears a parked capture, so every one is past due.
  parkedCaptures: 0,
  // Two runs of the 90-minute chat job; a scope pass usually clears both at once.
  chatMarks: 3 * HOUR_MS,
  chatDirty: 3 * HOUR_MS,
  // Four runs of the sweep that clears each: 15-minute sweeps, then the two half-hourly ones.
  unpaidTrialHolds: HOUR_MS,
  rescheduleProposals: HOUR_MS,
  checkoutHolds: HOUR_MS,
  staleRequests: HOUR_MS,
  accessRevocations: 2 * HOUR_MS,
  sessionOutcomes: 2 * HOUR_MS,
};

/** A dispute is due for attention this long before its evidence deadline. */
export const DISPUTE_RESPONSE_LEAD_MS = 48 * HOUR_MS;

/** The stuck-webhook sweep stops re-driving an event after this; older unprocessed rows are given up. */
export const WEBHOOK_GIVE_UP_MS = 168 * HOUR_MS;

/** Seconds from the oldest due point (epoch seconds) to `now`, 0 when none is past due. */
const ageOf = (oldestDueEpoch: Prisma.Sql, now: Date) =>
  Prisma.sql`GREATEST(0, COALESCE(${epochParam(now)} - (${oldestDueEpoch}), 0))::int`;

/** The gauges the one raw statement reads. */
const sqlGaugesSchema = pendingAgesSchema.pick({
  refundsOwed: true,
  payoutsStuck: true,
  dunningNotices: true,
  disputesDue: true,
  webhookEvents: true,
  emailRetries: true,
  notificationRetries: true,
  chatMarks: true,
  chatDirty: true,
});

/** The scheduling reads import their sweeps, so they load on first use, not with this module. */
const loadSchedulingAges = () => import("@/lib/cron/scheduling-ages");

/** When a sample's statements may still start. */
interface SampleBudget {
  /** True once no further money or delivery statement may start. */
  outOfTime: () => boolean;
  /** True once no further scheduling read may start. */
  schedulingOutOfTime: () => boolean;
}

const UNBOUNDED: SampleBudget = {
  outOfTime: () => false,
  schedulingOutOfTime: () => false,
};

/** The scheduling gauges that could be read; a fault here never costs the sample its other gauges. */
async function readSchedulingAgesSafely(
  tx: Tx,
  now: Date,
  outOfTime: () => boolean,
): Promise<Partial<SchedulingAges>> {
  try {
    const { readSchedulingAges } = await loadSchedulingAges();
    return await readSchedulingAges(tx, now, outOfTime);
  } catch {
    console.warn(JSON.stringify({ event: "scheduling-ages-failed" }));
    return {};
  }
}

/**
 * Every watched queue's oldest-pending age, 0 when nothing is past its due point:
 * one statement, then the parked-capture queue's first row through the page's own
 * `where`, then one read per scheduling cohort through its sweep's `where`. The
 * raw statement compares epoch seconds, so it is right for a plain or a
 * timestamptz column on any session zone; the scheduling reads bind `now` as
 * their sweeps do. With a budget, the parked-capture read starts only while
 * `outOfTime` is false and the result is null otherwise; the scheduling gauges
 * are best effort after it, and one that was not read is absent from the result.
 */
export async function readPendingAges(tx: Tx, now: Date): Promise<PendingAges>;
export async function readPendingAges(
  tx: Tx,
  now: Date,
  budget: SampleBudget,
): Promise<PendingAges | null>;
export async function readPendingAges(
  tx: Tx,
  now: Date,
  budget: SampleBudget = UNBOUNDED,
): Promise<PendingAges | null> {
  const dunnable = Prisma.join([...DUNNABLE_ORG_STATUSES]);
  const reminderSecs = REMINDER_INTERVAL_MS / 1000;
  // Each queue's due point as epoch seconds, built here so the statement nests no further.
  const due = {
    refundOwed: epochOf(Prisma.sql`min("refundOwedAt")`),
    payoutUpdated: epochOf(Prisma.sql`min("updatedAt")`),
    invoice: epochOf(Prisma.sql`i."dueDate"`),
    lastNotice: epochOf(
      Prisma.sql`COALESCE(i."lastDunningReminderAt", i."markedOverdueAt")`,
    ),
    dispute: epochOf(Prisma.sql`min("dueAt")`),
    webhook: epochOf(Prisma.sql`min("receivedAt")`),
    received: epochOf(Prisma.sql`"receivedAt"`),
    email: epochOf(Prisma.sql`min(COALESCE("nextRetryAt", "createdAt"))`),
    notification: epochOf(
      Prisma.sql`min(GREATEST(COALESCE("nextRetryAt", "createdAt"), COALESCE("notBeforeAt", "createdAt")))`,
    ),
    chatMark: epochOf(Prisma.sql`min("createdAt")`),
    chatDirty: epochOf(Prisma.sql`min("dirtyAt")`),
  };
  const rows = await tx.$queryRaw(Prisma.sql`
    SELECT
      ${ageOf(
        Prisma.sql`SELECT ${due.refundOwed} FROM "Payment"
          WHERE "refundOwedKey" IS NOT NULL AND "deletedAt" IS NULL`,
        now,
      )} AS "refundsOwed",
      ${ageOf(
        Prisma.sql`SELECT min(u) FROM (
          SELECT ${due.payoutUpdated} AS u FROM "ExpertPayout"
            WHERE status IN ('APPROVED', 'PROCESSING')
          UNION ALL
          SELECT ${due.payoutUpdated} FROM "OrganizationPayout"
            WHERE status IN ('APPROVED', 'PROCESSING')) p`,
        now,
      )} AS "payoutsStuck",
      ${ageOf(
        Prisma.sql`SELECT min(due) FROM (
          SELECT ${due.invoice} AS due FROM "OrganizationInvoice" i
            JOIN "Organization" o ON o.id = i."organizationId"
            WHERE i.status = 'ISSUED' AND i."markedOverdueAt" IS NULL
              AND o.status::text IN (${dunnable})
          UNION ALL
          SELECT ${due.lastNotice}
              + ${reminderSecs}
            FROM "OrganizationInvoice" i
            JOIN "Organization" o ON o.id = i."organizationId"
            WHERE i.status = 'OVERDUE' AND i."dunningReminderCount" < ${MAX_REMINDERS}
              AND o.status::text IN (${dunnable})) d
          WHERE due < ${epochParam(now)}`,
        now,
      )} AS "dunningNotices",
      ${ageOf(
        Prisma.sql`SELECT ${due.dispute} - ${DISPUTE_RESPONSE_LEAD_MS / 1000}
          FROM "Dispute"
          WHERE status IN ('WARNING_NEEDS_RESPONSE', 'NEEDS_RESPONSE')`,
        now,
      )} AS "disputesDue",
      ${ageOf(
        Prisma.sql`SELECT ${due.webhook} FROM "WebhookEvent"
          WHERE "isProcessed" = false
            AND ${due.received}
              >= ${epochParam(new Date(now.getTime() - WEBHOOK_GIVE_UP_MS))}`,
        now,
      )} AS "webhookEvents",
      ${ageOf(
        Prisma.sql`SELECT ${due.email} FROM "EmailOutbox"
          WHERE status IN ('PENDING', 'RETRY')`,
        now,
      )} AS "emailRetries",
      ${ageOf(
        Prisma.sql`SELECT ${due.notification}
          FROM "NotificationOutbox"
          WHERE status IN ('PENDING', 'RETRY')`,
        now,
      )} AS "notificationRetries",
      ${ageOf(
        Prisma.sql`SELECT ${due.chatMark} FROM "ChatChannelDirtyMark"`,
        now,
      )} AS "chatMarks",
      ${ageOf(
        Prisma.sql`SELECT ${due.chatDirty} FROM "ChatChannel"
          WHERE "dirtyAt" IS NOT NULL`,
        now,
      )} AS "chatDirty"
  `);
  const [ages] = z.tuple([sqlGaugesSchema]).parse(rows);
  if (budget.outOfTime()) return null;
  const parked = await tx.payment.findFirst({
    where: PARKED_CAPTURE_WHERE,
    orderBy: parkedCaptureOrder("asc"),
    select: { capturedAt: true, createdAt: true },
  });
  const queues = {
    ...ages,
    parkedCaptures: parked
      ? Math.max(
          0,
          Math.round(
            (now.getTime() - parkedCaptureSince(parked).getTime()) / 1000,
          ),
        )
      : 0,
  };
  const scheduling = await readSchedulingAgesSafely(
    tx,
    now,
    budget.schedulingOutOfTime,
  );
  return { ...queues, ...scheduling };
}

/** The gauge sample's start budget and per-statement ceiling. */
export const GAUGE_BUDGET_MS = 2_000;
const GAUGE_STATEMENT_TIMEOUT_MS = 750;

/**
 * One transaction that starts nothing past `deadline` and whose `SET LOCAL
 * statement_timeout` cancels any statement after `statementTimeoutMs`; null when already late.
 */
export async function withStatementBudget<T>(
  db: Db,
  deadline: number,
  statementTimeoutMs: number,
  fn: (tx: Tx) => Promise<T>,
): Promise<T | null> {
  if (Date.now() >= deadline) return null;
  const remaining = Math.max(1, deadline - Date.now());
  return await db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`;
      // Waiting for the connection may have spent the budget.
      return Date.now() >= deadline ? null : fn(tx);
    },
    { maxWait: remaining, timeout: remaining + statementTimeoutMs },
  );
}

/**
 * The queue gauges, read in their own bounded transaction outside slot
 * admission; null when the budget ran out or a statement failed before the
 * money and delivery gauges were read. A scheduling read starts only while a
 * full statement timeout of the budget is left, so those reads end inside it.
 */
export async function samplePendingAges(
  db: Db,
  now = new Date(),
  deadline?: number,
): Promise<PendingAges | null> {
  const read: { sample: PendingAges | null } = { sample: null };
  try {
    // Loaded before the budget starts, so a cold load neither spends it nor holds the connection.
    await loadSchedulingAges().catch(() => undefined);
    const until = deadline ?? Date.now() + GAUGE_BUDGET_MS;
    await withStatementBudget(
      db,
      until,
      GAUGE_STATEMENT_TIMEOUT_MS,
      async (tx) => {
        read.sample = await readPendingAges(tx, now, {
          outOfTime: () => Date.now() >= until,
          schedulingOutOfTime: () =>
            Date.now() >= until - GAUGE_STATEMENT_TIMEOUT_MS,
        });
      },
    );
  } catch {
    // A sample already read stands: a failed scheduling read may have aborted the transaction's close.
    if (!read.sample) {
      console.warn(JSON.stringify({ event: "pending-ages-failed" }));
    }
  }
  return read.sample;
}

/** The gauges past their alert limit, by name; one the sample did not read is not among them. */
export function gaugesOverLimit(ages: PendingAges): (keyof PendingAges)[] {
  return pendingAgesSchema.keyof().options.filter((key) => {
    const age = ages[key];
    return age !== undefined && age * 1000 > PENDING_AGE_LIMITS_MS[key];
  });
}

/** The gauges the sample did not read: unknown, so neither within their limit nor past it. */
export function gaugesNotRead(ages: PendingAges): (keyof PendingAges)[] {
  return pendingAgesSchema
    .keyof()
    .options.filter((key) => ages[key] === undefined);
}
