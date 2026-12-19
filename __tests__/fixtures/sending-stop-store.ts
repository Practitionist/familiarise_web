/**
 * An in-memory `EmailSendingStop` table for unit tests: the reads, the
 * conditional claim, release and end of a trial, and the atomic upsert that
 * records a refusal, with the same match rules as the SQL.
 */
import type { EmailSendingStopReason, Prisma } from "@prisma/client";
import type {
  FailedEmailStore,
  RelayStopTx,
} from "@/jobs/email/retry-failed-emails";
import { ACTIONABLE_STOP_MS } from "@/lib/email/sending-stop";

export interface FakeStop {
  reason: EmailSendingStopReason;
  refusal: string;
  refusedAt: Date;
  until: Date;
  trialUntil?: Date | null;
  alertedAt?: Date | null;
}

type Row = FakeStop & { trialUntil: Date | null; alertedAt: Date | null };
type Where = Prisma.EmailSendingStopWhereInput;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !(value instanceof Date);

/** The instant filters the stop module writes: equality (a Date or null), `lte` and `lt`. */
function instantMatches(value: Date | null, filter: unknown): boolean {
  if (filter === undefined) return true;
  if (filter === null || filter instanceof Date) {
    return value?.getTime() === filter?.getTime();
  }
  if (!isRecord(filter) || value === null) return false;
  const { lte, lt } = filter;
  if (lte instanceof Date && value.getTime() > lte.getTime()) return false;
  if (lt instanceof Date && value.getTime() >= lt.getTime()) return false;
  return true;
}

function matches(row: Row, where: Where): boolean {
  const or = Array.isArray(where.OR) ? where.OR : undefined;
  return (
    instantMatches(row.until, where.until) &&
    instantMatches(row.trialUntil, where.trialUntil) &&
    (or === undefined || or.some((clause) => matches(row, clause)))
  );
}

export function fakeStopStore(initial: FakeStop | null = null) {
  let row: Row | null = initial
    ? {
        ...initial,
        trialUntil: initial.trialUntil ?? null,
        alertedAt: initial.alertedAt ?? null,
      }
    : null;
  const emailSendingStop = {
    findUnique: jest.fn(async () => (row ? { ...row } : null)),
    updateMany: jest.fn(
      async (args: { where: Where; data: { trialUntil: Date | null } }) => {
        if (!row || !matches(row, args.where)) return { count: 0 };
        row = { ...row, ...args.data };
        return { count: 1 };
      },
    ),
    deleteMany: jest.fn(async (args: { where: Where }) => {
      if (!row || !matches(row, args.where)) return { count: 0 };
      row = null;
      return { count: 1 };
    }),
  };
  /**
   * The recording upsert: its parameters start with the provider, reason,
   * refusal, refusedAt, until and the write's own instant, in that order. A
   * later deadline wins, a refusal always ends a trial in flight, and the
   * write that first makes the stop actionable (a quota, or more than
   * `ACTIONABLE_STOP_MS` left) stamps `alertedAt` and reports `alert`.
   */
  const $queryRaw = jest.fn(
    async (_sql: TemplateStringsArray, ...values: unknown[]) => {
      const [, reason, refusal, refusedAt, until, now] = values as [
        string,
        EmailSendingStopReason,
        string,
        Date,
        Date,
        Date,
      ];
      const kept: Row =
        !row || until > row.until
          ? {
              reason,
              refusal,
              refusedAt,
              until,
              trialUntil: null,
              alertedAt: row?.alertedAt ?? null,
            }
          : { ...row, trialUntil: null };
      const actionable =
        kept.reason !== "RATE_LIMIT" ||
        kept.until.getTime() - now.getTime() > ACTIONABLE_STOP_MS;
      const alert = kept.alertedAt === null && actionable;
      row = { ...kept, alertedAt: alert ? now : kept.alertedAt };
      return [{ ...row, alert }];
    },
  );
  return { emailSendingStop, $queryRaw, current: () => row };
}

export const STOP_UNTIL = new Date("2026-06-17T00:00:00Z");

export const dailyStop = (until = STOP_UNTIL): FakeStop => ({
  reason: "DAILY_QUOTA",
  refusal:
    "daily_quota_exceeded: You have exceeded your daily email sending quota.",
  refusedAt: new Date(until.getTime() - 3_600_000),
  until,
});

/** No sending stop, and transactions on the store itself, for a relay store a test builds by hand. */
export function noSendingStop(self: () => FailedEmailStore) {
  const stop = fakeStopStore();
  return {
    emailSendingStop: stop.emailSendingStop,
    $queryRaw: stop.$queryRaw,
    $transaction: <T>(fn: (tx: RelayStopTx) => Promise<T>) => fn(self()),
  };
}
